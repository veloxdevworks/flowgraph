/**
 * Approval settings a provider cannot enforce (APPROVAL_UNSUPPORTED).
 *
 * Approval policies (node `approvals`, the graph's and host's, and the
 * legacy `with.permission: ask`) and `agent:beforeToolCall` hooks run in
 * `checkToolCall`. Every tool that goes through `invokeTool` passes it; a
 * provider's own tools (Claude Read/Edit/Bash pre-approved through
 * `allowedTools`, or all of them under a `permissionMode` that skips
 * `canUseTool`; Cursor's shell and file edits, which run whatever the node
 * lists; everything a local agent CLI does) do not. A node that asks for approval while it can reach such tools would run
 * them unapproved, so lint and the agent node refuse it. Shared by both.
 */

import type { HookWhere } from "../hooks/types.js";
import type { ProviderCapabilities } from "./types.js";
import { nativeToolCategory } from "../sandbox/profile.js";
import { restrictedCategories, type ResolvedApprovals } from "./approval-policy.js";

/** Tools that would run without passing `checkToolCall`: every tool, or these names. */
export type UngatedTools = "all" | readonly string[];

/**
 * What a node on a provider with `caps` runs outside the approval gate.
 * `nativeBuiltins` are the node's builtins that stay provider-native (not
 * mapped onto a registered flowgraph tool). A provider whose own tools run
 * whatever the node lists (`nativeTools: "always"`: a local CLI, Cursor's
 * local agent) runs "all" of its native tools outside it.
 */
export function ungatedTools(
  caps: Pick<ProviderCapabilities, "nativeToolGating" | "nativeTools">,
  nativeBuiltins: readonly string[],
): UngatedTools {
  if (caps.nativeToolGating !== false) return [];
  if (caps.nativeTools === "always") return "all";
  return nativeBuiltins;
}

/**
 * The names among `names` (a node's function, node, skill and MCP tools and
 * mapped builtins) whose calls pass `checkToolCall`. None on a local CLI,
 * which runs every tool itself.
 */
export function gatedToolNames(
  caps: Pick<ProviderCapabilities, "path">,
  names: readonly string[],
): readonly string[] {
  return caps.path === "cli" ? [] : names;
}

export function hasUngated(tools: UngatedTools): boolean {
  return tools === "all" || tools.length > 0;
}

/**
 * The ungated native tools (see ungatedTools) that an approval policy would
 * need to stop: "all" when the provider's own tools always run and the
 * policy asks or refuses any category (those tools cover shell, files,
 * search and the web, and may load MCP servers of their own); otherwise the
 * listed builtins whose category the policy asks or refuses (or is unknown)
 * and that the adapter does not stop itself (`approvals.categories`).
 * Neutral builtins never need an approval. A `deny` on a native builtin's
 * category is refused too, not enforced by dropping the builtin.
 */
export function approvalBlockedTools(
  caps: Pick<ProviderCapabilities, "approvals">,
  ungated: UngatedTools,
  policy: ResolvedApprovals,
): UngatedTools {
  const restricted = restrictedCategories(policy);
  if (restricted.length === 0) return [];
  if (ungated === "all") return "all";
  const stopped = new Set(caps.approvals?.categories ?? []);
  return ungated.filter((tool) => {
    const category = nativeToolCategory(tool);
    if (category === "neutral") return false;
    if (category === undefined) return true;
    return restricted.includes(category) && !stopped.has(category);
  });
}

/**
 * Whether an `agent:beforeToolCall` hook scoped by `where` would be asked
 * about one of the ungated tools of this node (so it is skipped for them).
 * The hook payload carries no state delta, so a `channel` scope never fires.
 * When "all" native tools are ungated, a hook scoped by `where.tool` to one
 * of the node's `gated` tools (see gatedToolNames) is still enforced.
 */
