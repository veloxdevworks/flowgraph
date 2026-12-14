/**
 * Approval policies by tool category (node `approvals`, `config.defaults.approvals`,
 * the host's `runConfig.approvals`, and the legacy `with.permission: ask`).
 *
 * A policy is resolved to one mode per category. Policies combine per
 * category and the strictest wins (`deny` > `ask` > `allow`), so a node can
 * tighten what the graph or host set, never loosen it. Approvals sit inside
 * the node's sandbox profile: the gate checks the profile first, and an
 * approval never lets a call through that the profile refuses.
 */

import { ApprovalPolicySchema, TOOL_CATEGORIES, type ApprovalMode, type ApprovalPolicy, type ToolCategory } from "@flowgraph/spec";

export type { ApprovalMode, ApprovalPolicy, ToolCategory };

/** One mode per category. */
export type ResolvedApprovals = Readonly<Record<ToolCategory, ApprovalMode>>;

/**
 * How the gate classifies a tool call: a category, `neutral` (never needs an
 * approval: a provider's bookkeeping tools, flowgraph tools registered with
 * `approval: "exempt"`), or undefined (a provider tool flowgraph does not know).
 */
export type ToolApprovalClass = ToolCategory | "neutral" | undefined;

const RANK: Record<ApprovalMode, number> = { allow: 0, ask: 1, deny: 2 };

const uniform = (mode: ApprovalMode): ResolvedApprovals =>
  Object.fromEntries(TOOL_CATEGORIES.map((c) => [c, mode])) as Record<ToolCategory, ApprovalMode>;

/** Every category allowed: the default when nothing sets a policy. */
export const ALLOW_ALL: ResolvedApprovals = uniform("allow");

function isResolved(value: unknown): value is ResolvedApprovals {
  return !!value && typeof value === "object" && TOOL_CATEGORIES.every((c) => typeof (value as Record<string, unknown>)[c] === "string");
}

/** A policy as one mode per category: a blanket mode covers every category; an unset category is `allow`. */
export function expandApprovalPolicy(policy: ApprovalPolicy | ResolvedApprovals | undefined, where = "approvals"): ResolvedApprovals {
  if (policy === undefined) return ALLOW_ALL;
  const parsed = ApprovalPolicySchema.safeParse(policy);
  if (!parsed.success) {
    throw Object.assign(
      new Error(`${where}: invalid approval policy ${JSON.stringify(policy)}; use allow, ask or deny, or a map of tool categories (${TOOL_CATEGORIES.join(", ")}) to those modes`),
      { code: "APPROVALS_INVALID", retryable: false },
    );
  }
  const value = parsed.data;
  if (typeof value === "string") return uniform(value);
  return Object.fromEntries(TOOL_CATEGORIES.map((c) => [c, value[c] ?? "allow"])) as Record<ToolCategory, ApprovalMode>;
}

/** Combine policies per category; the strictest mode wins. */
export function mergeApprovalPolicies(...policies: ReadonlyArray<ApprovalPolicy | ResolvedApprovals | undefined>): ResolvedApprovals {
  const out: Record<ToolCategory, ApprovalMode> = { ...ALLOW_ALL };
  for (const policy of policies) {
    if (policy === undefined) continue;
    const resolved = isResolved(policy) ? policy : expandApprovalPolicy(policy);
    for (const c of TOOL_CATEGORIES) if (RANK[resolved[c]] > RANK[out[c]]) out[c] = resolved[c];
  }
  return out;
}

/**
 * The policy an agent node runs under: the host's, the graph default and
 * the node's, plus a blanket `ask` when the node's legacy `with.permission`
 * (or the host's default for it) is `ask`.
 */
export function agentApprovals(o: {
  host?: ApprovalPolicy | ResolvedApprovals | undefined;
  graph?: ApprovalPolicy | undefined;
  node?: ApprovalPolicy | undefined;
  permission?: "auto" | "ask" | "deny" | undefined;
}): ResolvedApprovals {
  return mergeApprovalPolicies(o.host, o.graph, o.node, o.permission === "ask" ? "ask" : undefined);
}

