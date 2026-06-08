import "./isolated-agent.mocks.js";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as modelThinkingDefault from "../agents/model-thinking-default.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import { makeCfg, makeJob, writeSessionStoreEntries } from "./isolated-agent.test-harness.js";
import {
  DEFAULT_AGENT_TURN_PAYLOAD,
  makeDeps,
  withTempHome,
} from "./isolated-agent.turn-test-helpers.js";
import { setupRunCronIsolatedAgentTurnSuite } from "./isolated-agent/run.suite-helpers.js";
import {
  runEmbeddedPiAgentMock,
  mockRunCronFallbackPassthrough,
} from "./isolated-agent/run.test-harness.js";
import type { CronJob } from "./types.js";

setupRunCronIsolatedAgentTurnSuite();

function embeddedCallSessionInfo(callIndex: number): { sessionFile?: string; sessionKey?: string } {
  const call = runEmbeddedPiAgentMock.mock.calls[callIndex];
  if (!call) {
    throw new Error(`expected runEmbeddedPiAgent call ${callIndex}`);
  }
  const value = call[0] as { sessionFile?: string; sessionKey?: string };
  return { sessionFile: value.sessionFile, sessionKey: value.sessionKey };
}

describe("isolated cron lock separation (DOPS-517 FIX 3)", () => {
  beforeEach(() => {
    vi.spyOn(modelThinkingDefault, "resolveThinkingDefault").mockReturnValue("off");
    runEmbeddedPiAgentMock.mockClear();
    mockRunCronFallbackPassthrough();
  });

  it("resolves an isolated run to a transcript file distinct from the interactive main session", async () => {
    await withTempHome(async (home) => {
      // Interactive main session already on disk with its own transcript file.
      const mainSessionFile = path.join(
        home,
        ".openclaw",
        "agents",
        "main",
        "sessions",
        "interactive-main.jsonl",
      );
      const storePath = await writeSessionStoreEntries(home, {
        "agent:main:main": {
          sessionId: "interactive-main",
          sessionFile: mainSessionFile,
          updatedAt: Date.now(),
          lastInteractionAt: Date.now() - 1_000,
          systemSent: true,
        },
      });

      const isolatedJob: CronJob = {
        ...makeJob(DEFAULT_AGENT_TURN_PAYLOAD),
        sessionTarget: "isolated",
        delivery: { mode: "none" },
      };

      await runCronIsolatedAgentTurn({
        cfg: makeCfg(home, storePath),
        deps: makeDeps(),
        job: isolatedJob,
        message: "run isolated cron",
        sessionKey: "cron:job-1",
        lane: "cron",
      });

      const isolated = embeddedCallSessionInfo(runEmbeddedPiAgentMock.mock.calls.length - 1);
      expect(isolated.sessionFile).toBeTypeOf("string");
      expect(String(isolated.sessionFile).endsWith(".jsonl")).toBe(true);

      // The isolated run must NOT reuse the interactive main session's transcript
      // file. A shared file is a shared session write-lock target → contention.
      expect(isolated.sessionFile).not.toBe(mainSessionFile);
      expect(path.basename(String(isolated.sessionFile))).not.toBe("interactive-main.jsonl");

      // The isolated run key is derived from the cron job, not the bare main key.
      expect(isolated.sessionKey).not.toBe("agent:main:main");
    });
  });

  it("gives two concurrent isolated runs of the same job distinct transcript files (separate locks)", async () => {
    await withTempHome(async (home) => {
      const storePath = await writeSessionStoreEntries(home, {
        "agent:main:main": {
          sessionId: "interactive-main",
          sessionFile: path.join(
            home,
            ".openclaw",
            "agents",
            "main",
            "sessions",
            "interactive-main.jsonl",
          ),
          updatedAt: Date.now(),
        },
      });
      const isolatedJob: CronJob = {
        ...makeJob(DEFAULT_AGENT_TURN_PAYLOAD),
        sessionTarget: "isolated",
        delivery: { mode: "none" },
      };

      const runOnce = () =>
        runCronIsolatedAgentTurn({
          cfg: makeCfg(home, storePath),
          deps: makeDeps(),
          job: isolatedJob,
          message: "run isolated cron",
          sessionKey: "cron:job-1",
          lane: "cron",
        });

      await runOnce();
      const first = embeddedCallSessionInfo(runEmbeddedPiAgentMock.mock.calls.length - 1);
      await runOnce();
      const second = embeddedCallSessionInfo(runEmbeddedPiAgentMock.mock.calls.length - 1);

      // forceNew for isolated runs rolls a fresh sessionId/transcript each run, so
      // the on-disk lock target differs and runs cannot contend on one file.
      expect(first.sessionFile).toBeTypeOf("string");
      expect(second.sessionFile).toBeTypeOf("string");
      expect(second.sessionFile).not.toBe(first.sessionFile);
    });
  });
});
