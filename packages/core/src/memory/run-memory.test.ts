import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import { compileGraph } from "../compiler.js";
import { registerFunction } from "../nodes/function.js";
import type { GraphSpec } from "@flowgraph/spec";
import type { NodeRunContext } from "../context.js";
import {
  createInMemoryMemoryBackend,
  createRunMemory,
  diffRunMemory,
  isMemoryError,
  memoryOf,
  reduceRunMemory,
  tupleForScope,
  RUN_MEMORY_CHANNEL,
  type MemoryIdentity,
  type RunMemoryOp,
  type RunMemoryState,
} from "./index.js";

const identity: MemoryIdentity = { org: "acme", project: "github.com/acme/web", user: "" };
let dir = "";

beforeAll(async () => {
  registerFunction("rmPlan", async (_i, ctx: NodeRunContext) => {
    await memoryOf(ctx)!.put("run", "plan", { steps: ["a", "b"] }, { attrs: { kind: "plan" } });
    await memoryOf(ctx)!.increment("run", "n", "");
    // A node sees its own writes at once.
    return (await memoryOf(ctx)!.get("plan"))?.value;
  });
  registerFunction("rmBump", async (_i, ctx: NodeRunContext) => (await memoryOf(ctx)!.increment("run", "n", "")).value);
  registerFunction("rmRead", async (_i, ctx: NodeRunContext) => ({
    plan: (await memoryOf(ctx)!.get("plan"))?.value ?? null,
    n: (await memoryOf(ctx)!.get("n"))?.value ?? null,
    scope: (await memoryOf(ctx)!.get("n"))?.scope ?? null,
    keys: (await memoryOf(ctx)!.search()).map((r) => r.key).sort(),
    longTerm: memoryOf(ctx)!.longTerm,
    hasCtxMemory: !!ctx.memory,
  }));
  registerFunction("rmLongTerm", async (_i, ctx: NodeRunContext) => {
    try {
      await memoryOf(ctx)!.put("graph", "k", 1);
      return "wrote";
    } catch (err) {
      return isMemoryError(err) ? err.code : String(err);
    }
  });
  registerFunction("rmChild", async (_i, ctx: NodeRunContext) => {
    const seen = (await memoryOf(ctx)!.get("plan"))?.value ?? null;
    await memoryOf(ctx)!.put("run", "child", "from child");
    await memoryOf(ctx)!.delete("run", "n");
    return seen;
  });
  registerFunction("rmItem", async (i: unknown, ctx: NodeRunContext) =>
    (await memoryOf(ctx)!.append("run", "items", (i as Record<string, unknown>)["n"])).version,
  );

  dir = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-run-memory-"));
  await fs.writeFile(
    path.join(dir, "child.graph.yaml"),
    yaml.stringify(chain("rm-child", ["rmChild"], { checkpoint: { enabled: false } })),
  );
});

afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

function chain(name: string, fns: string[], runtime: Record<string, unknown> = {}): GraphSpec {
  const nodes = fns.map((fn, i) => ({ id: `n${i}`, type: "function", with: { fn, output: { to: `out${i}` } } }));
  const ids = ["START", ...nodes.map((n) => n.id), "END"];
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name },
    state: { channels: Object.fromEntries(fns.map((_, i) => [`out${i}`, { type: "any" }])) },
    nodes,
    edges: ids.slice(1).map((to, i) => ({ from: ids[i]!, to })),
    runtime: { checkpoint: { backend: "sqlite" }, ...runtime },
  } as unknown as GraphSpec;
}

const op = (o: Partial<Extract<RunMemoryOp, { at: number }>> & { kind: RunMemoryOp["kind"]; key: string }): RunMemoryOp =>
  ({ at: 1, nodeId: "x", ...o }) as RunMemoryOp;

describe("run memory reducer", () => {
  it("replays each write in order, so parallel increments both count", () => {
    let s: RunMemoryState = reduceRunMemory(undefined, [op({ kind: "increment", key: "n", field: "", by: 1 })]);
    s = reduceRunMemory(s, [op({ kind: "increment", key: "n", field: "", by: 1 }), op({ kind: "increment", key: "n", field: "", by: 2 })]);
    expect(s["n"]).toMatchObject({ value: 4, version: 3, writtenBy: "x" });
  });

  it("skips a write that no longer applies (a lost compare-and-set)", () => {
    const s = reduceRunMemory({}, [op({ kind: "put", key: "k", value: "a", ifVersion: 0 }), op({ kind: "put", key: "k", value: "b", ifVersion: 0 })]);
    expect(s["k"]?.value).toBe("a");
  });

  it("set, unset and replace carry whole entries", () => {
    const base = reduceRunMemory({}, [op({ kind: "put", key: "a", value: 1 }), op({ kind: "put", key: "b", value: 2 })]);
    const after = reduceRunMemory(base, [op({ kind: "put", key: "a", value: 10 }), op({ kind: "delete", key: "b" }), op({ kind: "put", key: "c", value: 3 })]);
    const diff = diffRunMemory(base, after);
    expect(diff.map((d) => `${d.kind}:${"key" in d ? d.key : ""}`).sort()).toEqual(["set:a", "set:c", "unset:b"]);
    expect(reduceRunMemory(base, diff)).toEqual(after);
    expect(reduceRunMemory(after, [{ kind: "replace", state: base }])).toEqual(base);
  });

  it("enforces run limits and secret detection on the writer", () => {
    const pushed: RunMemoryOp[] = [];
    const run = createRunMemory({}, (o) => pushed.push(o), "w");
    expect(() => run.write("put", "big", { value: "x".repeat(9000) })).toThrow(/MEMORY_VALUE_TOO_LARGE/);
    expect(() => run.write("put", "tok", { value: "ghp_" + "a".repeat(36) })).toThrow(/secret/i);
    for (let i = 0; i < 500; i++) run.write("put", `k${i}`, { value: i });
    expect(() => run.write("put", "one-more", { value: 1 })).toThrow(/run scope is full/);
    expect(pushed).toHaveLength(500);
  });
});

