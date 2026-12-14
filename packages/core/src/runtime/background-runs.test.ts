import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { currentEnvironment, withEnvironment } from "../environment.js";
import type { RunResult } from "../compiler.js";
import { trackBackgroundRun } from "./background-runs.js";

const KEY = "FG_BACKGROUND_RUN_ENV_TEST";

function result(threadId: string, state: Record<string, unknown>): RunResult {
  return { status: "completed", state, runId: "r", threadId, durationMs: 0 } as RunResult;
}

describe("trackBackgroundRun", () => {
  it("runs the child in the spawning invocation's environment", async () => {
    const saver = {};
    const run = await withEnvironment({ [KEY]: "parent" }, async () =>
      trackBackgroundRun(saver, "child-env", async () => result("child-env", { seen: currentEnvironment()[KEY] })),
    );
    expect((await run.settled).state).toEqual({ seen: "parent" });
    expect(process.env[KEY]).toBeUndefined();
  });

  it("keeps overlapping invocations' environments apart", async () => {
    const saver = {};
    const start = (id: string, value: string) =>
      withEnvironment({ [KEY]: value }, async () =>
        trackBackgroundRun(saver, id, async () => {
          await new Promise((r) => setTimeout(r, 10));
          return result(id, { seen: currentEnvironment()[KEY] });
        }),
      );
    const [a, b] = await Promise.all([start("child-a", "a"), start("child-b", "b")]);
    expect((await a.settled).state).toEqual({ seen: "a" });
    expect((await b.settled).state).toEqual({ seen: "b" });
  });

  it("reads process.env when started outside any invocation environment", async () => {
    const run = trackBackgroundRun({}, "child-host", async () =>
      result("child-host", { host: currentEnvironment() === process.env }),
    );
    expect((await run.settled).state).toEqual({ host: true });
  });

  it("still detaches the child from the parent's other async context", async () => {
    const parentContext = new AsyncLocalStorage<string>();
    const run = await parentContext.run("parent-run", async () =>
      withEnvironment({ [KEY]: "parent" }, async () =>
        trackBackgroundRun({}, "child-detached", async () =>
          result("child-detached", { ctx: parentContext.getStore() ?? null, env: currentEnvironment()[KEY] }),
        ),
      ),
    );
    expect((await run.settled).state).toEqual({ ctx: null, env: "parent" });
  });
});
