/**
 * Versioned flows: a folder with `flow.yaml`, draft graph files and frozen
 * `versions/v<N>/` copies. See docs/18-flow-versions.md.
 *
 * Everything here is plain files, so the CLI, the server, Desktop and git all see
 * the same thing. A version folder is a copy of the flow folder at save time (minus
 * other drafts, `versions/` and tool folders), so relative references inside the
 * folder keep working from the copy.
 */

import { cp, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  FlowManifestSchema,
  type FlowDraft,
  type FlowManifest,
  type FlowVersionEntry,
  type GraphSpec,
} from "@flowgraph/spec";
import { loadGraph } from "../loader.js";
import { fingerprintGraphSource } from "../runtime/graph-source.js";

export const FLOW_MANIFEST_FILE = "flow.yaml";
export const FLOW_VERSIONS_DIR = "versions";
export const FLOW_VERSION_FILE = "version.yaml";

export type FlowErrorCode =
  | "FLOW_NOT_FOUND"
  | "FLOW_MANIFEST_INVALID"
  | "FLOW_VERSION_MISSING"
  | "FLOW_DRAFT_MISSING"
  | "FLOW_EMPTY"
  | "FLOW_EXISTS"
  | "FLOW_DRAFT_EXISTS"
  | "FLOW_REF_INVALID"
  | "FLOW_GRAPH_INVALID";

export class FlowError extends Error {
  readonly code: FlowErrorCode;
  constructor(code: FlowErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "FlowError";
    this.code = code;
  }
}

export type FlowTarget = { kind: "version"; id: number } | { kind: "draft"; name: string };

export interface ResolvedFlowRef {
  flowDir: string;
  manifest: FlowManifest;
  target: FlowTarget;
  /** Absolute path of the graph file the reference points at. */
  graphPath: string;
}

/** Version entries carry the draft file name they were saved from; the copy keeps it. */
export interface FlowVersionRecord extends FlowVersionEntry {
  /** Graph file inside `versions/v<id>/`, relative to that folder. */
  file: string;
}

/** Top-level entries of a flow folder that a version copy leaves out. */
const COPY_SKIP = new Set([FLOW_VERSIONS_DIR, ".flowgraph", ".git", "node_modules", FLOW_MANIFEST_FILE]);
/** Left out at any depth. */
const NESTED_SKIP = new Set([".flowgraph", ".git", "node_modules"]);

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export function versionDir(flowDir: string, id: number): string {
  return path.join(flowDir, FLOW_VERSIONS_DIR, `v${id}`);
}

