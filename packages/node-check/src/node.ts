/**
 * Built-in node type: `check`
 *
 * A deterministic quality gate. It runs a tool (a linter, a test runner, an analyzer), reads the
 * tool's report into one findings shape, optionally compares it with the same tool run at a base
 * revision so only NEW findings count, and returns a `status` a graph can route on.
 *
 * `status`:
 *  - `passed`: the tool ran, its report was read, and the gate found nothing to block on
 *  - `failed`: the gate found blocking findings. A raised `CHECK_FAILED` issue; the run goes on
 *    unless `with.strict: true`
 *  - `error`: the check could not be made (crash, timeout, missing or unreadable report, bad
 *    baseline). Nothing was decided, so it is never reported as `passed`
 *
 * A non-zero exit is not an error when a report was produced: linters exit 1 on findings.
 * Report bytes never enter state. The raw report is a file under
 * `.flowgraph/artifacts/<threadKey>/<nodeId>/`, described by `result.report`.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { renderDeep } from "@flowgraph/expr";
import type { Artifact } from "@flowgraph/spec";
import {
  applyOutput,
  artifactDir,
  assertSandboxArgv,
  DEFAULT_INHERITED_ENV,
  defineNode,
  describeArtifactFile,
  ISSUE_CODE,
  nodePolicyOf,
  parseDuration,
  pickHostEnv,
  runScopedKey,
  sandboxesOf,
  secretScope,
  usableWorktreePaths,
  assertHostExecAllowed,
  type BuildContext,
  type CompiledNode,
  type NodeResult,
  type NodeRunContext,
} from "@flowgraph/core";
import { CheckWithSchema, type CheckWith } from "./schema.js";
import { addBaseWorktree, isInside, validateRef, type BaseWorktree } from "./git.js";
import { runProcess } from "./process.js";
import { exitCodeFindings, parseReport } from "./parsers.js";
import { atLeast, compareFindings, countBySeverity, gateStatus, orderFindings, type FailOn } from "./compare.js";
import type { CheckResult, RawFinding, ReportFormat, Severity } from "./types.js";

/** Run issue code for a check that failed or could not run. */
export const CHECK_FAILED = "CHECK_FAILED";

export const FINDINGS_CAP = 200;
const DEFAULT_TIMEOUT = "10m";
/** Reports (SARIF in particular) can be large: this is per stream, in characters. */
const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 64 * 1024 * 1024;

type ReportSpec = { from: "stdout" | "file"; path?: string; format: ReportFormat };

type ToolRun =
  | { ok: true; findings: RawFinding[]; exitCode: number | null; reportText: string }
  | { ok: false; reason: string; exitCode: number | null; reportText: string };

const REPORT_EXT: Record<ReportFormat, { ext: string; mime: string }> = {
  sarif: { ext: "sarif", mime: "application/sarif+json" },
  junit: { ext: "xml", mime: "application/xml" },
  "json-lines": { ext: "jsonl", mime: "application/x-ndjson" },
  "exit-code": { ext: "txt", mime: "text/plain" },
};

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tail(text: string, n = 300): string {
  const t = text.trim();
  return t.length > n ? `…${t.slice(-n)}` : t;
}

function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function toArg(value: unknown, where: string): string {
  if (value !== null && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      throw Object.assign(new Error(`${where}: argument cannot be serialized as JSON`), { retryable: false });
    }
  }
  return String(value);
}

/** The roots a working directory may sit in: the run workspace, worktrees this thread created, and worktrees a parent handed down (`inheritWorktrees`). */
function allowedRoots(state: Record<string, unknown>, workspace: string): string[] {
  return [workspace, ...usableWorktreePaths(state)];
}

async function assertCwdAllowed(cwd: string, roots: string[], where: string): Promise<void> {
  for (const root of roots) if (await isInside(cwd, root)) return;
  throw new Error(`${where}: cwd "${cwd}" must be inside the run workspace or a worktree this thread created.`);
}

interface RunSetup {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal | undefined;
  tool: string;
  report: ReportSpec;
  where: string;
}

/**
 * Run the tool once in `cwd` and read its report. A tool that crashed, timed out, or left no
 * readable report comes back as `ok: false`; cancelling the run rejects.
 */
