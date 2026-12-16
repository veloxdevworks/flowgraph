import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { compileGraph, defineNode } from "@flowgraph/core";
import type { GraphSpec } from "@flowgraph/spec";
import "./index.js";

/** Real git: worktrees made inside a subgraph are removed when that subgraph invocation ends. */
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.com" },
  }).trim();
}

function repo(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "fg-sgwt-"));
  roots.push(dir);
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "1\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "c1");
  return dir;
}

const boom = defineNode<{ abort?: boolean }>({
  type: "boom",
  configSchema: z.object({ abort: z.boolean().optional() }) as never,
  capabilities: {},
  build: () => ({ contract: {}, capabilities: {}, async run() { throw Object.assign(new Error("boom"), { retryable: false }); } }),
});

type Node = Record<string, unknown>;
const wt = (id: string, branch: string): Node => ({ id, type: "worktree", with: { branch, path: `.worktrees/${branch}` } });

function graph(name: string, nodes: Node[], runtime: Record<string, unknown> = {}): GraphSpec {
  const ids = nodes.map((n) => n["id"] as string);
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name },
    nodes,
    edges: [{ from: "START", to: ids[0] }, ...ids.slice(1).map((id, i) => ({ from: ids[i], to: id })), { from: ids[ids.length - 1], to: "END" }],
    runtime: { checkpoint: { enabled: false }, ...runtime },
  } as unknown as GraphSpec;
}

const exists = (dir: string, branch: string) => fs.existsSync(path.join(dir, ".worktrees", branch));

async function run(dir: string, spec: GraphSpec, signal?: AbortSignal) {
  return (await compileGraph(spec, { workspace: dir, extraFactories: [boom] })).run(signal ? { signal } : {});
}

describe("subgraph worktree cleanup (real git)", () => {
  it("removes the child's own worktree on success, keeps the parent's, with the parent's cleanupOnEnd carried down", async () => {
    const dir = repo();
    const child = graph("child", [wt("mkc", "child")]);
    const res = await run(dir, graph("parent", [wt("mkp", "parent"), { id: "sg", type: "subgraph", spec: child }], { worktrees: { cleanupOnEnd: true } }));
    expect(res.status).toBe("completed");
    expect(exists(dir, "child")).toBe(false);
    expect(exists(dir, "parent")).toBe(false); // the parent's own, by the top-level run end
    expect(git(dir, "worktree", "list")).not.toMatch(/child/);
  });

  it("never removes an inherited worktree, even when the child cleans up", async () => {
    const dir = repo();
    // Parent keeps its own (no cleanupOnEnd); the child asks for cleanup.
    const child = graph("child", [wt("mkc", "child")], { worktrees: { cleanupOnEnd: true } });
    const res = await run(dir, graph("parent", [wt("mkp", "parent"), { id: "sg", type: "subgraph", spec: child, with: { inheritWorktrees: true } }]));
    expect(res.status).toBe("completed");
    expect(exists(dir, "child")).toBe(false);
    expect(exists(dir, "parent")).toBe(true);
  });

  it("removes it when the child fails", async () => {
    const dir = repo();
    const child = graph("child", [wt("mkc", "child"), { id: "x", type: "boom" }]);
    const res = await run(dir, graph("parent", [wt("mkp", "parent"), { id: "sg", type: "subgraph", spec: child }], { worktrees: { cleanupOnEnd: true } }));
    expect(res.status).toBe("error");
    expect(exists(dir, "child")).toBe(false);
  });

  it("removes it when the run is cancelled mid-child", async () => {
    const dir = repo();
    const ac = new AbortController();
    const cancel = defineNode<unknown>({
      type: "cancel",
      configSchema: z.object({}).passthrough() as never,
      capabilities: {},
      build: () => ({ contract: {}, capabilities: {}, async run() { ac.abort(); throw new Error("aborted"); } }),
    });
    const child = graph("child", [wt("mkc", "child"), { id: "x", type: "cancel" }]);
    const compiled = await compileGraph(graph("parent", [{ id: "sg", type: "subgraph", spec: child }], { worktrees: { cleanupOnEnd: true } }), { workspace: dir, extraFactories: [cancel] });
    const res = await compiled.run({ signal: ac.signal });
    expect(["aborted", "error"]).toContain(res.status);
    // On abort the parent stops waiting at once; the child's own end-of-invocation cleanup lands right after.
    await vi.waitFor(() => expect(exists(dir, "child")).toBe(false), { timeout: 3000 });
  });

  it("keeps it when the child sets cleanupOnEnd: false, or when nothing asks for cleanup", async () => {
    const dir = repo();
    const keep = graph("child", [wt("mkc", "kept")], { worktrees: { cleanupOnEnd: false } });
    await run(dir, graph("parent", [{ id: "sg", type: "subgraph", spec: keep }], { worktrees: { cleanupOnEnd: true } }));
    expect(exists(dir, "kept")).toBe(true);

    const plain = graph("child", [wt("mkc", "plain")]);
    await run(dir, graph("parent", [{ id: "sg", type: "subgraph", spec: plain }]));
    expect(exists(dir, "plain")).toBe(true);
  });
});
