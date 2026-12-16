/**
 * Shared permission + hook governance for agent-node tool calls.
 *
 * Used by agent.ts invokeTool and by provider adapters that execute
 * provider-native tools (Claude canUseTool, Cursor customTools, etc.).
 */

import type { NodeRunContext } from "../context.js";
import { assertSandboxToolCall, sandboxesOf, SandboxDeniedError } from "../sandbox/profile.js";
import { ISSUE_CODE } from "../runtime/run-issues.js";

const REFUSED_TARGET_MAX = 200;

/** What a refused call was aiming at: its command, else its path or url, cut short. */
function refusedTarget(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const a = args as Record<string, unknown>;
  for (const key of ["command", "file_path", "notebook_path", "path", "pattern", "url"]) {
    const v = a[key];
    if (typeof v === "string" && v) return v.length > REFUSED_TARGET_MAX ? `${v.slice(0, REFUSED_TARGET_MAX)}…` : v;
  }
  return undefined;
}

export interface GovernanceCtx {
  node: NodeRunContext;
  state: Record<string, unknown>;
  permission: "auto" | "ask" | "deny";
  /**
   * Whether `tool` runs through flowgraph (a function, node, skill or mapped
   * builtin). Those check the node's sandbox profile where they run; every
   * other name is a provider-native tool and is checked here.
   */
  isFlowgraphTool?: (tool: string) => boolean;
}

/**
 * Throws SANDBOX_DENIED when the node's sandbox profile does not allow a
 * provider-native tool call (Claude Read/Edit/Bash/WebFetch…). No-op without a
 * profile. `refuseUnknown` fails closed on a native tool the checker does not know.
 */
export function checkSandboxToolCall(
  g: Pick<GovernanceCtx, "node" | "isFlowgraphTool">,
  tool: string,
  args: unknown,
  opts: { refuseUnknown?: boolean } = {},
): void {
  const stack = sandboxesOf(g.node);
  if (stack.length === 0 || g.isFlowgraphTool?.(tool)) return;
  try {
    assertSandboxToolCall(stack, tool, args, { cwd: g.node.workspace, ...opts });
  } catch (err) {
    if (err instanceof SandboxDeniedError) recordRefusal(g.node, tool, args, err);
    throw err;
  }
}

/** A refusal is handed back to the model, not raised to the run, so it is logged here. */
function recordRefusal(node: NodeRunContext, tool: string, args: unknown, err: SandboxDeniedError): void {
  try {
    const target = refusedTarget(args);
    const reason = err.message.length > REFUSED_TARGET_MAX ? `${err.message.slice(0, REFUSED_TARGET_MAX)}…` : err.message;
    node.issue?.({
      code: ISSUE_CODE.SANDBOX_DENIED,
      severity: "warning",
      message: `sandbox refused ${tool}${target ? `: ${target}` : ""}`,
      impact: "The tool call did not run; the agent was told it was refused.",
      remediation: "Widen the node's sandbox profile if the call is legitimate.",
      detail: { tool, reason, code: err.code, ...(target ? { target } : {}) },
    });
  } catch { /* recording must never turn a refusal into a different failure */ }
}

export async function requireToolApproval(
  ctx: NodeRunContext,
  tool: string,
  args: unknown,
  reason: string,
): Promise<void> {
  const approval = ctx.interrupt<{ approved?: boolean } | boolean>({
    reason,
    kind: "approval",
    data: { tool, args },
  });
  // Fail closed: only an explicit `true` / `{ approved: true }` approves. An
  // ambiguous resume (empty object, raw string, bare webhook POST) must not
  // silently authorize a gated tool call.
  const approved = typeof approval === "boolean" ? approval : approval?.approved === true;
  if (!approved) {
    throw new Error(`Tool call "${tool}" denied by human reviewer.`);
  }
}

/**
 * Runs permission:ask HITL + agent:beforeToolCall (veto/interrupt/mutate).
 * Returns (possibly mutated) args; throws on deny/veto.
 */
export async function checkToolCall(
  g: GovernanceCtx,
  tool: string,
  args: unknown,
): Promise<unknown> {
  if (g.permission === "deny") {
    throw new Error(`Tool calls are disabled for this agent node (permission: deny).`);
  }

  // The profile is checked before anyone is asked to approve the call.
  checkSandboxToolCall(g, tool, args);
  let callArgs = args;
  if (g.permission === "ask") {
    await requireToolApproval(g.node, tool, callArgs, "Approve tool call");
  }

  if (g.node.hooks?.has("agent:beforeToolCall")) {
    const r = await g.node.hooks.run("agent:beforeToolCall", {
      state: g.state,
      run: g.node.meta,
      payload: { nodeId: g.node.nodeId, nodeType: g.node.nodeType, tool, args: callArgs },
    });
    const c = r.control;
    if (c?.kind === "veto") {
      throw new Error(`Tool call "${tool}" vetoed by hook: ${c.reason}`);
    }
    if (c?.kind === "interrupt") {
      await requireToolApproval(g.node, tool, callArgs, c.reason);
    }
    if (r.payload.args !== undefined && r.payload.args !== callArgs) {
      callArgs = r.payload.args;
      // A hook that rewrote the arguments gets the same answer as the model.
      checkSandboxToolCall(g, tool, callArgs);
    }
  }

  return callArgs;
}

/** Runs agent:afterToolCall (mutate). Returns (possibly mutated) result. */
export async function reportToolResult(
  g: GovernanceCtx,
  tool: string,
  args: unknown,
  result: unknown,
): Promise<unknown> {
  let finalResult = result;
  if (g.node.hooks?.has("agent:afterToolCall")) {
    const r = await g.node.hooks.run("agent:afterToolCall", {
      state: g.state,
      run: g.node.meta,
      payload: { nodeId: g.node.nodeId, nodeType: g.node.nodeType, tool, args, result: finalResult },
    });
    if (r.payload.result !== undefined) finalResult = r.payload.result;
  }
  return finalResult;
}
