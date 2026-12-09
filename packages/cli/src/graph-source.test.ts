import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bin = resolve(import.meta.dirname, "../dist/bin.js");

const graph = (message: string) => `apiVersion: flowgraph/v1
kind: Graph
metadata: { name: pinned }
nodes:
  - id: gate
    type: hitl
    with: { mode: approve, message: "${message}" }
edges:
  - { from: START, to: gate }
  - { from: gate, to: END }
runtime:
  checkpoint: { enabled: true, backend: sqlite, path: .flowgraph/checkpoints.db }
`;

let dir = "";
const cli = (...args: string[]) =>
  spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8", timeout: 25000 });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "fg-cli-source-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("flowgraph resume and graph changes", () => {
  it("records the graph a thread started on and flags a changed graph on resume", async () => {
    await writeFile(join(dir, "g.graph.yaml"), graph("Ship it?"));
    const run = cli("run", "g.graph.yaml", "--thread", "t1");
    expect(run.status, run.stderr).not.toBe(2);
    const record = JSON.parse(await readFile(join(dir, ".flowgraph", "runs", "t1", "graph-source.json"), "utf8"));
    expect(record.hash).toMatch(/^sha256:/);

    await writeFile(join(dir, "g.graph.yaml"), graph("Ship it now?"));
    const strict = cli("resume", "g.graph.yaml", "--thread", "t1", "--resume", "true", "--require-same-graph");
    expect(strict.status).toBe(2);
    expect(strict.stderr + strict.stdout).toContain("GRAPH_CHANGED_SINCE_START");

    const loose = cli("resume", "g.graph.yaml", "--thread", "t1", "--resume", "true");
    expect(loose.stderr + loose.stdout).toContain("GRAPH_CHANGED_SINCE_START");
    expect(loose.status).toBe(0);
    const updated = JSON.parse(await readFile(join(dir, ".flowgraph", "runs", "t1", "graph-source.json"), "utf8"));
    expect(updated.hash).not.toBe(record.hash);
  }, 60000);
});
