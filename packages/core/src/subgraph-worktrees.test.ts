import { afterAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { defineNode, registry } from "./registry.js";
import { usableWorktreePaths, ownWorktreePaths, inheritedWorktreePaths, WORKTREES_CHANNEL, INHERITED_WORKTREES_CHANNEL } from "./runtime/state-annotation.js";

const tmp: string[] = [];
afterAll(() => {
  for (const d of tmp) fs.rmSync(d, { recursive: true, force: true });
});
const mkdir = (name: string) => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), `${name}-`));
  tmp.push(d);
  return d;
};

/** Stands in for the `worktree` node (the type that owns `__worktrees`): records `with.path` as created. */
const fakeWorktree = defineNode<{ path: string }>({
  type: "worktree",
  configSchema: z.object({ path: z.string() }) as never,
  capabilities: {},
  build(_b, _n, config) {
    return {
      contract: {},
      capabilities: {},
      async run() {
        return { update: { [WORKTREES_CHANNEL]: [{ path: config.path, branch: "b", repo: "r" }] } };
      },
    };
  },
});

/** Writes what a worktree-aware node would see into the `seen` channel. */
const probe = defineNode<{ key?: string }>({
  type: "probe",
  configSchema: z.object({ key: z.string().optional() }) as never,
  capabilities: {},
  build(_b, _n, config) {
    return {
      contract: {},
      capabilities: {},
      async run(state, ctx) {
        const seen = {
          usable: usableWorktreePaths(state),
          own: ownWorktreePaths(state),
          inherited: inheritedWorktreePaths(state),
          workspace: ctx.workspace,
          artifactRoot: ctx.artifactRoot,
        };
        return { update: { [config.key ?? "seen"]: JSON.stringify(seen) } };
      },
    };
  },
});

type Seen = { usable: string[]; own: string[]; inherited: string[]; workspace: string; artifactRoot: string };
const seenOf = (state: Record<string, unknown>, key = "seen"): Seen => JSON.parse(String(state[key]));

function graph(name: string, nodes: unknown[], extra: Record<string, unknown> = {}): GraphSpec {
  const ids = (nodes as Array<{ id: string }>).map((n) => n.id);
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name },
    state: { channels: { seen: { type: "string" }, deep: { type: "string" } } },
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

async function run(spec: GraphSpec, workspace: string) {
  const compiled = await compileGraph(spec, { workspace, extraFactories: [fakeWorktree, probe] });
  const res = await compiled.run();
  expect(res.status).toBe("completed");
  return res.state;
}

