import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CronWatchConfig } from "../config/types.cron.js";

const execFileAsync = promisify(execFile);

/**
 * Wake-on-terminal-state watcher primitive (DOPS-518).
 *
 * A lightweight, OUT-OF-SESSION poller that watches an asynchronous external job
 * (e.g. `gh run view`, an `aws` waiter) and wakes the agent EXACTLY ONCE when the
 * job reaches a terminal state. It deliberately:
 *
 * - holds NO agent session write-lock while polling (it just runs a command), so
 *   it can never cause an `EmbeddedAttemptSessionTakeoverError`;
 * - does NO in-turn polling and needs NO recurring `agentTurn` watcher;
 * - fires a SINGLE wake on the first terminal observation and self-cleans;
 * - caps itself by max duration / max attempts → a terminal "timeout".
 *
 * It is intended to supersede hand-rolled `carpe-watch-cron`-style watchers.
 */

export type TerminalState = "success" | "failure" | "cancelled" | "timeout";
export type WatchPollState = TerminalState | "pending";

export const DEFAULT_WATCH_INTERVAL_MS = 10 * 60_000;
export const DEFAULT_WATCH_MIN_INTERVAL_MS = 30_000;
export const DEFAULT_WATCH_MAX_DURATION_MS = 6 * 60 * 60_000;

export type WatchCommand = {
  /** Executable to run (resolved on PATH unless absolute). */
  file: string;
  /** Arguments passed to the executable. */
  args?: string[];
  /** Optional working directory. */
  cwd?: string;
  /** Optional environment overlay (merged over process.env by the runner). */
  env?: Record<string, string>;
  /** Per-poll timeout in ms (default 60s). */
  timeoutMs?: number;
};

export type WatchCommandResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
};

export type WatchCommandRunner = (command: WatchCommand) => Promise<WatchCommandResult>;

/**
 * Classifies a single poll result into a terminal state or "pending".
 *
 * Resolution order (first match wins):
 * 1. stdout regex per terminal state (success/failure/cancelled),
 * 2. exit-code → state map,
 * 3. fallback: exit code 0 = still "pending" unless a regex matched (so callers
 *    that only care about exit codes must provide an exitCodeMap),
 * 4. anything unmatched = "pending".
 */
export type WatchClassifier = {
  /** Map exit codes to terminal states. e.g. { "0": "success", "1": "failure" }. */
  exitCodeMap?: Record<string, TerminalState>;
  /** Regexes tested against stdout; first matching terminal state wins. */
  stdoutPatterns?: Partial<Record<TerminalState, RegExp>>;
};

export function classifyWatchPoll(
  result: WatchCommandResult,
  classifier: WatchClassifier,
): WatchPollState {
  const terminalOrder: TerminalState[] = ["success", "failure", "cancelled"];
  // 1. stdout patterns take precedence (most specific signal).
  if (classifier.stdoutPatterns) {
    for (const state of terminalOrder) {
      const pattern = classifier.stdoutPatterns[state];
      if (pattern && pattern.test(result.stdout)) {
        return state;
      }
    }
  }
  // 2. exit-code map.
  if (classifier.exitCodeMap && result.exitCode !== null) {
    const mapped = classifier.exitCodeMap[String(result.exitCode)];
    if (mapped) {
      return mapped;
    }
  }
  return "pending";
}

export type TerminalStateWatcherOptions = {
  /** Stable id for logging / dedupe. */
  id: string;
  command: WatchCommand;
  classifier: WatchClassifier;
  /** Poll cadence in ms. Clamped to >= minIntervalMs. */
  intervalMs?: number;
  /** Max total lifetime before a terminal "timeout" wake. */
  maxDurationMs?: number;
  /** Max polls before a terminal "timeout" wake (0/undefined = unlimited). */
  maxAttempts?: number;
  /** When true, wake immediately ("now") instead of next-heartbeat. */
  wakeNow?: boolean;
  /** Target session key for the wake. */
  sessionKey?: string;
  /** Target agent id for the wake. */
  agentId?: string;
};

export type TerminalWakePayload = {
  id: string;
  state: TerminalState;
  attempts: number;
  durationMs: number;
  exitCode: number | null;
  /** Trimmed tail of stdout for context (bounded). */
  outputTail?: string;
  error?: string;
};

export type TerminalStateWatcherDeps = {
  nowMs?: () => number;
  /** Injected for tests; defaults to execFile. */
  runCommand?: WatchCommandRunner;
  /** Schedules a delayed callback; defaults to setTimeout. Return a clear handle. */
  setTimer?: (cb: () => void, ms: number) => { clear: () => void };
  log?: {
    debug?: (obj: unknown, msg?: string) => void;
    warn?: (obj: unknown, msg?: string) => void;
  };
  /** Enqueue the single terminal wake system event. */
  enqueueSystemEvent: (
    text: string,
    opts?: { agentId?: string; sessionKey?: string; contextKey?: string },
  ) => void;
  /** Request the heartbeat that delivers the wake. */
  requestHeartbeat: (opts: {
    source: "cron";
    intent: "event" | "immediate";
    reason: string;
    agentId?: string;
    sessionKey?: string;
  }) => void;
  /** Called once when the watcher reaches a terminal state and self-cleans. */
  onTerminal?: (payload: TerminalWakePayload) => void;
};

const MAX_OUTPUT_TAIL = 2_000;