export function hookReachesUngated(
  where: HookWhere | undefined,
  node: { nodeId: string; nodeType: string },
  tools: UngatedTools,
  gated: readonly string[] = [],
): boolean {
  if (!hasUngated(tools)) return false;
  if (!where) return true;
  if (where.channel !== undefined) return false;
  if (where.nodeId !== undefined && where.nodeId !== node.nodeId) return false;
  if (where.nodeType !== undefined && where.nodeType !== node.nodeType) return false;
  if (where.tool !== undefined) return tools === "all" ? !gated.includes(where.tool) : tools.includes(where.tool);
  return true;
}

/**
 * Claude SDK permission modes under which Claude runs its own tools without
 * calling `canUseTool`: `bypassPermissions` (every tool) and `acceptEdits`
 * (file edits). An adapter configured with one declares `nativeTools:
 * "always"` (provider-claude keeps the same list). The others are fine:
 * `default` is what `permission: ask` picks; `dontAsk` denies whatever is not
 * pre-approved (listed builtins are refused on their own); `plan` runs no tools.
 */
export const CLAUDE_UNGATED_PERMISSION_MODES: readonly string[] = ["bypassPermissions", "acceptEdits"];

/** The APPROVAL_UNSUPPORTED message: node, setting, provider, and what to do instead. */
export function approvalUnsupportedMessage(o: {
  nodeId: string;
  provider: string;
  cli: boolean;
  ask: boolean;
  hook: boolean;
  tools: UngatedTools;
  /** The provider's Claude `permissionMode` that made its tools ungated, when lint knows it. */
  permissionMode?: string | undefined;
  /**
   * The categories the node's approval policy asks or refuses (`shell: ask`),
   * when `ask` comes from `approvals` rather than the legacy `with.permission: ask`.
   */
  approvals?: string | undefined;
}): string {
  const policy = o.approvals ? `approvals ${o.approvals}` : "with.permission: ask";
  const setting = o.ask && o.hook
    ? `${policy} and an agent:beforeToolCall hook`
    : o.ask ? policy : "an agent:beforeToolCall hook";
  if (o.cli) {
    return `Agent node "${o.nodeId}" asks for tool approval (${setting}), but provider "${o.provider}" (local CLI) runs every tool inside the CLI, ` +
      "where flowgraph's approval gate never sees it, so the calls would run unapproved. " +
      "Use a provider that routes every tool through flowgraph (such as langchain), or remove the approval setting for this node.";
  }
  if (o.tools === "all" && o.permissionMode) {
    return `Agent node "${o.nodeId}" asks for tool approval (${setting}), but provider "${o.provider}" sets permissionMode: ${o.permissionMode}, ` +
      "which lets Claude run its own tools without asking, so those calls would bypass flowgraph's approval gate. " +
      "Remove permissionMode from the provider, or remove the approval setting for this node " +
      "(an agent:beforeToolCall hook scoped with where.tool to one of the node's flowgraph tools is enforced).";
  }
  if (o.tools === "all") {
    return `Agent node "${o.nodeId}" asks for tool approval (${setting}), but provider "${o.provider}" always runs its own tools (shell, file edits, search) ` +
      "outside flowgraph's approval gate, whatever the node lists, so those calls would run unapproved. " +
      "Use a provider that routes every tool through flowgraph (such as langchain), or remove the approval setting for this node " +
      "(an agent:beforeToolCall hook scoped with where.tool to one of the node's flowgraph tools is enforced).";
  }
  const tools = o.approvals ? o.tools.map((t) => `${t} (${nativeToolCategory(t) ?? "unknown category"})`) : o.tools;
  return `Agent node "${o.nodeId}" asks for tool approval (${setting}), but provider "${o.provider}" runs its native tools ${tools.join(", ")} ` +
    "without passing them through flowgraph's approval gate, so those calls would run unapproved. " +
    (o.approvals ? "Remove those builtins from the node, give it " : "Give the node ") +
    "flowgraph function tools instead (for files, @flowgraph/tools-fs through localTools.fs), " +
    "or use a provider that routes every tool through flowgraph (such as langchain).";
}
