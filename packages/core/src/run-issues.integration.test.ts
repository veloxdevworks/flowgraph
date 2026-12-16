import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { registerFunction } from "./nodes/function.js";
import { readRunIssues } from "./runtime/run-issues.js";
import type { NodeRunContext } from "./context.js";

function mkWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "fg-issue-int-"));
}

describe("ctx.issue integration", () => {
  it("records an issue on disk, in RunResult, and in the reserved channel", async () => {
    registerFunction("raiseIssue", async (_args, ctx: NodeRunContext) => {
      ctx.issue({
        code: "AGENT_REPORTED",
        severity: "warning",
        message: "could not verify",
        impact: "correctness is unverified",
        remediation: "install go and re-run",
      });
      return { ok: true };
    });

    const workspace = mkWorkspace();
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "issue-int" },
      state: { channels: { out: { type: "object" } } },
      nodes: [
        { id: "raise", type: "function", with: { fn: "raiseIssue", output: { to: "out" } } },
      ],
      edges: [
        { from: "START", to: "raise" },
        { from: "raise", to: "END" },
      ],
      runtime: { checkpoint: { enabled: false, backend: "memory" } },
    } as unknown as GraphSpec;

    const compiled = await compileGraph(spec, { cwd: workspace });
    const result = await compiled.run({ threadId: "issue-thread", input: {} });
    expect(result.status).toBe("completed");
    expect(result.issues).toHaveLength(1);
    expect(result.issues?.[0]).toMatchObject({
      code: "AGENT_REPORTED",
      message: "could not verify",
      nodeId: "raise",
      nodeType: "function",
    });

    const onDisk = readRunIssues(workspace, "issue-thread");
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0]?.impact).toBe("correctness is unverified");
  });

  it("dedupes the same issue raised twice in one node", async () => {
    registerFunction("raiseTwice", async (_args, ctx: NodeRunContext) => {
      ctx.issue({ code: "X", severity: "warning", message: "dup" });
      ctx.issue({ code: "X", severity: "warning", message: "dup" });
      return {};
    });

    const workspace = mkWorkspace();
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "issue-dup" },
      nodes: [{ id: "n", type: "function", with: { fn: "raiseTwice" } }],
      edges: [
        { from: "START", to: "n" },
        { from: "n", to: "END" },
      ],
      runtime: { checkpoint: { enabled: false, backend: "memory" } },
    } as unknown as GraphSpec;

    const compiled = await compileGraph(spec, { cwd: workspace });
    const result = await compiled.run({ threadId: "dup-thread", input: {} });
    expect(result.issues).toHaveLength(1);
  });
});

describe("one issue, three sinks", () => {
  it("sends a node-workspace issue and a subgraph issue to the event, __issues and issues.jsonl", async () => {
    registerFunction("denySandbox", async (_args, ctx: NodeRunContext) => {
      ctx.issue({ code: "SANDBOX_DENIED", severity: "warning", message: "sandbox refused Bash: rm -rf" });
      return {};
    });
    registerFunction("failCheck", async (_args, ctx: NodeRunContext) => {
      ctx.issue({ code: "CHECK_FAILED", severity: "warning", message: 'check "lint" failed: 2 findings' });
      return {};
    });
    const workspace = mkWorkspace();
    fs.mkdirSync(path.join(workspace, "elsewhere"));
    fs.writeFileSync(
      path.join(workspace, "child.graph.yaml"),
      [
        "apiVersion: flowgraph/v1", "kind: Graph", "metadata: { name: child }",
        "nodes:", "  - { id: lint, type: function, with: { fn: failCheck } }",
        "edges:", "  - { from: START, to: lint }", "  - { from: lint, to: END }",
        "runtime: { checkpoint: { enabled: false } }", "",
      ].join("\n"),
    );
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "three-sinks" },
      nodes: [
        { id: "agent", type: "function", workspace: "elsewhere", with: { fn: "denySandbox" } },
        { id: "sub", type: "subgraph", uses: "./child.graph.yaml" },
      ],
      edges: [
        { from: "START", to: "agent" },
        { from: "agent", to: "sub" },
        { from: "sub", to: "END" },
      ],
      runtime: { checkpoint: { enabled: true, backend: "memory" } },
    } as unknown as GraphSpec;

    const checkpointer = new MemorySaver();
    const compiled = await compileGraph(spec, { cwd: workspace, checkpointer });
    const events: string[] = [];
    compiled.events.subscribe((ev) => { if (ev.type === "run.issue") events.push((ev.data as { code: string }).code); });
    const endData: unknown[] = [];
    compiled.events.subscribe((ev) => { if (ev.type === "run.end") endData.push(ev.data); });
    const result = await compiled.run({ threadId: "three", input: {} });
    expect(result.status).toBe("completed");

    const codes = (issues: Array<{ code: string }> = []) => issues.map((i) => i.code).sort();
    expect(codes(events.map((code) => ({ code })))).toEqual(["CHECK_FAILED", "SANDBOX_DENIED"]);
    const tuple = await checkpointer.getTuple({ configurable: { thread_id: "three" } });
    expect(codes((tuple?.checkpoint.channel_values as { __issues?: Array<{ code: string }> }).__issues)).toEqual(["CHECK_FAILED", "SANDBOX_DENIED"]);
    expect(codes(readRunIssues(workspace, "three"))).toEqual(["CHECK_FAILED", "SANDBOX_DENIED"]);
    expect(fs.existsSync(path.join(workspace, "elsewhere", ".flowgraph"))).toBe(false);
    expect((endData[0] as { issues: unknown }).issues).toEqual({
      total: 2,
      bySeverity: { warning: 2 },
      byCode: { CHECK_FAILED: 1, SANDBOX_DENIED: 1 },
    });
  });
});