function defaultRunCommand(command: WatchCommand): Promise<WatchCommandResult> {
  return execFileAsync(command.file, command.args ?? [], {
    cwd: command.cwd,
    env: command.env ? { ...process.env, ...command.env } : process.env,
    timeout: command.timeoutMs ?? 60_000,
    maxBuffer: 8 * 1024 * 1024,
  }).then(
    ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
    (err: unknown) => {
      const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
      const exitCode = typeof e.code === "number" ? e.code : null;
      const message = err instanceof Error ? err.message : String(err);
      return {
        exitCode,
        stdout: typeof e.stdout === "string" ? e.stdout : "",
        stderr: typeof e.stderr === "string" && e.stderr.length > 0 ? e.stderr : message,
      };
    },
  );
}

export function resolveWatchInterval(requested: number | undefined, cfg?: CronWatchConfig): number {
  const min = clampPositive(cfg?.minIntervalMs, DEFAULT_WATCH_MIN_INTERVAL_MS);
  const fallback = clampPositive(cfg?.defaultIntervalMs, DEFAULT_WATCH_INTERVAL_MS);
  const base = clampPositive(requested, fallback);
  return Math.max(base, min);
}

function clampPositive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

/**
 * Create (and immediately schedule) a terminal-state watcher. Returns a handle
 * exposing `stop()`. The watcher fires exactly one wake and self-cleans.
 */
export function startTerminalStateWatcher(
  options: TerminalStateWatcherOptions,
  deps: TerminalStateWatcherDeps,
  cfg?: CronWatchConfig,
): { stop: () => void; readonly fired: boolean } {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const setTimer =
    deps.setTimer ??
    ((cb, ms) => {
      const handle = setTimeout(cb, ms);
      if (typeof handle.unref === "function") {
        handle.unref();
      }
      return { clear: () => clearTimeout(handle) };
    });
  const intervalMs = resolveWatchInterval(options.intervalMs, cfg);
  const maxDurationMs = clampPositive(
    options.maxDurationMs,
    clampPositive(cfg?.maxDurationMs, DEFAULT_WATCH_MAX_DURATION_MS),
  );
  const maxAttempts =
    typeof options.maxAttempts === "number" ? options.maxAttempts : (cfg?.maxAttempts ?? 0);

  const startedAt = nowMs();
  let attempts = 0;
  let fired = false;
  let stopped = false;
  let timer: { clear: () => void } | null = null;

  const clearTimer = () => {
    if (timer) {
      timer.clear();
      timer = null;
    }
  };

  const fireTerminal = (state: TerminalState, last: WatchCommandResult | undefined) => {
    if (fired) {
      return;
    }
    fired = true;
    stopped = true;
    clearTimer();
    const payload: TerminalWakePayload = {
      id: options.id,
      state,
      attempts,
      durationMs: nowMs() - startedAt,
      exitCode: last?.exitCode ?? null,
      outputTail: last ? tail(last.stdout || last.stderr) : undefined,
    };
    const text = formatTerminalWakeText(payload);
    deps.enqueueSystemEvent(text, {
      agentId: options.agentId,
      sessionKey: options.sessionKey,
      contextKey: `cron-watch:${options.id}:terminal`,
    });
    deps.requestHeartbeat({
      source: "cron",
      intent: options.wakeNow ? "immediate" : "event",
      reason: `cron-watch:${options.id}:${state}`,
      agentId: options.agentId,
      sessionKey: options.sessionKey,
    });
    deps.onTerminal?.(payload);
  };

  const poll = async () => {
    if (stopped || fired) {
      return;
    }
    attempts += 1;
    let result: WatchCommandResult | undefined;
    try {
      result = await runCommand(options.command);
    } catch (err) {
      // A runner that throws (not a non-zero exit) is treated as a transient
      // pending poll; the duration/attempt caps still bound the watch.
      deps.log?.warn?.({ id: options.id, err: String(err) }, "cron-watch: poll command threw");
    }
    if (stopped || fired) {
      return;
    }
    const state = result ? classifyWatchPoll(result, options.classifier) : "pending";
    if (state !== "pending") {
      fireTerminal(state, result);
      return;
    }
    // Cap checks → terminal "timeout".
    const elapsed = nowMs() - startedAt;
    if (elapsed >= maxDurationMs || (maxAttempts > 0 && attempts >= maxAttempts)) {
      fireTerminal("timeout", result);
      return;
    }
    schedule();
  };

  const schedule = () => {
    if (stopped || fired) {
      return;
    }
    clearTimer();
    timer = setTimer(() => {
      void poll();
    }, intervalMs);
  };

  // Kick off the first poll on the interval (not immediately) so a freshly
  // submitted job has time to register before the first check.
  schedule();

  return {
    stop() {
      stopped = true;
      clearTimer();
    },
    get fired() {
      return fired;
    },
  };
}

function tail(text: string): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > MAX_OUTPUT_TAIL ? trimmed.slice(-MAX_OUTPUT_TAIL) : trimmed;
}

export function formatTerminalWakeText(payload: TerminalWakePayload): string {
  const lines = [
    `Watched job "${payload.id}" reached terminal state: ${payload.state}.`,
    `Polls: ${payload.attempts}; elapsed: ${Math.round(payload.durationMs / 1000)}s; exit code: ${payload.exitCode ?? "n/a"}.`,
  ];
  if (payload.outputTail) {
    lines.push(`Last output:\n${payload.outputTail}`);
  }
  return lines.join("\n");
}
