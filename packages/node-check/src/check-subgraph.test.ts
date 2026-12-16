import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { compileGraph, defineNode, WORKTREES_CHANNEL } from "@flowgraph/core";
import type { GraphSpec } from "@flowgraph/spec";
import { checkNode, type CheckResult } from "./index.js";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});
const mkdir = (name: string) => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `${name}-`));
  roots.push(d);
  return d;
};

/** Stands in for the `worktree` node, which owns `__worktrees`: records `with.path` as created. */
const fakeWorktree = defineNode<{ path: string }>({
  type: "worktree",
  configSchema: z.object({ path: z.string() }) as never,
  capabilities: {},
  build: (_b, _n, config) => ({
    contract: {},
    capabilities: {},
    run: async () => ({ update: { [WORKTREES_CHANNEL]: [{ path: config.path, branch: "b", repo: "r" }] } }),
  }),
});

const checkSpec = (cwd: string) => ({
  id: "lint",
  type: "check",
  with: {
    tool: "t",
    run: { command: process.execPath, args: ["-e", 'process.stdout.write(JSON.stringify({ruleId:"r",severity:"warning",path:"a.txt",line:1,message:"m"})+"\\n")'], cwd },
    report: { from: "stdout", format: "json-lines" },
    gate: { failOn: "any" },
    output: { to: "res" },
  },
});

function graph(name: string, nodes: unknown[], extra: Record<string, unknown> = {}): GraphSpec {
  const ids = (nodes as Array<{ id: string }>).map((n) => n.id);
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name },
    state: { channels: { res: { type: "object" } } },
    nodes,
    edges: [
      { from: "START", to: ids[0] },
      ...ids.slice(1).map((id, i) => ({ from: ids[i], to: id })),
      { from: ids[ids.length - 1], to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
    ...extra,
  } as unknown as GraphSpec;
}

async function runGraph(spec: GraphSpec, workspace: string, events: string[] = []) {
  const compiled = await compileGraph(spec, {
    workspace,
    extraFactories: [fakeWorktree, checkNode],
    sinks: [(e) => { events.push(JSON.stringify(e)); }],
  });
  return compiled.run();
}

describe("check inside a subgraph", () => {
  it("cannot use the parent's worktree as cwd by default", async () => {
    const ws = mkdir("ws");
    const wt = mkdir("wt");
    const child = graph("child", [checkSpec(wt)]);
    const events: string[] = [];
    const res = await runGraph(graph("p", [{ id: "mk", type: "worktree", with: { path: wt } }, { id: "sg", type: "subgraph", spec: child }]), ws, events);
    expect(res.status).toBe("error");
    expect(events.join("\n")).toMatch(/must be inside the run workspace/);
  });

  it("can with inheritWorktrees, and its report lands under the run's artifact root even in a child workspace", async () => {
    const ws = mkdir("ws");
    const wt = mkdir("wt");
    fs.mkdirSync(path.join(ws, "sub"));
    const child = graph("child", [checkSpec(wt)], { runtime: { checkpoint: { enabled: false }, workspace: "sub" } });
    const res = await runGraph(
      graph("p", [{ id: "mk", type: "worktree", with: { path: wt } }, { id: "sg", type: "subgraph", spec: child, with: { inheritWorktrees: true } }]),
      ws,
    );
    expect(res.status).toBe("completed");
    const out = res.state["res"] as CheckResult;
    expect(out.status).toBe("failed");
    const art = out.report!;
    // Relative to the parent's workspace, and the file is there, not under the child workspace or the worktree.
    expect(art.path.startsWith(".flowgraph/artifacts/")).toBe(true);
    expect(fs.existsSync(path.join(ws, art.path))).toBe(true);
    expect(fs.existsSync(path.join(ws, "sub", ".flowgraph", "artifacts"))).toBe(false);
    expect(fs.existsSync(path.join(wt, ".flowgraph", "artifacts"))).toBe(false);
  });

  it("writes its report under the run's root when the subgraph node is rooted at the worktree", async () => {
    const ws = mkdir("ws");
    const wt = mkdir("wt");
    const child = graph("child", [checkSpec(".")]);
    const res = await runGraph(
      graph("p", [{ id: "mk", type: "worktree", with: { path: wt } }, { id: "sg", type: "subgraph", spec: child, workspace: wt }]),
      ws,
    );
    expect(res.status).toBe("completed");
    const art = (res.state["res"] as CheckResult).report!;
    expect(fs.existsSync(path.join(ws, art.path))).toBe(true);
    expect(fs.existsSync(path.join(wt, ".flowgraph", "artifacts"))).toBe(false);
  });
});
