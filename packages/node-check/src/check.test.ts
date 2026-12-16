import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { compileGraph, WORKTREES_CHANNEL, type NodeRunContext } from "@flowgraph/core";
import type { GraphSpec } from "@flowgraph/spec";
import { checkNode, CHECK_FAILED, FINDINGS_CAP, type CheckResult } from "./index.js";
import { CheckWithSchema } from "./schema.js";

const NODE = "lint";
const THREAD = "check-thread";
const NODE_BIN = process.execPath;

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  }).trim();
}

/**
 * The tool: reads `src/*.txt`, reports a finding for every line containing TODO as json-lines,
 * and exits 1 when it found any (as a linter does). Committed, so a base worktree has it.
 */
const TOOL = `
const fs = require("fs");
const path = require("path");
const dir = "src";
const out = [];
for (const f of (fs.existsSync(dir) ? fs.readdirSync(dir) : []).sort()) {
  fs.readFileSync(path.join(dir, f), "utf8").split("\\n").forEach((text, i) => {
    if (text.includes("TODO")) out.push({ ruleId: "no-todo", severity: text.includes("NOTE") ? "note" : "warning", path: path.join(dir, f), line: i + 1, message: text.trim() });
  });
}
const lines = out.map((o) => JSON.stringify(o)).join("\\n");
if (process.argv[2] === "file") { fs.mkdirSync("reports", { recursive: true }); fs.writeFileSync("reports/out.jsonl", lines + "\\n"); }
else process.stdout.write(lines + (lines ? "\\n" : ""));
process.exit(out.length ? 1 : 0);
`;

function repo(files: Record<string, string>): { dir: string; base: string } {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "fg-check-"));
  roots.push(dir);
  git(dir, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "tool.cjs"), TOOL);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".flowgraph/\nreports/\n");
  write(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD") };
}

function write(dir: string, files: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    if (content === null) fs.rmSync(p, { force: true });
    else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    }
  }
}

type Issue = Record<string, unknown>;

async function runCheck(
  workspace: string,
  withConfig: Record<string, unknown>,
  opts: { state?: Record<string, unknown>; signal?: AbortSignal; issues?: Issue[] } = {},
): Promise<{ out: CheckResult; issues: Issue[] }> {
  const issues = opts.issues ?? [];
  const config = CheckWithSchema.parse(withConfig);
  const compiled = checkNode.build({ graphName: "g" }, { id: NODE }, config as never);
  const ctx = {
    nodeId: NODE,
    nodeType: "check",
    attempt: 1,
    workspace,
    meta: { runId: "run", threadId: THREAD, startedAt: new Date().toISOString(), graph: "g" },
    config: {},
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    emit() {},
    issue: (issue: Issue) => issues.push(issue),
    _input: {},
    ...(opts.signal ? { signal: opts.signal } : {}),
  } as unknown as NodeRunContext;
  const res = await compiled.run(opts.state ?? {}, ctx);
  const { update } = res as unknown as { update: { outputs: Record<string, CheckResult> } };
  return { out: update.outputs[NODE]!, issues };
}

const jsonLines = (extra: string[] = []) => ({
  run: { command: NODE_BIN, args: ["tool.cjs", ...extra] },
  report: { from: "stdout", format: "json-lines" },
});

function strayWorktrees(dir: string): string[] {
  const listed = git(dir, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice(9));
  const baseDir = path.join(dir, ".flowgraph", "check-base");
  const leftover = fs.existsSync(baseDir) ? fs.readdirSync(baseDir) : [];
  return [...listed.filter((p) => fs.realpathSync(p) !== fs.realpathSync(dir)), ...leftover];
}

