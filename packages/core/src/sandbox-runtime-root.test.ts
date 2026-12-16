/**
 * A sandbox profile's relative roots resolve against the node's workspace, and a node's
 * `workspace` is a template rendered per run. So `workspace: "{{ state.worktree.path }}"` plus a
 * profile of `read: ["."], write: ["."]` confines the node to a path only known at run time.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import type { ProviderAdapter } from "./providers/types.js";

let root: string;
let ws: string;
let wt: string;
let otherWt: string;

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fg-sbx-rt-")));
  ws = path.join(root, "ws");
  wt = path.join(root, "worktrees", "a");
  otherWt = path.join(root, "worktrees", "b");
  for (const d of [ws, wt, otherWt]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(ws, "secret.env"), "TOKEN=x");
  await fs.writeFile(path.join(wt, "a.txt"), "a");
  await fs.writeFile(path.join(otherWt, "b.txt"), "b");
});
afterAll(() => fs.rm(root, { recursive: true, force: true }));

const profile = { read: ["."], write: ["."], commands: ["cat *", "touch *"] };

function graph(nodes: unknown[]): GraphSpec {
  const ids = (nodes as Array<{ id: string }>).map((n) => n.id);
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "sbx-rt" },
    state: { channels: { wt: { type: "string" } } },
    runtime: { checkpoint: { enabled: false }, workspace: ws },
    nodes,
    edges: [{ from: "START", to: ids[0] }, ...ids.slice(1).map((id, i) => ({ from: ids[i], to: id })), { from: ids.at(-1), to: "END" }],
  } as unknown as GraphSpec;
}

describe("sandbox rooted at a run-time workspace", () => {
  function probe(calls: Array<[string, Record<string, unknown>]>, seen: string[]): ProviderAdapter {
    return {
      name: "probe",
      capabilities: { toolCalling: true, structuredOutput: false, streaming: false, builtinTools: ["Bash", "Read", "Write"], sandboxProfiles: true },
      async run(_req, ctx) {
        seen.push(`workspace: ${ctx.node.workspace}`);
        for (const [tool, args] of calls) {
          try {
            await ctx.checkToolCall(tool, args);
            seen.push(`allowed: ${tool} ${JSON.stringify(args)}`);
          } catch (err) {
            seen.push(`denied: ${tool} ${JSON.stringify(args)}`);
          }
        }
        return { output: { ok: true }, stopReason: "done" };
      },
    };
  }

  const agent = {
    id: "coder",
    type: "agent",
    provider: "probe",
    workspace: "{{ state.wt }}",
    sandbox: profile,
    with: { prompt: "go", tools: [{ builtin: ["Bash", "Read", "Write"] }] },
  };

  it("confines an agent's native tools to the worktree named by state", async () => {
    const seen: string[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [
      ["Read", { file_path: path.join(wt, "a.txt") }],
      ["Read", { file_path: "a.txt" }],
      ["Write", { file_path: "new.txt" }],
      ["Bash", { command: "cat a.txt" }],
      ["Read", { file_path: path.join(ws, "secret.env") }], // the graph workspace: outside
      ["Read", { file_path: path.join(otherWt, "b.txt") }], // a sibling worktree: outside
      ["Read", { file_path: "../b/b.txt" }],
      ["Write", { file_path: path.join(ws, "pwned.txt") }],
      ["Bash", { command: `cat ${path.join(ws, "secret.env")}` }],
    ];
    const compiled = await compileGraph(graph([agent]), { cwd: ws, providers: [probe(calls, seen)] });
    const r = await compiled.run({ input: { wt } });
    expect(r.status).toBe("completed");
    expect(seen.map((s) => s.split(" ")[0])).toEqual(["workspace:", ...["allowed:", "allowed:", "allowed:", "allowed:", "denied:", "denied:", "denied:", "denied:", "denied:"]]);
    expect(seen[0]).toBe(`workspace: ${wt}`);
  });

  it("follows the state value: another run, another root", async () => {
    const seen: string[] = [];
    const calls: Array<[string, Record<string, unknown>]> = [
      ["Read", { file_path: "b.txt" }],
      ["Read", { file_path: path.join(wt, "a.txt") }],
    ];
    const compiled = await compileGraph(graph([agent]), { cwd: ws, providers: [probe(calls, seen)] });
    await compiled.run({ input: { wt: otherWt } });
    expect(seen.map((s) => s.split(" ")[0])).toEqual(["workspace:", "allowed:", "denied:"]);
  });

  it("holds a shell node to the same root", async () => {
    const ok = await compileGraph(
      graph([{ id: "sh", type: "shell", workspace: "{{ state.wt }}", sandbox: profile, with: { command: "cat", args: ["a.txt"], output: { to: "x" } } }]),
      { cwd: ws },
    );
    expect((await ok.run({ input: { wt } })).status).toBe("completed");
    const events: string[] = [];
    const bad = await compileGraph(
      graph([{ id: "sh", type: "shell", workspace: "{{ state.wt }}", sandbox: profile, with: { command: "cat", args: [path.join(ws, "secret.env")] } }]),
      { cwd: ws, sinks: [(e) => { events.push(JSON.stringify(e)); }] },
    );
    expect((await bad.run({ input: { wt } })).status).toBe("error");
    expect(events.join("\n")).toMatch(/is outside the readable roots of node .{1,4}sh.{1,4} sandbox/);
  });
});