describe("run memory in a graph", () => {
  it("is shared by later nodes without runtime.memory", async () => {
    const c = await compileGraph(chain("rm", ["rmPlan", "rmBump", "rmRead", "rmLongTerm"]), { checkpointer: "memory" });
    const r = await c.run({ threadId: "rm1", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect(r.state["out0"]).toEqual({ steps: ["a", "b"] });
    expect(r.state["out1"]).toBe(2);
    expect(r.state["out2"]).toEqual({ plan: { steps: ["a", "b"] }, n: 2, scope: "run", keys: ["n", "plan"], longTerm: false, hasCtxMemory: false });
    expect(r.state["out3"]).toBe("MEMORY_NOT_CONFIGURED");
  });

  it("is checkpointed with the thread and starts empty on a new one", async () => {
    const c = await compileGraph(chain("rm", ["rmPlan"]), { checkpointer: "memory" });
    await c.run({ threadId: "rm2", onInterrupt: "fail" });
    const snap = await c.getState("rm2");
    expect(snap?.values[RUN_MEMORY_CHANNEL]).toBeUndefined();
    expect(snap?.runMemory?.["plan"]).toMatchObject({ value: { steps: ["a", "b"] }, attrs: { kind: "plan" }, writtenBy: "n0" });
    const other = await compileGraph(chain("rm", ["rmRead"]), { checkpointer: "memory" });
    const r = await other.run({ threadId: "rm3", onInterrupt: "fail" });
    expect(r.state["out0"]).toMatchObject({ plan: null, n: null, keys: [] });
  });

  it("merges writes from parallel branches", async () => {
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "rm-par" },
      state: { channels: { outA: { type: "any" }, outB: { type: "any" }, outJoin: { type: "any" } } },
      nodes: [
        { id: "a", type: "function", with: { fn: "rmBump", output: { to: "outA" } } },
        { id: "b", type: "function", with: { fn: "rmBump", output: { to: "outB" } } },
        { id: "join", type: "function", with: { fn: "rmRead", output: { to: "outJoin" } } },
      ],
      edges: [
        { from: "START", to: "a" },
        { from: "START", to: "b" },
        { from: "a", to: "join" },
        { from: "b", to: "join" },
        { from: "join", to: "END" },
      ],
      runtime: { checkpoint: { backend: "sqlite" } },
    } as unknown as GraphSpec;
    const c = await compileGraph(spec, { checkpointer: "memory" });
    const r = await c.run({ threadId: "rm-par", onInterrupt: "fail" });
    expect((r.state["outJoin"] as { n: number }).n).toBe(2);
  });

  it("collects writes from map items", async () => {
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "rm-map" },
      state: { channels: { numbers: { type: "any" }, done: { type: "any" }, items: { type: "any" } } },
      nodes: [
        {
          id: "each",
          type: "map",
          with: { over: "{{ state.numbers }}", as: "n", concurrency: 2, node: { type: "function", with: { fn: "rmItem" }, input: { n: "{{ n }}" } }, collect: { to: "done" } },
        },
        { id: "get", type: "memory", with: { op: "get", key: "items", output: { to: "items" } } },
      ],
      edges: [
        { from: "START", to: "each" },
        { from: "each", to: "get" },
        { from: "get", to: "END" },
      ],
      runtime: { checkpoint: { backend: "sqlite" } },
    } as unknown as GraphSpec;
    const c = await compileGraph(spec, { checkpointer: "memory" });
    const r = await c.run({ threadId: "rm-map", input: { numbers: [1, 2, 3] }, onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect(((r.state["items"] as { value: number[] }).value ?? []).slice().sort()).toEqual([1, 2, 3]);
  });

  it("an embedded subgraph starts from the parent's run memory and its writes come back", async () => {
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "rm-parent" },
      state: { channels: { out0: { type: "any" }, seen: { type: "any" }, after: { type: "any" } } },
      nodes: [
        { id: "n0", type: "function", with: { fn: "rmPlan", output: { to: "out0" } } },
        { id: "sub", type: "subgraph", uses: "./child.graph.yaml", with: { stateMap: { out: { seen: "out0" } } } },
        { id: "check", type: "function", with: { fn: "rmRead", output: { to: "after" } } },
      ],
      edges: [
        { from: "START", to: "n0" },
        { from: "n0", to: "sub" },
        { from: "sub", to: "check" },
        { from: "check", to: "END" },
      ],
      runtime: { checkpoint: { backend: "sqlite" } },
    } as unknown as GraphSpec;
    const c = await compileGraph(spec, { cwd: dir, checkpointer: "memory" });
    const r = await c.run({ threadId: "rm-sub", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect(r.state["seen"]).toEqual({ steps: ["a", "b"] });
    expect(r.state["after"]).toMatchObject({ n: null, keys: ["child", "plan"] });
  });
});

