/**
 * Approval settings a provider cannot enforce (APPROVAL_UNSUPPORTED).
 *
 * `with.permission: ask` and `agent:beforeToolCall` hooks run in
 * `checkToolCall`. Every tool that goes through `invokeTool` passes it; a
 * provider's own tools (Claude Read/Edit/Bash pre-approved through
 * `allowedTools`, Cursor's file edits, everything a local agent CLI does) do
 * not. A node that asks for approval while it can reach such tools would run
 * them unapproved, so lint and the agent node refuse it. Shared by both.
 */

import type { HookWhere } from "../hooks/types.js";
import type { ProviderCapabilities } from "./types.js";

/** Tools that would run without passing `checkToolCall`: every tool, or these names. */
export type UngatedTools = "all" | readonly string[];

/**
 * What a node on a provider with `caps` runs outside the approval gate.
 * `nativeBuiltins` are the node's builtins that stay provider-native (not
 * mapped onto a registered flowgraph tool). A local CLI runs every tool itself.
 */
export function ungatedTools(
  caps: Pick<ProviderCapabilities, "path" | "nativeToolGating">,
  nativeBuiltins: readonly string[],
): UngatedTools {
  if (caps.nativeToolGating !== false) return [];
  if (caps.path === "cli") return "all";
  return nativeBuiltins;
}

export function hasUngated(tools: UngatedTools): boolean {
  return tools === "all" || tools.length > 0;
}

/**
 * Whether an `agent:beforeToolCall` hook scoped by `where` would be asked
 * about one of the ungated tools of this node (so it is skipped for them).
 * The hook payload carries no state delta, so a `channel` scope never fires.
 */
export function hookReachesUngated(
  where: HookWhere | undefined,
  node: { nodeId: string; nodeType: string },
  tools: UngatedTools,
): boolean {
  if (!hasUngated(tools)) return false;
  if (!where) return true;
  if (where.channel !== undefined) return false;
  if (where.nodeId !== undefined && where.nodeId !== node.nodeId) return false;
  if (where.nodeType !== undefined && where.nodeType !== node.nodeType) return false;
  if (where.tool !== undefined && tools !== "all") return tools.includes(where.tool);
  return true;
}

/** The APPROVAL_UNSUPPORTED message: node, setting, provider, and what to do instead. */
export function approvalUnsupportedMessage(o: {
  nodeId: string;
  provider: string;
  cli: boolean;
  ask: boolean;
  hook: boolean;
  tools: UngatedTools;
}): string {
  const setting = o.ask && o.hook
    ? "with.permission: ask and an agent:beforeToolCall hook"
    : o.ask ? "with.permission: ask" : "an agent:beforeToolCall hook";
  if (o.tools === "all" || o.cli) {
    return `Agent node "${o.nodeId}" asks for tool approval (${setting}), but provider "${o.provider}" (local CLI) runs every tool inside the CLI, ` +
      "where flowgraph's approval gate never sees it, so the calls would run unapproved. " +
      "Use a provider that routes every tool through flowgraph (such as langchain), or remove the approval setting for this node.";
  }
  return `Agent node "${o.nodeId}" asks for tool approval (${setting}), but provider "${o.provider}" runs its native tools ${o.tools.join(", ")} ` +
    "without passing them through flowgraph's approval gate, so those calls would run unapproved. " +
    "Give the node flowgraph function tools instead (for files, @flowgraph/tools-fs through localTools.fs), " +
    "or use a provider that routes every tool through flowgraph (such as langchain).";
}
