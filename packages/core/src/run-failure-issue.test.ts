import { describe, it, expect, beforeAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { registerFunction } from "./nodes/function.js";
import { readRunIssues } from "./runtime/run-issues.js";
import type { FlowgraphEvent } from "./events.js";

beforeAll(() => {
  registerFunction("failureEcho", (input) => input);
  registerFunction("failureBoom", () => { throw Object.assign(new Error("boom"), { code: "BOOM" }); });
});

const base = (parts: Record<string, unknown>): GraphSpec =>
  ({ apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "failure" }, runtime: { checkpoint: { enabled: true, backend: "memory" } }, ...parts }) as unknown as GraphSpec;
const line = (...ids: string[]) => [{ from: "START", to: ids[0] }, ...ids.slice(1).map((to, i) => ({ from: ids[i], to })), { from: ids.at(-1), to: "END" }];
const workspace = () => fs.mkdtempSync(path.join(os.tmpdir(), "fg-failure-"));

const subgraphCall = () => base({
  state: { channels: { n: { type: "number" } } },
  nodes: [{
    id: "demo", type: "subgraph", input: { demoRound: "{{ state.n }}" },
    spec: { apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "child" }, inputs: [{ key: "demoRound", type: "string", required: true }], state: { channels: { demoRound: { type: "string" } } }, nodes: [{ id: "c", type: "function", with: { fn: "failureEcho" } }], edges: line("c") },
  }],
  edges: line("demo"),
});

describe("a failed run's error is an issue", () => {
  it("reaches issues.jsonl, run.issue, run.error and the result, with the node", async () => {
    const cwd = workspace();
    const events: FlowgraphEvent[] = [];
    const compiled = await compileGraph(subgraphCall(), { cwd, sinks: [(e) => { events.push(e); }] });
    const r = await compiled.run({ threadId: "t1", input: { n: 3 } });
    expect(r.status).toBe("error");
    expect(r.error).toMatchObject({ code: "INPUT_INVALID" });
    const want = { code: "INPUT_INVALID", severity: "error", nodeId: "demo", nodeType: "subgraph" };
    expect(r.issues).toHaveLength(1);
    expect(r.issues?.[0]).toMatchObject(want);
    expect(r.issues?.[0]?.message).toContain("demoRound");
    expect(r.issues?.[0]?.message).toContain("expected a string");
    expect(readRunIssues(cwd, "t1")).toMatchObject([want]);
    const issueEvents = events.filter((e) => e.type === "run.issue");
    expect(issueEvents).toHaveLength(1);
    expect(issueEvents[0]!.data).toMatchObject(want);
    const err = events.find((e) => e.type === "run.error")!;
    expect(err.data).toMatchObject({ code: "INPUT_INVALID", issues: { total: 1, bySeverity: { error: 1 }, byCode: { INPUT_INVALID: 1 } } });
    expect(events.indexOf(issueEvents[0]!)).toBeLessThan(events.indexOf(err));
  });

  it("names the failing node for an ordinary node error", async () => {
    const cwd = workspace();
    const compiled = await compileGraph(base({ nodes: [{ id: "x", type: "function", with: { fn: "failureBoom" } }], edges: line("x") }), { cwd });
    const r = await compiled.run({ threadId: "t2" });
    expect(r.status).toBe("error");
    expect(r.issues).toMatchObject([{ code: "BOOM", severity: "error", nodeId: "x", message: "boom" }]);
  });

  it("does not repeat an error a node already raised an issue for", async () => {
    const cwd = workspace();
    const events: FlowgraphEvent[] = [];
    const spec = base({
      nodes: [{ id: "route", type: "router", with: { routes: [{ when: "{{ false }}", to: "a" }] } }, { id: "a", type: "function", with: { fn: "failureEcho" } }],
      edges: [{ from: "START", to: "route" }, { from: "a", to: "END" }],
    });
    const compiled = await compileGraph(spec, { cwd, sinks: [(e) => { events.push(e); }] });
    const r = await compiled.run({ threadId: "t3" });
    expect(r.status).toBe("error");
    expect(r.issues).toHaveLength(1);
    expect(r.issues?.[0]).toMatchObject({ code: "NO_MATCH", nodeId: "route" });
    expect(events.filter((e) => e.type === "run.issue")).toHaveLength(1);
    expect((events.find((e) => e.type === "run.error")!.data as { issues: { total: number } }).issues.total).toBe(1);
  });
});

describe("a resume on a changed graph", () => {
  const gate = () => base({
    state: { channels: { out: { type: "object" } } },
    nodes: [{ id: "g", type: "hitl", with: { mode: "approve", message: "ok?", output: { to: "out" } } }],
    edges: line("g"),
  });

  it("records the change inside the invocation, after run.start, as a warning issue", async () => {
    const cwd = workspace();
    const events: FlowgraphEvent[] = [];
    const compiled = await compileGraph(gate(), { cwd, sinks: [(e) => { events.push(e); }] });
    const first = await compiled.run({ threadId: "c1", onInterrupt: "fail" });
    expect(first.status).toBe("interrupted");
    events.length = 0;
    const notice = { recordedAt: "2026-01-01T00:00:00.000Z", startedHash: "sha256:a", currentHash: "sha256:b", originalHash: "sha256:0" };
    const r = await compiled.resume({ threadId: "c1", resume: { approved: true }, onInterrupt: "fail", graphChanged: notice });
    expect(r.status).toBe("completed");
    const changed = events.find((e) => e.type === "custom.graph.changed")!;
    const start = events.find((e) => e.type === "run.start")!;
    expect(changed.data).toMatchObject({ code: "GRAPH_CHANGED_SINCE_START", startedHash: "sha256:a", currentHash: "sha256:b", originalHash: "sha256:0" });
    expect(changed.runId).toBe(start.runId);
    expect(changed.runId).toBe(r.runId);
    expect(changed.invocationId).toBe(start.invocationId);
    expect(changed.invocationId).toBeDefined();
    expect(changed.seq).toBeGreaterThan(start.seq);
    expect(r.issues).toMatchObject([{ code: "GRAPH_CHANGED_SINCE_START", severity: "warning" }]);
    expect(readRunIssues(cwd, "c1").map((i) => i.code)).toEqual(["GRAPH_CHANGED_SINCE_START"]);
    expect(events.filter((e) => e.type === "run.issue").map((e) => (e.data as { code: string }).code)).toEqual(["GRAPH_CHANGED_SINCE_START"]);
    const end = events.find((e) => e.type === "run.end")!;
    expect((end.data as { issues: { byCode: Record<string, number> } }).issues.byCode).toEqual({ GRAPH_CHANGED_SINCE_START: 1 });
  });
});
