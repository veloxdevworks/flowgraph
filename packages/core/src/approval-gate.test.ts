import { describe, expect, it } from "vitest";
import { checkToolCall, type ApprovalLog, type GovernanceCtx } from "./providers/governance.js";
import { expandApprovalPolicy } from "./providers/approval-policy.js";
import { NODE_SANDBOX, resolveSandboxProfile } from "./sandbox/profile.js";
import { toolArgsHash } from "./providers/replay-cache.js";
import { createHookBus } from "./hooks/bus.js";
import type { NodeRunContext } from "./context.js";

type Payload = { reason: string; kind?: string; data?: Record<string, unknown> };

function fakeNodeCtx(answer: (p: Payload) => unknown = () => true, extra: Record<string | symbol, unknown> = {}) {
  const asked: Payload[] = [];
  const node = {
    nodeId: "agent",
    nodeType: "agent",
    meta: { runId: "r1", startedAt: new Date().toISOString(), graph: "test" },
    config: {},
    secrets: { get: async () => undefined },
    events: { emit: () => {}, subscribe: () => () => {} },
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    workspace: "/tmp/ws",
    render: (t: string) => t,
    emit: () => {},
    interrupt: <T,>(p: Payload): T => {
      asked.push(p);
      return answer(p) as T;
    },
    once: async (_k: string, fn: () => unknown) => fn(),
    hooks: createHookBus(),
    ...extra,
  } as unknown as NodeRunContext;
  return { node, asked };
}

function gate(node: NodeRunContext, approvals: Parameters<typeof expandApprovalPolicy>[0], more: Partial<GovernanceCtx> = {}): GovernanceCtx {
  return { node, state: {}, permission: "auto", approvals: expandApprovalPolicy(approvals), provider: "p", ...more };
}

const fg = (cls: Record<string, "shell" | "read" | "write" | "other">) => ({
  isFlowgraphTool: (t: string) => t in cls,
  classify: (t: string) => cls[t],
});

describe("tool gate", () => {
  it("lets an allowed category run without asking and asks for an ask category", async () => {
    const { node, asked } = fakeNodeCtx();
    const g = gate(node, { shell: "ask" }, fg({ run_cmd: "shell", read_file: "read" }));
    expect(await checkToolCall(g, "read_file", { path: "a" })).toEqual({ path: "a" });
    expect(asked).toHaveLength(0);
    await checkToolCall(g, "run_cmd", { command: "make test" }, { callId: "call_7" });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      reason: "Approve tool call",
      kind: "approval",
      data: { tool: "run_cmd", args: { command: "make test" }, callId: "call_7", category: "shell", provider: "p", nodeId: "agent", preview: { command: "make test" } },
    });
  });

  it("refuses a deny category with an error the model sees", async () => {
    const { node, asked } = fakeNodeCtx();
    const g = gate(node, { write: "deny" }, fg({ save: "write" }));
    await expect(checkToolCall(g, "save", {})).rejects.toThrow('Tool call "save" refused: this node\'s approvals deny write tools.');
    expect(asked).toHaveLength(0);
  });

  it("checks the sandbox profile before anyone is asked", async () => {
    const { node, asked } = fakeNodeCtx(() => true, {
      [NODE_SANDBOX]: [resolveSandboxProfile({ read: ["."] }, "/tmp/ws", "a test profile")],
    });
    const g = gate(node, "ask");
    await expect(checkToolCall(g, "Write", { file_path: "/etc/passwd", content: "x" })).rejects.toMatchObject({ code: "SANDBOX_DENIED" });
    expect(asked).toHaveLength(0);
  });

  it("fails closed on a native tool of unknown category when the policy differs by category", async () => {
    const { node, asked } = fakeNodeCtx();
    await expect(checkToolCall(gate(node, { network: "ask" }), "Teleport", {})).rejects.toMatchObject({ code: "APPROVAL_CATEGORY_UNKNOWN" });
    expect(asked).toHaveLength(0);
    // Under a blanket mode the category does not matter.
    await checkToolCall(gate(node, "ask"), "Teleport", {});
    expect(asked).toHaveLength(1);
    await expect(checkToolCall(gate(node, "deny"), "Teleport", {})).rejects.toMatchObject({ code: "APPROVAL_DENIED" });
    // Nothing restricted: unknown tools run as before.
    await checkToolCall(gate(node, undefined), "Teleport", {});
    expect(asked).toHaveLength(1);
  });

  it("classes native tool calls by name and never asks about neutral ones", async () => {
    const { node, asked } = fakeNodeCtx();
    const g = gate(node, { shell: "ask", network: "deny" });
    await checkToolCall(g, "Read", { file_path: "a" });
    await checkToolCall(g, "TodoWrite", {});
    expect(asked).toHaveLength(0);
    await checkToolCall(g, "Bash", { command: "ls" });
    expect(asked[0]!.data).toMatchObject({ tool: "Bash", category: "shell", preview: { command: "ls" } });
    await expect(checkToolCall(g, "WebFetch", { url: "https://x.test" })).rejects.toMatchObject({ code: "APPROVAL_DENIED" });
  });

  it("maps the legacy permission: ask onto a blanket ask", async () => {
    const { node, asked } = fakeNodeCtx();
    await checkToolCall({ node, state: {}, permission: "ask" }, "lookup", { q: 1 });
    expect(asked[0]).toMatchObject({ reason: "Approve tool call", kind: "approval", data: { tool: "lookup", args: { q: 1 }, nodeId: "agent" } });
  });

  it.each([
    [true, true],
    [{ approved: true }, true],
    [false, false],
    [{ approved: false }, false],
    [{}, false],
    ["yes", false],
    [null, false],
    [{ approved: "true" }, false],
  ])("resume %j approves: %s", async (answer, approved) => {
    const { node } = fakeNodeCtx(() => answer);
    const call = checkToolCall(gate(node, "ask"), "lookup", {});
    if (approved) await expect(call).resolves.toEqual({});
    else await expect(call).rejects.toThrow('Tool call "lookup" denied by human reviewer.');
  });

  it("puts a reviewer's reason in the denial", async () => {
    const { node } = fakeNodeCtx(() => ({ approved: false, reason: "not on the release branch" }));
    await expect(checkToolCall(gate(node, "ask"), "lookup", {})).rejects.toThrow('Tool call "lookup" denied by human reviewer. Reason: not on the release branch');
  });

  it("runs hooks after the policy and ties a hook-raised approval to the call", async () => {
    const { node, asked } = fakeNodeCtx();
    const order: string[] = [];
    node.hooks!.register({ phase: "agent:beforeToolCall", handler: () => { order.push("hook"); return { kind: "interrupt", reason: "Hook wants a look" }; } });
    await checkToolCall(gate(node, { read: "ask" }, fg({ read_file: "read" })), "read_file", { path: "x" });
    expect(asked.map((a) => a.reason)).toEqual(["Approve tool call", "Hook wants a look"]);
    expect(asked[1]!.data).toMatchObject({ tool: "read_file", category: "read", preview: { path: "x" } });
    expect(order).toEqual(["hook"]);
  });
});

