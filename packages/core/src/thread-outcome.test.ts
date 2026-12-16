import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { createScriptedProvider } from "./providers/index.js";
import { inspectThreadLastRun } from "./runtime/thread-outcome.js";

const spec = (provider: string) => ({
  apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "outcome" },
  nodes: [{ id: "a", type: "agent", provider, with: { prompt: "go" } }],
  edges: [{ from: "START", to: "a" }, { from: "a", to: "END" }],
}) as unknown as GraphSpec;

describe("thread last run", () => {
  it("reports a node error that ended the run as failed, and nothing for a clean run", async () => {
    const failing = createScriptedProvider("bad", () => { throw new Error("schema failure"); });
    const fine = createScriptedProvider("good", () => ({ output: "ok", stopReason: "done" }));
    const saver = new MemorySaver();
    expect((await (await compileGraph(spec("bad"), { providers: [failing], checkpointer: saver })).run({ threadId: "f" })).status).toBe("error");
    expect(await inspectThreadLastRun(saver, "f")).toMatchObject({ status: "failed", error: expect.stringContaining("schema failure") });
    await (await compileGraph(spec("good"), { providers: [fine], checkpointer: saver })).run({ threadId: "ok" });
    expect(await inspectThreadLastRun(saver, "ok")).toBeUndefined();
  });
});