describe("memory node with run scope", () => {
  const nodeGraph = (nodes: unknown[], runtime: Record<string, unknown> = {}) =>
    ({
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "rm-node" },
      state: { channels: { text: { type: "string" }, r0: { type: "any" }, r1: { type: "any" }, r2: { type: "any" }, r3: { type: "any" } } },
      nodes,
      edges: [
        ...["START", ...nodes.map((n) => (n as { id: string }).id)].map((from, i, all) => ({ from, to: all[i + 1] ?? "END" })),
      ],
      runtime: { checkpoint: { backend: "sqlite" }, ...runtime },
    }) as unknown as GraphSpec;

  it("writes run memory by default when the graph has no runtime.memory", async () => {
    const c = await compileGraph(
      nodeGraph([
        { id: "w", type: "memory", with: { op: "put", key: "draft", value: "{{ state.text }}", output: { to: "r0" } } },
        { id: "g", type: "memory", with: { op: "get", key: "draft", output: { to: "r1" } } },
      ]),
      { checkpointer: "memory" },
    );
    const r = await c.run({ threadId: "mn1", input: { text: "hello" }, onInterrupt: "fail" });
    expect(r.state["r0"]).toMatchObject({ key: "draft", scope: "run", version: 1 });
    expect(r.state["r1"]).toMatchObject({ key: "draft", scope: "run", value: "hello" });
  });

  it("promote copies run items into a long-term scope, optionally removing them", async () => {
    const be = createInMemoryMemoryBackend();
    const c = await compileGraph(
      nodeGraph(
        [
          { id: "a", type: "memory", with: { op: "put", scope: "run", key: "finding/db", value: "pool size", attrs: { area: "db" } } },
          { id: "b", type: "memory", with: { op: "put", scope: "run", key: "finding/cache", value: "ttl" } },
          { id: "p", type: "memory", with: { op: "promote", prefix: "finding/", scope: "graph", attrs: { source: "run" }, remove: true, output: { to: "r0" } } },
          { id: "s", type: "memory", with: { op: "search", scopes: ["run"], output: { to: "r1" } } },
        ],
        { memory: {} },
      ),
      { checkpointer: "memory", memory: { backend: be, identity } },
    );
    const writes: unknown[] = [];
    c.events.subscribe((e) => {
      if (e.type === "memory.write") writes.push((e.data as { scope: string }).scope);
    });
    const r = await c.run({ threadId: "mn2", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect(r.state["r0"]).toMatchObject({ scope: "graph" });
    expect(((r.state["r0"] as { promoted: Array<{ key: string }> }).promoted.map((p) => p.key)).sort()).toEqual(["finding/cache", "finding/db"]);
    expect(r.state["r1"]).toEqual([]);
    const t = tupleForScope({ ...identity, graph: "rm-node", user: "" }, "graph");
    expect(await be.get(t, "finding/db")).toMatchObject({ value: "pool size", attrs: { area: "db", source: "run" } });
    // Only the long-term writes are reported as memory updates.
    expect(writes).toEqual(["graph", "graph"]);
  });

  it("reads run before long-term scopes", async () => {
    const be = createInMemoryMemoryBackend();
    const c = await compileGraph(
      nodeGraph(
        [
          { id: "a", type: "memory", with: { op: "put", scope: "graph", key: "style", value: "long-term" } },
          { id: "b", type: "memory", with: { op: "put", scope: "run", key: "style", value: "this run" } },
          { id: "g", type: "memory", with: { op: "get", key: "style", output: { to: "r0" } } },
          { id: "s", type: "memory", with: { op: "search", dedupe: false, output: { to: "r1" } } },
        ].map((n) => ({ ...n, with: Object.fromEntries(Object.entries(n.with).filter(([k]) => k !== "dedupe")) })),
        { memory: {} },
      ),
      { checkpointer: "memory", memory: { backend: be, identity } },
    );
    const r = await c.run({ threadId: "mn3", onInterrupt: "fail" });
    expect(r.state["r0"]).toMatchObject({ scope: "run", value: "this run" });
    expect((r.state["r1"] as Array<{ scope: string }>).map((i) => i.scope)).toEqual(["run"]);
  });
});