describe("subgraph and the parent's worktrees", () => {
  it("does not hand them down by default: the reserved channel stays out of the child", async () => {
    const ws = mkdir("ws");
    const wt = mkdir("wt");
    const child = graph("child", [{ id: "look", type: "probe" }]);
    const state = await run(
      graph("parent", [
        { id: "mk", type: "worktree", with: { path: wt } },
        { id: "sg", type: "subgraph", spec: child },
      ]),
      ws,
    );
    expect(seenOf(state).usable).toEqual([]);
  });

  it("inheritWorktrees: the child can use the parent's worktrees, as inherited and not as its own", async () => {
    const ws = mkdir("ws");
    const wt = mkdir("wt");
    const child = graph("child", [{ id: "look", type: "probe" }]);
    const state = await run(
      graph("parent", [
        { id: "mk", type: "worktree", with: { path: wt } },
        { id: "sg", type: "subgraph", spec: child, with: { inheritWorktrees: true } },
      ]),
      ws,
    );
    const seen = seenOf(state);
    expect(seen.usable).toEqual([wt]);
    expect(seen.inherited).toEqual([wt]);
    expect(seen.own).toEqual([]);
  });

  it("keeps the child's own worktrees separate from the inherited ones, and does not leak them to the parent", async () => {
    const ws = mkdir("ws");
    const parentWt = mkdir("wt-parent");
    const childWt = mkdir("wt-child");
    const child = graph("child", [
      { id: "mk2", type: "worktree", with: { path: childWt } },
      { id: "look", type: "probe" },
    ]);
    const spec = graph("parent", [
      { id: "mk", type: "worktree", with: { path: parentWt } },
      { id: "sg", type: "subgraph", spec: child, with: { inheritWorktrees: true } },
    ]);
    const compiled = await compileGraph(spec, { workspace: ws, extraFactories: [fakeWorktree, probe] });
    const res = await compiled.run();
    const seen = seenOf(res.state);
    expect(seen.own).toEqual([childWt]);
    expect(seen.inherited).toEqual([parentWt]);
    expect(seen.usable).toEqual([childWt, parentWt]);
  });

  it("passes through two levels only where each subgraph opts in", async () => {
    const ws = mkdir("ws");
    const wt = mkdir("wt");
    const grand = graph("grand", [{ id: "look", type: "probe", with: { key: "deep" } }]);
    const mid = (inherit: boolean) =>
      graph("mid", [{ id: "inner", type: "subgraph", spec: grand, with: { inheritWorktrees: inherit, stateMap: { out: { deep: "deep" } } } }]);
    const top = (midInherit: boolean, innerInherit: boolean) =>
      graph("top", [
        { id: "mk", type: "worktree", with: { path: wt } },
        { id: "sg", type: "subgraph", spec: mid(innerInherit), with: { inheritWorktrees: midInherit } },
      ]);
    expect(seenOf(await run(top(true, true), ws), "deep").usable).toEqual([wt]);
    expect(seenOf(await run(top(true, false), ws), "deep").usable).toEqual([]);
    expect(seenOf(await run(top(false, true), ws), "deep").usable).toEqual([]);
  });

  it("a node cannot plant the inherited channel (reserved writes are dropped)", async () => {
    const ws = mkdir("ws");
    const forge = defineNode<unknown>({
      type: "forge",
      configSchema: z.object({}).passthrough() as never,
      capabilities: {},
      build: () => ({ contract: {}, capabilities: {}, run: async () => ({ update: { [INHERITED_WORKTREES_CHANNEL]: [{ path: "/etc" }] } }) }),
    });
    const spec = graph("g", [{ id: "f", type: "forge" }, { id: "look", type: "probe" }]);
    const compiled = await compileGraph(spec, { workspace: ws, extraFactories: [forge, probe] });
    const res = await compiled.run();
    expect(seenOf(res.state).usable).toEqual([]);
  });
});

describe("run-end cleanup sees only the parent's own worktrees", () => {
  it("never the inherited ones, and today not the child's own either (cleanup removes what is in __worktrees)", async () => {
    const ws = mkdir("ws");
    const parentWt = mkdir("wt-parent");
    const childWt = mkdir("wt-child");
    let ended: Record<string, unknown> | undefined;
    registry.registerRunLifecycle("test-capture", { onRunEnd: async ({ state }) => { ended = state; } });
    const child = graph("child", [{ id: "mk2", type: "worktree", with: { path: childWt } }]);
    const spec = graph("parent", [
      { id: "mk", type: "worktree", with: { path: parentWt } },
      { id: "sg", type: "subgraph", spec: child, with: { inheritWorktrees: true } },
    ]);
    await (await compileGraph(spec, { workspace: ws, extraFactories: [fakeWorktree, probe] })).run();
    expect(ownWorktreePaths(ended ?? {})).toEqual([parentWt]);
    expect(inheritedWorktreePaths(ended ?? {})).toEqual([]);
  });
});

describe("artifactRoot inside a subgraph", () => {
  it("is the run's workspace even when the child runs in another workspace", async () => {
    const ws = mkdir("ws");
    fs.mkdirSync(path.join(ws, "sub"));
    const child = graph("child", [{ id: "look", type: "probe" }], { runtime: { checkpoint: { enabled: false }, workspace: "sub" } });
    const state = await run(graph("parent", [{ id: "sg", type: "subgraph", spec: child }]), ws);
    const seen = seenOf(state);
    expect(seen.workspace).toBe(path.join(ws, "sub"));
    expect(seen.artifactRoot).toBe(ws);
  });

  it("is the run's workspace when the subgraph node sets its own workspace", async () => {
    const ws = mkdir("ws");
    const other = mkdir("other");
    const child = graph("child", [{ id: "look", type: "probe" }]);
    const state = await run(graph("parent", [{ id: "sg", type: "subgraph", spec: child, workspace: other }]), ws);
    const seen = seenOf(state);
    expect(seen.workspace).toBe(other);
    expect(seen.artifactRoot).toBe(ws);
  });

  it("equals workspace for a plain top-level node", async () => {
    const ws = mkdir("ws");
    const seen = seenOf(await run(graph("g", [{ id: "look", type: "probe" }]), ws));
    expect(seen.artifactRoot).toBe(seen.workspace);
  });
});