async function runTool(setup: RunSetup, cwd: string): Promise<ToolRun> {
  const { report } = setup;
  let reportFile: string | undefined;
  let before: { mtimeMs: number; ino: number; size: number } | undefined;
  if (report.from === "file") {
    reportFile = path.resolve(cwd, report.path!);
    if (!(await isInside(reportFile, cwd))) {
      throw new Error(`${setup.where}: report.path "${report.path}" must be inside the working directory.`);
    }
    // A report left by an earlier run must not pass for this one. It is never deleted: the path
    // is authored, and a wrong one should not cost a source file.
    before = await fs.stat(reportFile).then((s) => ({ mtimeMs: s.mtimeMs, ino: s.ino, size: s.size }), () => undefined);
  }

  const out = await runProcess({
    command: setup.command,
    args: setup.args,
    cwd,
    env: setup.env,
    timeoutMs: setup.timeoutMs,
    signal: setup.signal,
    maxBuffer: MAX_BUFFER,
  });
  const fail = (reason: string, reportText = ""): ToolRun => ({ ok: false, reason, exitCode: out.exitCode, reportText });

  if (out.spawnError) {
    const code = out.spawnError.code;
    return fail(
      code === "ENOENT"
        ? `"${setup.command}" was not found (or the working directory does not exist)`
        : `could not start "${setup.command}": ${out.spawnError.message}`,
    );
  }
  if (out.timedOut) return fail(`${setup.tool} timed out after ${setup.timeoutMs}ms`);
  if (out.overflow) return fail(`${setup.tool} wrote more than ${MAX_BUFFER} characters to ${out.overflow}`);

  const exitNote = out.exitCode === 0 ? "" : out.exitCode === null ? " (killed by a signal)" : ` (exit ${out.exitCode})`;
  const why = (what: string): string => {
    const detail = tail(out.stderr) || tail(out.stdout);
    return `${setup.tool} ${what}${exitNote}${detail ? `: ${detail}` : ""}`;
  };

  if (report.format === "exit-code") {
    const log = [out.stdout, out.stderr].filter((s) => s.trim() !== "").join("\n--- stderr ---\n");
    if (out.exitCode === null) return fail(why("was terminated"), log);
    return { ok: true, findings: exitCodeFindings(setup.tool, out.exitCode), exitCode: out.exitCode, reportText: log };
  }

  let text: string;
  if (reportFile !== undefined) {
    let st;
    try {
      st = await fs.stat(reportFile);
    } catch {
      return fail(why(`wrote no report at ${report.path}`));
    }
    if (!st.isFile()) return fail(why(`report ${report.path} is not a file`));
    if (before && before.mtimeMs === st.mtimeMs && before.ino === st.ino && before.size === st.size) {
      return fail(why(`did not update the report at ${report.path}`));
    }
    if (st.size > MAX_REPORT_BYTES) return fail(why(`report ${report.path} is larger than ${MAX_REPORT_BYTES} bytes`));
    text = await fs.readFile(reportFile, "utf8");
  } else {
    text = out.stdout;
  }
  if (out.exitCode === null) return fail(why("was terminated"), text);
  // An empty json-lines report is zero findings, but only from a tool that says it succeeded:
  // one that exited non-zero and printed nothing most likely crashed.
  if (text.trim() === "" && (report.format !== "json-lines" || out.exitCode !== 0)) {
    return fail(why(`produced an empty ${report.format} report`), text);
  }
  try {
    return { ok: true, findings: parseReport(report.format, text, { cwd }), exitCode: out.exitCode, reportText: text };
  } catch (err) {
    return fail(why(`produced a report that could not be read (${errMessage(err)})`), text);
  }
}

