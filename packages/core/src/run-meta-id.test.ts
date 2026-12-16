import { describe, expect, it } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";

const shell = (id: string, to: string) => ({
  id,
  type: "shell",
  with: { command: "echo", args: ["{{ run.id }}|{{ run.runId }}|{{ run.threadId }}"], output: { to } },
});

function graph(nodes: unknown[], channels: string[]): GraphSpec {
  const ids = (nodes as Array<{ id: string }>).map((n) => n.id);
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "run-id" },
    state: { channels: Object.fromEntries(channels.map((c) => [c, { type: "object" }])) },
    runtime: { checkpoint: { enabled: false } },
    nodes,
    edges: [{ from: "START", to: ids[0] }, ...ids.slice(1).map((id, i) => ({ from: ids[i], to: id })), { from: ids.at(-1), to: "END" }],
  } as unknown as GraphSpec;
}

const seen = (v: unknown) => String((v as { stdout?: string }).stdout).trim().split("|");

describe("{{ run.id }}", () => {
  it("renders the run id, the same as run.runId, and a thread id alongside", async () => {
    const compiled = await compileGraph(graph([shell("a", "got")], ["got"]));
    const res = await compiled.run({ threadId: "t-1" });
    const [id, runId, threadId] = seen(res.state["got"]);
    expect(res.status).toBe("completed");
    expect(id).toBeTruthy();
    expect(id).toBe(res.runId);
    expect(runId).toBe(id);
    expect(threadId).toBe("t-1");
  });

  it("renders inside a subgraph too", async () => {
    const child = graph([shell("in", "got")], ["got"]);
    const compiled = await compileGraph(
      graph([{ id: "sg", type: "subgraph", spec: child, with: { stateMap: { out: { got: "got" } } } }], ["got"]),
    );
    const res = await compiled.run();
    expect(seen(res.state["got"])[0]).toBe(res.runId);
  });
});
