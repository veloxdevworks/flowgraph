/**
 * Shared permission + hook governance for agent-node tool calls.
 *
 * Used by agent.ts invokeTool and by provider adapters that execute
 * provider-native tools (Claude canUseTool, Cursor customTools, etc.).
 */

import type { NodeRunContext } from "../context.js";
import { assertSandboxToolCall, nativeToolCategory, sandboxesOf } from "../sandbox/profile.js";
import { taskScratchpad, toolArgsHash } from "./replay-cache.js";
import {
  approvalModeFor,
  approvalPreview,
  expandApprovalPolicy,
  parseApprovalAnswer,
  ALLOW_ALL,
  type ResolvedApprovals,
  type ToolApprovalClass,
} from "./approval-policy.js";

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
  /**
   * The node's approval policy by tool category. Unset: a blanket `ask` when
   * `permission` is "ask", otherwise every category is allowed.
   */
  approvals?: ResolvedApprovals;
  /**
   * The approval class of a tool. Unset, or undefined for a name: a
   * flowgraph tool is `other`, a native tool is classed by name
   * (nativeToolCategory).
   */
  classify?: (tool: string) => ToolApprovalClass;
  /** Provider name, shown to the reviewer. */
  provider?: string;
  /**
   * The node's replay entries, where each approval request is recorded with
   * the call it was raised for, so a resumed answer only releases that call.
   * Without it (a node run outside a graph) the answer is not checked.
   */
  approvalLog?: ApprovalLog;
}

/** Where the gate records approval requests (the agent node's replay entries). */
export interface ApprovalLog {
  get(index: string): unknown;
  set(index: string, value: unknown): Promise<void>;
  /** Prefix of the call ids the gate mints (`<prefix>#<interrupt index>`). */
  callPrefix: string;
  /**
   * The node is resuming a run an older release suspended, which recorded no
   * approval requests: an answer without a record is applied as before.
   */
  legacy?: boolean;
}

/** What an approval interrupt carries besides `tool` and `args`. */
export interface ApprovalRequestData {
  callId?: string | undefined;
  category?: string | undefined;
  provider?: string | undefined;
  preview?: Record<string, string> | undefined;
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
  assertSandboxToolCall(stack, tool, args, { cwd: g.node.workspace, ...opts });
}

/**
 * Raise an approval interrupt for `tool(args)` and wait for the answer. Only
 * `true` or `{ approved: true }` approves; a denial throws, with the
 * reviewer's `reason` when the answer gives one.
 */
export async function requireToolApproval(
  ctx: NodeRunContext,
  tool: string,
  args: unknown,
  reason: string,
  extra: ApprovalRequestData = {},
): Promise<void> {
  const data: Record<string, unknown> = { tool, args };
  if (extra.callId !== undefined) data["callId"] = extra.callId;
  if (extra.category !== undefined) data["category"] = extra.category;
  if (extra.provider !== undefined) data["provider"] = extra.provider;
  data["nodeId"] = ctx.nodeId;
  if (extra.preview !== undefined) data["preview"] = extra.preview;
  const answer = ctx.interrupt<unknown>({ reason, kind: "approval", data });
  const decision = parseApprovalAnswer(answer);
  if (!decision.approved) {
    throw new Error(`Tool call "${tool}" denied by human reviewer.${decision.reason ? ` Reason: ${decision.reason}` : ""}`);
  }
}

/** Replay entry of an approval request: the call it was raised for. */
interface ApprovalRecord {
  __fg: "ApprovalCall";
  tool: string;
  args: string;
  category?: string;
  callId: string;
}

function isApprovalRecord(value: unknown): value is ApprovalRecord {
  return !!value && typeof value === "object" && (value as ApprovalRecord).__fg === "ApprovalCall";
}

/** Replay entry name of the approval request raised as the node's `index`-th interrupt. */
export function approvalEntryName(index: number): string {
  return `approval:${index}`;
}

/**
 * The index the node's next `interrupt()` gets, and whether a resume answer
 * is already waiting for it (LangGraph returns recorded answers by position).
 * Undefined outside a LangGraph task.
 */
function nextInterrupt(ctx: NodeRunContext): { index: number; answered: boolean } | undefined {
  const pad = taskScratchpad((ctx as { _lgConfig?: unknown })._lgConfig);
  if (!pad) return undefined;
  const index = pad.interruptCounter + 1;
  const answered = index < pad.resume.length || (pad.nullResume !== undefined && pad.resume.length === index);
  return { index, answered };
}

