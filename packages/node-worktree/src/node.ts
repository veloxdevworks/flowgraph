import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { OutputMappingSchema } from "@flowgraph/spec";
import { renderDeep } from "@flowgraph/expr";
import {
  applyOutput,
  defineNode,
  WORKTREES_CHANNEL,
  inheritedWorktreePaths,
  recordOwnWorktree,
  type BuildContext,
  type CompiledNode,
  type NodeResult,
  type NodeRunContext,
} from "@flowgraph/core";

const execFileAsync = promisify(execFile);

export const WorktreeWithSchema = z.object({
  action: z.union([z.literal("add"), z.literal("remove"), z.literal("status")]).default("add"),
  /** Branch to create/checkout (templates ok). Required for action: add. */
  branch: z.string().optional(),
  /** Worktree directory (absolute or workspace-relative; templates ok). */
  path: z.string().optional(),
  /** Git repo root. Defaults to runtime.workspace. */
  repo: z.string().optional(),
  /**
   * `action: add` only. When the branch already exists, reset it to HEAD
   * (`git worktree add -B`). Default false: fail instead of moving the branch.
   */
  reset: z.boolean().optional(),
  /**
   * `action: add` only. Revision to branch from (templates ok): a branch, tag or sha. Resolved with
   * `git rev-parse --verify <ref>^{commit}` and the worktree is created from the resolved sha.
   * Default: the HEAD of `repo`. With `reset: true` an existing branch is reset to this commit.
   */
  startPoint: z.string().optional(),
  output: OutputMappingSchema.optional(),
});

export type WorktreeWith = z.infer<typeof WorktreeWithSchema>;

export interface WorktreeResult {
  path: string;
  branch: string;
  head: string;
  action: WorktreeWith["action"];
}

export const worktreeNode = defineNode<WorktreeWith>({
  type: "worktree",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: WorktreeWithSchema as any,
  capabilities: { sideEffecting: true },

  build(buildCtx: BuildContext, nodeSpec: Record<string, unknown>, config: WorktreeWith): CompiledNode {
    const nodeId = String(nodeSpec["id"] ?? "worktree");
    return {
      contract: {},
      capabilities: { sideEffecting: true },

      async run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult> {
        const scope = {
          state,
          input: (ctx as NodeRunContext & { _input?: Record<string, unknown> })._input ?? {},
          config: ctx.config,
          run: ctx.meta,
        };
        const action = config.action ?? "add";
        const repo = config.repo
          ? resolvePath(String(renderDeep(config.repo, scope)), ctx.workspace)
          : ctx.workspace;
        const root = buildCtx.worktreeRoot
          ? resolvePath(buildCtx.worktreeRoot, ctx.workspace)
          : ctx.workspace;

        if (action === "status") {
          const list = await git(repo, ["worktree", "list", "--porcelain"]);
          const result = { action, list, repo };
          ctx.emit("node.output", { worktree: result });
          return {
            update: applyOutput(config.output, result, { nodeId: String(nodeSpec["id"] ?? ctx.nodeId), scope }),
          };
        }

        if (action === "remove") {
          const wtPath = await requirePath(config.path, scope, ctx.workspace, root, nodeId);
          if (inheritedWorktreePaths(state).some((p) => path.resolve(p) === wtPath)) {
            throw new Error(
              `worktree node "${nodeId}": "${wtPath}" belongs to a parent graph (subgraph inheritWorktrees); a child may use it but not remove it.`,
            );
          }
          const own = ownWorktrees(state).some((w) => w.path === wtPath && w.repo === repo);
          await git(repo, ["worktree", "remove", ...(own ? ["--force"] : []), "--", wtPath]);
          const result = { action, path: wtPath, repo, forced: own };
          ctx.emit("node.output", { worktree: result });
          return {
            update: applyOutput(config.output, result, { nodeId: String(nodeSpec["id"] ?? ctx.nodeId), scope }),
          };
        }

        const branch = String(renderDeep(config.branch ?? "", scope)).trim();
        if (!branch) {
          throw new Error(`worktree node "${nodeId}": action "add" requires with.branch.`);
        }
        await validateBranchName(repo, branch, nodeId);
        const wtPath = await requirePath(config.path, scope, ctx.workspace, root, nodeId);
        const startRef = config.startPoint === undefined ? undefined : String(renderDeep(config.startPoint, scope)).trim();
        if (startRef !== undefined) validateStartPoint(startRef, nodeId);

        const added = await ctx.once(`worktree:add:${wtPath}`, async (): Promise<WorktreeResult> => {
          const exists = await branchExists(repo, branch);
          if (exists && !config.reset) {
            throw new Error(
              `worktree node "${nodeId}": branch "${branch}" already exists. ` +
                `Pick a new branch name, or set with.reset: true to reset it to HEAD (git worktree add -B).`,
            );
          }
          const sha =
            startRef === undefined
              ? undefined
              : (await git(repo, ["rev-parse", "--verify", "--end-of-options", `${startRef}^{commit}`]).catch((err: unknown) => {
                  throw new Error(`worktree node "${nodeId}": start point "${startRef}" does not resolve to a commit (${(err as Error).message}).`);
                })).trim();
          await git(repo, ["worktree", "add", exists ? "-B" : "-b", branch, "--", wtPath, ...(sha ? [sha] : [])]);
          const head = (await git(wtPath, ["rev-parse", "HEAD"])).trim();
          return { path: wtPath, branch, head, action: "add" };
        });

        recordOwnWorktree(ctx, { path: added.path, branch: added.branch, repo });
        ctx.emit("node.output", { worktree: added });
        return {
          update: {
            ...applyOutput(config.output, added, { nodeId: String(nodeSpec["id"] ?? ctx.nodeId), scope }),
            [WORKTREES_CHANNEL]: [{ path: added.path, branch: added.branch, repo }],
          },
        };
      },
    };
  },
});

