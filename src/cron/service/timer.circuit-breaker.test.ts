import { describe, expect, it, vi } from "vitest";
import type { CronConfig } from "../../config/types.cron.js";
import type { CronJob } from "../types.js";
import { createCronServiceState } from "./state.js";
import { applyJobResult } from "./timer.js";

const noopLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function createRecurringJob(params: { id: string; nowMs: number }): CronJob {
  return {
    id: params.id,
    name: params.id,
    enabled: true,
    createdAtMs: params.nowMs - 600_000,
    updatedAtMs: params.nowMs - 600_000,
    schedule: { kind: "every", everyMs: 300_000, anchorMs: params.nowMs - 600_000 },
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message: "do work" },
    delivery: { mode: "none" },
    state: {},
  };
}

function makeState(params: {
  nowMs: () => number;
  cronConfig?: CronConfig;
  enqueueSystemEvent?: ReturnType<typeof vi.fn>;
}) {
  return createCronServiceState({
    cronEnabled: true,
    storePath: "/tmp/cron-circuit-breaker.json",
    log: noopLogger,
    nowMs: params.nowMs,
    cronConfig: params.cronConfig,
    enqueueSystemEvent: params.enqueueSystemEvent ?? vi.fn(),
    requestHeartbeat: vi.fn(),
    runIsolatedAgentJob: vi.fn().mockResolvedValue({ status: "ok", summary: "ok" }),
    sendCronFailureAlert: vi.fn().mockResolvedValue(undefined),
  });
}

function failOnce(
  state: ReturnType<typeof makeState>,
  job: CronJob,
  startedAt: number,
  error = "boom",
) {
  applyJobResult(state, job, {
    status: "error",
    error,
    startedAt,
    endedAt: startedAt + 10,
  });
}