describe("check: reading a report", () => {
  it("a non-zero exit with a readable report is a result, not an error", async () => {
    const { dir } = repo({ "src/a.txt": "TODO one\nfine\nTODO two\n" });
    const { out, issues } = await runCheck(dir, { tool: "todo-lint", ...jsonLines() });
    expect(out.status).toBe("failed");
    expect(out.exitCode).toBe(1);
    expect(out.reason).toBeNull();
    expect(out.counts).toEqual({ total: 2, new: 2, fixed: 0, bySeverity: { error: 0, warning: 2, note: 0 } });
    expect(out.findings.map((f) => [f.path, f.line, f.new])).toEqual([["src/a.txt", 1, true], ["src/a.txt", 3, true]]);
    expect(out.baseRef).toBeUndefined();
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: CHECK_FAILED, severity: "warning" });
  });

  it("passes when the tool finds nothing, and raises no issue", async () => {
    const { dir } = repo({ "src/a.txt": "all good\n" });
    const { out, issues } = await runCheck(dir, { tool: "todo-lint", ...jsonLines() });
    expect(out).toMatchObject({ status: "passed", exitCode: 0, truncated: false, findings: [] });
    expect(out.report).toBeNull();
    expect(issues).toEqual([]);
  });

  it("reads a report file the tool writes, resolved inside cwd", async () => {
    const { dir } = repo({ "src/a.txt": "TODO x\n" });
    const { out } = await runCheck(dir, {
      tool: "todo-lint",
      run: { command: NODE_BIN, args: ["tool.cjs", "file"] },
      report: { from: "file", path: "reports/out.jsonl", format: "json-lines" },
    });
    expect(out.status).toBe("failed");
    expect(out.counts.total).toBe(1);
  });

  it("stores the raw report as a tracked artifact and keeps its bytes out of the result", async () => {
    const { dir } = repo({ "src/a.txt": "TODO x\n" });
    const { out } = await runCheck(dir, { tool: "todo-lint", ...jsonLines() });
    const artifact = out.report!;
    expect(artifact).toMatchObject({ kind: "artifact", mimeType: "application/x-ndjson", role: "file", meta: { tool: "todo-lint", format: "json-lines" } });
    expect(artifact.path.startsWith(`.flowgraph/artifacts/${THREAD}/${NODE}/`)).toBe(true);
    const file = path.join(dir, artifact.path);
    expect(fs.readFileSync(file, "utf8")).toContain('"ruleId":"no-todo"');
    expect(artifact.sizeBytes).toBe(fs.statSync(file).size);
    expect(Object.keys(out).sort()).toEqual(["counts", "durationMs", "exitCode", "findings", "reason", "report", "status", "tool", "truncated"]);
  });

  it("keeps each run's report: a loop does not overwrite earlier evidence", async () => {
    const { dir } = repo({ "src/a.txt": "TODO x\n" });
    const first = await runCheck(dir, { tool: "t", ...jsonLines() });
    await new Promise((r) => setTimeout(r, 5));
    const second = await runCheck(dir, { tool: "t", ...jsonLines() });
    expect(first.out.report!.path).not.toBe(second.out.report!.path);
    expect(fs.existsSync(path.join(dir, first.out.report!.path))).toBe(true);
  });

  it("caps findings, new first, and says so", async () => {
    const lines = Array.from({ length: FINDINGS_CAP + 50 }, (_, i) => `TODO item ${i}x`).join("\n");
    const { dir } = repo({ "src/a.txt": lines });
    const { out } = await runCheck(dir, { tool: "t", ...jsonLines() });
    expect(out.counts.total).toBe(FINDINGS_CAP + 50);
    expect(out.findings).toHaveLength(FINDINGS_CAP);
    expect(out.truncated).toBe(true);
    // The full list is in the report file.
    expect(fs.readFileSync(path.join(dir, out.report!.path), "utf8").trim().split("\n")).toHaveLength(FINDINGS_CAP + 50);
  });

  it("ignores findings below minSeverity everywhere in the result", async () => {
    const { dir } = repo({ "src/a.txt": "TODO NOTE only a note\nTODO real\n" });
    const warn = await runCheck(dir, { tool: "t", ...jsonLines() });
    expect(warn.out.counts).toMatchObject({ total: 1, bySeverity: { warning: 1, note: 0 } });
    const note = await runCheck(dir, { tool: "t", ...jsonLines(), gate: { minSeverity: "note" } });
    expect(note.out.counts.total).toBe(2);
    const error = await runCheck(dir, { tool: "t", ...jsonLines(), gate: { minSeverity: "error" } });
    expect(error.out).toMatchObject({ status: "passed", counts: { total: 0 } });
  });

  it("exit-code format: a non-zero exit is one error finding, and the output is kept as the report", async () => {
    const { dir } = repo({});
    const bad = await runCheck(dir, {
      tool: "tsc",
      run: { command: NODE_BIN, args: ["-e", "console.log('boom'); process.exit(3)"] },
    });
    expect(bad.out).toMatchObject({ status: "failed", exitCode: 3, counts: { total: 1, new: 1 } });
    expect(bad.out.findings[0]).toMatchObject({ ruleId: "exit-code", message: "tsc exited with code 3" });
    expect(fs.readFileSync(path.join(dir, bad.out.report!.path), "utf8")).toContain("boom");
    const good = await runCheck(dir, { tool: "tsc", run: { command: NODE_BIN, args: ["-e", "0"] } });
    expect(good.out).toMatchObject({ status: "passed", exitCode: 0, report: null });
  });

  it("failOn: none always passes, and strict throws on failed", async () => {
    const { dir } = repo({ "src/a.txt": "TODO x\n" });
    const none = await runCheck(dir, { tool: "t", ...jsonLines(), gate: { failOn: "none" } });
    expect(none.out).toMatchObject({ status: "passed", counts: { total: 1 } });
    await expect(runCheck(dir, { tool: "t", ...jsonLines(), strict: true })).rejects.toThrow(/check "t" failed: 1 new, 1 total/);
  });
});