/** Categories set to `ask` or `deny`. */
export function restrictedCategories(policy: ResolvedApprovals): ToolCategory[] {
  return TOOL_CATEGORIES.filter((c) => policy[c] !== "allow");
}

/** Whether any category asks or refuses. */
export function hasRestrictions(policy: ResolvedApprovals): boolean {
  return restrictedCategories(policy).length > 0;
}

/** `shell: ask, write: deny` (only the categories that ask or refuse). */
export function describeApprovals(policy: ResolvedApprovals, only?: readonly ToolCategory[]): string {
  return restrictedCategories(policy)
    .filter((c) => !only || only.includes(c))
    .map((c) => `${c}: ${policy[c]}`)
    .join(", ");
}

/**
 * The mode for a call of class `cls`. A neutral tool is allowed. A tool of
 * unknown category gets the policy's mode when every category has the same
 * one (it would get it whatever its category); otherwise "unknown", which
 * the gate refuses.
 */
export function approvalModeFor(policy: ResolvedApprovals, cls: ToolApprovalClass): ApprovalMode | "unknown" {
  if (cls === "neutral") return "allow";
  if (cls !== undefined) return policy[cls];
  const modes = new Set(TOOL_CATEGORIES.map((c) => policy[c]));
  return modes.size === 1 ? [...modes][0]! : "unknown";
}

/** `mcpServers` entries that name a `category` for their tools. */
export function mcpServerCategories(servers: Readonly<Record<string, unknown>> | undefined): Record<string, ToolCategory> {
  const out: Record<string, ToolCategory> = {};
  for (const [name, def] of Object.entries(servers ?? {})) {
    const category = def && typeof def === "object" ? (def as { category?: unknown }).category : undefined;
    if (typeof category === "string" && (TOOL_CATEGORIES as readonly string[]).includes(category)) out[name] = category as ToolCategory;
  }
  return out;
}

const PREVIEW_MAX = 500;

function firstString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = args[k];
    if (typeof v === "string" && v) return v.length > PREVIEW_MAX ? `${v.slice(0, PREVIEW_MAX)}…` : v;
  }
  return undefined;
}

/**
 * What a reviewer most needs to see, when the arguments carry it: the
 * command of a shell call, the path of a file read or write, the URL and
 * host of a network call.
 */
export function approvalPreview(category: ToolApprovalClass, args: unknown): Record<string, string> | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const a = args as Record<string, unknown>;
  if (category === "shell") {
    const command = firstString(a, "command", "cmd", "script");
    return command ? { command } : undefined;
  }
  if (category === "read" || category === "write") {
    const path = firstString(a, "path", "file_path", "notebook_path", "file");
    return path ? { path } : undefined;
  }
  if (category === "network") {
    const url = firstString(a, "url", "uri");
    let host = firstString(a, "host", "hostname");
    if (url && !host) {
      try {
        host = new URL(url).host || undefined;
      } catch {
        // Not a URL; show it as given.
      }
    }
    return url || host ? { ...(url ? { url } : {}), ...(host ? { host } : {}) } : undefined;
  }
  return undefined;
}

/**
 * A reviewer's answer to an approval interrupt. Only `true` or `{ approved:
 * true }` approves; anything else (an empty object, a raw string, a bare
 * webhook POST) is a denial, so an ambiguous resume never authorizes a call.
 * A `reason` given with the answer is kept for the denial message.
 */
export function parseApprovalAnswer(answer: unknown): { approved: boolean; reason?: string } {
  if (typeof answer === "boolean") return { approved: answer };
  if (!answer || typeof answer !== "object") return { approved: false };
  const a = answer as { approved?: unknown; reason?: unknown };
  const reason = typeof a.reason === "string" && a.reason.trim() ? a.reason.trim().slice(0, 2000) : undefined;
  return { approved: a.approved === true, ...(reason ? { reason } : {}) };
}
