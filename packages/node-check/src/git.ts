import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr?.trim() || msg}`);
  }
}

/** A revision name is data from a graph: no option look-alikes, no white space or control characters. */
export function validateRef(ref: string, where: string): void {
  // eslint-disable-next-line no-control-regex
  if (!ref || ref.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(ref) || ref.includes("@{") || ref.includes("..")) {
    throw new Error(`${where}: invalid baseline ref "${ref}".`);
  }
}

/** The existing prefix of `p` resolved through symlinks, with the rest appended as written. */
export async function realpathExistingPrefix(p: string): Promise<string> {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = await fs.realpath(cur);
      return path.join(real, ...tail.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** True when `p` is `root` or inside it, before and after resolving symlinks. */
export async function isInside(p: string, root: string): Promise<boolean> {
  const check = (candidate: string, base: string): boolean => {
    const rel = path.relative(base, candidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  return check(path.resolve(p), path.resolve(root)) && check(await realpathExistingPrefix(p), await realpathExistingPrefix(root));
}

export interface BaseWorktree {
  /** Root of the temporary checkout. */
  root: string;
  /** The same directory as the head `cwd`, inside the checkout. */
  cwd: string;
  /** The commit the ref resolved to. */
  sha: string;
  remove(): Promise<void>;
}

/**
 * A detached worktree at `ref`, for the repository holding `cwd`. It lives under `parent`, which
 * the caller has checked is inside the worktree root. `remove` never throws: it forgets the
 * worktree in git and deletes the directory, whichever of the two still works.
 */
export async function addBaseWorktree(opts: {
  cwd: string;
  ref: string;
  parent: string;
  name: string;
  where: string;
}): Promise<BaseWorktree> {
  validateRef(opts.ref, opts.where);
  const top = (await git(opts.cwd, ["rev-parse", "--show-toplevel"])).trim();
  const sha = (await git(top, ["rev-parse", "--verify", "--end-of-options", `${opts.ref}^{commit}`])).trim();
  // A check ending beside this one may remove the parent once it is empty;
  // make it again if that lands between the mkdir and the mkdtemp.
  let root: string | undefined;
  for (let attempt = 0; root === undefined; attempt++) {
    await fs.mkdir(opts.parent, { recursive: true });
    try {
      root = await fs.mkdtemp(path.join(opts.parent, `${opts.name}-`));
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT" || attempt >= 3) throw err;
    }
  }
  const checkout = root;
  // mkdtemp made the directory; git wants to create it, and accepts an empty one.
  const remove = async (): Promise<void> => {
    try {
      await git(top, ["worktree", "remove", "--force", "--", checkout]);
    } catch {
      /* fall through to the directory removal */
    }
    await fs.rm(checkout, { recursive: true, force: true }).catch(() => undefined);
    await git(top, ["worktree", "prune"]).catch(() => undefined);
    // Leave nothing behind: rmdir only removes an empty directory, so a sibling's checkout stays.
    await fs.rmdir(opts.parent).catch(() => undefined);
  };
  try {
    await git(top, ["worktree", "add", "--detach", "--", checkout, sha]);
  } catch (err) {
    await remove();
    throw err;
  }
  const rel = path.relative(await fs.realpath(top), await fs.realpath(opts.cwd));
  return { root: checkout, cwd: path.join(checkout, rel), sha, remove };
}
