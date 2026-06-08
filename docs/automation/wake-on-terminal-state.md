---
title: Wake on terminal state
description: Watch an async external job out-of-session and wake the agent exactly once when it finishes.
---

# Wake on terminal state

The **terminal-state watcher** is a lightweight, out-of-session primitive for
watching an asynchronous external job — a CI run, a cloud deployment, a
long-running batch — and waking the agent **exactly once** when that job reaches
a terminal state (`success`, `failure`, `cancelled`, or `timeout`).

It exists to replace hand-rolled watcher patterns (e.g. a recurring `agentTurn`
cron that re-checks `gh run view` every few minutes). Those patterns are
expensive and contention-prone: every check spins up a full agent turn that
takes the session write-lock. The watcher avoids all of that.

## Why it is different from a recurring cron

|                                            | Recurring `agentTurn` watcher    | Terminal-state watcher        |
| ------------------------------------------ | -------------------------------- | ----------------------------- |
| Polls inside an agent turn                 | Yes (full model turn each check) | **No** — runs a plain command |
| Holds the session write-lock while polling | Yes                              | **No**                        |
| Wakes the agent                            | Every check                      | **Once**, on terminal state   |
| Self-cleans when the job finishes          | No (must be removed)             | **Yes**                       |

Because the watcher only runs a command and never enters the embedded agent
runner, it cannot cause an `EmbeddedAttemptSessionTakeoverError` and adds no
session-lock contention (see [Cron jobs](/automation/cron-jobs) FIX 2/3).

## How it works

1. On a long interval (default **10 minutes**, never below `minIntervalMs`), the
   watcher runs a configured command out-of-session.
2. Each poll is classified into a terminal state or `pending`:
   - **stdout patterns** are checked first (most specific signal),
   - then an **exit-code → state** map,
   - otherwise the poll is `pending` and the watcher reschedules.
3. On the first terminal observation it fires **one** wake — a single
   `systemEvent` plus a heartbeat request — carrying a status payload (state,
   poll count, elapsed time, exit code, and a bounded tail of output).
4. It then **self-cleans** (clears its timer); no duplicate wakes are possible.
5. If the job never reaches a terminal state within `maxDurationMs` (default
   **6 hours**) or `maxAttempts` polls, the watcher fires a terminal `timeout`
   wake so the agent is never left waiting forever.

Routine wakes use `next-heartbeat`; request an immediate wake only when it is
genuinely time-sensitive.

## Classifier contract

Terminal state is resolved per poll in this order (first match wins):

1. `stdoutPatterns[state]` regex matches the command's stdout.
2. `exitCodeMap[String(exitCode)]` maps the exit code to a terminal state.
3. Otherwise → `pending`.

Choose stdout patterns when the command exits `0` regardless of job state (the
common case for `gh run view`, which exits `0` while a run is still in
progress). Use the exit-code map for commands that signal completion via exit
status (e.g. `aws` waiters that exit non-zero on failure).

### Example: GitHub Actions run

```ts
{
  id: "deploy-run-123",
  command: { file: "gh", args: ["run", "view", "123", "--json", "status,conclusion"] },
  classifier: {
    stdoutPatterns: {
      success: /"conclusion":\s*"success"/,
      failure: /"conclusion":\s*"(failure|timed_out|action_required)"/,
      cancelled: /"conclusion":\s*"cancelled"/,
    },
  },
  sessionKey: "agent:main:main",
}
```

### Example: an `aws`-style waiter

```ts
{
  id: "stack-update",
  command: { file: "aws", args: ["cloudformation", "wait", "stack-update-complete", "--stack-name", "prod"] },
  classifier: {
    // The waiter exits 0 on success, 255 on failure/timeout.
    exitCodeMap: { "0": "success", "255": "failure" },
  },
}
```

## Configuration

Global defaults live under `cron.watch`:

| Key                            | Default         | Meaning                                                     |
| ------------------------------ | --------------- | ----------------------------------------------------------- |
| `cron.watch.defaultIntervalMs` | `600000` (10m)  | Poll cadence when a watch does not specify one.             |
| `cron.watch.minIntervalMs`     | `30000` (30s)   | Floor; shorter requests are clamped to prevent hot polling. |
| `cron.watch.maxDurationMs`     | `21600000` (6h) | Total lifetime before a terminal `timeout` wake.            |
| `cron.watch.maxAttempts`       | `0` (unlimited) | Poll-count cap before a terminal `timeout` wake.            |

## Status and scope

This page documents the primitive (`src/cron/terminal-state-watcher.ts`) and its
contract. The poller, single-wake semantics, self-clean, caps, and config are
implemented and tested.

> **Deferred:** a first-class `cron.*` create/list/cancel surface and store
> persistence for watches (so an agent can manage watches the same way it manages
> cron jobs) are tracked as a follow-up. Until then the primitive is wired by the
> runtime rather than created ad hoc through the cron tool.
