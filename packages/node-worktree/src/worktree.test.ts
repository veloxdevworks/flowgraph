import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { INHERITED_WORKTREES_CHANNEL, WORKTREES_CHANNEL, type NodeRunContext } from "@flowgraph/core";
import { WorktreeWithSchema, worktreeNode } from "./index.js";

describe("WorktreeWithSchema", () => {
  it("defaults action to add and accepts remove/status", () => {
    expect(WorktreeWithSchema.parse({ branch: "feat/x", path: "wt" }).action).toBe("add");
    expect(WorktreeWithSchema.safeParse({ action: "remove", path: "wt" }).success).toBe(true);
    expect(WorktreeWithSchema.safeParse({ action: "status" }).success).toBe(true);
  });
});

describe("worktree add: startPoint", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.com" },
    }).trim();
  }

  /** main = c1 <- c2 (HEAD); branch `old` and tag `v1` at c1. */
  function repo(): { dir: string; c1: string; c2: string } {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "fg-wt-"));
    roots.push(dir);
    git(dir, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(dir, "a.txt"), "1\n");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "c1");
    const c1 = git(dir, "rev-parse", "HEAD");
    git(dir, "branch", "old");
    git(dir, "tag", "v1");
    fs.writeFileSync(path.join(dir, "a.txt"), "2\n");
    git(dir, "commit", "-qam", "c2");
    return { dir, c1, c2: git(dir, "rev-parse", "HEAD") };
  }

  async function add(dir: string, withConfig: Record<string, unknown>, state: Record<string, unknown> = {}) {
    const config = WorktreeWithSchema.parse({ branch: "feat", path: ".worktrees/wt", ...withConfig });
    const compiled = worktreeNode.build({ graphName: "g" }, { id: "wt" }, config as never);
    const ctx = {
      nodeId: "wt",
      nodeType: "worktree",
      attempt: 1,
      workspace: dir,
      meta: { runId: "r", threadId: "t", startedAt: "", graph: "g" },
      config: {},
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      emit() {},
      once: async (_k: string, fn: () => Promise<unknown>) => fn(),
      _input: {},
    } as unknown as NodeRunContext;
    const res = (await compiled.run(state, ctx)) as unknown as { update: Record<string, unknown> };
    return res.update;
  }

  it("defaults to HEAD when startPoint is absent", async () => {
    const { dir, c2 } = repo();
    await add(dir, {});
    expect(git(dir, "rev-parse", "feat")).toBe(c2);
  });

  it.each([
    ["a branch", "old"],
    ["a tag", "v1"],
    ["a sha", "SHA1"],
    ["a rendered template", "{{ state.ref }}"],
  ])("branches from %s", async (_n, ref) => {
    const { dir, c1 } = repo();
    const up = await add(dir, { startPoint: ref === "SHA1" ? c1 : ref, output: { to: "wt" } }, { ref: "v1" });
    expect(git(dir, "rev-parse", "feat")).toBe(c1);
    expect(git(path.join(dir, ".worktrees/wt"), "rev-parse", "HEAD")).toBe(c1);
    expect(fs.readFileSync(path.join(dir, ".worktrees/wt/a.txt"), "utf8")).toBe("1\n");
    expect(JSON.stringify(up)).toContain(c1);
  });

  it("an existing branch is reset to the start point with reset: true", async () => {
    const { dir, c1 } = repo();
    git(dir, "branch", "feat");
    await expect(add(dir, { startPoint: "old" })).rejects.toThrow(/already exists/);
    await add(dir, { startPoint: "old", reset: true });
    expect(git(dir, "rev-parse", "feat")).toBe(c1);
  });

  it.each(["-x", "--detach", "a b", "main..old", "main@{1}", "old\nx", ""])("refuses unsafe start point %j", async (ref) => {
    const { dir } = repo();
    await expect(add(dir, { startPoint: ref })).rejects.toThrow(/invalid start point/);
    expect(fs.existsSync(path.join(dir, ".worktrees/wt"))).toBe(false);
  });

  it("refuses a ref that is not a commit, and creates nothing", async () => {
    const { dir } = repo();
    await expect(add(dir, { startPoint: "nope" })).rejects.toThrow(/does not resolve to a commit/);
    const tree = git(dir, "rev-parse", "HEAD^{tree}");
    await expect(add(dir, { startPoint: tree })).rejects.toThrow(/does not resolve to a commit/);
    expect(fs.existsSync(path.join(dir, ".worktrees/wt"))).toBe(false);
    expect(git(dir, "branch", "--list", "feat")).toBe("");
  });

  it("remove: a worktree inherited from a parent graph is usable but not removable; an own one is", async () => {
    const { dir } = repo();
    await add(dir, {});
    const wt = path.join(dir, ".worktrees/wt");
    const state = { [INHERITED_WORKTREES_CHANNEL]: [{ path: wt }] };
    await expect(add(dir, { action: "remove", path: ".worktrees/wt" }, state)).rejects.toThrow(/belongs to a parent graph/);
    expect(fs.existsSync(wt)).toBe(true);
    await add(dir, { action: "remove", path: ".worktrees/wt" }, { [WORKTREES_CHANNEL]: [{ path: wt, repo: dir, branch: "feat" }] });
    expect(fs.existsSync(wt)).toBe(false);
  });
});
