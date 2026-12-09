/**
 * Versioned flows and long-term memory together, on a real SQLite file.
 *
 * The unit tests cover each half with in-memory stores. These run whole graphs
 * loaded from disk the way the CLI and Desktop do: a saved version with nested
 * subgraph files, runs of different versions sharing one memory, and the org
 * review queue and Undo Merge against two handles on the same database file,
 * which is how two processes (a run and the Memory screen) see it.
 */
import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  approveMemoryProposal,
  compileGraph,
  createFlow,
  createScriptedProvider,
  createScopedMemory,
  defaultMemoryPolicy,
  isConsolidated,
  loadGraph,
  registerFunction,
  rejectMemoryProposal,
  saveFlowVersion,
  setCurrentFlowVersion,
  tupleForScope,
  undoConsolidation,
  type GraphSpec,
  type MemoryIdentity,
} from "@flowgraph/core";
import { openSqliteBackend, type SqliteBackend } from "./index.js";

const roots: string[] = [];
const open: SqliteBackend[] = [];
afterEach(async () => {
  for (const b of open.splice(0)) b.close();
  for (const d of roots.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), "fg-versions-memory-"));
  roots.push(d);
  return d;
}
async function backend(file: string): Promise<SqliteBackend> {
  const b = await openSqliteBackend(file);
  open.push(b);
  return b;
}

const identity: MemoryIdentity = { org: "acme", project: "github.com/acme/notes", user: "dev@acme.test" };

