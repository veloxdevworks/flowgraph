import { describe, expect, it, vi } from "vitest";
import { AIMessage } from "@langchain/core/messages";
import { GraphSpecSchema, type GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { createScriptedProvider, mockProvider } from "./providers/index.js";
import { createLangChainProvider, type ChatModelLike } from "./providers/langchain/provider.js";
import { validateSpec } from "./loader.js";

type Raw = Record<string, unknown>;
function spec(nodes: Raw[], runtime: Raw = {}, extra: Raw = {}): GraphSpec {
  const ids = nodes.map(n => n["id"] as string);
  return GraphSpecSchema.parse({
    apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "prices" }, nodes, runtime, ...extra,
    edges: [{ from: "START", to: ids[0] }, ...ids.map((id, i) => ({ from: id, to: ids[i + 1] ?? "END" }))],
  });
}
const agent = (id: string, extra: Raw = {}) => ({ id, type: "agent", provider: "priced", with: { prompt: "answer" }, ...extra });
/** A LangChain model that reports 1,000 input and 500 output tokens per call and no price. */
function tokensOnly(): ChatModelLike {
  return { invoke: vi.fn(async () => new AIMessage({ content: "done", usage_metadata: { input_tokens: 1000, output_tokens: 500, total_tokens: 1500 } } as ConstructorParameters<typeof AIMessage>[0])), bindTools() { return this; } };
}
function events(g: Awaited<ReturnType<typeof compileGraph>>) {
  const seen: Array<{ type: string; data: Raw }> = [];
  g.events.subscribe(e => { seen.push({ type: e.type, data: e.data as Raw }); });
  return seen;
}
const unpricedWarning = (seen: Array<{ type: string; data: Raw }>) => seen.some(e => e.type === "log" && String(e.data["msg"]).includes("has no USD price"));

describe("runtime.budget.prices", () => {
  it("costs a tokens-only call from the table, so maxUSD stops the run", async () => {
    const model = tokensOnly();
    // 1000 * 3/1M + 500 * 15/1M = 0.0105 per call; the cap allows one call.
    const s = spec([agent("a"), agent("b")], { budget: { maxUSD: 0.01, onExceed: "fail", prices: { priced: { inputPerMTok: 3, outputPerMTok: 15 } } } });
    const g = await compileGraph(s, { providers: [createLangChainProvider(model, { name: "priced" })] });
    const seen = events(g);
    const result = await g.run();
    expect(result.status).toBe("error");
    expect(result.usage).toMatchObject({ costUSD: 0.0105, unpricedCalls: 0, calls: 1 });
    expect(model.invoke).toHaveBeenCalledTimes(1);
    expect(seen.some(e => e.type === "custom.budget.exceeded")).toBe(true);
    expect(unpricedWarning(seen)).toBe(false);
  });

  it("prefers the node's model price over the provider-wide price", async () => {
    const s = spec([agent("a", { model: "big" })], { budget: { maxUSD: 100, prices: { priced: { inputPerMTok: 1, outputPerMTok: 1 }, big: { inputPerMTok: 10, outputPerMTok: 20 } } } });
    const result = await (await compileGraph(s, { providers: [createLangChainProvider(tokensOnly(), { name: "priced" })] })).run();
    expect(result.usage).toMatchObject({ costUSD: 0.02 });
  });

  it("uses the provider's configured model when the node names none", async () => {
    const s = spec([agent("a")], { budget: { maxUSD: 100, prices: { "grok-small": { inputPerMTok: 2, outputPerMTok: 4 } } } },
      { providers: { priced: { kind: "langchain", vendor: "xai", model: "grok-small" } } });
    const result = await (await compileGraph(s, { providers: [createLangChainProvider(tokensOnly(), { name: "priced" })] })).run();
    expect(result.usage).toMatchObject({ costUSD: 0.004 });
  });

  it("never overrides a price the provider reported", async () => {
    const provider = createScriptedProvider("priced", () => ({ output: "done", usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, costUSD: 0.5 }, stopReason: "done" }));
    const s = spec([agent("a")], { budget: { maxUSD: 100, prices: { priced: { inputPerMTok: 3, outputPerMTok: 15 } } } });
    expect((await (await compileGraph(s, { providers: [provider] })).run()).usage).toMatchObject({ costUSD: 0.5 });
  });

  it("prices a Cursor-style provider, which reports through the agent's own accounting call", async () => {
    // Host-registered under the built-in name, as the headless CLI registers Cursor; tokens only, no price.
    const provider = createScriptedProvider("cursor", () => ({ output: "done", usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }, stopReason: "done" }));
    const s = spec([agent("a", { provider: "cursor" }), agent("b", { provider: "cursor" })], { budget: { maxUSD: 0.01, onExceed: "fail", prices: { cursor: { inputPerMTok: 3, outputPerMTok: 15 } } } });
    const g = await compileGraph(s, { providers: [provider] });
    const seen = events(g);
    const result = await g.run();
    expect(result.status).toBe("error");
    expect(result.usage).toMatchObject({ costUSD: 0.0105, unpricedCalls: 0, calls: 1 });
    expect(unpricedWarning(seen)).toBe(false);
  });

  it("charges a total-only report at the higher rate rather than leaving it unpriced", async () => {
    const provider = createScriptedProvider("priced", () => ({ output: "done", usage: { totalTokens: 1000 }, stopReason: "done" }));
    const s = spec([agent("a")], { budget: { maxUSD: 100, prices: { priced: { inputPerMTok: 3, outputPerMTok: 15 } } } });
    expect((await (await compileGraph(s, { providers: [provider] })).run()).usage).toMatchObject({ costUSD: 0.015, unpricedCalls: 0 });
  });

  it("leaves an unlisted model unpriced and says how to fix it", async () => {
    const s = spec([agent("a")], { budget: { maxUSD: 100, prices: { other: { inputPerMTok: 3, outputPerMTok: 15 } } } });
    const g = await compileGraph(s, { providers: [createLangChainProvider(tokensOnly(), { name: "priced" })] });
    const seen = events(g);
    const result = await g.run();
    expect(result.usage).toMatchObject({ unpricedCalls: 1 });
    expect(seen.find(e => e.type === "log" && String(e.data["msg"]).includes("has no USD price"))?.data["msg"]).toContain("runtime.budget.prices");
  });
});

