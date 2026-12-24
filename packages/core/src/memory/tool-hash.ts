/**
 * Content hashes of the files an agent node declares as its tools
 * (`with.memory.node.tools`). A note about a tool is current only while the
 * tool's hash is the one it was saved with.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { globToRegExp } from "../flows/ignore.js";

export const TOOL_HASH_MAX_FILES = 2_000;
export const TOOL_HASH_MAX_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES_WALKED = 50_000;

/**
 * Never matched by a glob or a folder: running a script can write these next
 * to it, which would make every note about it look outdated. A path that
 * names such a file exactly is still hashed.
 */
const GENERATED = new Set([".git", ".flowgraph", "node_modules", "__pycache__", ".DS_Store"]);
const isGenerated = (name: string): boolean => GENERATED.has(name) || name.endsWith(".pyc");

/** A tool's hash, or why it has none. */
export type ToolHash = { hash: string } | { problem: string };

class ToolFilesError extends Error {}

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** Regular files under `dir`, as workspace-relative paths, following links that stay in the workspace. */
async function walk(root: string, rel: string, visit: (rel: string) => void, budget: { left: number }, above: readonly string[] = []): Promise<void> {
  const real = await realpath(path.join(root, rel));
  if (!inside(root, real)) throw new ToolFilesError(`${rel} leaves the workspace`);
  if (above.includes(real)) return;
  for (const e of await readdir(real, { withFileTypes: true })) {
    if (isGenerated(e.name)) continue;
    if (--budget.left < 0) throw new ToolFilesError(`more than ${MAX_ENTRIES_WALKED} files to search`);
    const child = rel ? `${rel}/${e.name}` : e.name;
    const st = e.isSymbolicLink() ? await stat(path.join(root, child)) : e;
    if (st.isDirectory()) await walk(root, child, visit, budget, [...above, real]);
    else if (st.isFile()) visit(child);
  }
}

const hasGlob = (p: string): boolean => /[*?[]/.test(p);

async function filesOf(root: string, pattern: string): Promise<string[]> {
  const clean = path.posix.normalize(pattern).replace(/\/+$/, "");
  const found: string[] = [];
  const budget = { left: MAX_ENTRIES_WALKED };
  if (!hasGlob(clean)) {
    if ((await stat(path.join(root, clean))).isDirectory()) await walk(root, clean === "." ? "" : clean, (f) => found.push(f), budget);
    else found.push(clean);
  } else {
    const parts = clean.split("/");
    const base = parts.slice(0, parts.findIndex(hasGlob)).join("/");
    const re = new RegExp(`^${globToRegExp(clean)}$`);
    await walk(root, base, (f) => { if (re.test(f)) found.push(f); }, budget);
  }
  if (found.length === 0) throw new ToolFilesError(`no file matches ${pattern}`);
  return found;
}

async function hashFile(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/**
 * SHA-256 over the paths and bytes of every file `patterns` match under
 * `workspace`. Paths are relative, so the same files give the same hash in
 * another checkout; adding, removing or renaming a matched file changes it.
 */
export async function hashToolFiles(workspace: string, patterns: readonly string[]): Promise<ToolHash> {
  let current = "";
  try {
    const root = await realpath(workspace);
    const files = new Set<string>();
    for (current of patterns) for (const f of await filesOf(root, current)) files.add(f);
    if (files.size > TOOL_HASH_MAX_FILES) throw new ToolFilesError(`more than ${TOOL_HASH_MAX_FILES} files`);
    const h = createHash("sha256");
    let bytes = 0;
    for (current of [...files].sort()) {
      const real = await realpath(path.join(root, current));
      if (!inside(root, real)) throw new ToolFilesError(`${current} leaves the workspace`);
      const st = await stat(real);
      if (!st.isFile()) throw new ToolFilesError(`${current} is not a regular file`);
      if ((bytes += st.size) > TOOL_HASH_MAX_BYTES) throw new ToolFilesError(`more than ${TOOL_HASH_MAX_BYTES / 1024 / 1024} MB of files`);
      h.update(`${JSON.stringify(current)} ${await hashFile(real)}\n`);
    }
    return { hash: h.digest("hex") };
  } catch (err) {
    if (err instanceof ToolFilesError) return { problem: err.message };
    const code = (err as NodeJS.ErrnoException).code;
    return { problem: code === "ENOENT" || code === "ENOTDIR" ? `${current} is missing` : `${current} can't be read${code ? ` (${code})` : ""}` };
  }
}