describe("check: error, never a silent pass", () => {
  it("a tool that crashes without a report is an error, with its stderr", async () => {
    const { dir } = repo({});
    const { out, issues } = await runCheck(dir, {
      tool: "biome",
      run: { command: NODE_BIN, args: ["-e", "console.error('segfault in rule engine'); process.exit(2)"] },
      report: { from: "stdout", format: "sarif" },
    });
    expect(out.status).toBe("error");
    expect(out.exitCode).toBe(2);
    expect(out.reason).toMatch(/empty sarif report \(exit 2\): segfault in rule engine/);
    expect(out.counts.total).toBe(0);
    expect(issues[0]).toMatchObject({ code: CHECK_FAILED, severity: "error" });
  });

  it("an unreadable report is an error and the raw bytes are still kept", async () => {
    const { dir } = repo({});
    const { out } = await runCheck(dir, {
      tool: "biome",
      run: { command: NODE_BIN, args: ["-e", "console.log('{not json')"] },
      report: { from: "stdout", format: "sarif" },
    });
    expect(out.status).toBe("error");
    expect(out.reason).toMatch(/could not be read.*not valid JSON/);
    expect(fs.readFileSync(path.join(dir, out.report!.path), "utf8")).toContain("{not json");
  });

  it("a missing report file is an error", async () => {
    const { dir } = repo({});
    const { out } = await runCheck(dir, {
      tool: "t",
      run: { command: NODE_BIN, args: ["-e", "0"] },
      report: { from: "file", path: "reports/none.xml", format: "junit" },
    });
    expect(out).toMatchObject({ status: "error", exitCode: 0 });
    expect(out.reason).toMatch(/wrote no report at reports\/none\.xml/);
  });

  it("a report left by an earlier run does not pass for this one", async () => {
    const { dir } = repo({});
    write(dir, { "reports/old.jsonl": "" });
    fs.writeFileSync(path.join(dir, "reports/old.jsonl"), `{"message":"old"}\n`);
    const { out } = await runCheck(dir, {
      tool: "t",
      run: { command: NODE_BIN, args: ["-e", "0"] },
      report: { from: "file", path: "reports/old.jsonl", format: "json-lines" },
    });
    expect(out.status).toBe("error");
    expect(out.reason).toMatch(/did not update the report/);
    expect(fs.existsSync(path.join(dir, "reports/old.jsonl"))).toBe(true);
  });

  it("a program that is not there is an error, raised as TOOL_NOT_FOUND", async () => {
    const { dir } = repo({});
    const { out, issues } = await runCheck(dir, { tool: "t", run: { command: "definitely-not-a-program-xyz" } });
    expect(out.status).toBe("error");
    expect(out.reason).toMatch(/was not found/);
    expect(issues[0]).toMatchObject({ code: "TOOL_NOT_FOUND" });
  });

  it("strict throws on error too", async () => {
    const { dir } = repo({});
    await expect(
      runCheck(dir, { tool: "t", run: { command: "definitely-not-a-program-xyz" }, strict: true }),
    ).rejects.toThrow(/could not run/);
  });

  it("a timeout is an error and takes the whole process tree with it", async () => {
    const { dir } = repo({});
    const pidFile = path.join(dir, "grandchild.pid");
    const script = `
      const { spawn } = require("child_process");
      const g = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
      setInterval(() => {}, 1000);`;
    const started = Date.now();
    const { out } = await runCheck(dir, {
      tool: "slow",
      run: { command: NODE_BIN, args: ["-e", script], timeout: "800ms" },
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(out.status).toBe("error");
    expect(out.reason).toMatch(/timed out after 800ms/);
    await expectDead(Number(fs.readFileSync(pidFile, "utf8")));
  });
});

async function expectDead(pid: number): Promise<void> {
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`process ${pid} is still running`);
}

describe("check: working directory rules", () => {
  it("refuses a cwd outside the workspace and outside this thread's worktrees", async () => {
    const { dir } = repo({});
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "fg-check-other-"));
    roots.push(other);
    await expect(runCheck(dir, { tool: "t", run: { command: NODE_BIN, args: ["-e", "0"], cwd: other } })).rejects.toThrow(/inside the run workspace/);
    await expect(runCheck(dir, { tool: "t", run: { command: NODE_BIN, args: ["-e", "0"], cwd: ".." } })).rejects.toThrow(/inside the run workspace/);
  });

  it("refuses a cwd that reaches out through a symlink", async () => {
    const { dir } = repo({});
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "fg-check-other-"));
    roots.push(other);
    fs.symlinkSync(other, path.join(dir, "link"));
    await expect(runCheck(dir, { tool: "t", run: { command: NODE_BIN, args: ["-e", "0"], cwd: "link" } })).rejects.toThrow(/inside the run workspace/);
  });

  it("allows a worktree this thread created, even outside the workspace", async () => {
    const { dir } = repo({ "src/a.txt": "TODO x\n" });
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), "fg-check-wt-"));
    roots.push(wt);
    fs.mkdirSync(path.join(wt, "src"));
    fs.writeFileSync(path.join(wt, "src/a.txt"), "TODO y\nTODO z\n");
    fs.copyFileSync(path.join(dir, "tool.cjs"), path.join(wt, "tool.cjs"));
    const state = { [WORKTREES_CHANNEL]: [{ path: wt, branch: "b", repo: dir }] };
    const { out } = await runCheck(dir, { tool: "t", ...jsonLines(), run: { command: NODE_BIN, args: ["tool.cjs"], cwd: wt } }, { state });
    expect(out.counts.total).toBe(2);
  });

  it("refuses a report path that escapes cwd", async () => {
    const { dir } = repo({});
    await expect(
      runCheck(dir, { tool: "t", run: { command: NODE_BIN, args: ["-e", "0"] }, report: { from: "file", path: "../escape.xml", format: "junit" } }),
    ).rejects.toThrow(/inside the working directory/);
  });
});

