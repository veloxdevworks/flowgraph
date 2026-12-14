/**
 * What happens when a node (or a map item) fails: `node:error` hooks first,
 * then the node's declared `on.error` policy (`fail | continue | route:<node>`).
 * Plain nodes and map items share this; each caller turns the outcome into
 * its own LangGraph update (a `Command` goto, or a map's routing channel).
 */

import type { RunMeta } from "../context.js";
import type { HookBus } from "../hooks/bus.js";
import { errorInfo } from "./error-info.js";
import { errorRoutedIssue, stampIssue, type RunIssue } from "./run-issues.js";

export type ErrorInfo = ReturnType<typeof errorInfo>;

/** Who chose the recovery: a `node:error` hook or the node's `on.error`. */
export type ErrorDecisionSource = "hook" | "policy";

export type ErrorDecision =
  | { action: "fail"; source: ErrorDecisionSource }
  | { action: "continue"; source: ErrorDecisionSource }
  | { action: "route"; to: string; source: ErrorDecisionSource };

export type ErrorPolicyOutcome<T> =
  /** Nothing recovered the error: the caller rethrows `error` (the retry's, after a failed hook retry). */
  | { kind: "fail"; source: ErrorDecisionSource; error: unknown }
  /** Swallowed: the node produced no result; `issue` is ERROR_SWALLOWED. */
  | { kind: "continue"; source: ErrorDecisionSource; issue: RunIssue }
  /** Routed to `to` (`"END"` included); `issue` is ERROR_ROUTED. */
  | { kind: "route"; source: ErrorDecisionSource; to: string; issue: RunIssue }
  /** A hook asked for a retry and it succeeded. */
  | { kind: "retried"; value: T };

export interface ErrorPolicySite<T> {
  /** The failing node, or a map item (`map[3]`). Issues carry this id. */
  nodeId: string;
  nodeType: string;
  /** The declared `on.error`. */
  policy: string | undefined;
  /**
   * `node:error` hooks to consult. Leave out when hooks may not handle the
   * error (a flow `fail` that only a declared route may catch).
   */
  hooks?: {
    bus: HookBus;
    state: Record<string, unknown>;
    run: RunMeta;
    /** The identity hooks see (`where:` matches against it). */
    payload: { nodeId: string; nodeType: string };
  } | undefined;
  /** Runs the node again when a hook asks for a retry. */
  retry?: (() => Promise<T>) | undefined;
  /**
   * Throws when a failed retry's error must not be recovered (an interrupt, a
   * flow `fail`, a routing failure), as the caller does for the first error.
   */
  screen?: ((err: unknown) => void) | undefined;
  /** The `node.error` event payload for a decision. */
  errorEvent(decision: ErrorDecision, info: ErrorInfo): Record<string, unknown>;
  /** ERROR_SWALLOWED wording for a `continue` decision (`error` is the failure as an Error). */
  swallowed(decision: ErrorDecision & { action: "continue" }, info: ErrorInfo, error: Error): { message: string; impact: string; nodeType?: string };
  emit(type: "node.error" | "node.retry" | "run.issue", payload: unknown): void;
  /** Persist a recovery issue next to the checkpointed one. */
  record(issue: RunIssue): void;
}

/** The declared `on.error` as a decision. */
function policyDecision(policy: string | undefined): ErrorDecision {
  if (policy === "continue") return { action: "continue", source: "policy" };
  if (policy?.startsWith("route:")) return { action: "route", to: policy.slice(6), source: "policy" };
  return { action: "fail", source: "policy" };
}

/**
 * Apply hooks and `on.error` to `err`. Hook `fail` / `continue` (or `veto`) /
 * `route` decide directly; a hook `retry` re-runs the node through
 * `site.retry`, and if that fails too the declared policy decides on the
 * retry's error; otherwise the declared policy decides.
 */
export async function applyErrorPolicy<T>(err: unknown, site: ErrorPolicySite<T>): Promise<ErrorPolicyOutcome<T>> {
  const error = err instanceof Error ? err : new Error(String(err));
  let decision: ErrorDecision | undefined;
  if (site.hooks?.bus.has("node:error")) {
    const r = await site.hooks.bus.run("node:error", {
      state: site.hooks.state,
      run: site.hooks.run,
      payload: { ...site.hooks.payload, error },
    });
    const c = r.control;
    if (c?.kind === "fail") decision = { action: "fail", source: "hook" };
    else if (c?.kind === "continue" || c?.kind === "veto") decision = { action: "continue", source: "hook" };
    else if (c?.kind === "route") decision = { action: "route", to: c.to, source: "hook" };
    else if (c?.kind === "retry" && site.retry) {
      site.emit("node.retry", { nodeId: site.nodeId, reason: "hook" });
      try {
        return { kind: "retried", value: await site.retry() };
      } catch (retryErr) {
        // The retry's own failure goes to the declared policy; hooks are not asked again.
        site.screen?.(retryErr);
        return applyErrorPolicy(retryErr, { ...site, hooks: undefined, retry: undefined });
      }
    }
  }
  // A hook saw the error as an Error; the declared policy reports what was thrown.
  const info = errorInfo(decision ? error : err, "NODE_ERROR");
  decision ??= policyDecision(site.policy);
  site.emit("node.error", site.errorEvent(decision, info));
  if (decision.action === "fail") return { kind: "fail", source: decision.source, error: err };
  const issue = decision.action === "route"
    ? errorRoutedIssue(site.nodeId, site.nodeType, info, decision.to)
    : swallowedIssue(site, decision, info, error);
  site.emit("run.issue", issue);
  try { site.record(issue); } catch { /* the issue is also checkpointed */ }
  return decision.action === "route"
    ? { kind: "route", source: decision.source, to: decision.to, issue }
    : { kind: "continue", source: decision.source, issue };
}

function swallowedIssue<T>(site: ErrorPolicySite<T>, decision: ErrorDecision & { action: "continue" }, info: ErrorInfo, error: Error): RunIssue {
  const { message, impact, nodeType } = site.swallowed(decision, info, error);
  return stampIssue(
    { code: "ERROR_SWALLOWED", severity: "warning", message, impact, detail: { code: info.code, error: info.message } },
    { nodeId: site.nodeId, nodeType: nodeType ?? site.nodeType },
  );
}
