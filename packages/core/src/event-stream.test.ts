import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import { compileGraph } from "./compiler.js";
import type { FlowgraphEvent } from "./events.js";
import type { GraphSpec } from "@flowgraph/spec";

let dir = "";

const graph = (name: string, nodes: unknown[]): GraphSpec => ({
  apiVersion: "flowgraph/v1",
  kind: "Graph",
  metadata: { name },
  state: { channels: {} },
  nodes,
  edges: [
    { from: "START", to: (nodes[0] as { id: string }).id },
    { from: (nodes[0] as { id: string }).id, to: "END" },
  ],
  runtime: { checkpoint: { enabled: false } },
} as unknown as GraphSpec);

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-event-stream-"));
  await fs.writeFile(path.join(dir, "leaf.graph.yaml"), yaml.stringify(graph("leaf", [{ id: "say", type: "shell", with: { command: "echo", args: ["hi"] } }])));
  await fs.writeFile(path.join(dir, "mid.graph.yaml"), yaml.stringify(graph("mid", [{ id: "inner", type: "subgraph", uses: "./leaf.graph.yaml" }])));
});

afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

describe("event stream across subgraphs", () => {
  it("numbers subgraph events without gaps and says which subgraph they came from", async () => {
    const compiled = await compileGraph(graph("top", [{ id: "outer", type: "subgraph", uses: "./mid.graph.yaml" }]), { cwd: dir, checkpointer: "none" });
    const events: FlowgraphEvent[] = [];
    compiled.events.subscribe((ev) => { events.push(ev); });
    const result = await compiled.run({ threadId: "stream-1" });
    expect(result.status).toBe("completed");

    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i));

    const leafStart = events.find((e) => e.type === "node.start" && e.scope.nodeId === "say");
    expect(leafStart?.scope).toMatchObject({ parentNodeId: "outer", subgraph: "outer/inner" });
    const midStart = events.find((e) => e.type === "node.start" && e.scope.nodeId === "inner");
    expect(midStart?.scope).toMatchObject({ parentNodeId: "outer", subgraph: "outer" });
    const outerStart = events.find((e) => e.type === "node.start" && e.scope.nodeId === "outer");
    expect(outerStart?.scope.subgraph).toBeUndefined();
  });

  it("puts the node on the log events of its shell command", async () => {
    const compiled = await compileGraph(graph("solo", [{ id: "say", type: "shell", with: { command: "echo", args: ["hi"] } }]), { cwd: dir, checkpointer: "none" });
    const logs: FlowgraphEvent[] = [];
    compiled.events.subscribe((ev) => { if (ev.type === "log") logs.push(ev); });
    await compiled.run({ threadId: "stream-2" });
    const exec = logs.find((e) => (e.data as { msg?: string }).msg === "shell exec");
    expect(exec?.scope).toMatchObject({ nodeId: "say", nodeType: "shell" });
  });
});
