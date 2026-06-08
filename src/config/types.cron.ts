import type { SecretInput } from "./types.secrets.js";

/** Error types that can trigger retries for one-shot jobs. */
export type CronRetryOn = "rate_limit" | "overloaded" | "network" | "timeout" | "server_error";

export type CronRetryConfig = {
  /** Max retries for transient errors before permanent disable (default: 3). */
  maxAttempts?: number;
  /** Backoff delays in ms for each retry attempt (default: [30000, 60000, 300000]). */
  backoffMs?: number[];
  /** Error types to retry; omit to retry all transient types. */
  retryOn?: CronRetryOn[];
};

export type CronFailureAlertConfig = {
  enabled?: boolean;
  after?: number;
  cooldownMs?: number;
  includeSkipped?: boolean;
  mode?: "announce" | "webhook";
  accountId?: string;
};

export type CronFailureDestinationConfig = {
  channel?: string;
  to?: string;
  accountId?: string;
  mode?: "announce" | "webhook";
};

/**
 * Circuit-breaker controls for recurring cron jobs (DOPS-517).
 * After `consecutiveErrorThreshold` consecutive error runs, a recurring job is
 * auto-disabled (mode "disable", default) so a permanently-broken job stops
 * firing at full cadence and compounding. One-shot (`at`) jobs already disable
 * via the retry policy, so this applies to `every`/`cron` schedules.
 */
export type CronCircuitBreakerConfig = {
  enabled?: boolean;
  /** Consecutive error runs before tripping the breaker (default: 5). */
  consecutiveErrorThreshold?: number;
  /**
   * Action when the breaker trips:
   * - "disable" (default): set job.enabled=false and stop firing.
   * - "backoff": keep the existing exponential backoff but never auto-disable.
   */
  mode?: "disable" | "backoff";
};

export type CronConfig = {
  enabled?: boolean;
  store?: string;
  maxConcurrentRuns?: number;
  /** Override default retry policy for one-shot jobs on transient errors. */
  retry?: CronRetryConfig;
  /**
   * @deprecated Legacy fallback webhook URL used only for stored jobs with notify=true.
   * Prefer per-job delivery.mode="webhook" with delivery.to.
   */
  webhook?: string;
  /** Bearer token for cron webhook POST delivery. */
  webhookToken?: SecretInput;
  /**
   * How long to retain completed cron run sessions before automatic pruning.
   * Accepts a duration string (e.g. "24h", "7d", "1h30m") or `false` to disable pruning.
   * Default: "24h".
   */
  sessionRetention?: string | false;
  /**
   * Run-log pruning controls for `cron/runs/<jobId>.jsonl`.
   * Defaults: `maxBytes=2_000_000`, `keepLines=2000`.
   */
  runLog?: {
    maxBytes?: number | string;
    keepLines?: number;
  };
  failureAlert?: CronFailureAlertConfig;
  /** Default destination for failure notifications across all cron jobs. */
  failureDestination?: CronFailureDestinationConfig;
  /** Circuit-breaker controls for recurring jobs (auto-disable after repeated errors). */
  circuitBreaker?: CronCircuitBreakerConfig;
  /** Defaults for the wake-on-terminal-state watcher primitive (DOPS-518). */
  watch?: CronWatchConfig;
};

/**
 * Defaults for the out-of-session "wake-on-terminal-state" watcher primitive
 * (DOPS-518). The watcher polls an external command on a long interval, holding
 * NO agent session lock, and fires exactly one wake when the watched job reaches
 * a terminal state (success / failure / cancelled / timeout).
 */
export type CronWatchConfig = {
  /** Default poll cadence in ms when a watch does not specify one (default: 10 min). */
  defaultIntervalMs?: number;
  /** Minimum allowed poll cadence in ms (default: 30s) to prevent hot polling. */
  minIntervalMs?: number;
  /** Maximum total watch lifetime in ms before a terminal "timeout" wake (default: 6h). */
  maxDurationMs?: number;
  /** Maximum number of polls before a terminal "timeout" wake (default: 0 = unlimited). */
  maxAttempts?: number;
};
