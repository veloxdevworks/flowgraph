/**
 * Run-scoped issue log.
 *
 * Every `ctx.issue()` appends one JSON line under
 * `<workspace>/.flowgraph/runs/<threadId|runId>/issues.jsonl`.
 * The key prefers `threadId` so HITL resume cycles accumulate in one file.
 */

import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { runScopedKey, sanitizeRunKey } from "./run-key.js";
import { isMapItemRoute } from "./routing-policy.js";

export type RunIssueSeverity = "warning" | "error";

export type RunIssue = {
  code: string;
  severity: RunIssueSeverity;
  message: string;
  impact?: string | undefined;
  remediation?: string | undefined;
  nodeId?: string | undefined;
  nodeType?: string | undefined;
  detail?: Record<string, unknown> | undefined;
  raisedAt: string;
};

/** Well-known issue codes used by built-in nodes. */
export const ISSUE_CODE = {
  TOOL_NOT_FOUND: "TOOL_NOT_FOUND",
  CAPTURE_FAILED: "CAPTURE_FAILED",
  OBJECTIVE_FAILED: "OBJECTIVE_FAILED",
  STEP_SKIPPED: "STEP_SKIPPED",
  BUDGET_EXCEEDED: "BUDGET_EXCEEDED",
  MAX_STEPS: "MAX_STEPS",
  ROUTE_EVAL_ERROR: "ROUTE_EVAL_ERROR",
  EDGE_GUARD_ERROR: "EDGE_GUARD_ERROR",
  ROUTER_GUARD_ERROR: "ROUTER_GUARD_ERROR",
  NO_MATCH: "NO_MATCH",
  ERROR_SWALLOWED: "ERROR_SWALLOWED",
  ERROR_ROUTED: "ERROR_ROUTED",
  AGENT_REPORTED: "AGENT_REPORTED",
  MEMORY_RECALL_FAILED: "MEMORY_RECALL_FAILED",
  MEMORY_NODE_TOOL_UNREADABLE: "MEMORY_NODE_TOOL_UNREADABLE",
  MEMORY_NODE_NOTES_FAILED: "MEMORY_NODE_NOTES_FAILED",
  CONTEXT_OVER_BUDGET: "CONTEXT_OVER_BUDGET",
  CONTEXT_SUMMARY_FAILED: "CONTEXT_SUMMARY_FAILED",
  CONTEXT_HISTORY_READ_ONLY: "CONTEXT_HISTORY_READ_ONLY",
  SANDBOX_DENIED: "SANDBOX_DENIED",
  GRAPH_CHANGED_SINCE_START: "GRAPH_CHANGED_SINCE_START",
} as const;

export type IssueInput = Omit<RunIssue, "raisedAt"> & { raisedAt?: string };

export const ISSUES_CHANNEL_CAP = 200;

export function issueDedupeKey(issue: Pick<RunIssue, "nodeId" | "code" | "message">): string {
  return `${issue.nodeId ?? ""}|${issue.code}|${issue.message}`;
}

