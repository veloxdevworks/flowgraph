/**
 * Versioned flows: a folder with `flow.yaml`, draft graph files and frozen
 * `versions/v<N>/` copies. See docs/19-flow-versions.md.
 *
 * Everything here is plain files, so the CLI, the server, Desktop and git all see
 * the same thing. A version folder is a copy of the flow folder at save time (minus
 * other drafts, `versions/` and tool folders), so relative references inside the
 * folder keep working from the copy. Secret files (`.env`, private keys, …) and whatever
 * the flow's `.flowignore` names are never copied; see ./ignore.ts.
 */

import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { isScalar, parseDocument, parse as parseYaml, stringify as stringifyYaml, visit, type Pair, type Scalar } from "yaml";
import { FlowManifestSchema, type FlowDraft, type FlowManifest, type GraphSpec } from "@flowgraph/spec";
import { loadGraph } from "../loader.js";
import { fingerprintGraphSource } from "../runtime/graph-source.js";
import {
  COPY_SKIP,
  FLOW_MANIFEST_FILE,
  FLOW_VERSION_FILE,
  FlowError,
  NESTED_SKIP,
  defaultFlowTarget,
  draftPath,
  findFlowDir,
  splitFlowRef,
  isDir,
  isFile,
  readFlowManifest,
  resolveGraphRef,
  targetGraphPath,
  versionDir,
  versionRecord,
  writeFlowManifest,
  type FlowTarget,
  type FlowVersionRecord,
} from "./refs.js";
import { findIgnored, readFlowIgnore, removeRelative } from "./ignore.js";


/**
 * Make a versioned flow from an existing graph file. The graph's folder becomes the
 * flow folder and the file becomes its first draft (`main` unless named), so nothing
 * moves. Refused when that folder already holds a flow.
 */