describe("cron circuit breaker (DOPS-517)", () => {
  it("auto-disables a recurring job after N consecutive errors with a disabledReason", () => {
    let now = Date.parse("2026-06-08T12:00:00.000Z");
    const enqueueSystemEvent = vi.fn();
    const state = makeState({ nowMs: () => now, enqueueSystemEvent });
    const job = createRecurringJob({ id: "breaker-disable", nowMs: now });

    // Default threshold is 5. Fail 4 times: still enabled, backing off.
    for (let i = 0; i < 4; i += 1) {
      now += 1_000;
      failOnce(state, job, now);
      expect(job.enabled).toBe(true);
      expect(job.state.disabledReason).toBeUndefined();
    }
    expect(job.state.consecutiveErrors).toBe(4);
    expect(job.state.nextRunAtMs).toBeGreaterThan(now);

    // 5th identical failure trips the breaker.
    now += 1_000;
    failOnce(state, job, now);
    expect(job.state.consecutiveErrors).toBe(5);
    expect(job.enabled).toBe(false);
    expect(job.state.nextRunAtMs).toBeUndefined();
    expect(job.state.runningAtMs).toBeUndefined();
    expect(job.state.disabledReason).toMatch(/circuit-breaker: 5 consecutive errors/);

    // The disable notice is enqueued exactly once.
    const disableNotices = enqueueSystemEvent.mock.calls.filter((call) =>
      String(call[0]).includes("auto-disabled by the circuit breaker"),
    );
    expect(disableNotices).toHaveLength(1);
  });

  it("does not fire more than N times at full cadence (≤ N fires then disabled)", () => {
    let now = Date.parse("2026-06-08T12:00:00.000Z");
    const state = makeState({ nowMs: () => now });
    const job = createRecurringJob({ id: "breaker-count", nowMs: now });

    let fires = 0;
    // Simulate the scheduler firing the job repeatedly; stop once disabled.
    for (let i = 0; i < 20 && job.enabled; i += 1) {
      now += 1_000;
      fires += 1;
      failOnce(state, job, now);
    }
    expect(fires).toBe(5);
    expect(job.enabled).toBe(false);
  });

  it("respects a configurable global threshold", () => {
    let now = Date.parse("2026-06-08T12:00:00.000Z");
    const state = makeState({
      nowMs: () => now,
      cronConfig: { circuitBreaker: { consecutiveErrorThreshold: 3 } },
    });
    const job = createRecurringJob({ id: "breaker-threshold-3", nowMs: now });

    for (let i = 0; i < 2; i += 1) {
      now += 1_000;
      failOnce(state, job, now);
      expect(job.enabled).toBe(true);
    }
    now += 1_000;
    failOnce(state, job, now);
    expect(job.state.consecutiveErrors).toBe(3);
    expect(job.enabled).toBe(false);
    expect(job.state.disabledReason).toMatch(/circuit-breaker: 3 consecutive errors/);
  });

  it("honors a per-job threshold override over the global default", () => {
    let now = Date.parse("2026-06-08T12:00:00.000Z");
    const state = makeState({
      nowMs: () => now,
      cronConfig: { circuitBreaker: { consecutiveErrorThreshold: 5 } },
    });
    const job = createRecurringJob({ id: "breaker-per-job", nowMs: now });
    job.circuitBreaker = { consecutiveErrorThreshold: 2 };

    now += 1_000;
    failOnce(state, job, now);
    expect(job.enabled).toBe(true);
    now += 1_000;
    failOnce(state, job, now);
    expect(job.state.consecutiveErrors).toBe(2);
    expect(job.enabled).toBe(false);
  });

  it("mode=backoff keeps the job enabled (backoff forever, never auto-disable)", () => {
    let now = Date.parse("2026-06-08T12:00:00.000Z");
    const state = makeState({
      nowMs: () => now,
      cronConfig: { circuitBreaker: { mode: "backoff" } },
    });
    const job = createRecurringJob({ id: "breaker-backoff", nowMs: now });

    for (let i = 0; i < 10; i += 1) {
      now += 1_000;
      failOnce(state, job, now);
    }
    expect(job.enabled).toBe(true);
    expect(job.state.consecutiveErrors).toBe(10);
    expect(job.state.disabledReason).toBeUndefined();
    expect(job.state.nextRunAtMs).toBeGreaterThan(now);
  });

  it("can be disabled entirely via enabled:false", () => {
    let now = Date.parse("2026-06-08T12:00:00.000Z");
    const state = makeState({
      nowMs: () => now,
      cronConfig: { circuitBreaker: { enabled: false } },
    });
    const job = createRecurringJob({ id: "breaker-off", nowMs: now });

    for (let i = 0; i < 8; i += 1) {
      now += 1_000;
      failOnce(state, job, now);
    }
    expect(job.enabled).toBe(true);
    expect(job.state.disabledReason).toBeUndefined();
  });

  it("resets the consecutive count and clears disabledReason on a successful run", () => {
    let now = Date.parse("2026-06-08T12:00:00.000Z");
    const state = makeState({ nowMs: () => now });
    const job = createRecurringJob({ id: "breaker-recover", nowMs: now });

    for (let i = 0; i < 3; i += 1) {
      now += 1_000;
      failOnce(state, job, now);
    }
    expect(job.state.consecutiveErrors).toBe(3);

    now += 1_000;
    applyJobResult(state, job, { status: "ok", startedAt: now, endedAt: now + 10 });
    expect(job.state.consecutiveErrors).toBe(0);
    expect(job.state.disabledReason).toBeUndefined();
    expect(job.enabled).toBe(true);
  });

  it("fires the failure alert once across the breaker trip (cooldown gated)", () => {
    let now = Date.parse("2026-06-08T12:00:00.000Z");
    const sendCronFailureAlert = vi.fn().mockResolvedValue(undefined);
    const state = createCronServiceState({
      cronEnabled: true,
      storePath: "/tmp/cron-circuit-breaker-alert.json",
      log: noopLogger,
      nowMs: () => now,
      cronConfig: {
        failureAlert: { enabled: true, after: 2, cooldownMs: 60 * 60_000 },
        circuitBreaker: { consecutiveErrorThreshold: 5 },
      },
      enqueueSystemEvent: vi.fn(),
      requestHeartbeat: vi.fn(),
      runIsolatedAgentJob: vi.fn().mockResolvedValue({ status: "ok", summary: "ok" }),
      sendCronFailureAlert,
    });
    const job = createRecurringJob({ id: "breaker-alert", nowMs: now });
    job.delivery = { mode: "announce", channel: "discord", to: "chan" };

    for (let i = 0; i < 5; i += 1) {
      now += 1_000;
      failOnce(state, job, now);
    }
    expect(job.enabled).toBe(false);
    // After=2 + 1h cooldown means exactly one alert across the five failures.
    expect(sendCronFailureAlert).toHaveBeenCalledTimes(1);
  });
});