export function dedupeIssues(issues: RunIssue[]): RunIssue[] {
  const seen = new Set<string>();
  const out: RunIssue[] = [];
  for (const issue of issues) {
    const key = issueDedupeKey(issue);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  return out;
}

/** The counts `run.end` carries: how many issues the run has recorded, by severity and by code. */
export type RunIssueSummary = {
  total: number;
  bySeverity: Partial<Record<RunIssueSeverity, number>>;
  byCode: Record<string, number>;
};

export function summarizeIssues(issues: ReadonlyArray<Pick<RunIssue, "code" | "severity">>): RunIssueSummary {
  const summary: RunIssueSummary = { total: issues.length, bySeverity: {}, byCode: {} };
  for (const issue of issues) {
    summary.bySeverity[issue.severity] = (summary.bySeverity[issue.severity] ?? 0) + 1;
    summary.byCode[issue.code] = (summary.byCode[issue.code] ?? 0) + 1;
  }
  return summary;
}

export function runIssuesPath(workspace: string, key: string): string {
  const safe = sanitizeRunKey(key);
  return join(workspace, ".flowgraph", "runs", safe, "issues.jsonl");
}

export function appendRunIssue(workspace: string, key: string, issue: RunIssue): void {
  const path = runIssuesPath(workspace, key);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(issue)}\n`, "utf8");
}

export function readRunIssues(workspace: string, key: string): RunIssue[] {
  const path = runIssuesPath(workspace, key);
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  const out: RunIssue[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as RunIssue;
      if (parsed && typeof parsed === "object" && typeof parsed.code === "string") {
        out.push(parsed);
      }
    } catch {
      // skip malformed lines
    }
  }
  return dedupeIssues(out);
}

export const runIssuesKey = runScopedKey;

/** What `{{ lastError }}` holds: the latest node failure that `on.error` routed or continued past. */
export type LastError = {
  nodeId: string;
  nodeType?: string | undefined;
  code: string;
  message: string;
  /** The node `on.error: route:` sent the run to; absent for `continue`. */
  routedTo?: string | undefined;
  at: string;
};

/**
 * The issue recorded when a node's failure is recovered by routing elsewhere
 * (`on.error: route:<node>` or a `node:error` hook that routes). The routed
 * node reads it as `{{ lastError }}` and in `issues`.
 */
export function errorRoutedIssue(
  nodeId: string,
  nodeType: string | undefined,
  error: { code: string; message: string },
  routedTo: string,
): RunIssue {
  return stampIssue(
    {
      code: ISSUE_CODE.ERROR_ROUTED,
      severity: "warning",
      message: `node "${nodeId}" failed and was routed to "${routedTo}": ${error.message}`,
      impact: `The node produced no result; the run continued at "${routedTo}".`,
      detail: { code: error.code, error: error.message, routedTo },
    },
    { nodeId, nodeType },
  );
}

/**
 * The latest recovered node failure among `issues`, for `{{ lastError }}`:
 * `ERROR_ROUTED` and `ERROR_SWALLOWED` issues, newest last. `null` when none.
 *
 * When several items of one map route, the lowest item index's route wins
 * (see `reduceRouting`), but the items record their issues in the order they
 * finish. `routing` (the `__routing` channel) names the winning item, so the
 * error read is the winning item's, not the item that happened to finish last.
 */
export function lastErrorOf(issues: ReadonlyArray<RunIssue> | undefined, routing?: unknown): LastError | null {
  if (!Array.isArray(issues)) return null;
  for (let i = issues.length - 1; i >= 0; i--) {
    const issue = issues[i];
    if (!isRecovered(issue)) continue;
    return toLastError(winningItemIssue(issues, i, routing) ?? issue);
  }
  return null;
}

function isRecovered(issue: RunIssue | undefined): issue is RunIssue {
  return !!issue && (issue.code === ISSUE_CODE.ERROR_ROUTED || issue.code === ISSUE_CODE.ERROR_SWALLOWED) && !!issue.nodeId;
}

/**
 * When `issues[newest]` is a map item's (`<map>[<i>]`) and the routing channel
 * holds that map's winning item route, the winner's ERROR_ROUTED issue,
 * searched back while the recovered issues are the map's items'.
 */
function winningItemIssue(issues: ReadonlyArray<RunIssue>, newest: number, routing: unknown): RunIssue | undefined {
  const item = /^(.*)\[\d+\]$/.exec(issues[newest]!.nodeId ?? "");
  if (!item || !routing || typeof routing !== "object") return undefined;
  const mapId = item[1]!;
  const route = (routing as Record<string, unknown>)[mapId];
  if (!isMapItemRoute(route)) return undefined;
  const winner = `${mapId}[${route.index}]`;
  for (let i = newest; i >= 0; i--) {
    const issue = issues[i];
    if (!isRecovered(issue)) continue;
    if (!issue.nodeId!.startsWith(`${mapId}[`)) return undefined;
    if (issue.nodeId === winner && issue.code === ISSUE_CODE.ERROR_ROUTED && issue.detail?.["routedTo"] === route.mapRoute) return issue;
  }
  return undefined;
}

function toLastError(issue: RunIssue): LastError {
  const detail = issue.detail ?? {};
  const message = typeof detail["error"] === "string" ? detail["error"] : issue.message;
  return {
    nodeId: issue.nodeId!,
    ...(issue.nodeType ? { nodeType: issue.nodeType } : {}),
    code: typeof detail["code"] === "string" ? detail["code"] : "NODE_ERROR",
    message,
    ...(typeof detail["routedTo"] === "string" ? { routedTo: detail["routedTo"] } : {}),
    at: issue.raisedAt,
  };
}

export function stampIssue(
  input: IssueInput,
  defaults: { nodeId?: string | undefined; nodeType?: string | undefined },
): RunIssue {
  return {
    code: input.code,
    severity: input.severity,
    message: input.message,
    raisedAt: input.raisedAt ?? new Date().toISOString(),
    ...(input.impact ? { impact: input.impact } : {}),
    ...(input.remediation ? { remediation: input.remediation } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
    nodeId: input.nodeId ?? defaults.nodeId,
    nodeType: input.nodeType ?? defaults.nodeType,
  };
}

/**
 * The error-severity issue a failed run carries, so the issue log, `run.issue` and the run's issue
 * counts say why it stopped. Code and message come from the error; `nodeId` names the failing node
 * when there is one.
 */
export function runFailureIssue(
  error: { code: string; message: string },
  where: { nodeId?: string | undefined; nodeType?: string | undefined } = {},
): RunIssue {
  return stampIssue(
    {
      code: error.code,
      severity: "error",
      message: error.message,
      impact: "The run stopped with this error.",
    },
    where,
  );
}

/**
 * Whether `issues` already say this failure: an error-severity issue with the same message, on the same
 * node when both name one (a routing failure records its own issue before the run fails).
 */
export function reportsFailure(issues: ReadonlyArray<RunIssue>, failure: RunIssue): boolean {
  return issues.some((i) => i.severity === "error" && i.message === failure.message && (!i.nodeId || !failure.nodeId || i.nodeId === failure.nodeId));
}
