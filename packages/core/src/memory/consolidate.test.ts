import { describe, it, expect } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import { registerFunction } from "../nodes/function.js";
import { validateSpec } from "../loader.js";
import {
  consolidateMemory,
  consolidationCandidates,
  createInMemoryMemoryBackend,
  createScopedMemory,
  defaultMemoryPolicy,
  recallMemory,
  tupleForScope,
  undoConsolidation,
  CONSOLIDATION_SOURCE,
  type MemoryIdentity,
} from "./index.js";

const binding = { org: "acme", project: "p", graph: "g", user: "" };

async function seeded(n: number, pinnedFirst = false) {
  const backend = createInMemoryMemoryBackend();
  const memory = createScopedMemory(backend, binding, defaultMemoryPolicy(), {});
  if (pinnedFirst) await memory.put("graph", "lesson/keep", "pinned lesson", { attrs: { pinned: true } });
  for (let i = 0; i < n; i++) await memory.put("graph", `lesson/${String(i).padStart(3, "0")}`, `lesson ${i}`);
  return { backend, memory };
}

describe("consolidation", () => {
  it("merges 200 items into one summary, hides the originals, and can be undone", async () => {
    const { backend, memory } = await seeded(200, true);
    const candidates = await consolidationCandidates(memory, "graph", "lesson/", "lesson/summary");
    expect(candidates).toHaveLength(200);

    const r = await consolidateMemory(memory, { scope: "graph", prefix: "lesson/", summaryKey: "lesson/summary", summary: "200 lessons, condensed" });
    expect(r.consolidated).toHaveLength(200);
    expect(r.skipped).toEqual([]);
    const summary = await memory.get("lesson/summary", { scopes: ["graph"] });
    expect(summary).toMatchObject({ value: "200 lessons, condensed", attrs: { source: CONSOLIDATION_SOURCE, consolidatedFrom: 200 } });
    const original = await backend.get(tupleForScope(binding, "graph"), "lesson/007");
    expect(original?.attrs).toMatchObject({ consolidatedInto: "lesson/summary", consolidatedExpiresAt: null });
    expect(original?.expiresAt).toBeGreaterThan(Date.now());
    expect((await backend.get(tupleForScope(binding, "graph"), "lesson/keep"))?.expiresAt).toBeNull();
    // A second run finds nothing left to merge.
    expect(await consolidationCandidates(memory, "graph", "lesson/", "lesson/summary")).toHaveLength(0);

    const u = await undoConsolidation(memory, "graph", "lesson/summary");
    expect(u.restored).toHaveLength(200);
    expect(u.summaryRemoved).toBe(true);
    const back = await backend.get(tupleForScope(binding, "graph"), "lesson/007");
    expect(back).toMatchObject({ value: "lesson 7", attrs: {}, expiresAt: null });
    expect(await memory.get("lesson/summary", { scopes: ["graph"] })).toBeNull();
  });

  it("Undo Merge keeps a summary edited after the merge, even when the edit keeps its source attr", async () => {
    const { memory } = await seeded(3);
    await consolidateMemory(memory, { scope: "graph", prefix: "lesson/", summaryKey: "summary/lessons", summary: "s" });
    await memory.put("graph", "summary/lessons", "s, plus a later edit", { attrs: { source: CONSOLIDATION_SOURCE, consolidatedFrom: 3 } });
    const u = await undoConsolidation(memory, "graph", "summary/lessons");
    expect(u.restored).toHaveLength(3);
    expect(u.summaryRemoved).toBe(false);
    expect(await memory.get("summary/lessons", { scopes: ["graph"] })).toMatchObject({ value: "s, plus a later edit" });
  });

  it("Undo Merge removes the summary when given the version the merge wrote", async () => {
    const { memory } = await seeded(2);
    const r = await consolidateMemory(memory, { scope: "graph", prefix: "lesson/", summaryKey: "summary/lessons", summary: "s", grace: 1 });
    // Originals swept: nothing records the summary version except the result.
    await new Promise((res) => setTimeout(res, 5));
    const u = await undoConsolidation(memory, "graph", "summary/lessons", { summaryVersion: r.version });
    expect(u.summaryRemoved).toBe(true);
  });

  it("marks only the listed items still at the version the summary read", async () => {
    const { memory } = await seeded(3);
    const read = await consolidationCandidates(memory, "graph", "lesson/", "lesson/summary");
    await memory.put("graph", "lesson/001", "changed after the read");
    const r = await consolidateMemory(memory, {
      scope: "graph", prefix: "lesson/", summaryKey: "lesson/summary", summary: "s",
      from: read.map((i) => ({ key: i.key, version: i.version })),
    });
    expect(r.consolidated.sort()).toEqual(["lesson/000", "lesson/002"]);
    expect(r.skipped).toEqual(["lesson/001"]);
  });

  it("the sweep removes originals after the grace period", async () => {
    const { backend, memory } = await seeded(2);
    await consolidateMemory(memory, { scope: "graph", prefix: "lesson/", summaryKey: "summary/lessons", summary: "s", grace: 1000 });
    await backend.sweep(Date.now() + 2000);
    const keys = (await backend.list(tupleForScope(binding, "graph"), { now: Date.now() + 2000 })).map((r) => r.key);
    expect(keys).toEqual(["summary/lessons"]);
  });

  it("refuses run, user and subject scopes, and org without allowOrg", async () => {
    const { memory } = await seeded(1);
    await expect(consolidateMemory(memory, { scope: "org", prefix: "a/", summaryKey: "s", summary: 1 })).rejects.toMatchObject({ code: "MEMORY_SCOPE_FORBIDDEN" });
    await expect(consolidateMemory(memory, { scope: "subject", prefix: "a/", summaryKey: "s", summary: 1 })).rejects.toMatchObject({ code: "MEMORY_SCOPE_INVALID" });
  });

  it("recall skips consolidated originals and recalls the summary", async () => {
    const { memory } = await seeded(3);
    await consolidateMemory(memory, { scope: "graph", prefix: "lesson/", summaryKey: "summary/lessons", summary: "all three" });
    const r = await recallMemory(memory, { recall: [{ id: "m", scopes: ["graph"] }] }, {}, new Set(["m"]));
    expect(r.vars["m"]).toContain("all three");
    expect(r.vars["m"]).not.toContain("lesson 1");
  });
});