/** Load a graph file as a host does and run it to the end with durable memory. */
async function runFile(file: string, db: SqliteBackend, threadId: string) {
  const loaded = await loadGraph(file);
  expect(loaded.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  const graph = await compileGraph(loaded.spec!, {
    cwd: path.dirname(file),
    checkpointer: db.checkpointer,
    memory: { backend: db.memory, identity, review: db.review },
  });
  return graph.run({ threadId, onInterrupt: "fail" });
}

const childGraph = (marker: string) => `apiVersion: flowgraph/v1
kind: Graph
metadata: { name: child }
state:
  channels:
    marker: { type: string }
nodes:
  - { id: mark, type: script, with: { code: 'export default () => "${marker}"', output: { to: marker } } }
edges:
  - { from: START, to: mark }
  - { from: mark, to: END }
`;

/** Entry graph: counts its runs in graph memory, then runs a nested stage file that uses the child flow. */
const entryGraph = (note: string) => `apiVersion: flowgraph/v1
kind: Graph
metadata: { name: notes }
state:
  channels:
    marker: { type: string }
    runs: { type: any }
nodes:
  - id: count
    type: memory
    with: { op: increment, scope: graph, key: runs, by: 1, output: { to: runs } }
  - id: plan
    type: subgraph
    uses: ./stages/plan.graph.yaml
edges:
  - { from: START, to: count }
  - { from: count, to: plan }
  - { from: plan, to: END }
runtime:
  memory: {}
# ${note}
`;

const stageGraph = `apiVersion: flowgraph/v1
kind: Graph
metadata: { name: plan }
state:
  channels:
    marker: { type: string }
nodes:
  - id: research
    type: subgraph
    uses: ../../child
edges:
  - { from: START, to: research }
  - { from: research, to: END }
`;

describe("saved versions with nested subgraphs, on SQLite", () => {
  it("runs each version against the child it pinned, and every version shares the flow's memory", async () => {
    const root = await tmp();
    const childDir = path.join(root, "child");
    const flowDir = path.join(root, "notes");
    await fs.mkdir(childDir, { recursive: true });
    await fs.mkdir(path.join(flowDir, "stages"), { recursive: true });

    await fs.writeFile(path.join(childDir, "child.graph.yaml"), childGraph("child-v1"));
    await createFlow(path.join(childDir, "child.graph.yaml"));
    await saveFlowVersion(childDir);

    await fs.writeFile(path.join(flowDir, "notes.graph.yaml"), entryGraph("one"));
    await fs.writeFile(path.join(flowDir, "stages", "plan.graph.yaml"), stageGraph);
    await createFlow(path.join(flowDir, "notes.graph.yaml"));
    const v1 = await saveFlowVersion(flowDir);
    expect(v1.warnings.join(" ")).toContain("Pinned ../../child to v1");

    // The child moves on: a new version becomes current and its draft is edited.
    await fs.writeFile(path.join(childDir, "child.graph.yaml"), childGraph("child-v2"));
    await saveFlowVersion(childDir);
    await setCurrentFlowVersion(childDir, 2);
    await fs.writeFile(path.join(childDir, "child.graph.yaml"), childGraph("child-draft"));

    // A second parent version, saved after the child moved, pins child v2.
    await fs.writeFile(path.join(flowDir, "notes.graph.yaml"), entryGraph("two"));
    const v2 = await saveFlowVersion(flowDir);
    expect(v2.warnings.join(" ")).toContain("Pinned ../../child to v2");

    const db = await backend(path.join(root, "checkpoints.db"));
    const first = await runFile(v1.graphPath, db, "v1-run");
    expect(first.status).toBe("completed");
    expect(first.state["marker"]).toBe("child-v1");
    expect(first.state["runs"]).toMatchObject({ value: { count: 1 } });

    const second = await runFile(v2.graphPath, db, "v2-run");
    expect(second.status).toBe("completed");
    expect(second.state["marker"]).toBe("child-v2");
    expect(second.state["runs"]).toMatchObject({ value: { count: 2 } });

    // The draft follows the child's current version.
    const draft = await runFile(path.join(flowDir, "notes.graph.yaml"), db, "draft-run");
    expect(draft.status).toBe("completed");
    expect(draft.state["marker"]).toBe("child-v2");

    // One counter for the flow, whichever version ran: switching versions keeps memory.
    const counter = await db.memory.get(tupleForScope({ ...identity, graph: "notes", user: "" }, "graph"), "runs");
    expect(counter?.value).toEqual({ count: 3 });

    // A broken child draft does not reach either saved version.
    await fs.writeFile(path.join(childDir, "child.graph.yaml"), "not: a graph\n");
    expect((await runFile(v1.graphPath, db, "v1-again")).state["marker"]).toBe("child-v1");
  }, 30_000);
});

/** An agent that asks to remember one org-wide note per run, through the builtin remember tool. */
const proposingAgent = createScriptedProvider("proposer", async (req, ctx) => {
  const note = String(req.prompt);
  const result = await ctx.invokeTool("remember", { scope: "org", key: `style/${note}`, value: `Prefer ${note}` });
  return { output: JSON.stringify(result), stopReason: "done" };
});

const proposingGraph = {
  apiVersion: "flowgraph/v1",
  kind: "Graph",
  metadata: { name: "styleguide" },
  state: { channels: { note: { type: "string" } } },
  nodes: [
    {
      id: "learn",
      type: "agent",
      provider: "proposer",
      with: { prompt: "{{ state.note }}", memory: { agentWrites: { scopes: ["org"], keyPrefix: "style/" } } },
    },
  ],
  edges: [
    { from: "START", to: "learn" },
    { from: "learn", to: "END" },
  ],
  runtime: { memory: {} },
} as unknown as GraphSpec;

describe("org memory review across two handles on one SQLite file", () => {
  it("lets exactly one of a racing approve and reject win, and the value is live only when approve won", async () => {
    const file = path.join(await tmp(), "checkpoints.db");
    // The run and the Memory screen each hold their own connection, as two processes would.
    const runner = await backend(file);
    const screen = await backend(file);
    const graph = await compileGraph(proposingGraph, {
      checkpointer: runner.checkpointer,
      providers: [proposingAgent],
      memory: { backend: runner.memory, identity, review: runner.review },
    });
    const notes = Array.from({ length: 12 }, (_, i) => `note-${i}`);
    for (const note of notes) {
      const r = await graph.run({ threadId: `propose-${note}`, input: { note }, onInterrupt: "fail" });
      expect(r.status).toBe("completed");
    }
    const pending = await screen.review.proposals.list({ org: "acme", status: "pending" });
    expect(pending.map((p) => p.key).sort()).toEqual(notes.map((n) => `style/${n}`).sort());
    const org = tupleForScope({ ...identity, graph: "styleguide", user: "" }, "org");
    // Nothing reached org memory before review.
    for (const note of notes) expect(await runner.memory.get(org, `style/${note}`)).toBeNull();

    for (const [i, p] of pending.entries()) {
      // Alternate which side starts first so both orders are exercised.
      const approve = () => approveMemoryProposal(runner.memory, runner.review.proposals, p.id, "lead@acme.test");
      const reject = () => rejectMemoryProposal(screen.review.proposals, p.id, "other@acme.test");
      const [a, r] = i % 2 === 0
        ? await Promise.allSettled([approve(), reject()])
        : await Promise.allSettled([reject(), approve()]).then(([x, y]) => [y, x] as const);
      expect([a.status, r.status].filter((s) => s === "fulfilled")).toHaveLength(1);
      const loser = a.status === "rejected" ? a : r;
      expect((loser as PromiseRejectedResult).reason).toMatchObject({ code: "MEMORY_PROPOSAL_NOT_FOUND" });

      const stored = await screen.review.proposals.get(p.id);
      const live = await screen.memory.get(org, p.key);
      if (a.status === "fulfilled") {
        expect(stored?.status).toBe("approved");
        expect(live?.value).toBe(p.kind === "put" ? p.value : undefined);
      } else {
        expect(stored?.status).toBe("rejected");
        expect(live).toBeNull();
      }
    }
    expect(await screen.review.proposals.list({ org: "acme", status: "pending" })).toEqual([]);
  }, 30_000);
});

registerFunction("integrationSummarize", async (input) => {
  const items = (input as { items: Array<{ value: string }> }).items;
  return `${items.length} lessons: ${items.map((i) => i.value).sort().join("; ")}`;
});

const consolidateGraph = {
  apiVersion: "flowgraph/v1",
  kind: "Graph",
  metadata: { name: "lessons" },
  state: { channels: { items: { type: "array" }, summary: { type: "string" }, result: { type: "object" } } },
  nodes: [
    { id: "read", type: "memory", with: { op: "search", scopes: ["graph"], prefix: "lesson/", limit: 200, output: { to: "items" } } },
    { id: "summarize", type: "function", input: { items: "{{ state.items }}" }, with: { fn: "integrationSummarize", output: { to: "summary" } } },
    {
      id: "merge",
      type: "memory",
      with: { op: "consolidate", scope: "graph", prefix: "lesson/", key: "lesson/summary", value: "{{ state.summary }}", from: "{{ state.items }}", output: { to: "result" } },
    },
  ],
  edges: [
    { from: "START", to: "read" },
    { from: "read", to: "summarize" },
    { from: "summarize", to: "merge" },
    { from: "merge", to: "END" },
  ],
  runtime: { memory: {} },
} as unknown as GraphSpec;

describe("Undo Merge on SQLite after a consolidation run", () => {
  const binding = { ...identity, graph: "lessons", user: "" };

  async function mergedOn(file: string) {
    const runner = await backend(file);
    const seed = createScopedMemory(runner.memory, binding, defaultMemoryPolicy(), {});
    for (const v of ["a", "b", "c"]) await seed.put("graph", `lesson/${v}`, v);
    const graph = await compileGraph(consolidateGraph, {
      checkpointer: runner.checkpointer,
      memory: { backend: runner.memory, identity, review: runner.review },
    });
    const r = await graph.run({ threadId: "merge", onInterrupt: "fail" });
    expect(r.status).toBe("completed");
    expect(r.state["result"]).toMatchObject({ key: "lesson/summary", consolidated: ["lesson/a", "lesson/b", "lesson/c"] });
    // The Memory screen opens the file separately.
    const screen = await backend(file);
    return createScopedMemory(screen.memory, binding, defaultMemoryPolicy(), {});
  }

  it("restores the merged items and removes the summary nobody touched", async () => {
    const memory = await mergedOn(path.join(await tmp(), "checkpoints.db"));
    const visible = async () =>
      (await memory.search({ prefix: "lesson/", scopes: ["graph"] })).filter((i) => !isConsolidated(i)).map((i) => i.key).sort();
    expect(await visible()).toEqual(["lesson/summary"]);
    const undo = await undoConsolidation(memory, "graph", "lesson/summary");
    expect(undo.restored.sort()).toEqual(["lesson/a", "lesson/b", "lesson/c"]);
    expect(undo.summaryRemoved).toBe(true);
    expect(await memory.get("lesson/summary", { scopes: ["graph"] })).toBeNull();
    expect(await visible()).toEqual(["lesson/a", "lesson/b", "lesson/c"]);
  });

  it("keeps a summary someone edited after the merge, and still restores the items", async () => {
    const memory = await mergedOn(path.join(await tmp(), "checkpoints.db"));
    const merged = await memory.get("lesson/summary", { scopes: ["graph"] });
    expect(merged?.value).toBe("3 lessons: a; b; c");
    // A person edits the summary on the Memory screen, keeping its attrs.
    await memory.put("graph", "lesson/summary", "3 lessons, plus a note from review", {
      attrs: merged!.attrs,
      ifVersion: merged!.version,
    });
    const undo = await undoConsolidation(memory, "graph", "lesson/summary");
    expect(undo.restored).toHaveLength(3);
    expect(undo.summaryRemoved).toBe(false);
    expect((await memory.get("lesson/summary", { scopes: ["graph"] }))?.value).toBe("3 lessons, plus a note from review");
  });
});