export const checkNode = defineNode<CheckWith>({
  type: "check",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: CheckWithSchema as any,
  capabilities: { sideEffecting: true, stopsOnTimeout: true },

  build(buildCtx: BuildContext, nodeSpec: Record<string, unknown>, config: CheckWith): CompiledNode {
    return {
      contract: {},
      capabilities: { sideEffecting: true, stopsOnTimeout: true },

      async run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult> {
        const nodeId = String(nodeSpec["id"] ?? ctx.nodeId);
        const where = `check node "${nodeId}"`;
        const startedAt = Date.now();
        const scope = {
          state,
          input: (ctx as NodeRunContext & { _input?: Record<string, unknown> })._input ?? {},
          config: ctx.config,
          run: ctx.meta,
          secret: secretScope(ctx),
        };
        ctx.signal?.throwIfAborted();
        assertHostExecAllowed(nodePolicyOf(ctx), "check", where);

        const tool = String(renderDeep(config.tool, scope));
        const run = config.run;
        const args = (run.args ?? []).map((a) => toArg(renderDeep(a, scope), where));
        const cwd = path.resolve(ctx.workspace, run.cwd ? String(renderDeep(run.cwd, scope)) : ctx.workspace);
        await assertCwdAllowed(cwd, allowedRoots(state, ctx.workspace), where);
        const renderedEnv = run.env ? (renderDeep(run.env, scope) as Record<string, unknown>) : {};
        const env: NodeJS.ProcessEnv = {
          ...pickHostEnv(DEFAULT_INHERITED_ENV),
          ...Object.fromEntries(Object.entries(renderedEnv).map(([k, v]) => [k, String(v)])),
        };
        const timeoutMs = parseDuration(run.timeout ?? DEFAULT_TIMEOUT);
        const report: ReportSpec = {
          from: config.report?.from ?? "stdout",
          ...(config.report?.path !== undefined ? { path: String(renderDeep(config.report.path, scope)) } : {}),
          format: config.report?.format ?? "exit-code",
        };
        const minSeverity: Severity = config.gate?.minSeverity ?? "warning";
        const failOn: FailOn = config.gate?.failOn ?? (config.baseline ? "new" : "any");

        let baseRef: string | undefined;
        let installArgv: string[] | undefined;
        if (config.baseline) {
          baseRef = String(renderDeep(config.baseline.ref, scope)).trim();
          validateRef(baseRef, where);
          installArgv = config.baseline.install?.map((a, i) => (i === 0 ? a : toArg(renderDeep(a, scope), where)));
        }

        const sandboxes = sandboxesOf(ctx);
        if (sandboxes.length > 0) {
          assertSandboxArgv(sandboxes, [run.command, ...args], cwd, where);
          if (installArgv) assertSandboxArgv(sandboxes, installArgv, cwd, `${where} baseline.install`);
        }

        const setup: RunSetup = {
          command: run.command,
          args,
          env,
          timeoutMs,
          signal: ctx.signal,
          tool,
          report,
          where,
        };

        const outcome = (
          status: CheckResult["status"],
          parts: Partial<CheckResult> & { exitCode: number | null },
        ): CheckResult => ({
          status,
          tool,
          counts: { total: 0, new: 0, fixed: 0, bySeverity: { error: 0, warning: 0, note: 0 } },
          findings: [],
          truncated: false,
          report: null,
          ...(baseRef !== undefined ? { baseRef } : {}),
          reason: null,
          durationMs: Date.now() - startedAt,
          ...parts,
        });

        const head = await runTool(setup, cwd);
        let reportArtifact: Artifact | null = null;
        let reportPath: string | undefined;
        let result: CheckResult;
        try {
          if (head.reportText.trim() !== "") {
            // The run's root, not a child workspace or worktree: the parent resolves the path there.
            const artifactRoot = ctx.artifactRoot ?? ctx.workspace;
            const dir = artifactDir(
              artifactRoot,
              runScopedKey({
                ...(ctx.meta?.threadId ? { threadId: ctx.meta.threadId } : {}),
                ...(ctx.meta?.runId ? { runId: ctx.meta.runId } : {}),
              }),
              nodeId,
            );
            await fs.mkdir(dir, { recursive: true });
            const kind = REPORT_EXT[report.format];
            reportPath = path.join(dir, `${timestampSlug()}-report.${kind.ext}`);
            await fs.writeFile(reportPath, head.reportText, "utf8");
            reportArtifact = await describeArtifactFile(artifactRoot, reportPath, {
              mimeType: kind.mime,
              meta: { tool, format: report.format },
            });
          }

          if (!head.ok) {
            result = outcome("error", { exitCode: head.exitCode, report: reportArtifact, reason: head.reason });
          } else {
            let base: RawFinding[] | undefined;
            let baseError: string | undefined;
            if (config.baseline && baseRef !== undefined) {
              const baseline = await runBaseline(ctx, buildCtx.worktreeRoot, setup, cwd, baseRef, installArgv, nodeId, where);
              if (baseline.ok) base = baseline.findings.filter((f) => atLeast(f.severity, minSeverity));
              else baseError = baseline.reason;
            }
            if (baseError !== undefined) {
              result = outcome("error", {
                exitCode: head.exitCode,
                report: reportArtifact,
                reason: `baseline at ${baseRef} could not be checked: ${baseError}`,
              });
            } else {
              const kept = head.findings.filter((f) => atLeast(f.severity, minSeverity));
              const cmp = compareFindings(kept, base);
              const counts = {
                total: kept.length,
                new: cmp.newCount,
                fixed: cmp.fixed,
                bySeverity: countBySeverity(kept),
              };
              const ordered = orderFindings(cmp.findings);
              result = outcome(gateStatus(failOn, counts), {
                exitCode: head.exitCode,
                counts,
                findings: ordered.slice(0, FINDINGS_CAP),
                truncated: ordered.length > FINDINGS_CAP,
                report: reportArtifact,
              });
            }
          }
          result.durationMs = Date.now() - startedAt;
          // A cancel can land after the tool finished: the run is aborted, so what it kept goes too.
          if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error("Aborted");
        } catch (err) {
          if (reportPath) await fs.rm(reportPath, { force: true }).catch(() => undefined);
          throw err;
        }

        if (result.status === "failed") {
          const blocking = failOn === "new" ? result.counts.new : result.counts.total;
          ctx.issue({
            code: CHECK_FAILED,
            severity: "warning",
            message: `check "${tool}" failed: ${blocking} ${failOn === "new" ? "new " : ""}finding${blocking === 1 ? "" : "s"} at ${minSeverity} or above`,
            impact: "The change does not meet this quality gate.",
            detail: { tool, status: result.status, counts: result.counts, ...(baseRef ? { baseRef } : {}) },
          });
          ctx.logger.warn(`check: ${tool} failed`, { counts: result.counts });
        } else if (result.status === "error") {
          ctx.issue({
            code: head.ok === false && /was not found/.test(result.reason ?? "") ? ISSUE_CODE.TOOL_NOT_FOUND : CHECK_FAILED,
            severity: "error",
            message: `check "${tool}" could not run: ${result.reason}`,
            impact: "Nothing was checked, so this is not a pass.",
            detail: { tool, status: result.status, exitCode: result.exitCode },
          });
          ctx.logger.warn(`check: ${tool} could not run`, { reason: result.reason });
        }

        if (config.strict && result.status !== "passed") {
          throw new Error(
            result.status === "error"
              ? `check "${tool}" could not run: ${result.reason}`
              : `check "${tool}" failed: ${result.counts.new} new, ${result.counts.total} total findings`,
          );
        }
        ctx.emit("node.output", result);
        return { update: applyOutput(config.output, result, { nodeId, scope }) };
      },
    };
  },
});