export async function createFlow(
  graphPath: string,
  opts: { name?: string | undefined; draft?: string | undefined; description?: string | undefined } = {},
): Promise<{ flowDir: string; manifest: FlowManifest }> {
  const abs = path.resolve(graphPath);
  const flowDir = path.dirname(abs);
  if (await isFile(path.join(flowDir, FLOW_MANIFEST_FILE))) {
    if (await findFlowDir(flowDir)) {
      throw new FlowError(
        "FLOW_EXISTS",
        `${flowDir} already holds a flow; move this graph into its own folder to version it separately`,
      );
    }
    throw new FlowError(
      "FLOW_EXISTS",
      `${flowDir} has a graph named ${FLOW_MANIFEST_FILE}, the name a flow's manifest needs; rename that graph (e.g. main.graph.yaml) first`,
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

/** A reference a saved version rewrote: `original` in the draft, `saved` in the copy. */
export type RelocatedRef = { original: string; saved: string };

/** Keys whose string values may be file or flow references. */
const RELOCATE_KEYS = new Set(["uses", "subgraph", "agent", "skill", "nodes", "reducers", "providers", "file"]);

/** Keys whose values name another graph file (as opposed to agents, skills or code). */
const GRAPH_REF_KEYS = new Set(["uses", "subgraph"]);

function relativeRef(fromDir: string, abs: string): string {
  const rel = path.relative(fromDir, abs).split(path.sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

async function exists(p: string): Promise<boolean> {
  return (await isFile(p)) || (await isDir(p));
}

/**
 * Rewrite a draft's references for its copy in `versions/v<N>/`. References inside the
 * flow folder stay as they are (the folder is mirrored). References that leave it are
 * re-pointed from the copy's location, and a reference to another versioned flow is
 * pinned to that flow's current version (`../research` → `../../../research@4`), so a
 * saved version always runs the children it was saved with. A reference to another
 * flow's draft is refused: a version cannot depend on a draft.
 */
async function relocateRefs(
  text: string,
  opts: { fromDir: string; toDir: string; flowRoot: string },
): Promise<{ text: string; refs: RelocatedRef[]; notes: string[]; inside: string[] }> {
  const doc = parseDocument(text);
  const pairs: Pair<Scalar, Scalar>[] = [];
  visit(doc, {
    Pair(_key, pair) {
      if (
        isScalar(pair.key) &&
        RELOCATE_KEYS.has(String(pair.key.value)) &&
        isScalar(pair.value) &&
        typeof pair.value.value === "string"
      ) {
        pairs.push(pair as Pair<Scalar, Scalar>);
      }
    },
  });
  const refs: RelocatedRef[] = [];
  const notes: string[] = [];
  const insideRefs: string[] = [];
  for (const pair of pairs) {
    const value = String(pair.value!.value);
    if (!value.startsWith(".")) continue;
    const { base, selector } = splitFlowRef(value);
    const abs = path.resolve(opts.fromDir, base);
    const inside = path.relative(opts.flowRoot, abs);
    if (!inside.startsWith("..") && !path.isAbsolute(inside)) {
      // Graph files the copy reaches (subgraphs), so their own references are relocated too.
      if (GRAPH_REF_KEYS.has(String(pair.key!.value))) insideRefs.push(abs);
      continue;
    }
    let saved: string;
    const otherFlow = await findFlowDir(abs);
    if (otherFlow) {
      if (selector?.startsWith("draft/")) {
        throw new FlowError("FLOW_GRAPH_INVALID", `a saved version cannot depend on a draft: "${value}". Pin a version (@<n>) instead.`);
      }
      let id = selector && /^v?\d+$/.test(selector) ? Number(selector.replace(/^v/, "")) : undefined;
      if (id === undefined) {
        id = (await readFlowManifest(otherFlow)).current;
        if (id === undefined) {
          throw new FlowError("FLOW_GRAPH_INVALID", `"${value}" names a flow with no current version to pin; save a version of it first.`);
        }
        notes.push(`Pinned ${value} to v${id}.`);
      }
      saved = `${relativeRef(opts.toDir, abs)}@${id}`;
    } else if (await exists(abs)) {
      saved = relativeRef(opts.toDir, abs) + (selector ? `@${selector}` : "");
    } else {
      notes.push(`${value} does not exist; left as written.`);
      continue;
    }
    if (saved !== value) {
      pair.value!.value = saved;
      refs.push({ original: value, saved });
    }
  }
  return { text: refs.length ? doc.toString({ lineWidth: 0 }) : text, refs, notes, inside: insideRefs };
}

const GRAPH_FILE = /\.ya?ml$/i;

/**
 * Relocate references in every graph file the entry reaches inside the flow folder,
 * not only the entry: a local `stages/plan.graph.yaml` that uses `../../research` must
 * be re-pointed and pinned too, or the version would follow the child's current
 * version. Then check that each copied graph loads and each pinned flow reference
 * resolves from the copy. The copy sits beside `dest` (same depth), so relative
 * references written for `dest` resolve the same from it. Returns the entry's
 * rewrites (used to restore a draft) and the notes of all files.
 */
async function relocateCopiedGraphs(
  entry: string,
  opts: { flowDir: string; tmp: string; dest: string },
): Promise<Awaited<ReturnType<typeof relocateRefs>>> {
  const queue = [path.resolve(entry)];
  const seen = new Set<string>();
  const notes: string[] = [];
  let entryResult: Awaited<ReturnType<typeof relocateRefs>> | undefined;
  const pinned: Array<{ ref: string; cwd: string }> = [];
  const copies: string[] = [];
  while (queue.length) {
    const src = queue.shift()!;
    if (seen.has(src)) continue;
    seen.add(src);
    const rel = path.relative(opts.flowDir, src);
    const copied = path.join(opts.tmp, rel);
    if (!(await isFile(copied))) continue;
    const r = await relocateRefs(await readFile(copied, "utf8"), {
      fromDir: path.dirname(src),
      toDir: path.dirname(path.join(opts.dest, rel)),
      flowRoot: opts.flowDir,
    });
    if (r.refs.length) await writeFile(copied, r.text);
    copies.push(copied);
    for (const n of r.notes) if (!notes.includes(n)) notes.push(n);
    for (const ref of r.refs) if (ref.saved.includes("@")) pinned.push({ ref: ref.saved, cwd: path.dirname(copied) });
    for (const abs of r.inside) if (GRAPH_FILE.test(abs) && (await isFile(abs))) queue.push(abs);
    entryResult ??= r;
  }
  for (const { ref, cwd } of pinned) {
    try {
      const graphPath = await resolveGraphRef(ref, { cwd });
      if (!(await isFile(graphPath))) throw new Error(`${graphPath} is missing`);
    } catch (err) {
      throw new FlowError("FLOW_GRAPH_INVALID", `the saved version would not resolve "${ref}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const copied of copies) {
    const loaded = await loadGraph(copied);
    if (!loaded.spec) {
      throw new FlowError(
        "FLOW_GRAPH_INVALID",
        `the saved copy of ${path.relative(opts.tmp, copied)} does not load: ${loaded.diagnostics.map((d) => d.message).join("; ")}`,
      );
    }
  }
  return { ...entryResult!, notes };
}

/** Put a version's rewritten references back the way the draft had them. */
function restoreRefs(text: string, refs: RelocatedRef[]): string {
  if (!refs.length) return text;
  const bySaved = new Map(refs.map((r) => [r.saved, r.original]));
  const doc = parseDocument(text);
  let changed = false;
  visit(doc, {
    Pair(_key, pair) {
      if (isScalar(pair.key) && RELOCATE_KEYS.has(String(pair.key.value)) && isScalar(pair.value)) {
        const original = bySaved.get(String(pair.value.value));
        if (original !== undefined) {
          pair.value.value = original;
          changed = true;
        }
      }
    },
  });
  return changed ? doc.toString({ lineWidth: 0 }) : text;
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
  opts: { draft?: string | undefined; note?: string | undefined; now?: Date | undefined } = {},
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
  const ignore = await readFlowIgnore(flowDir);
  const sourceAbs = path.resolve(source);
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  await mkdir(tmp, { recursive: true });
  const left: string[] = [];
  for (const entry of await readdir(flowDir, { withFileTypes: true })) {
    if (COPY_SKIP.has(entry.name)) continue;
    const from = path.join(flowDir, entry.name);
    if (path.resolve(from) !== sourceAbs && ignore.ignores(entry.name, entry.isDirectory())) {
      left.push(entry.name);
      continue;
    }
    await cp(from, path.join(tmp, entry.name), {
      recursive: true,
      filter: async (src) => {
        const abs = path.resolve(src);
        if (otherDrafts.has(abs)) return false;
        if (abs === from) return true;
        if (NESTED_SKIP.has(path.basename(abs))) return false;
        if (abs !== sourceAbs && ignore.ignores(path.relative(flowDir, abs), await isDir(abs))) {
          left.push(path.relative(flowDir, abs).split(path.sep).join("/"));
          return false;
        }
        return true;
      },
    });
  }
  const graphDir = path.dirname(source);
  let relocated: Awaited<ReturnType<typeof relocateRefs>>;
  try {
    relocated = await relocateCopiedGraphs(source, { flowDir, tmp, dest });
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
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
    ...(relocated.refs.length ? { refs: relocated.refs } : {}),
  };
  await writeFile(path.join(tmp, FLOW_VERSION_FILE), stringifyYaml(record, { lineWidth: 0 }));
  await rename(tmp, dest);

  const { file: _file, refs: _refs, ...entry } = record;
  const next: FlowManifest = {
    ...manifest,
    current: manifest.current ?? id,
    drafts: manifest.drafts.map((d) => (d.name === draft.name ? { ...d, from: id } : d)),
    versions: [...manifest.versions, entry],
  };
  await writeFlowManifest(flowDir, next);

  const warnings = [...relocated.notes];
  if (left.length) warnings.push(`Left out of v${id} (secret or .flowignore): ${left.sort().join(", ")}.`);
  const stale = await scrubFlowVersions(flowDir, { dryRun: true });
  if (stale.length) {
    const ids = [...new Set(stale.map((s) => `v${s.version}`))].join(", ");
    warnings.push(`${ids} still hold files a save now leaves out. Run "flowgraph flow scrub" to remove them.`);
  }
  return { version: record, manifest: next, graphPath: path.join(dest, draft.file), warnings };
}

/**
 * Start a new draft from a version (or another draft). The graph file is copied to
 * `<name>.graph.yaml` beside the flow manifest; shared files in the flow folder are
 * shared by all drafts.
 */
export async function createFlowDraft(
  flowDir: string,
  opts: { name: string; from?: FlowTarget | undefined; note?: string | undefined; file?: string | undefined },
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
  let text = await readFile(sourcePath, "utf8");
  if (from.kind === "version") text = restoreRefs(text, await versionRefs(flowDir, from.id));
  await writeFile(dest, text, { flag: "wx" });
  await writeFlowManifest(flowDir, next);
  return { draft, manifest: next, graphPath: dest };
}

async function versionRefs(flowDir: string, id: number): Promise<RelocatedRef[]> {
  try {
    const meta = parseYaml(await readFile(path.join(versionDir(flowDir, id), FLOW_VERSION_FILE), "utf8")) as {
      refs?: unknown;
    };
    return Array.isArray(meta?.refs)
      ? (meta.refs as RelocatedRef[]).filter((r) => typeof r?.original === "string" && typeof r?.saved === "string")
      : [];
  } catch {
    return [];
  }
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

/** A file or folder that `scrubFlowVersions` removed (or would remove) from a version. */
export interface ScrubbedFile {
  version: number;
  /** Relative to the version folder. */
  path: string;
}

/**
 * Remove from every saved version the files a save would now leave out: the default
 * secret files and what the flow's `.flowignore` names. Versions saved before secrets
 * were excluded may hold a `.env`; this cleans them in place. The version's graph file
 * and `version.yaml` are never removed. With `dryRun`, only report.
 *
 * This changes files only. Anything already committed to git or copied elsewhere stays
 * there; rotate secrets that were shared.
 */
export async function scrubFlowVersions(
  flowDir: string,
  opts: { dryRun?: boolean | undefined } = {},
): Promise<ScrubbedFile[]> {
  const manifest = await readFlowManifest(flowDir);
  const ignore = await readFlowIgnore(flowDir);
  const out: ScrubbedFile[] = [];
  for (const v of manifest.versions) {
    const dir = versionDir(flowDir, v.id);
    if (!(await isDir(dir))) continue;
    const keep = new Set([FLOW_VERSION_FILE]);
    try {
      const meta = parseYaml(await readFile(path.join(dir, FLOW_VERSION_FILE), "utf8")) as { file?: unknown };
      if (typeof meta?.file === "string") keep.add(path.normalize(meta.file).split(path.sep).join("/"));
    } catch {
      // No version.yaml: keep only what the defaults allow.
    }
    const found = await findIgnored(dir, ignore, keep);
    if (!opts.dryRun) await removeRelative(dir, found);
    for (const p of found) out.push({ version: v.id, path: p });
  }
  return out;
}
