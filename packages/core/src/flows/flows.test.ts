import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  createFlow,
  createFlowDraft,
  flowOfGraphFile,
  readFlowManifest,
  resolveFlowRef,
  resolveGraphRef,
  saveFlowVersion,
  setCurrentFlowVersion,
  splitFlowRef,
} from "./index.js";

const graph = (say: string, extra = "") => `apiVersion: flowgraph/v1
kind: Graph
metadata: { name: notes }
nodes:
  - id: say
    type: script
    with: { file: ./scripts/say.js }
${extra}edges:
  - { from: START, to: say }
  - { from: say, to: END }
# ${say}
`;

let root = "";
let flowDir = "";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "fg-flows-"));
  flowDir = path.join(root, "notes");
  await fs.mkdir(path.join(flowDir, "scripts"), { recursive: true });
  await fs.writeFile(path.join(flowDir, "notes.graph.yaml"), graph("one"));
  await fs.writeFile(path.join(flowDir, "scripts", "say.js"), "export default () => 'one';\n");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("splitFlowRef", () => {
  it("splits only an @ after the last path separator", () => {
    expect(splitFlowRef("flows/notes@3")).toEqual({ base: "flows/notes", selector: "3" });
    expect(splitFlowRef("flows/notes@draft/main")).toEqual({ base: "flows/notes", selector: "draft/main" });
    expect(splitFlowRef("@scope/pkg/graph.yaml")).toEqual({ base: "@scope/pkg/graph.yaml" });
    expect(splitFlowRef("a@b/notes")).toEqual({ base: "a@b/notes" });
  });
});