describe("free providers under a USD cap", () => {
  it("mock calls cost a known zero and raise no paid-call warning", async () => {
    const s = spec([{ id: "a", type: "agent", provider: "mock", with: { prompt: "hi" } }], { budget: { maxUSD: 0.01, onExceed: "fail" } });
    const g = await compileGraph(s, { providers: [mockProvider] });
    const seen = events(g);
    const result = await g.run();
    expect(result).toMatchObject({ status: "completed", usage: { costUSD: 0, unpricedCalls: 0 } });
    expect(unpricedWarning(seen)).toBe(false);
  });

  it("dry-run calls cost a known zero and raise no paid-call warning", async () => {
    const s = spec([agent("a")], { budget: { maxUSD: 0.01, onExceed: "fail" } });
    const g = await compileGraph(s, { dryRun: true });
    const seen = events(g);
    const result = await g.run();
    expect(result).toMatchObject({ status: "completed" });
    expect(result.usage?.unpricedCalls ?? 0).toBe(0);
    expect(unpricedWarning(seen)).toBe(false);
  });
});

describe("BUDGET_USD_UNPRICED lint", () => {
  const unpriced = (s: GraphSpec) => validateSpec(s).filter(d => d.code === "BUDGET_USD_UNPRICED");
  const providers = { priced: { kind: "langchain", vendor: "xai", model: "grok-small" }, cur: { kind: "cursor", model: "composer" } };
  it("is quiet once the model or provider has a price", () => {
    expect(unpriced(spec([agent("a")], { budget: { maxUSD: 1, prices: { "grok-small": { inputPerMTok: 1, outputPerMTok: 1 } } } }, { providers }))).toEqual([]);
    expect(unpriced(spec([agent("a")], { budget: { maxUSD: 1, prices: { priced: { inputPerMTok: 1, outputPerMTok: 1 } } } }, { providers }))).toEqual([]);
  });
  it("warns for Cursor and LangChain without a price, naming the key to add", () => {
    const found = unpriced(spec([agent("a"), agent("b", { provider: "cur" })], { budget: { maxUSD: 1 } }, { providers }));
    expect(found.map(d => d.path)).toEqual(["nodes.a", "nodes.b"]);
    expect(found[0]!.message).toContain('"grok-small"');
    expect(found[1]!.message).toContain("Cursor");
  });
  it("warns for a Codex provider without a price", () => {
    const found = unpriced(spec([agent("a", { provider: "cx" })], { budget: { maxUSD: 1 } }, { providers: { cx: { kind: "codex", model: "gpt-5-codex" } } }));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("Codex");
  });
  it("treats the built-in cursor name with no providers: entry as tokens-only", () => {
    const found = unpriced(spec([agent("a", { provider: "cursor" })], { budget: { maxUSD: 1 } }));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("Cursor");
    expect(unpriced(spec([agent("a", { provider: "cursor" })], { budget: { maxUSD: 1, prices: { cursor: { inputPerMTok: 1, outputPerMTok: 1 } } } }))).toEqual([]);
  });
  it("points at the agent inside a map by its place in the graph", () => {
    const fan = { id: "fan", type: "map", with: { over: "{{ state.items }}", node: { id: "worker", type: "agent", provider: "cur", with: { prompt: "go" } } } };
    expect(unpriced(spec([fan], { budget: { maxUSD: 1 } }, { providers })).map(d => d.path)).toEqual(["nodes.fan.map.worker"]);
  });
});
