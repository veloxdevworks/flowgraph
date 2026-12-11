import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import type { GraphSpec } from "@flowgraph/spec";
import {
  canonicalJson,
  fingerprintGraphSource,
  hashGraphSpec,
  readGraphSourceRecord,
  writeGraphSourceRecord,
} from "./graph-source.js";

let dir = "";

const child = (text: string): GraphSpec => ({
  apiVersion: "flowgraph/v1",
  kind: "Graph",
  metadata: { name: "child" },
  nodes: [{ id: "say", type: "script", with: { code: `export default () => ({ said: ${JSON.stringify(text)} });` } }],
  edges: [
    { from: "START", to: "say" },
    { from: "say", to: "END" },
  ],
});

const parent: GraphSpec = {
  apiVersion: "flowgraph/v1",
  kind: "Graph",
  metadata: { name: "parent" },
  nodes: [
    { id: "call", type: "subgraph", uses: "./child.graph.yaml" },
    { id: "run", type: "script", with: { file: "./step.js" } },
    { id: "ask", type: "skill", uses: "./skills/nope" },
  ],
  edges: [
    { from: "START", to: "call" },
    { from: "call", to: "run" },
    { from: "run", to: "ask" },
    { from: "ask", to: "END" },
  ],
};

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-source-"));
  await fs.writeFile(path.join(dir, "child.graph.yaml"), yaml.stringify(child("one")));
  await fs.writeFile(path.join(dir, "step.js"), "export default () => ({ step: 1 });\n");
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe("canonicalJson", () => {
  it("sorts keys at every level and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[1,{"y":2,"z":1}]},"b":1}',
    );
    expect(hashGraphSpec({ a: 1, b: 2 })).toBe(hashGraphSpec({ b: 2, a: 1 }));
  });
});

describe("fingerprintGraphSource", () => {
  it("changes when a referenced subgraph or script file changes, not otherwise", async () => {
    const first = await fingerprintGraphSource(parent, { graphDir: dir });
    const again = await fingerprintGraphSource(parent, { graphDir: dir });
    expect(again.hash).toBe(first.hash);
    expect(first.hash).toMatch(/^sha256:[0-9a-f]{64}$/);

    await fs.writeFile(path.join(dir, "child.graph.yaml"), yaml.stringify(child("two")));
    const childEdited = await fingerprintGraphSource(parent, { graphDir: dir });
    expect(childEdited.hash).not.toBe(first.hash);

    await fs.writeFile(path.join(dir, "step.js"), "export default () => ({ step: 2 });\n");
    const scriptEdited = await fingerprintGraphSource(parent, { graphDir: dir });
    expect(scriptEdited.hash).not.toBe(childEdited.hash);
  });

  it("inlines local files and reports what it could not capture", async () => {
    const fp = await fingerprintGraphSource(parent, { graphDir: dir });
    const call = fp.bundled.nodes.find((n) => n.id === "call")!;
    expect(call.uses).toBeUndefined();
    expect((call.spec as GraphSpec).nodes[0]?.id).toBe("say");
    expect(fp.notCaptured.join("\n")).toContain("skill");
    // The input spec is left alone.
    expect(parent.nodes[0]?.uses).toBe("./child.graph.yaml");
  });
});

describe("graph source records", () => {
  it("round-trips and tolerates a missing record", async () => {
    expect(await readGraphSourceRecord(dir, "t/1")).toBeUndefined();
    await writeGraphSourceRecord(dir, "t/1", { hash: "sha256:abc", graphPath: "/x.graph.yaml", recordedAt: "now" });
    expect(await readGraphSourceRecord(dir, "t/1")).toEqual({
      hash: "sha256:abc",
      graphPath: "/x.graph.yaml",
      recordedAt: "now",
    });
    await expect(fs.stat(path.join(dir, "runs", "t_1", "graph-source.json"))).resolves.toBeTruthy();
  });
});

describe("resuming on the bundled graph a thread started with", () => {
  const gated = (uses: Record<string, unknown>): GraphSpec => ({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "gated" },
    nodes: [
      { id: "gate", type: "hitl", with: { mode: "approve", message: "Go?" } },
      { id: "call", type: "subgraph", ...uses },
    ],
    edges: [
      { from: "START", to: "gate" },
      { from: "gate", to: "call" },
      { from: "call", to: "END" },
    ],
  } as unknown as GraphSpec);

  async function pausedOnFile() {
    const { MemorySaver } = await import("@langchain/langgraph");
    const { compileGraph } = await import("../compiler.js");
    const checkpointer = new MemorySaver();
    const spec = gated({ uses: "./child.graph.yaml" });
    const started = await compileGraph(spec, { cwd: dir, checkpointer });
    expect((await started.run({ threadId: "t", onInterrupt: "fail" })).status).toBe("interrupted");
    return { checkpointer, spec, compileGraph };
  }

  it("resumes when the subgraph file is inlined, as a host does after the files changed or moved", async () => {
    const { checkpointer, spec, compileGraph } = await pausedOnFile();
    const { bundled } = await fingerprintGraphSource(spec, { graphDir: dir });
    await fs.rm(path.join(dir, "child.graph.yaml"));
    const resumed = await compileGraph(bundled, { cwd: dir, checkpointer });
    const result = await resumed.resume({ threadId: "t", resume: true, onInterrupt: "fail" });
    expect(result.status).toBe("completed");
  });

  it("still refuses an inlined child whose workspace declaration changed", async () => {
    const { checkpointer, spec, compileGraph } = await pausedOnFile();
    const { bundled } = await fingerprintGraphSource(spec, { graphDir: dir });
    const call = bundled.nodes.find((n) => n.id === "call") as unknown as { spec: GraphSpec };
    call.spec = { ...call.spec, runtime: { ...call.spec.runtime, workspace: "./elsewhere" } };
    const resumed = await compileGraph(bundled, { cwd: dir, checkpointer });
    await expect(resumed.resume({ threadId: "t", resume: true, onInterrupt: "fail" })).rejects.toThrow("THREAD_WORKSPACE_MISMATCH");
  });

  it("still refuses a subgraph file swapped for another file", async () => {
    const { checkpointer, compileGraph } = await pausedOnFile();
    await fs.writeFile(path.join(dir, "other.graph.yaml"), yaml.stringify(child("two")));
    const resumed = await compileGraph(gated({ uses: "./other.graph.yaml" }), { cwd: dir, checkpointer });
    await expect(resumed.resume({ threadId: "t", resume: true, onInterrupt: "fail" })).rejects.toThrow("THREAD_WORKSPACE_MISMATCH");
  });
});