/**
 * APPROVAL_CALL_MISMATCH: a resumed node reached an approval whose recorded
 * answer was given for another call. Not a tool error: the node fails, so the
 * answer can never release a call the reviewer did not see.
 */
function approvalMismatch(node: NodeRunContext, recorded: ApprovalRecord | undefined, tool: string, hash: string): Error {
  const was = recorded
    ? `was given for tool "${recorded.tool}" (args ${recorded.args.slice(0, 12)})`
    : "was not given for a tool call this node recorded";
  return Object.assign(
    new Error(
      `agent node "${node.nodeId}": the approval answer being resumed ${was}, but the resumed agent asked for tool "${tool}" (args ${hash.slice(0, 12)}) first. ` +
        "An approval only releases the call it was asked for, so the answer is not applied; start the node again to ask for this call.",
    ),
    { code: "APPROVAL_CALL_MISMATCH", retryable: false },
  );
}

async function askForApproval(
  g: GovernanceCtx,
  tool: string,
  args: unknown,
  category: ToolApprovalClass,
  reason: string,
  callId: string | undefined,
): Promise<void> {
  const slot = g.approvalLog ? nextInterrupt(g.node) : undefined;
  let id = callId;
  if (slot && g.approvalLog) {
    const entry = approvalEntryName(slot.index);
    const hash = toolArgsHash(args);
    const recorded = g.approvalLog.get(entry);
    if (slot.answered) {
      // The answer waiting at this index was given for the recorded call.
      if (isApprovalRecord(recorded)) {
        if (recorded.tool !== tool || recorded.args !== hash) throw approvalMismatch(g.node, recorded, tool, hash);
        id = recorded.callId;
      } else if (!g.approvalLog.legacy) {
        throw approvalMismatch(g.node, undefined, tool, hash);
      }
    } else {
      id ??= `${g.approvalLog.callPrefix}#${slot.index}`;
      const record: ApprovalRecord = { __fg: "ApprovalCall", tool, args: hash, callId: id, ...(category ? { category } : {}) };
      // Saved (and flushed) before the interrupt, so it travels with the checkpoint.
      await g.approvalLog.set(entry, record);
    }
  }
  const preview = approvalPreview(category, args);
  await requireToolApproval(g.node, tool, args, reason, {
    ...(id !== undefined ? { callId: id } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(g.provider !== undefined ? { provider: g.provider } : {}),
    ...(preview ? { preview } : {}),
  });
}

function classOf(g: GovernanceCtx, tool: string): ToolApprovalClass {
  const declared = g.classify?.(tool);
  if (declared !== undefined) return declared;
  return g.isFlowgraphTool?.(tool) ? "other" : nativeToolCategory(tool);
}

/**
 * The tool gate. Every tool call of an agent node passes it once, before it
 * runs: `permission: deny`, then the sandbox profile, then the approval
 * policy for the call's category (`deny` refuses, `ask` suspends for a
 * reviewer), then `agent:beforeToolCall` hooks (veto / interrupt / mutate).
 * Returns the (possibly mutated) args; throws on refusal.
 */
export async function checkToolCall(
  g: GovernanceCtx,
  tool: string,
  args: unknown,
  opts: { callId?: string | undefined } = {},
): Promise<unknown> {
  if (g.permission === "deny") {
    throw new Error(`Tool calls are disabled for this agent node (permission: deny).`);
  }

  // The profile is checked before anyone is asked to approve the call.
  checkSandboxToolCall(g, tool, args);
  let callArgs = args;
  const policy = g.approvals ?? (g.permission === "ask" ? expandApprovalPolicy("ask") : ALLOW_ALL);
  const category = classOf(g, tool);
  const mode = approvalModeFor(policy, category);
  if (mode === "unknown") {
    throw Object.assign(
      new Error(`Tool call "${tool}" refused: flowgraph does not know which approval category this provider tool belongs to, and this node's approvals differ by category.`),
      { code: "APPROVAL_CATEGORY_UNKNOWN" },
    );
  }
  if (mode === "deny") {
    throw Object.assign(new Error(`Tool call "${tool}" refused: this node's approvals deny ${category} tools.`), { code: "APPROVAL_DENIED" });
  }
  if (mode === "ask") {
    await askForApproval(g, tool, callArgs, category, "Approve tool call", opts.callId);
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
      await askForApproval(g, tool, callArgs, category, c.reason, opts.callId);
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