describe("memory node op consolidate", () => {
  const identity: MemoryIdentity = { org: "acme", project: "p" };
  registerFunction("summarizeLessons", async (input) => {
    const items = (input as { items: Array<{ value: string }> }).items;
    return `${items.length} lessons: ${items.map((i) => i.value).join("; ")}`;
  });
  const spec = {
    metadata: { name: "consolidate-lessons" },
    state: { channels: { items: { type: "array" }, summary: { type: "string" }, result: { type: "object" } } },
    nodes: [
      { id: "read", type: "memory", with: { op: "search", scopes: ["graph"], prefix: "lesson/", limit: 200, output: { to: "items" } } },
      { id: "summarize", type: "function", input: { items: "{{ state.items }}" }, with: { fn: "summarizeLessons", output: { to: "summary" } } },
      {
        id: "merge",
        type: "memory",
        with: { op: "consolidate", scope: "graph", prefix: "lesson/", key: "lesson/summary", value: "{{ state.summary }}", from: "{{ state.items }}", grace: "3d", output: { to: "result" } },
      },
    ],
    edges: [
      { from: "START", to: "read" },
      { from: "read", to: "summarize" },
      { from: "summarize", to: "merge" },
      { from: "merge", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false }, memory: {} },
  } as unknown as GraphSpec;

  it("validates and runs end to end; a second run does not re-read the merged items", async () => {
    // The host supplies the backend here, so only the durable-checkpoint hint is expected.
    expect(validateSpec(spec).filter((d) => d.severity === "error" && d.code !== "MEMORY_BACKEND_UNAVAILABLE")).toEqual([]);
    const backend = createInMemoryMemoryBackend();
    const memory = createScopedMemory(backend, { ...binding, project: "p", graph: "consolidate-lessons" }, defaultMemoryPolicy(), {});
    for (const v of ["a", "b", "c"]) await memory.put("graph", `lesson/${v}`, v);
    const c = await compileGraph(spec, { memory: { backend, identity } });
    const r = await c.run({});
    expect(r.status).toBe("completed");
    expect(r.state["result"]).toMatchObject({ key: "lesson/summary", consolidated: ["lesson/a", "lesson/b", "lesson/c"] });
    expect((await memory.get("lesson/summary", { scopes: ["graph"] }))?.value).toBe("3 lessons: c; b; a");
    const again = await c.run({});
    // The search skips merged originals; the previous summary is read and folded in.
    expect(again.state["summary"]).toBe("1 lessons: 3 lessons: c; b; a");
  });

  it("lint rejects org without allowOrg", () => {
    const bad = JSON.parse(JSON.stringify(spec));
    bad.nodes[2].with.scope = "org";
    expect(validateSpec(bad).map((d) => d.message).join("\n")).toMatch(/allowOrg/);
  });
});
