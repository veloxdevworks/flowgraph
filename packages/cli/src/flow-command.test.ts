import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { lineDiff } from "./flow-command.js";

const bin = resolve(import.meta.dirname, "../dist/bin.js");

const graph = (name: string, body: string) => `apiVersion: flowgraph/v1
kind: Graph
metadata: { name: ${name} }
nodes:
${body}
edges:
  - { from: START, to: a }
  - { from: a, to: END }
`;
const script = (x: number) => `  - { id: a, type: script, with: { code: 'export default () => ({ x: ${x} })' } }`;

let dir = "";
const cli = (...args: string[]) =>
  spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8", timeout: 25000 });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "fg-cli-flow-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("lineDiff", () => {
  it("marks changed lines and keeps shared ones", () => {
    expect(lineDiff("a\nb\nc\n", "a\nB\nc\n")).toEqual(["  a", "- b", "+ B", "  c"]);
  });
});

describe("flowgraph flow", () => {
  it("inits, drafts, saves, promotes and diffs a flow", async () => {
    await mkdir(join(dir, "notes"));
    await writeFile(join(dir, "notes", "notes.graph.yaml"), graph("notes", script(1)));
    const init = cli("flow", "init", "notes/notes.graph.yaml");
    expect(init.status, init.stderr).toBe(0);
    expect(cli("flow", "draft", "notes", "terse").status).toBe(0);
    await writeFile(join(dir, "notes", "terse.graph.yaml"), graph("notes", script(2)));
    const save = cli("flow", "save", "notes", "--draft", "terse", "--note", "x is 2");
    expect(save.stdout).toContain("Saved v2");
    expect(save.stdout).toContain("Current is still v1");

    const diff = cli("flow", "diff", "notes@1", "notes@2");
    expect(diff.stdout).toContain("- " + script(1));
    expect(diff.stdout).toContain("+ " + script(2));

    expect(cli("flow", "promote", "notes", "2").status).toBe(0);
    const list = JSON.parse(cli("flow", "list", "notes", "--json").stdout);
    expect(list.current).toBe(2);
    expect(list.drafts.map((d: { name: string }) => d.name)).toEqual(["main", "terse"]);

    const missing = cli("flow", "promote", "notes", "9");
    expect(missing.status).toBe(2);
    expect(missing.stderr + missing.stdout).toContain("FLOW_VERSION_MISSING");
  }, 60000);

  it("keeps .env out of saved versions and scrubs older ones", async () => {
    await mkdir(join(dir, "secret"));
    await writeFile(join(dir, "secret", "secret.graph.yaml"), graph("secret", script(1)));
    await writeFile(join(dir, "secret", ".env"), "API_KEY=sk-live\n");
    const init = cli("flow", "init", "secret/secret.graph.yaml");
    expect(init.status, init.stderr).toBe(0);
    expect(init.stdout + init.stderr).toContain("Left out of v1");
    await expect(readFile(join(dir, "secret", "versions", "v1", ".env"), "utf8")).rejects.toThrow();

    // A version saved before the exclusion existed.
    await writeFile(join(dir, "secret", "versions", "v1", ".env"), "API_KEY=sk-live\n");
    const dry = cli("flow", "scrub", "secret", "--dry-run");
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("v1/.env");
    expect(await readFile(join(dir, "secret", "versions", "v1", ".env"), "utf8")).toContain("sk-live");
    const scrub = cli("flow", "scrub", "secret");
    expect(scrub.status, scrub.stderr).toBe(0);
    await expect(readFile(join(dir, "secret", "versions", "v1", ".env"), "utf8")).rejects.toThrow();
    expect(await readFile(join(dir, "secret", ".env"), "utf8")).toContain("sk-live");
  }, 60000);

  it("runs a parent version against the child version it pinned", async () => {
    await mkdir(join(dir, "child"));
    await mkdir(join(dir, "parent"));
    await writeFile(join(dir, "child", "child.graph.yaml"), graph("child", script(1)));
    expect(cli("flow", "init", "child/child.graph.yaml").status).toBe(0);
    await writeFile(
      join(dir, "parent", "parent.graph.yaml"),
      graph("parent", "  - id: a\n    type: subgraph\n    uses: ../child"),
    );
    const init = cli("flow", "init", "parent/parent.graph.yaml");
    expect(init.stdout + init.stderr).toContain("Pinned ../child to v1");
    expect(await readFile(join(dir, "parent", "versions", "v1", "parent.graph.yaml"), "utf8")).toContain(
      "uses: ../../../child@1",
    );

    // A newer child version does not change what parent v1 runs.
    await writeFile(join(dir, "child", "child.graph.yaml"), "not: a graph\n");
    const run = cli("run", "parent@1");
    expect(run.status, run.stderr + run.stdout).toBe(0);
    // The floating draft reference follows the child's current version.
    const draft = cli("validate", "parent@draft/main");
    expect(draft.status, draft.stderr + draft.stdout).toBe(0);
  }, 60000);
});