/** A LangGraph task scratchpad stand-in: answers by position, as interrupt() does. */
function task(resume: unknown[]) {
  const pad = { interruptCounter: -1, resume };
  const entries = new Map<string, unknown>();
  const raised: Payload[] = [];
  const { node } = fakeNodeCtx(undefined, {
    _lgConfig: { configurable: { __pregel_scratchpad: pad } },
    interrupt: <T,>(p: Payload): T => {
      pad.interruptCounter += 1;
      if (pad.interruptCounter < pad.resume.length) return pad.resume[pad.interruptCounter] as T;
      raised.push(p);
      throw Object.assign(new Error("interrupt"), { name: "GraphInterrupt" });
    },
  });
  const log: ApprovalLog = { get: (k) => entries.get(k), set: async (k, v) => { entries.set(k, v); }, callPrefix: "agent" };
  return { node, pad, entries, raised, log };
}

describe("approval answers are tied to the call they were asked for", () => {
  it("records the call before raising the interrupt and mints a call id", async () => {
    const t = task([]);
    const g = gate(t.node, "ask", { approvalLog: t.log });
    await expect(checkToolCall(g, "run", { command: "a" })).rejects.toThrow("interrupt");
    expect(t.entries.get("approval:0")).toEqual({ __fg: "ApprovalCall", tool: "run", args: toolArgsHash({ command: "a" }), callId: "agent#0" });
    expect(t.raised[0]!.data).toMatchObject({ callId: "agent#0" });
  });

  it("applies a resumed answer to the same call", async () => {
    const t = task([true]);
    t.entries.set("approval:0", { __fg: "ApprovalCall", tool: "run", args: toolArgsHash({ command: "a" }), callId: "agent#0" });
    await expect(checkToolCall(gate(t.node, "ask", { approvalLog: t.log }), "run", { command: "a" })).resolves.toEqual({ command: "a" });
  });

  it("refuses to apply it to a different call (tool or arguments)", async () => {
    for (const [tool, args] of [["run", { command: "b" }], ["other", { command: "a" }]] as const) {
      const t = task([true]);
      t.entries.set("approval:0", { __fg: "ApprovalCall", tool: "run", args: toolArgsHash({ command: "a" }), callId: "agent#0" });
      const err = await checkToolCall(gate(t.node, "ask", { approvalLog: t.log }), tool, args).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "APPROVAL_CALL_MISMATCH", retryable: false });
      expect((err as Error).message).toContain('was given for tool "run"');
      // The answer was not consumed for the wrong call.
      expect(t.pad.interruptCounter).toBe(-1);
    }
  });

  it("refuses an answer no approval request recorded, unless the run was suspended by an older release", async () => {
    const t = task([true]);
    await expect(checkToolCall(gate(t.node, "ask", { approvalLog: t.log }), "run", {})).rejects.toMatchObject({ code: "APPROVAL_CALL_MISMATCH" });
    const legacy = task([true]);
    await expect(checkToolCall(gate(legacy.node, "ask", { approvalLog: { ...legacy.log, legacy: true } }), "run", {})).resolves.toEqual({});
  });
});
