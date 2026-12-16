import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import { GraphSpecSchema, type GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { createScriptedProvider } from "./providers/index.js";
import { inspectThreadUsage, normalizeUsage } from "./usage/ledger.js";

function spec(model?: string): GraphSpec {
  return GraphSpecSchema.parse({
    apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "receipts" },
    nodes: [{ id: "a", type: "agent", provider: "rcpt", ...(model ? { model } : {}), with: { prompt: "go" } }],
    edges: [{ from: "START", to: "a" }, { from: "a", to: "END" }],
  });
}

describe("per-call usage receipts", () => {
  it("keeps cache tokens, model, duration and turns for each finished call", async () => {
    const provider = createScriptedProvider("rcpt", () => ({
      output: "ok", stopReason: "done",
      usage: { inputTokens: 3, outputTokens: 5, cacheReadInputTokens: 900, cacheCreationInputTokens: 40, durationMs: 1234, numTurns: 2, model: "claude-x", costUSD: 0.01 },
    }));
    const saver = new MemorySaver();
    await (await compileGraph(spec(), { providers: [provider], checkpointer: saver })).run({ threadId: "t" });
    const record = await inspectThreadUsage(saver, "t");
    const receipts = Object.values(record.completed ?? {});
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({
      nodeId: "a", kind: "provider",
      usage: { inputTokens: 3, outputTokens: 5, cacheReadInputTokens: 900, cacheCreationInputTokens: 40, durationMs: 1234, numTurns: 2, model: "claude-x" },
    });
    expect(receipts[0]!.startedAt).toMatch(/^\d{4}-/);
    expect(receipts[0]!.completedAt).toMatch(/^\d{4}-/);
    expect(record.totals).toMatchObject({ calls: 1, inputTokens: 3, outputTokens: 5 });
  });

  it("falls back to the requested model when the provider reports none", async () => {
    const provider = createScriptedProvider("rcpt", () => ({ output: "ok", stopReason: "done", usage: { inputTokens: 1, outputTokens: 1 } }));
    const saver = new MemorySaver();
    await (await compileGraph(spec("node-model"), { providers: [provider], checkpointer: saver })).run({ threadId: "t" });
    expect(Object.values((await inspectThreadUsage(saver, "t")).completed ?? {})[0]?.usage.model).toBe("node-model");
  });

  it("reads records stored before receipts existed", async () => {
    const saver = new MemorySaver();
    expect((await inspectThreadUsage(saver, "none")).completed).toEqual({});
  });

  it("rejects negative detail fields", () => {
    expect(() => normalizeUsage({ cacheReadInputTokens: -1 })).toThrow(/USAGE_INVALID/);
  });
});
