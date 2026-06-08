import { describe, expect, it, vi } from "vitest";
import {
  classifyWatchPoll,
  resolveWatchInterval,
  startTerminalStateWatcher,
  type TerminalStateWatcherDeps,
  type TerminalStateWatcherOptions,
  type WatchCommandResult,
} from "./terminal-state-watcher.js";

/**
 * A deterministic fake timer queue: startTerminalStateWatcher schedules the next
 * poll via deps.setTimer; we capture the callback and fire it manually so each
 * `tick()` runs exactly one poll cycle without real time.
 */
function makeManualTimer() {
  let pending: (() => void) | null = null;
  let cleared = 0;
  const setTimer = (cb: () => void) => {
    pending = cb;
    return {
      clear: () => {
        cleared += 1;
        pending = null;
      },
    };
  };
  const tick = async () => {
    const cb = pending;
    pending = null;
    if (!cb) {
      throw new Error("no scheduled poll to tick");
    }
    cb();
    // Allow the async poll() microtasks to settle.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  return {
    setTimer,
    tick,
    get hasPending() {
      return pending !== null;
    },
    get clearedCount() {
      return cleared;
    },
  };
}

function makeDeps(
  runResults: WatchCommandResult[],
  overrides?: Partial<TerminalStateWatcherDeps>,
): {
  deps: TerminalStateWatcherDeps;
  enqueueSystemEvent: ReturnType<typeof vi.fn>;
  requestHeartbeat: ReturnType<typeof vi.fn>;
  onTerminal: ReturnType<typeof vi.fn>;
  runCommand: ReturnType<typeof vi.fn>;
} {
  const enqueueSystemEvent = vi.fn();
  const requestHeartbeat = vi.fn();
  const onTerminal = vi.fn();
  let call = 0;
  const runCommand = vi.fn(async () => {
    const result = runResults[Math.min(call, runResults.length - 1)];
    call += 1;
    return result;
  });
  const deps: TerminalStateWatcherDeps = {
    nowMs: () => 1_000 + call * 60_000,
    runCommand,
    enqueueSystemEvent,
    requestHeartbeat,
    onTerminal,
    ...overrides,
  };
  return { deps, enqueueSystemEvent, requestHeartbeat, onTerminal, runCommand };
}

// gh-style watch: the command exits 0 even while in-progress, so terminal state
// is driven by stdout patterns (exit code is only a fallback). This mirrors the
// real `gh run view` contract and is why classifyWatchPoll checks stdout first.
const baseOptions: TerminalStateWatcherOptions = {
  id: "watch-1",
  command: { file: "gh", args: ["run", "view"] },
  classifier: {
    stdoutPatterns: {
      success: /completed.*success/i,
      failure: /completed.*failure/i,
      cancelled: /cancelled/i,
    },
  },
  intervalMs: 60_000,
  sessionKey: "agent:main:main",
};

const pending: WatchCommandResult = { exitCode: 0, stdout: "status: in_progress", stderr: "" };
const succeeded: WatchCommandResult = {
  exitCode: 0,
  stdout: "completed with success",
  stderr: "",
};

describe("classifyWatchPoll", () => {
  it("prefers stdout patterns over exit codes", () => {
    expect(
      classifyWatchPoll(
        { exitCode: 0, stdout: "completed failure", stderr: "" },
        { exitCodeMap: { "0": "success" }, stdoutPatterns: { failure: /failure/ } },
      ),
    ).toBe("failure");
  });

  it("falls back to the exit-code map", () => {
    expect(
      classifyWatchPoll(
        { exitCode: 1, stdout: "", stderr: "" },
        { exitCodeMap: { "1": "failure" } },
      ),
    ).toBe("failure");
  });

  it("returns pending when nothing matches", () => {
    expect(classifyWatchPoll(pending, baseOptions.classifier)).toBe("pending");
  });
});

describe("resolveWatchInterval", () => {
  it("clamps below-minimum requests up to the minimum", () => {
    expect(resolveWatchInterval(1_000, { minIntervalMs: 30_000 })).toBe(30_000);
  });
  it("uses the configured default when unset", () => {
    expect(resolveWatchInterval(undefined, { defaultIntervalMs: 120_000 })).toBe(120_000);
  });
});