describe("check: baseline comparison in a temporary worktree", () => {
  const baseline = (ref: string, extra: Record<string, unknown> = {}) => ({ ref, ...extra });

  it("counts only findings absent from the base, and ignores moved code", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO keep me\nTODO twice\nTODO twice\n" });
    // head: a line inserted above (everything moves), one new TODO, one TODO "twice" more (3 vs 2).
    write(dir, { "src/a.txt": "intro\nTODO keep me\nTODO twice\nTODO twice\nTODO twice\nTODO brand new\n" });
    const { out, issues } = await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline(base) });
    expect(out.status).toBe("failed");
    expect(out.baseRef).toBe(base);
    expect(out.counts).toMatchObject({ total: 5, new: 2, fixed: 0 });
    expect(out.findings.filter((f) => f.new).map((f) => f.message).sort()).toEqual(["TODO brand new", "TODO twice"]);
    expect(out.findings.slice(0, 2).every((f) => f.new)).toBe(true);
    expect(issues[0]).toMatchObject({ code: CHECK_FAILED });
    expect(issues[0]!["message"]).toMatch(/2 new findings/);
    expect(strayWorktrees(dir)).toEqual([]);
  });

  it("passes when everything was already there, whatever the total", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\nTODO b\n" });
    write(dir, { "src/a.txt": "\n\nTODO b\nTODO a\n" });
    const { out, issues } = await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline(base) });
    expect(out).toMatchObject({ status: "passed", exitCode: 1, counts: { total: 2, new: 0, fixed: 0 } });
    expect(issues).toEqual([]);
  });

  it("counts what the change fixed", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\nTODO b\nTODO c\n" });
    write(dir, { "src/a.txt": "TODO b\n" });
    const { out } = await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline(base) });
    expect(out).toMatchObject({ status: "passed", counts: { total: 1, new: 0, fixed: 2 } });
  });

  it("failOn: any still fails on old findings with a baseline", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\n" });
    const { out } = await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline(base), gate: { failOn: "any" } });
    expect(out).toMatchObject({ status: "failed", counts: { total: 1, new: 0 } });
  });

  it("uses the same minSeverity on both sides", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO NOTE n\n" });
    write(dir, { "src/a.txt": "TODO NOTE n\nTODO NOTE n2\n" });
    const { out } = await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline(base) });
    expect(out).toMatchObject({ status: "passed", counts: { total: 0, new: 0, fixed: 0 } });
  });

  it("resolves a ref such as HEAD~1 and a branch name, and finds the tool in a subdirectory cwd", async () => {
    const { dir } = repo({ "pkg/src/a.txt": "TODO a\n", "pkg/tool.cjs": TOOL });
    write(dir, { "pkg/src/a.txt": "TODO a\nTODO b\n" });
    git(dir, "commit", "-aqm", "second");
    const { out } = await runCheck(dir, {
      tool: "t",
      run: { command: NODE_BIN, args: ["tool.cjs"], cwd: "pkg" },
      report: { from: "stdout", format: "json-lines" },
      baseline: baseline("HEAD~1"),
    });
    expect(out.counts).toMatchObject({ total: 2, new: 1 });
    expect(out.findings.find((f) => f.new)!.path).toBe("pkg/src/a.txt".replace("pkg/", ""));
    const viaBranch = await runCheck(dir, { tool: "t", ...jsonLines(), run: { command: NODE_BIN, args: ["tool.cjs"] }, baseline: baseline("main") });
    expect(viaBranch.out.status).toBe("passed");
  });

  it("runs baseline.install in the base worktree before the tool", async () => {
    const { dir, base } = repo({ "src/a.txt": "clean\n" });
    const marker = `require('fs').writeFileSync('installed.flag','1')`;
    // The base checkout has no src/ TODO files; the install step plants one, so the baseline has a finding.
    const plant = `require('fs').mkdirSync('src',{recursive:true});require('fs').writeFileSync('src/a.txt','TODO planted\\n');${marker}`;
    const { out } = await runCheck(dir, {
      tool: "t",
      ...jsonLines(),
      baseline: baseline(base, { install: [NODE_BIN, "-e", plant] }),
    });
    expect(out).toMatchObject({ status: "passed", counts: { total: 0, fixed: 1 } });
    expect(fs.existsSync(path.join(dir, "installed.flag"))).toBe(false);
  });

  it("is an error when the install fails, and still cleans up", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\n" });
    const { out } = await runCheck(dir, {
      tool: "t",
      ...jsonLines(),
      baseline: baseline(base, { install: [NODE_BIN, "-e", "console.error('lockfile out of date'); process.exit(1)"] }),
    });
    expect(out.status).toBe("error");
    expect(out.reason).toMatch(/baseline at .* could not be checked: baseline install failed \(exit 1\): lockfile out of date/);
    expect(strayWorktrees(dir)).toEqual([]);
  });

  it("is an error, not a pass, when the tool crashes at the base revision", async () => {
    const { dir } = repo({ "src/a.txt": "TODO a\n" });
    git(dir, "rm", "-q", "tool.cjs");
    git(dir, "commit", "-qm", "no tool at the base");
    const base = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "tool.cjs"), TOOL);
    const { out } = await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline(base) });
    expect(out.status).toBe("error");
    expect(out.reason).toMatch(/baseline at .* could not be checked/);
    expect(strayWorktrees(dir)).toEqual([]);
  });

  it("is an error for a ref that does not exist, and refuses refs that look like options", async () => {
    const { dir } = repo({ "src/a.txt": "TODO a\n" });
    const missing = await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline("no-such-ref") });
    expect(missing.out.status).toBe("error");
    expect(missing.out.reason).toMatch(/no-such-ref/);
    for (const ref of ["--output=/tmp/x", "-n", "a b", "main..HEAD", "x@{1}"]) {
      await expect(runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline(ref) })).rejects.toThrow(/invalid baseline ref/);
    }
    expect(strayWorktrees(dir)).toEqual([]);
  });

  it("removes the baseline directory once it is empty, and creates it under .flowgraph by default", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\n" });
    await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline(base) });
    expect(fs.existsSync(path.join(dir, ".flowgraph", "check-base"))).toBe(false);
  });

  it("renders the ref from state", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\n" });
    const { out } = await runCheck(dir, { tool: "t", ...jsonLines(), baseline: baseline("{{ state.baseRef }}") }, { state: { baseRef: base } });
    expect(out.baseRef).toBe(base);
    expect(out.status).toBe("passed");
  });

  it("puts the base worktree under runtime.worktrees.root when it is set, and refuses a link out of it", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\n" });
    const build = (root: string) =>
      checkNode.build({ graphName: "g", worktreeRoot: root }, { id: NODE }, CheckWithSchema.parse({ tool: "t", ...jsonLines(), baseline: baseline(base) }) as never);
    const ctx = {
      nodeId: NODE, nodeType: "check", attempt: 1, workspace: dir,
      meta: { runId: "r", threadId: THREAD, startedAt: "", graph: "g" }, config: {},
      logger: { debug() {}, info() {}, warn() {}, error() {} }, emit() {}, issue() {}, _input: {},
    } as unknown as NodeRunContext;
    const ok = (await build(".worktrees").run({}, ctx)) as unknown as { update: { outputs: Record<string, CheckResult> } };
    expect(ok.update.outputs[NODE]!.status).toBe("passed");
    // The baseline directory is removed again once it is empty.
    expect(fs.existsSync(path.join(dir, ".worktrees", ".check-base"))).toBe(false);
    // A `.check-base` that is a link out of the root is refused.
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "fg-check-elsewhere-"));
    roots.push(elsewhere);
    fs.symlinkSync(elsewhere, path.join(dir, ".worktrees", ".check-base"));
    await expect(build(".worktrees").run({}, ctx)).rejects.toThrow(/inside the worktree root/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});