/** Read and validate `flow.yaml`. */
export async function readFlowManifest(flowDir: string): Promise<FlowManifest> {
  const file = path.join(flowDir, FLOW_MANIFEST_FILE);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new FlowError("FLOW_NOT_FOUND", `no ${FLOW_MANIFEST_FILE} in ${flowDir}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new FlowError("FLOW_MANIFEST_INVALID", `${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = FlowManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new FlowError("FLOW_MANIFEST_INVALID", `${file}: ${issues}`);
  }
  return parsed.data;
}

export async function writeFlowManifest(flowDir: string, manifest: FlowManifest): Promise<void> {
  const checked = FlowManifestSchema.parse(manifest);
  const ordered = {
    apiVersion: checked.apiVersion,
    kind: checked.kind,
    name: checked.name,
    ...(checked.description ? { description: checked.description } : {}),
    ...(checked.current !== undefined ? { current: checked.current } : {}),
    drafts: checked.drafts,
    versions: checked.versions,
  };
  const file = path.join(flowDir, FLOW_MANIFEST_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, stringifyYaml(ordered, { lineWidth: 0 }));
  await rename(tmp, file);
}

/** The folder of a flow named by `p`: the folder itself or its `flow.yaml`. */
export async function findFlowDir(p: string): Promise<string | undefined> {
  if (path.basename(p) === FLOW_MANIFEST_FILE && (await isFile(p))) return path.dirname(p);
  if ((await isDir(p)) && (await isFile(path.join(p, FLOW_MANIFEST_FILE)))) return p;
  return undefined;
}

/**
 * Split `<path>@<selector>`. The `@` must come after the last path separator, so
 * a scoped package or a folder name with `@` earlier in the path is left alone.
 */
export function splitFlowRef(ref: string): { base: string; selector?: string } {
  const known = /^(.+)@(v?\d+|current|draft\/[a-z][a-z0-9-]*)$/.exec(ref);
  if (known) return { base: known[1]!, selector: known[2]! };
  const at = ref.lastIndexOf("@");
  const sep = Math.max(ref.lastIndexOf("/"), ref.lastIndexOf("\\"));
  if (at <= 0 || at < sep) return { base: ref };
  return { base: ref.slice(0, at), selector: ref.slice(at + 1) };
}

function parseSelector(selector: string): FlowTarget | "current" {
  const s = selector.trim();
  if (s === "" || s === "current") return "current";
  const num = /^v?(\d+)$/.exec(s);
  if (num) return { kind: "version", id: Number(num[1]) };
  const draft = /^draft\/([a-z][a-z0-9-]*)$/.exec(s);
  if (draft) return { kind: "draft", name: draft[1]! };
  throw new FlowError(
    "FLOW_REF_INVALID",
    `unknown version selector "@${selector}" (use @<number>, @current or @draft/<name>)`,
  );
}

export function versionRecord(manifest: FlowManifest, id: number): FlowVersionEntry | undefined {
  return manifest.versions.find((v) => v.id === id);
}

/** Graph file of a saved version (read from its version.yaml, falling back to graph.yaml). */
export async function versionGraphPath(flowDir: string, id: number): Promise<string> {
  const dir = versionDir(flowDir, id);
  try {
    const meta = parseYaml(await readFile(path.join(dir, FLOW_VERSION_FILE), "utf8")) as { file?: unknown };
    if (typeof meta?.file === "string" && meta.file && !meta.file.includes("..")) return path.join(dir, meta.file);
  } catch {
    // fall through
  }
  return path.join(dir, "graph.yaml");
}

export function draftPath(flowDir: string, draft: FlowDraft): string {
  return path.join(flowDir, draft.file);
}

/** Where a flow target lives. Throws when it does not exist. */
export async function targetGraphPath(flowDir: string, manifest: FlowManifest, target: FlowTarget): Promise<string> {
  if (target.kind === "version") {
    if (!versionRecord(manifest, target.id)) {
      throw new FlowError("FLOW_VERSION_MISSING", `flow "${manifest.name}" has no version ${target.id}`);
    }
    return versionGraphPath(flowDir, target.id);
  }
  const draft = manifest.drafts.find((d) => d.name === target.name);
  if (!draft) throw new FlowError("FLOW_DRAFT_MISSING", `flow "${manifest.name}" has no draft "${target.name}"`);
  return draftPath(flowDir, draft);
}

/** The default target: the current version, else the first draft. */
export function defaultFlowTarget(manifest: FlowManifest): FlowTarget {
  if (manifest.current !== undefined) return { kind: "version", id: manifest.current };
  const first = manifest.drafts[0];
  if (first) return { kind: "draft", name: first.name };
  throw new FlowError("FLOW_EMPTY", `flow "${manifest.name}" has no current version and no drafts`);
}

/**
 * Resolve a flow reference: a flow folder or its `flow.yaml`, optionally followed by
 * `@<number>`, `@current` or `@draft/<name>`. Returns undefined when `ref` does not
 * name a flow (an ordinary graph file), so callers can fall back to it.
 */
export async function resolveFlowRef(ref: string, opts: { cwd?: string } = {}): Promise<ResolvedFlowRef | undefined> {
  const cwd = opts.cwd ?? process.cwd();
  const { base, selector } = splitFlowRef(ref);
  const flowDir = await findFlowDir(path.resolve(cwd, base));
  if (!flowDir) {
    if (selector !== undefined && !(await isFile(path.resolve(cwd, ref)))) {
      throw new FlowError("FLOW_NOT_FOUND", `"${base}" is not a flow folder (no ${FLOW_MANIFEST_FILE})`);
    }
    return undefined;
  }
  const manifest = await readFlowManifest(flowDir);
  const parsed = selector === undefined ? "current" : parseSelector(selector);
  const target = parsed === "current" ? defaultFlowTarget(manifest) : parsed;
  return { flowDir, manifest, target, graphPath: await targetGraphPath(flowDir, manifest, target) };
}

/** A graph path for any reference: flow references resolve to their file, others pass through. */
export async function resolveGraphRef(ref: string, opts: { cwd?: string } = {}): Promise<string> {
  const resolved = await resolveFlowRef(ref, opts);
  return resolved ? resolved.graphPath : ref;
}

/** Which flow, and which draft or version, a graph file belongs to. */
export async function flowOfGraphFile(
  graphPath: string,
): Promise<{ flowDir: string; manifest: FlowManifest; target: FlowTarget } | undefined> {
  const abs = path.resolve(graphPath);
  // A version file: <flow>/versions/v<N>/<file>
  const parts = abs.split(path.sep);
  for (let i = parts.length - 2; i >= 1; i--) {
    if (parts[i - 1] === FLOW_VERSIONS_DIR && /^v\d+$/.test(parts[i]!)) {
      const flowDir = parts.slice(0, i - 1).join(path.sep) || path.sep;
      if (!(await isFile(path.join(flowDir, FLOW_MANIFEST_FILE)))) break;
      try {
        const manifest = await readFlowManifest(flowDir);
        const id = Number(parts[i]!.slice(1));
        if (versionRecord(manifest, id)) return { flowDir, manifest, target: { kind: "version", id } };
      } catch {
        return undefined;
      }
      break;
    }
  }
  // A draft: walk up to the nearest flow.yaml and match its draft files.
  let dir = path.dirname(abs);
  for (;;) {
    if (await isFile(path.join(dir, FLOW_MANIFEST_FILE))) {
      try {
        const manifest = await readFlowManifest(dir);
        const draft = manifest.drafts.find((d) => path.resolve(dir, d.file) === abs);
        return draft ? { flowDir: dir, manifest, target: { kind: "draft", name: draft.name } } : undefined;
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Human label for a target: `v3` or `draft main`. */
export function flowTargetLabel(target: FlowTarget): string {
  return target.kind === "version" ? `v${target.id}` : `draft ${target.name}`;
}

/**
 * Make a versioned flow from an existing graph file. The graph's folder becomes the
 * flow folder and the file becomes its first draft (`main` unless named), so nothing
 * moves. Refused when that folder already holds a flow.
 */
export async function createFlow(
  graphPath: string,
  opts: { name?: string; draft?: string; description?: string } = {},
): Promise<{ flowDir: string; manifest: FlowManifest }> {
  const abs = path.resolve(graphPath);
  const flowDir = path.dirname(abs);
  if (await isFile(path.join(flowDir, FLOW_MANIFEST_FILE))) {
    throw new FlowError(
      "FLOW_EXISTS",
      `${flowDir} already holds a flow; move this graph into its own folder to version it separately`,
    );
  }
  const loaded = await loadGraph(abs);
  if (!loaded.spec) {
    throw new FlowError("FLOW_GRAPH_INVALID", loaded.diagnostics.map((d) => d.message).join("; ") || abs);
  }
  const manifest: FlowManifest = FlowManifestSchema.parse({
    apiVersion: "flowgraph/v1",
    kind: "Flow",
    name: opts.name ?? loaded.spec.metadata.name,
    ...(opts.description ?? loaded.spec.metadata.description
      ? { description: opts.description ?? loaded.spec.metadata.description }
      : {}),
    drafts: [
      {
        name: opts.draft ?? "main",
        file: path.relative(flowDir, abs).split(path.sep).join("/"),
        createdAt: new Date().toISOString(),
      },
    ],
    versions: [],
  });
  await writeFlowManifest(flowDir, manifest);
  return { flowDir, manifest };
}

const REF_KEYS = ["subgraph", "agent", "skill", "nodes", "reducers", "providers"] as const;

/** Relative file references in a graph that point outside `root`. */
export function referencesOutside(spec: GraphSpec, graphDir: string, root: string): string[] {
  const out = new Set<string>();
  const check = (ref: unknown) => {
    if (typeof ref !== "string" || !ref.startsWith(".")) return;
    const abs = path.resolve(graphDir, ref);
    const rel = path.relative(root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) out.add(ref);
  };
  for (const imp of spec.imports ?? []) {
    for (const key of REF_KEYS) check((imp as Record<string, unknown>)[key]);
  }
  const visit = (node: Record<string, unknown>) => {
    check(node.uses);
    const w = node.with as Record<string, unknown> | undefined;
    if (w) {
      check(w.agent);
      check(w.file);
      if (w.node && typeof w.node === "object") visit(w.node as Record<string, unknown>);
    }
    const child = node.spec as GraphSpec | undefined;
    if (child && Array.isArray(child.nodes)) for (const r of referencesOutside(child, graphDir, root)) out.add(r);
  };
  for (const node of spec.nodes ?? []) visit(node as unknown as Record<string, unknown>);
  return [...out];
}

export interface SaveFlowVersionResult {
  version: FlowVersionRecord;
  manifest: FlowManifest;
  graphPath: string;
  /** Things the person should know: references that leave the flow folder. */
  warnings: string[];
}

/**
 * Freeze a draft as the next version: copy the flow folder (without other drafts,
 * `versions/` and tool folders) to `versions/v<N>/`, write `version.yaml`, and add the
 * version to `flow.yaml`. The draft is left as it is and now grows from v<N>.
 * The first saved version becomes current when none is.
 */
export async function saveFlowVersion(
  flowDir: string,
  opts: { draft?: string; note?: string; now?: Date } = {},
): Promise<SaveFlowVersionResult> {
  const manifest = await readFlowManifest(flowDir);
  const draft = opts.draft
    ? manifest.drafts.find((d) => d.name === opts.draft)
    : manifest.drafts[0];
  if (!draft) {
    throw new FlowError("FLOW_DRAFT_MISSING", `flow "${manifest.name}" has no draft "${opts.draft ?? "(none)"}"`);
  }
  const source = draftPath(flowDir, draft);
  const loaded = await loadGraph(source);
  if (!loaded.spec) {
    throw new FlowError(
      "FLOW_GRAPH_INVALID",
      `draft "${draft.name}" does not load: ${loaded.diagnostics.map((d) => d.message).join("; ")}`,
    );
  }
  const id = Math.max(0, ...manifest.versions.map((v) => v.id)) + 1;
  const dest = versionDir(flowDir, id);
  if (await isDir(dest)) {
    throw new FlowError("FLOW_EXISTS", `${dest} already exists; remove it or fix flow.yaml`);
  }
  const otherDrafts = new Set(
    manifest.drafts.filter((d) => d.name !== draft.name).map((d) => path.resolve(flowDir, d.file)),
  );
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  await mkdir(tmp, { recursive: true });
  for (const entry of await readdir(flowDir)) {
    if (COPY_SKIP.has(entry)) continue;
    const from = path.join(flowDir, entry);
    await cp(from, path.join(tmp, entry), {
      recursive: true,
      filter: (src) => {
        const abs = path.resolve(src);
        if (otherDrafts.has(abs)) return false;
        return abs === from || !NESTED_SKIP.has(path.basename(abs));
      },
    });
  }
  const graphDir = path.dirname(source);
  const fp = await fingerprintGraphSource(loaded.spec, { graphDir });
  const now = (opts.now ?? new Date()).toISOString();
  const record: FlowVersionRecord = {
    id,
    createdAt: now,
    ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
    ...(draft.from !== undefined ? { from: draft.from } : {}),
    draft: draft.name,
    hash: fp.hash,
    file: draft.file,
  };
  await writeFile(path.join(tmp, FLOW_VERSION_FILE), stringifyYaml(record, { lineWidth: 0 }));
  await rename(tmp, dest);

  const { file: _file, ...entry } = record;
  const next: FlowManifest = {
    ...manifest,
    current: manifest.current ?? id,
    drafts: manifest.drafts.map((d) => (d.name === draft.name ? { ...d, from: id } : d)),
    versions: [...manifest.versions, entry],
  };
  await writeFlowManifest(flowDir, next);

  const outside = referencesOutside(loaded.spec, graphDir, flowDir);
  const warnings = outside.length
    ? [
        `These references leave the flow folder, so v${id} does not include them and they resolve differently from the copy: ${outside.join(", ")}. Keep shared files inside the flow folder.`,
      ]
    : [];
  return { version: record, manifest: next, graphPath: path.join(dest, draft.file), warnings };
}

/**
 * Start a new draft from a version (or another draft). The graph file is copied to
 * `<name>.graph.yaml` beside the flow manifest; shared files in the flow folder are
 * shared by all drafts.
 */
export async function createFlowDraft(
  flowDir: string,
  opts: { name: string; from?: FlowTarget; note?: string; file?: string },
): Promise<{ draft: FlowDraft; manifest: FlowManifest; graphPath: string }> {
  const manifest = await readFlowManifest(flowDir);
  if (manifest.drafts.some((d) => d.name === opts.name)) {
    throw new FlowError("FLOW_DRAFT_EXISTS", `flow "${manifest.name}" already has a draft "${opts.name}"`);
  }
  const from = opts.from ?? defaultFlowTarget(manifest);
  const sourcePath = await targetGraphPath(flowDir, manifest, from);
  const file = opts.file ?? `${opts.name}.graph.yaml`;
  const dest = path.join(flowDir, file);
  if (await isFile(dest)) {
    throw new FlowError("FLOW_DRAFT_EXISTS", `${dest} already exists`);
  }
  const fromVersion =
    from.kind === "version" ? from.id : manifest.drafts.find((d) => d.name === from.name)?.from;
  const draft: FlowDraft = {
    name: opts.name,
    file,
    ...(fromVersion !== undefined ? { from: fromVersion } : {}),
    ...(opts.note?.trim() ? { note: opts.note.trim() } : {}),
    createdAt: new Date().toISOString(),
  };
  const next = { ...manifest, drafts: [...manifest.drafts, draft] };
  // Validate before touching the disk.
  FlowManifestSchema.parse(next);
  await writeFile(dest, await readFile(sourcePath, "utf8"), { flag: "wx" });
  await writeFlowManifest(flowDir, next);
  return { draft, manifest: next, graphPath: dest };
}

/** Make a version the one triggers, the CLI and callers run by default. */
export async function setCurrentFlowVersion(flowDir: string, id: number): Promise<FlowManifest> {
  const manifest = await readFlowManifest(flowDir);
  if (!versionRecord(manifest, id)) {
    throw new FlowError("FLOW_VERSION_MISSING", `flow "${manifest.name}" has no version ${id}`);
  }
  const next = { ...manifest, current: id };
  await writeFlowManifest(flowDir, next);
  return next;
}