describe("startTerminalStateWatcher (DOPS-518)", () => {
  it("does not poll synchronously; first poll runs on the scheduled tick", () => {
    const timer = makeManualTimer();
    const { deps, runCommand } = makeDeps([pending]);
    startTerminalStateWatcher(baseOptions, { ...deps, setTimer: timer.setTimer });
    expect(runCommand).not.toHaveBeenCalled();
    expect(timer.hasPending).toBe(true);
  });

  it("fires exactly one wake on the first terminal observation and self-cleans", async () => {
    const timer = makeManualTimer();
    const { deps, enqueueSystemEvent, requestHeartbeat, onTerminal, runCommand } = makeDeps([
      pending,
      pending,
      succeeded,
      // would be a second terminal if it ever polled again:
      succeeded,
    ]);
    const handle = startTerminalStateWatcher(baseOptions, { ...deps, setTimer: timer.setTimer });

    await timer.tick(); // pending → reschedules
    expect(handle.fired).toBe(false);
    await timer.tick(); // pending → reschedules
    expect(handle.fired).toBe(false);
    await timer.tick(); // success → fire

    expect(handle.fired).toBe(true);
    expect(enqueueSystemEvent).toHaveBeenCalledTimes(1);
    expect(requestHeartbeat).toHaveBeenCalledTimes(1);
    expect(onTerminal).toHaveBeenCalledTimes(1);
    expect(onTerminal.mock.calls[0][0]).toMatchObject({ state: "success", attempts: 3 });
    // No further polls scheduled after terminal (self-clean).
    expect(timer.hasPending).toBe(false);
    expect(runCommand).toHaveBeenCalledTimes(3);
  });

  it("uses next-heartbeat (event) wake by default and immediate when wakeNow", async () => {
    const timer1 = makeManualTimer();
    const a = makeDeps([succeeded]);
    startTerminalStateWatcher(baseOptions, { ...a.deps, setTimer: timer1.setTimer });
    await timer1.tick();
    expect(a.requestHeartbeat.mock.calls[0][0]).toMatchObject({ intent: "event" });

    const timer2 = makeManualTimer();
    const b = makeDeps([succeeded]);
    startTerminalStateWatcher(
      { ...baseOptions, wakeNow: true },
      { ...b.deps, setTimer: timer2.setTimer },
    );
    await timer2.tick();
    expect(b.requestHeartbeat.mock.calls[0][0]).toMatchObject({ intent: "immediate" });
  });

  it("fires a terminal 'timeout' wake when maxAttempts is reached without a terminal state", async () => {
    const timer = makeManualTimer();
    const { deps, onTerminal } = makeDeps([pending, pending, pending]);
    const handle = startTerminalStateWatcher(
      { ...baseOptions, maxAttempts: 2 },
      { ...deps, setTimer: timer.setTimer },
    );
    await timer.tick(); // attempt 1, pending → reschedule
    expect(handle.fired).toBe(false);
    await timer.tick(); // attempt 2 == maxAttempts → timeout
    expect(handle.fired).toBe(true);
    expect(onTerminal.mock.calls[0][0]).toMatchObject({ state: "timeout", attempts: 2 });
  });

  it("stop() halts polling and prevents any wake", async () => {
    const timer = makeManualTimer();
    const { deps, enqueueSystemEvent } = makeDeps([pending, succeeded]);
    const handle = startTerminalStateWatcher(baseOptions, { ...deps, setTimer: timer.setTimer });
    await timer.tick(); // pending → reschedule
    handle.stop();
    expect(timer.hasPending).toBe(false);
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
    expect(handle.fired).toBe(false);
  });

  it("treats a thrown runner as a transient pending poll (still bounded by caps)", async () => {
    const timer = makeManualTimer();
    const onTerminal = vi.fn();
    const runCommand = vi.fn(async () => {
      throw new Error("network blip");
    });
    const handle = startTerminalStateWatcher(
      { ...baseOptions, maxAttempts: 1 },
      {
        nowMs: () => Date.now(),
        runCommand,
        setTimer: timer.setTimer,
        enqueueSystemEvent: vi.fn(),
        requestHeartbeat: vi.fn(),
        onTerminal,
      },
    );
    await timer.tick(); // throws → pending; attempts(1) == max → timeout
    expect(handle.fired).toBe(true);
    expect(onTerminal.mock.calls[0][0]).toMatchObject({ state: "timeout" });
  });

  it("holds no agent session lock: it only invokes the injected command runner", async () => {
    const timer = makeManualTimer();
    const { deps, runCommand } = makeDeps([succeeded]);
    // No session-lock acquire function is part of the watcher's dependency
    // surface — assert the only side effects are command runs + wake plumbing.
    startTerminalStateWatcher(baseOptions, { ...deps, setTimer: timer.setTimer });
    await timer.tick();
    expect(runCommand).toHaveBeenCalledWith(baseOptions.command);
  });
});