describe("versioned flows", () => {
  it("converts a graph into a flow without moving it", async () => {
    const { manifest } = await createFlow(path.join(flowDir, "notes.graph.yaml"));
    expect(manifest.name).toBe("notes");
    expect(manifest.drafts).toEqual([expect.objectContaining({ name: "main", file: "notes.graph.yaml" })]);
    await expect(createFlow(path.join(flowDir, "notes.graph.yaml"))).rejects.toMatchObject({ code: "FLOW_EXISTS" });
    // With no version yet, the flow resolves to its first draft.
    expect(await resolveGraphRef(flowDir)).toBe(path.join(flowDir, "notes.graph.yaml"));
  });

  it("saves numbered versions that copy local files and stay frozen", async () => {
    await createFlow(path.join(flowDir, "notes.graph.yaml"));
    const v1 = await saveFlowVersion(flowDir, { note: "First pass" });
    expect(v1.version).toMatchObject({ id: 1, note: "First pass", draft: "main", file: "notes.graph.yaml" });
    expect(v1.version.hash).toMatch(/^sha256:/);
    expect(v1.manifest.current).toBe(1);
    expect(v1.warnings).toEqual([]);
    const v1Script = path.join(flowDir, "versions", "v1", "scripts", "say.js");
    expect(await fs.readFile(v1Script, "utf8")).toContain("'one'");

    // Edit the draft and save again: v1 keeps its copy.
    await fs.writeFile(path.join(flowDir, "notes.graph.yaml"), graph("two"));
    await fs.writeFile(path.join(flowDir, "scripts", "say.js"), "export default () => 'two';\n");
    const v2 = await saveFlowVersion(flowDir, { note: "Second" });
    expect(v2.version).toMatchObject({ id: 2, from: 1 });
    expect(v2.version.hash).not.toBe(v1.version.hash);
    expect(await fs.readFile(v1Script, "utf8")).toContain("'one'");
    expect(v2.manifest.current).toBe(1);

    const m = await readFlowManifest(flowDir);
    expect(m.drafts[0]?.from).toBe(2);
    // No nested versions folder inside a version copy.
    await expect(fs.stat(path.join(flowDir, "versions", "v2", "versions"))).rejects.toThrow();
  });

  it("resolves @N, @current and @draft/<name>, and maps files back to their flow", async () => {
    await createFlow(path.join(flowDir, "notes.graph.yaml"));
    await saveFlowVersion(flowDir);
    await saveFlowVersion(flowDir);
    const v2 = path.join(flowDir, "versions", "v2", "notes.graph.yaml");
    expect(await resolveGraphRef(`${flowDir}@2`)).toBe(v2);
    expect(await resolveGraphRef(`${flowDir}@current`)).toBe(path.join(flowDir, "versions", "v1", "notes.graph.yaml"));
    expect(await resolveGraphRef(path.join(flowDir, "flow.yaml"))).toBe(
      path.join(flowDir, "versions", "v1", "notes.graph.yaml"),
    );
    await setCurrentFlowVersion(flowDir, 2);
    expect(await resolveGraphRef(flowDir)).toBe(v2);
    expect(await resolveGraphRef(`${flowDir}@draft/main`)).toBe(path.join(flowDir, "notes.graph.yaml"));
    await expect(resolveFlowRef(`${flowDir}@9`)).rejects.toMatchObject({ code: "FLOW_VERSION_MISSING" });
    await expect(resolveFlowRef(`${flowDir}@draft/nope`)).rejects.toMatchObject({ code: "FLOW_DRAFT_MISSING" });
    await expect(resolveFlowRef(`${flowDir}@latest`)).rejects.toMatchObject({ code: "FLOW_REF_INVALID" });
    // A plain graph file is not a flow reference.
    expect(await resolveFlowRef(path.join(flowDir, "notes.graph.yaml"))).toBeUndefined();

    expect((await flowOfGraphFile(v2))?.target).toEqual({ kind: "version", id: 2 });
    expect((await flowOfGraphFile(path.join(flowDir, "notes.graph.yaml")))?.target).toEqual({
      kind: "draft",
      name: "main",
    });
    expect(await flowOfGraphFile(path.join(flowDir, "scripts", "say.js"))).toBeUndefined();
  });

  it("keeps several drafts side by side and leaves other drafts out of a version", async () => {
    await createFlow(path.join(flowDir, "notes.graph.yaml"));
    await saveFlowVersion(flowDir);
    const { graphPath, draft } = await createFlowDraft(flowDir, { name: "terse", from: { kind: "version", id: 1 } });
    expect(draft).toMatchObject({ name: "terse", file: "terse.graph.yaml", from: 1 });
    expect(await fs.readFile(graphPath, "utf8")).toContain("# one");
    await expect(createFlowDraft(flowDir, { name: "terse" })).rejects.toMatchObject({ code: "FLOW_DRAFT_EXISTS" });

    const v2 = await saveFlowVersion(flowDir, { draft: "terse" });
    expect(v2.version).toMatchObject({ id: 2, draft: "terse", file: "terse.graph.yaml" });
    const files = await fs.readdir(path.join(flowDir, "versions", "v2"));
    expect(files).toContain("terse.graph.yaml");
    expect(files).not.toContain("notes.graph.yaml");
    expect(await resolveGraphRef(`${flowDir}@2`)).toBe(path.join(flowDir, "versions", "v2", "terse.graph.yaml"));
  });

  it("re-points references that leave the flow folder and restores them in a new draft", async () => {
    await fs.mkdir(path.join(root, "shared"));
    await fs.writeFile(path.join(root, "shared", "child.graph.yaml"), CHILD);
    await fs.writeFile(
      path.join(flowDir, "notes.graph.yaml"),
      graph("one", "  - id: call\n    type: subgraph\n    uses: ../shared/child.graph.yaml\n"),
    );
    await createFlow(path.join(flowDir, "notes.graph.yaml"));
    const saved = await saveFlowVersion(flowDir);
    expect(saved.warnings).toEqual([]);
    expect(saved.version.refs).toEqual([
      { original: "../shared/child.graph.yaml", saved: "../../../shared/child.graph.yaml" },
    ]);
    const copy = await fs.readFile(saved.graphPath, "utf8");
    expect(copy).toContain("uses: ../../../shared/child.graph.yaml");
    expect(copy).toContain("# one");
    const meta = await fs.readFile(path.join(flowDir, "versions", "v1", "version.yaml"), "utf8");
    expect(meta).toContain("../../../shared/child.graph.yaml");

    const { graphPath } = await createFlowDraft(flowDir, { name: "again", from: { kind: "version", id: 1 } });
    expect(await fs.readFile(graphPath, "utf8")).toContain("uses: ../shared/child.graph.yaml");
  });

  it("pins a child flow to its current version and refuses a child draft", async () => {
    const childDir = path.join(root, "child");
    await fs.mkdir(childDir);
    await fs.writeFile(path.join(childDir, "child.graph.yaml"), CHILD);
    await createFlow(path.join(childDir, "child.graph.yaml"));
    await saveFlowVersion(childDir);
    await saveFlowVersion(childDir);
    await setCurrentFlowVersion(childDir, 2);

    await fs.writeFile(
      path.join(flowDir, "notes.graph.yaml"),
      graph("one", "  - id: float\n    type: subgraph\n    uses: ../child\n  - id: fixed\n    type: subgraph\n    uses: ../child@1\n"),
    );
    await createFlow(path.join(flowDir, "notes.graph.yaml"));
    const saved = await saveFlowVersion(flowDir);
    const copy = await fs.readFile(saved.graphPath, "utf8");
    expect(copy).toContain("uses: ../../../child@2");
    expect(copy).toContain("uses: ../../../child@1");
    expect(saved.warnings.join(" ")).toContain("Pinned ../child to v2");

    await fs.writeFile(
      path.join(flowDir, "notes.graph.yaml"),
      graph("two", "  - id: float\n    type: subgraph\n    uses: ../child@draft/main\n"),
    );
    await expect(saveFlowVersion(flowDir)).rejects.toMatchObject({ code: "FLOW_GRAPH_INVALID" });
    const manifest = await readFlowManifest(flowDir);
    expect(manifest.versions.map((v) => v.id)).toEqual([1]);
    expect((await fs.readdir(path.join(flowDir, "versions"))).sort()).toEqual(["v1"]);
  });

  it("pins child flows referenced from local subgraph files, not only the entry", async () => {
    const childDir = path.join(root, "child");
    await fs.mkdir(childDir);
    await fs.writeFile(path.join(childDir, "child.graph.yaml"), CHILD);
    await createFlow(path.join(childDir, "child.graph.yaml"));
    await saveFlowVersion(childDir);
    await saveFlowVersion(childDir);
    await setCurrentFlowVersion(childDir, 2);

    await fs.mkdir(path.join(flowDir, "stages"));
    await fs.writeFile(
      path.join(flowDir, "stages", "plan.graph.yaml"),
      "apiVersion: flowgraph/v1\nkind: Graph\nmetadata: { name: plan }\nnodes:\n  - id: research\n    type: subgraph\n    uses: ../../child\nedges:\n  - { from: START, to: research }\n  - { from: research, to: END }\n",
    );
    await fs.writeFile(
      path.join(flowDir, "notes.graph.yaml"),
      graph("one", "  - id: plan\n    type: subgraph\n    uses: ./stages/plan.graph.yaml\n"),
    );
    await createFlow(path.join(flowDir, "notes.graph.yaml"));
    const saved = await saveFlowVersion(flowDir);
    const entry = await fs.readFile(saved.graphPath, "utf8");
    expect(entry).toContain("uses: ./stages/plan.graph.yaml");
    const nested = await fs.readFile(path.join(flowDir, "versions", "v1", "stages", "plan.graph.yaml"), "utf8");
    expect(nested).toContain("uses: ../../../../child@2");
    expect(saved.warnings.join(" ")).toContain("Pinned ../../child to v2");
    // The draft's own copy is untouched.
    expect(await fs.readFile(path.join(flowDir, "stages", "plan.graph.yaml"), "utf8")).toContain("uses: ../../child\n");
    // The pinned reference resolves from the saved copy, and stays on v2 when the child moves on.
    await setCurrentFlowVersion(childDir, 1);
    expect(await resolveGraphRef("../../../../child@2", { cwd: path.join(flowDir, "versions", "v1", "stages") })).toBe(
      path.join(childDir, "versions", "v2", "child.graph.yaml"),
    );
  });
});

const CHILD =
  "apiVersion: flowgraph/v1\nkind: Graph\nmetadata: { name: child }\nnodes:\n  - { id: a, type: script, with: { code: 'export default () => 1' } }\nedges:\n  - { from: START, to: a }\n  - { from: a, to: END }\n";

describe("graphs named flow.yaml", () => {
  it("are not mistaken for a flow manifest", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-flowyaml-"));
    await fs.writeFile(path.join(dir, "flow.yaml"), CHILD);
    expect(await resolveFlowRef(path.join(dir, "flow.yaml"))).toBeUndefined();
    expect(await resolveFlowRef(dir)).toBeUndefined();
    await fs.writeFile(path.join(dir, "other.graph.yaml"), CHILD);
    await expect(createFlow(path.join(dir, "other.graph.yaml"))).rejects.toThrow(/rename that graph/);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
