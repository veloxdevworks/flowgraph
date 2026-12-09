import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import {
  loadGraph,
  compileGraph,
  createScopedMemory,
  createScriptedProvider,
  defaultMemoryPolicy,
  tupleForScope,
  undoConsolidation,
  type AgentRequest,
} from "@flowgraph/core";
import { openSqliteBackend, type SqliteBackend } from "@flowgraph/checkpoint-sqlite";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const graphPath = path.join(__dirname, "consolidate-memory.graph.yaml");
const identity = { org: "acme", project: "github.com/acme/ops" };
const flow = { org: "acme", project: "github.com/acme/ops", graph: "triage", user: "" };

const calls: AgentRequest[] = [];
// Stand-in for the summarizing model: counts the notes it was shown.
const summarizer = createScriptedProvider("summarizer", (req) => {
  calls.push(req);
  const n = (req.prompt.match(/"key":"lesson\//g) ?? []).length;
  return { output: `Merged ${n} lessons.`, stopReason: "done" };
});

let dir = "";
let db: SqliteBackend;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-consolidate-"));
  db = await openSqliteBackend(path.join(dir, "flowgraph.db"));
});
afterAll(async () => {
  db.close();
  await fs.rm(dir, { recursive: true, force: true });
});

async function run(input: Record<string, unknown>) {
  const { spec } = await loadGraph(graphPath, { cwd: __dirname });
  if (!spec) throw new Error("failed to load graph");
  const graph = await compileGraph(spec, {
    cwd: __dirname,
    checkpointer: db.checkpointer,
    providers: [summarizer],
    memory: { backend: db.memory, identity, review: db.review },
  });
  return graph.run({ input, onInterrupt: "fail" });
}

describe("consolidate-memory example", () => {
  it("merges 200 lessons of another flow into one summary, and the merge can be undone", async () => {
    const triage = createScopedMemory(db.memory, flow, defaultMemoryPolicy(), {});
    for (let i = 0; i < 200; i++) await triage.put("graph", `lesson/${String(i).padStart(3, "0")}`, `lesson ${i}`);
    await triage.put("graph", "lesson/pinned", "never merged", { attrs: { pinned: true } });

    const r = await run({ flow: "triage", prefix: "lesson/", summaryKey: "summary/lessons" });
    expect(r.status).toBe("completed");
    // The model saw the 200 newest items; the pinned one among them is never merged.
    expect(calls.at(-1)!.prompt).toContain("200 items");
    expect(r.state["result"]).toMatchObject({ key: "summary/lessons", skipped: ["lesson/pinned"] });
    expect((r.state["result"] as { consolidated: string[] }).consolidated).toHaveLength(199);
    expect((await triage.get("summary/lessons", { scopes: ["graph"] }))?.value).toBe("Merged 200 lessons.");
    expect((await db.memory.get(tupleForScope(flow, "graph"), "lesson/pinned"))?.expiresAt).toBeNull();
    const original = await db.memory.get(tupleForScope(flow, "graph"), "lesson/042");
    expect(original?.attrs).toMatchObject({ consolidatedInto: "summary/lessons" });

    const undone = await undoConsolidation(triage, "graph", "summary/lessons");
    expect(undone.restored).toHaveLength(199);
    expect(undone.summaryRemoved).toBe(true);
    expect((await db.memory.get(tupleForScope(flow, "graph"), "lesson/042"))?.expiresAt).toBeNull();
  });

  it("skips the model when there is nothing to merge", async () => {
    const before = calls.length;
    const r = await run({ flow: "empty-flow", prefix: "lesson/", summaryKey: "summary/lessons" });
    expect(r.status).toBe("completed");
    expect(calls.length).toBe(before);
    expect(r.state["result"] ?? null).toBeNull();
  });
});