describe("check: cancelling", () => {
  it("an abort during the baseline kills the tree and leaves no worktree behind", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\n" });
    const pidFile = path.join(dir, "install.pid");
    const hang = `
      const { spawn } = require("child_process");
      const g = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
      setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    const issues: Issue[] = [];
    const running = runCheck(
      dir,
      { tool: "t", ...jsonLines(), baseline: { ref: base, install: [NODE_BIN, "-e", hang] } },
      { signal: controller.signal, issues },
    );
    const settled = running.then(() => "completed", (e: unknown) => e);
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 50));
    expect(fs.existsSync(pidFile)).toBe(true);
    controller.abort();
    const result = await settled;
    expect(result).toBe(controller.signal.reason);
    await expectDead(Number(fs.readFileSync(pidFile, "utf8")));
    expect(strayWorktrees(dir)).toEqual([]);
    expect(issues).toEqual([]);
    // Nothing was kept: not the head report either.
    const artifactDir = path.join(dir, ".flowgraph", "artifacts", THREAD, NODE);
    expect(fs.existsSync(artifactDir) ? fs.readdirSync(artifactDir) : []).toEqual([]);
  });

  it("an abort before the node starts touches nothing", async () => {
    const { dir } = repo({ "src/a.txt": "TODO a\n" });
    const controller = new AbortController();
    controller.abort();
    await expect(runCheck(dir, { tool: "t", ...jsonLines() }, { signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(fs.existsSync(path.join(dir, ".flowgraph"))).toBe(false);
  });

  it("an abort while the head tool runs stops it", async () => {
    const { dir } = repo({});
    const controller = new AbortController();
    const running = runCheck(dir, { tool: "t", run: { command: NODE_BIN, args: ["-e", "setInterval(()=>{},1000)"] } }, { signal: controller.signal });
    const settled = running.then(() => "completed", (e: unknown) => e);
    setTimeout(() => controller.abort(), 200);
    expect(await settled).toBe(controller.signal.reason);
  });
});

describe("check: in a graph", () => {
  it("writes the result to state via output.to, so a router can read the status", async () => {
    const { dir, base } = repo({ "src/a.txt": "TODO a\n" });
    write(dir, { "src/a.txt": "TODO a\nTODO b\n" });
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "check-graph" },
      state: { channels: { lintResult: { type: "object" }, verdict: { type: "object" } } },
      nodes: [
        {
          id: "lint",
          type: "check",
          with: { tool: "t", ...jsonLines(), baseline: { ref: base }, output: { to: "lintResult" } },
        },
        { id: "fix", type: "shell", with: { command: NODE_BIN, args: ["-e", "console.log('fixing')"], output: { to: "verdict" } } },
        { id: "ship", type: "shell", with: { command: NODE_BIN, args: ["-e", "console.log('shipping')"], output: { to: "verdict" } } },
        {
          id: "gate",
          type: "router",
          with: {
            mode: "rules",
            routes: [
              { name: "passed", when: "{{ state.lintResult.status == 'passed' }}", to: "ship" },
              { name: "other", default: true, to: "fix" },
            ],
          },
        },
      ],
      edges: [
        { from: "START", to: "lint" },
        { from: "lint", to: "gate" },
        { from: "fix", to: "END" },
        { from: "ship", to: "END" },
      ],
      runtime: { checkpoint: { enabled: false, backend: "memory" } },
    } as unknown as GraphSpec;
    const run = await (await compileGraph(spec, { cwd: dir })).run({ threadId: "g1" });
    expect(run.error ?? run.status).toBe("completed");
    expect((run.state["lintResult"] as CheckResult).status).toBe("failed");
    expect(String((run.state["verdict"] as { stdout: string }).stdout)).toContain("fixing");
    expect((run.state["lintResult"] as CheckResult).report!.path).toContain(".flowgraph/artifacts/g1/lint/");
  });
});