/** Run the same tool at `ref` in a temporary detached worktree, and always remove the worktree. */
async function runBaseline(
  ctx: NodeRunContext,
  worktreeRoot: string | undefined,
  setup: RunSetup,
  headCwd: string,
  ref: string,
  installArgv: string[] | undefined,
  nodeId: string,
  where: string,
): Promise<ToolRun> {
  let wt: BaseWorktree | undefined;
  try {
    // Under the worktree root, as the `worktree` node's paths are: runtime.worktrees.root, default the workspace.
    const root = worktreeRoot ? path.resolve(ctx.workspace, worktreeRoot) : ctx.workspace;
    const parent = worktreeRoot ? path.join(root, ".check-base") : path.join(root, ".flowgraph", "check-base");
    if (!(await isInside(parent, root))) {
      throw new Error(`${where}: baseline worktrees must be inside the worktree root "${root}".`);
    }
    try {
      wt = await addBaseWorktree({ cwd: headCwd, ref, parent, name: nodeId.replace(/[^A-Za-z0-9._-]+/g, "_"), where });
    } catch (err) {
      if (ctx.signal?.aborted) throw ctx.signal.reason ?? err;
      return { ok: false, reason: errMessage(err), exitCode: null, reportText: "" };
    }
    if (installArgv) {
      const [command, ...args] = installArgv;
      const install = await runProcess({
        command: command!,
        args,
        cwd: wt.root,
        env: setup.env,
        timeoutMs: setup.timeoutMs,
        signal: setup.signal,
        maxBuffer: MAX_BUFFER,
      });
      if (install.spawnError || install.timedOut || install.exitCode !== 0) {
        const detail = install.spawnError?.message ?? (install.timedOut ? "timed out" : `exit ${install.exitCode}`);
        return { ok: false, reason: `baseline install failed (${detail}): ${tail(install.stderr)}`, exitCode: install.exitCode, reportText: "" };
      }
    }
    return await runTool({ ...setup, tool: `${setup.tool} (baseline)` }, wt.cwd);
  } finally {
    // Runs on abort and timeout too. It is not tied to the run's signal, so it finishes.
    if (wt) await wt.remove();
  }
}