function ownWorktrees(state: Record<string, unknown>): Array<{ path: string; repo: string }> {
  const raw = state[WORKTREES_CHANNEL];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e): e is { path: string; repo: string } =>
      Boolean(e) && typeof (e as { path?: unknown }).path === "string" && typeof (e as { repo?: unknown }).repo === "string",
    )
    .map((e) => ({ path: e.path, repo: e.repo }));
}

export async function validateBranchName(repo: string, branch: string, nodeId: string): Promise<void> {
  if (branch.startsWith("-") || /\s/.test(branch) || branch.includes("@{")) {
    throw new Error(`worktree node "${nodeId}": invalid branch name "${branch}".`);
  }
  let normalized: string;
  try {
    normalized = (await git(repo, ["check-ref-format", "--branch", branch])).trim();
  } catch {
    throw new Error(`worktree node "${nodeId}": invalid branch name "${branch}" (git check-ref-format).`);
  }
  if (normalized !== branch) {
    throw new Error(`worktree node "${nodeId}": invalid branch name "${branch}" (normalizes to "${normalized}").`);
  }
}

/** A revision is data from a graph: no option look-alikes, white space, control characters, `..` or `@{`. */
export function validateStartPoint(ref: string, nodeId: string): void {
  // eslint-disable-next-line no-control-regex
  if (!ref || ref.startsWith("-") || /[\s\u0000-\u001f\u007f]/.test(ref) || ref.includes("@{") || ref.includes("..")) {
    throw new Error(`worktree node "${nodeId}": invalid start point "${ref}".`);
  }
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo });
    return true;
  } catch {
    return false;
  }
}

async function requirePath(
  raw: string | undefined,
  scope: Record<string, unknown>,
  workspace: string,
  root: string,
  nodeId: string,
): Promise<string> {
  const rendered = raw ? String(renderDeep(raw, scope)).trim() : "";
  if (!rendered) {
    throw new Error(`worktree node "${nodeId}": with.path is required.`);
  }
  if (rendered.startsWith("-")) {
    throw new Error(`worktree node "${nodeId}": invalid path "${rendered}".`);
  }
  const resolved = resolvePath(rendered, workspace);
  await assertInsideRoot(resolved, root, nodeId);
  return resolved;
}

export async function assertInsideRoot(p: string, root: string, nodeId: string): Promise<void> {
  const realRoot = await realpathExistingPrefix(root);
  const realP = await realpathExistingPrefix(p);
  for (const [candidate, base] of [
    [p, path.resolve(root)],
    [realP, realRoot],
  ] as const) {
    const rel = path.relative(base, candidate);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `worktree node "${nodeId}": path "${p}" must be inside the worktree root "${root}" ` +
          `(runtime.worktrees.root, default runtime.workspace).`,
      );
    }
  }
}

async function realpathExistingPrefix(p: string): Promise<string> {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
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

function resolvePath(p: string, workspace: string): string {
  return path.isAbsolute(p) ? path.resolve(p) : path.resolve(workspace, p);
}

async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
    return stdout;
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr?.trim() || msg}`);
  }
}

/** Best-effort cleanup of worktrees recorded on `__worktrees`. */
export async function cleanupWorktrees(
  entries: Array<{ path?: unknown; repo?: unknown }>,
): Promise<void> {
  for (const entry of entries) {
    const wtPath = typeof entry.path === "string" ? entry.path : "";
    const repo = typeof entry.repo === "string" ? entry.repo : "";
    if (!wtPath || !repo) continue;
    try {
      await git(repo, ["worktree", "remove", "--force", "--", wtPath]);
    } catch {
      /* keep-on-failure — do not fail the run */
    }
  }
}
