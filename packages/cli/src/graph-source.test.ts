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

  it("records the hash of every segment and emits a graph.changed event under --json", async () => {
    await writeFile(join(dir, "s.graph.yaml"), graph("First?"));
    cli("run", "s.graph.yaml", "--thread", "t3");
    const recordFile = join(dir, ".flowgraph", "runs", "t3", "graph-source.json");
    const first = JSON.parse(await readFile(recordFile, "utf8"));
    expect(first.segments).toHaveLength(1);

    await writeFile(join(dir, "s.graph.yaml"), graph("Second?"));
    const resumed = cli("resume", "s.graph.yaml", "--thread", "t3", "--resume", "false", "--json", "--actor", "carol");
    expect(resumed.stderr).toContain("GRAPH_CHANGED_SINCE_START");
    const events = resumed.stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string; runId: string; invocationId?: string; seq: number; data: Record<string, unknown> });
    const changed = events.find((e) => e.type === "custom.graph.changed");
    expect(changed?.data).toMatchObject({ threadId: "t3", startedHash: first.hash, originalHash: first.hash });
    // Inside the invocation: the run's id, the call's invocation id, and after run.start.
    const start = events.find((e) => e.type === "run.start")!;
    expect(changed?.runId).toBe(start.runId);
    expect(changed?.invocationId).toBe(start.invocationId);
    expect(start.invocationId).toBeTruthy();
    expect(changed!.seq).toBeGreaterThan(start.seq);
    expect(events.find((e) => e.type === "run.issue")?.data).toMatchObject({ code: "GRAPH_CHANGED_SINCE_START", severity: "warning" });
    const logged = (await readFile(join(dir, ".flowgraph", "runs", "t3", "issues.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(logged).toMatchObject([{ code: "GRAPH_CHANGED_SINCE_START", severity: "warning" }]);
    expect(events.find((e) => e.type === "interrupt.resumed" && e.data["actor"] === "carol")).toBeTruthy();

    const after = JSON.parse(await readFile(recordFile, "utf8"));
    expect(after.segments).toHaveLength(2);
    expect(after.segments[1]).toMatchObject({ command: "resume", hash: after.hash, changedFrom: first.hash });
  }, 60000);
});

describe("flow references", () => {
  it("runs a versioned flow by folder, @version and @draft", async () => {
    const flow = join(dir, "say");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(flow, { recursive: true });
    const g = (word: string) => `apiVersion: flowgraph/v1
kind: Graph
metadata: { name: say }
state:
  channels:
    said: { type: string }
nodes:
  - id: say
    type: script
    with:
      code: |
        export default async function () { return ${JSON.stringify(word)}; }
      output: { to: said }
edges:
  - { from: START, to: say }
  - { from: say, to: END }
`;
    await writeFile(join(flow, "say.graph.yaml"), g("first"));
    const { createFlow, saveFlowVersion } = await import("@flowgraph/core");
    await createFlow(join(flow, "say.graph.yaml"));
    await saveFlowVersion(flow, { note: "v1" });
    await writeFile(join(flow, "say.graph.yaml"), g("second"));

    const v1 = cli("run", "say", "--json");
    expect(v1.status, v1.stderr).toBe(0);
    expect(v1.stdout).toContain('"first"');
    const draft = cli("run", "say@draft/main", "--json");
    expect(draft.status, draft.stderr).toBe(0);
    expect(draft.stdout).toContain('"second"');
    const missing = cli("validate", "say@7");
    expect(missing.status).toBe(2);
    expect(missing.stderr + missing.stdout).toContain("FLOW_VERSION_MISSING");
  }, 60000);
});
