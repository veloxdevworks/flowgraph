/**
 * What a saved version leaves out: secret files by default, plus the flow's own
 * `.flowignore`. Versions are meant to be run side by side, reverted, upgraded and
 * shared, so a `.env` or a private key in the flow folder must not be frozen into
 * every `versions/v<N>/` copy.
 *
 * `.flowignore` uses gitignore syntax: one pattern per line, `#` comments, `!` to
 * re-include, a trailing `/` for folders only, and a `/` at the start or in the middle
 * to anchor the pattern to the flow folder (otherwise it matches a name at any depth).
 * `*`, `?`, `**` and `[abc]` / `[!abc]` work as in git. Matching ignores case, so `.ENV`
 * is left out on any file system. Its patterns come after the defaults, so a line such
 * as `!.env.shared` brings a default-excluded file back. As in git, a file inside an
 * excluded folder cannot be re-included.
 *
 * A symbolic link is left out when what it points at would be (a link to `.env` is as
 * good as the file), whether that target is inside the folder or not.
 *
 * The list names files, not contents: a secret written inline in a graph, agent or
 * script file is not detected.
 */

import { lstat, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import * as path from "node:path";

export const FLOW_IGNORE_FILE = ".flowignore";

/**
 * Left out of every saved version unless `.flowignore` re-includes them: dotenv files
 * (templates such as `.env.example` are kept), private keys and keystores, and
 * credential files for common tools.
 */
export const DEFAULT_FLOW_IGNORE: readonly string[] = [
  // dotenv
  ".env",
  ".env.*",
  "*.env",
  ".envrc",
  "!.env.example",
  "!.env.sample",
  "!.env.template",
  // private keys and keystores
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  // credential files
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".pgpass",
  ".git-credentials",
  "credentials.json",
  "service-account*.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "secrets.toml",
  // credential folders
  ".aws/",
  ".ssh/",
  ".gnupg/",
  ".kube/",
  ".docker/",
  ".secrets/",
];

interface Rule {
  negate: boolean;
  dirOnly: boolean;
  re: RegExp;
}

/** Regular expression source for a gitignore-style glob. */
export function globToRegExp(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        const atStart = i === 0 || glob[i - 1] === "/";
        const slashAfter = glob[i + 2] === "/";
        if (atStart && slashAfter) {
          out += "(?:.*/)?";
          i += 2;
          continue;
        }
        out += ".*";
        i += 1;
        continue;
      }
      out += "[^/]*";
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[" && glob.indexOf("]", i + 2) > i) {
      const end = glob.indexOf("]", i + 2);
      let cls = glob.slice(i + 1, end);
      const negated = cls.startsWith("!") || cls.startsWith("^");
      if (negated) cls = cls.slice(1);
      out += `[${negated ? "^/" : ""}${cls.replace(/[\\\]^]/g, "\\$&")}]`;
      i = end;
    } else if (c === "\\" && i + 1 < glob.length) {
      out += glob[++i]!.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
  }
  return out;
}

function compile(line: string): Rule | undefined {
  let p = line.replace(/\r$/, "");
  // Trailing spaces are ignored unless escaped, as in git.
  p = p.replace(/(?<!\\)\s+$/, "");
  if (!p || p.startsWith("#")) return undefined;
  let negate = false;
  if (p.startsWith("!")) {
    negate = true;
    p = p.slice(1);
  } else if (p.startsWith("\\!") || p.startsWith("\\#")) {
    p = p.slice(1);
  }
  let dirOnly = false;
  if (p.endsWith("/")) {
    dirOnly = true;
    p = p.slice(0, -1);
  }
  if (!p) return undefined;
  const anchored = p.includes("/");
  if (p.startsWith("/")) p = p.slice(1);
  const body = globToRegExp(p);
  // Case-insensitive: macOS and Windows treat `.ENV` and `.env` as the same file.
  const re = new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`, "i");
  return { negate, dirOnly, re };
}

/** Decides which paths (relative to the flow folder, `/`-separated) a version leaves out. */
export class FlowIgnore {
  private readonly rules: Rule[];

  constructor(patterns: readonly string[]) {
    this.rules = patterns.map(compile).filter((r): r is Rule => r !== undefined);
  }

  /**
   * Whether `rel` is left out. The caller walks top-down and does not descend into an
   * ignored folder, so only the path itself is checked here (gitignore semantics).
   */
  ignores(rel: string, isDir: boolean): boolean {
    const p = rel.split(path.sep).join("/").replace(/^\.\//, "");
    if (!p || p === ".") return false;
    let ignored = false;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue;
      if (rule.re.test(p)) ignored = !rule.negate;
    }
    return ignored;
  }
  /**
   * Whether `abs`, inside `root`, is left out: its own path matches, or it is a symbolic
   * link whose target is left out. A target inside `root` is matched by its path there
   * (an ignored folder above it counts); one outside by its name.
   */
  async leavesOut(root: string, abs: string): Promise<boolean> {
    let st;
    try {
      st = await lstat(abs);
    } catch {
      return false;
    }
    const rel = path.relative(root, abs);
    if (!st.isSymbolicLink()) return this.ignores(rel, st.isDirectory());
    let target: string;
    let targetIsDir = false;
    try {
      target = await realpath(abs);
      targetIsDir = (await stat(target)).isDirectory();
    } catch {
      // A dangling link reaches nothing.
      return this.ignores(rel, false);
    }
    if (this.ignores(rel, targetIsDir)) return true;
    const realRoot = await realpath(root).catch(() => path.resolve(root));
    const inside = path.relative(realRoot, target);
    if (inside && !inside.startsWith("..") && !path.isAbsolute(inside)) return this.ignoresPath(inside, targetIsDir);
    return this.ignores(path.basename(target), targetIsDir);
  }

  /** Like `ignores`, but also true when a folder above `rel` is ignored. */
  ignoresPath(rel: string, isDir: boolean): boolean {
    const parts = rel.split(path.sep).join("/").split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      if (this.ignores(parts.slice(0, i).join("/"), true)) return true;
    }
    return this.ignores(parts.join("/"), isDir);
  }
}

/** The defaults followed by the flow folder's `.flowignore`, if it has one. */
export async function readFlowIgnore(flowDir: string): Promise<FlowIgnore> {
  let own: string[] = [];
  try {
    own = (await readFile(path.join(flowDir, FLOW_IGNORE_FILE), "utf8")).split("\n");
  } catch {
    // No .flowignore: defaults only.
  }
  return new FlowIgnore([...DEFAULT_FLOW_IGNORE, ...own]);
}

/**
 * Files and folders under `root` that `ignore` leaves out, relative to `root`, without
 * descending into ignored folders. `keep` names relative paths never reported.
 */
export async function findIgnored(root: string, ignore: FlowIgnore, keep: ReadonlySet<string> = new Set()): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(root, abs).split(path.sep).join("/");
      if (keep.has(rel)) continue;
      if (await ignore.leavesOut(root, abs)) out.push(rel);
      else if (e.isDirectory()) await walk(abs);
    }
  };
  await walk(root);
  return out.sort();
}

/** Remove the given relative paths from `root`. */
export async function removeRelative(root: string, rels: readonly string[]): Promise<void> {
  for (const rel of rels) await rm(path.join(root, rel), { recursive: true, force: true });
}
