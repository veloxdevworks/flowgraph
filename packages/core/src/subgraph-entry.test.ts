import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import { compileGraph } from "./compiler.js";
import { loadGraph, validateSpec } from "./loader.js";
import { registerFunction } from "./nodes/function.js";
import type { GraphSpec } from "@flowgraph/spec";

/** How many times each child node body ran, across the whole test. */
const runs: Record<string, number> = {};

beforeAll(() => {
  registerFunction("subgraphEntryStep", (input) => {
    const item = String((input as { item?: string }).item ?? "?");
    runs[item] = (runs[item] ?? 0) + 1;
    const prev = (input as { log?: unknown }).log;
    return { log: [...(Array.isArray(prev) ? prev : []), item] };
  });
});

beforeAll(() => {
  registerFunction("subgraphEntryRound", (input) => Number((input as { rounds?: number }).rounds ?? 0) + 1);
});

beforeEach(() => {
  for (const key of Object.keys(runs)) delete runs[key];
});

const step = (id: string) => ({
  id,
  type: "function",
  input: { log: "{{ state.log }}", item: id },
  with: { fn: "subgraphEntryStep", output: { map: { log: "{{ result.log }}" } } },
});

/** START → intake → draft → review → END, where a caller may start at draft or review. */
function linearChild(entries: unknown = ["draft", "review"]): GraphSpec {
  // null: declare no entries at all.
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "entry-child" },
    ...(entries === null ? {} : { entries }),
    state: { channels: { log: { type: "array" } } },
    nodes: [step("intake"), step("draft"), step("review")],
    edges: [
      { from: "START", to: "intake" },
      { from: "intake", to: "draft" },
      { from: "draft", to: "review" },
      { from: "review", to: "END" },
    ],
  } as unknown as GraphSpec;
}

function parentOf(child: GraphSpec | undefined, withConfig: Record<string, unknown>, extra: Record<string, unknown> = {}): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "entry-parent" },
    state: { channels: { log: { type: "array", default: [] }, approval: { type: "object" } } },
    nodes: [{ id: "embed", type: "subgraph", ...(child ? { spec: child } : {}), ...extra, with: withConfig }],
    edges: [
      { from: "START", to: "embed" },
      { from: "embed", to: "END" },
    ],
  } as unknown as GraphSpec;
}

const codes = (spec: GraphSpec) => validateSpec(spec).filter((d) => d.severity === "error").map((d) => d.code);

describe("subgraph entry", () => {
  it("starts a fresh call at the named entry, and at START without one", async () => {
    const atEntry = await (await compileGraph(parentOf(linearChild(), { entry: "review" }))).run({ input: {} });
    expect(atEntry.status).toBe("completed");
    expect(atEntry.state["log"]).toEqual(["review"]);
    expect(runs).toEqual({ review: 1 });

    for (const key of Object.keys(runs)) delete runs[key];
    const fromStart = await (await compileGraph(parentOf(linearChild(), {}))).run({ input: {} });
    expect(fromStart.state["log"]).toEqual(["intake", "draft", "review"]);
    expect(runs).toEqual({ intake: 1, draft: 1, review: 1 });
  });

  it("replaces every START edge, including a branch, with the jump", async () => {
    const child = linearChild(["review"]);
    child.edges = [
      { from: "START", branch: [{ when: "{{ true }}", to: "intake" }, { default: true, to: "draft" }] },
      { from: "intake", to: "draft" },
      { from: "draft", to: "review" },
      { from: "review", to: "END" },
    ] as GraphSpec["edges"];
    const result = await (await compileGraph(parentOf(child, { entry: "review" }))).run({ input: {} });
    expect(result.state["log"]).toEqual(["review"]);
  });

  it("ignores entry on resume: a parked child continues at its gate and finished child nodes do not re-run", async () => {
    const child: GraphSpec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "entry-gate-child" },
      entries: ["draft"],
      state: { channels: { log: { type: "array" }, gateResult: { type: "object" } } },
      nodes: [
        step("intake"),
        step("draft"),
        { id: "gate", type: "hitl", with: { mode: "approve", message: "ok?", output: { to: "gateResult" } } },
        step("after"),
      ],
      edges: [
        { from: "START", to: "intake" },
        { from: "intake", to: "draft" },
        { from: "draft", to: "gate" },
        { from: "gate", to: "after" },
        { from: "after", to: "END" },
      ],
    } as unknown as GraphSpec;
    const parent = parentOf(child, { entry: "draft", stateMap: { out: { log: "log", approval: "gateResult" } } });
    parent.runtime = { checkpoint: { enabled: true, backend: "memory" } } as GraphSpec["runtime"];

    const compiled = await compileGraph(parent, { checkpointer: "memory" });
    const first = await compiled.run({ threadId: "entry-resume", input: {}, onInterrupt: "fail" });
    expect(first.status).toBe("interrupted");
    expect(runs).toEqual({ draft: 1 });

    const resumed = await compiled.resume({ threadId: "entry-resume", resume: { approved: true } });
    expect(resumed.status).toBe("completed");
    // Not restarted at the entry (draft stays at 1), and never at START (intake never runs).
    expect(runs).toEqual({ draft: 1, after: 1 });
    expect(resumed.state["log"]).toEqual(["draft", "after"]);
    expect(resumed.state["approval"]).toEqual({ approved: true, round: 1 });
  });

  it("applies entry to each item of a map whose body is a subgraph", async () => {
    const parent: GraphSpec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "entry-map" },
      state: { channels: { items: { type: "array", default: [1, 2] }, logs: { type: "array" } } },
      nodes: [
        {
          id: "each",
          type: "map",
          with: {
            over: "{{ state.items }}",
            node: { type: "subgraph", spec: linearChild(), with: { entry: "draft", stateMap: { out: { log: "log" } } } },
            collect: { to: "logs" },
          },
        },
      ],
      edges: [
        { from: "START", to: "each" },
        { from: "each", to: "END" },
      ],
    } as unknown as GraphSpec;
    expect(codes(parent)).toEqual([]);
    const result = await (await compileGraph(parent)).run({ input: {} });
    expect(result.status).toBe("completed");
    expect(result.state["logs"]).toEqual([["draft", "review"], ["draft", "review"]]);
    expect(runs).toEqual({ draft: 2, review: 2 });
  });

  it("can start at a map node", async () => {
    const child: GraphSpec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "entry-map-child" },
      entries: ["each"],
      state: { channels: { log: { type: "array" }, items: { type: "array", default: ["a", "b"] }, out: { type: "array" } } },
      nodes: [
        step("intake"),
        { id: "each", type: "map", with: { over: "{{ state.items }}", node: { type: "function", input: { item: "{{ item }}" }, with: { fn: "subgraphEntryStep" } }, collect: { to: "out" } } },
      ],
      edges: [
        { from: "START", to: "intake" },
        { from: "intake", to: "each" },
        { from: "each", to: "END" },
      ],
    } as unknown as GraphSpec;
    const result = await (await compileGraph(parentOf(child, { entry: "each", stateMap: { out: { log: "out" } } }))).run({ input: {} });
    expect(result.status).toBe("completed");
    expect(runs).toEqual({ a: 1, b: 1 });
  });

  it("starts at the entry again on each later call of the subgraph node", async () => {
    const parent = parentOf(linearChild(), { entry: "draft" });
    parent.state = { channels: { log: { type: "array", default: [] }, rounds: { type: "number", default: 0 } } } as GraphSpec["state"];
    parent.nodes.push({ id: "count", type: "function", with: { fn: "subgraphEntryRound", output: { to: "rounds" } }, input: { rounds: "{{ state.rounds }}" } } as GraphSpec["nodes"][number]);
    parent.edges = [
      { from: "START", to: "embed" },
      { from: "embed", to: "count" },
      { from: "count", branch: [{ when: "{{ state.rounds < 2 }}", to: "embed" }, { default: true, to: "END" }] },
    ] as GraphSpec["edges"];
    const result = await (await compileGraph(parent)).run({ input: {} });
    expect(result.status).toBe("completed");
    expect(runs).toEqual({ draft: 2, review: 2 });
  });

  describe("validation", () => {
    it("rejects an entry the child does not declare, an unknown node, START and END", () => {
      expect(codes(parentOf(linearChild(), { entry: "intake" }))).toContain("SUBGRAPH_ENTRY_INVALID");
      expect(codes(parentOf(linearChild(), { entry: "nope" }))).toContain("SUBGRAPH_ENTRY_INVALID");
      expect(codes(parentOf(linearChild(), { entry: "START" }))).toContain("SUBGRAPH_ENTRY_INVALID");
      expect(codes(parentOf(linearChild(), { entry: "END" }))).toContain("SUBGRAPH_ENTRY_INVALID");
      expect(codes(parentOf(linearChild(null), { entry: "draft" }))).toContain("SUBGRAPH_ENTRY_INVALID");
      expect(codes(parentOf(linearChild(), { entry: "draft" }))).toEqual([]);
    });

    it("names the declared entries in the message", () => {
      const d = validateSpec(parentOf(linearChild(), { entry: "intake" })).find((x) => x.code === "SUBGRAPH_ENTRY_INVALID");
      expect(d?.path).toBe("nodes.embed.with.entry");
      expect(d?.message).toContain("draft, review");
    });

    it("rejects child entries that are START, END, unknown or repeated", () => {
      for (const entries of [["START"], ["END"], ["ghost"], ["draft", "draft"]]) {
        expect(codes(linearChild(entries))).toContain("GRAPH_ENTRY_INVALID");
        expect(codes(parentOf(linearChild(entries), {}))).toContain("GRAPH_ENTRY_INVALID");
      }
    });

    it("rejects entry on a placed subgraph", () => {
      const d = validateSpec(parentOf(linearChild(), { entry: "draft" }, { runsOn: ["os:linux"] })).find((x) => x.code === "SUBGRAPH_ENTRY_PLACED");
      expect(d?.path).toBe("nodes.embed.with.entry");
    });

    it("checks entry on a map body subgraph", () => {
      const parent = {
        apiVersion: "flowgraph/v1",
        kind: "Graph",
        metadata: { name: "entry-map-bad" },
        nodes: [
          { id: "each", type: "map", with: { over: "{{ [1] }}", node: { type: "subgraph", spec: linearChild(), with: { entry: "intake" } } } },
        ],
        edges: [
          { from: "START", to: "each" },
          { from: "each", to: "END" },
        ],
      } as unknown as GraphSpec;
      const d = validateSpec(parent).find((x) => x.code === "SUBGRAPH_ENTRY_INVALID");
      expect(d?.path).toBe("nodes.each.with.node.with.entry");
    });

    it("compileGraph refuses an invalid entry and invalid child entries", async () => {
      await expect(compileGraph(parentOf(linearChild(), { entry: "intake" }))).rejects.toThrow(/entry "intake"/);
      await expect(compileGraph(parentOf(linearChild(["END"]), {}))).rejects.toThrow(/entries cannot list "END"/);
    });
  });

  describe("file subgraphs", () => {
    async function writeFiles(childEntries: string[] | undefined, entry: string): Promise<string> {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-subgraph-entry-"));
      await fs.writeFile(path.join(dir, "child.graph.yaml"), yaml.stringify(linearChild(childEntries)));
      const parent = parentOf(undefined, { entry }, { uses: "./child.graph.yaml" });
      await fs.writeFile(path.join(dir, "parent.graph.yaml"), yaml.stringify(parent));
      return path.join(dir, "parent.graph.yaml");
    }

    it("loadGraph reports an entry the child file does not declare", async () => {
      const file = await writeFiles(["review"], "draft");
      const loaded = await loadGraph(file);
      const d = loaded.diagnostics.find((x) => x.code === "SUBGRAPH_ENTRY_INVALID");
      expect(d?.message).toContain('entry "draft"');
      expect(d?.path).toBe("nodes.embed.with.entry");
    });

    it("runs a file child from its entry, and compileGraph refuses an entry the child file does not declare", async () => {
      const ok = await writeFiles(["review"], "review");
      const loaded = await loadGraph(ok);
      expect(loaded.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const result = await (await compileGraph(loaded.spec!, { cwd: path.dirname(ok) })).run({ input: {} });
      expect(result.state["log"]).toEqual(["review"]);

      for (const key of Object.keys(runs)) delete runs[key];
      const bad = await writeFiles(["review"], "intake");
      const badSpec = (await loadGraph(bad)).spec!;
      await expect(compileGraph(badSpec, { cwd: path.dirname(bad) })).rejects.toThrow(
        /SUBGRAPH_ENTRY_INVALID at nodes\.embed\.with\.entry: Node "embed": entry "intake"/,
      );
      expect(runs).toEqual({});
    });

    it("compileGraph refuses an undeclared entry on a mapped file subgraph", async () => {
      const dir = path.dirname(await writeFiles(["review"], "review"));
      const parent = {
        ...parentOf(undefined, {}),
        state: { channels: { log: { type: "array", default: [] }, items: { type: "array", default: [1] } } },
        nodes: [{ id: "each", type: "map", with: { over: "{{ state.items }}", node: { type: "subgraph", uses: "./child.graph.yaml", with: { entry: "draft" } } } }],
        edges: [{ from: "START", to: "each" }, { from: "each", to: "END" }],
      } as unknown as GraphSpec;
      await expect(compileGraph(parent, { cwd: dir })).rejects.toThrow(/nodes\.each\.with\.node\.with\.entry/);
    });
  });
});
