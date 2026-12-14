import { describe, it, expect } from "vitest";
import { compileGraph, registerTool, type GraphSpec, type Hook } from "@flowgraph/core";
import { createCursorProvider, type CursorAgentFactory } from "./provider.js";

type CustomTools = Record<string, { execute: (args: Record<string, unknown>) => Promise<unknown> }>;

/**
 * A stand-in for a Cursor run: the model calls one custom tool, the SDK runs
 * its `execute` and turns a throw into a tool error, as the real SDK does. A
 * cancelled run ends with an error.
 */
function toolCallingAgent(tool: string, args: Record<string, unknown>) {
  const seen = { cancels: 0, agents: 0, toolResults: [] as unknown[] };
  const factory: CursorAgentFactory = async (options) => {
    seen.agents++;
    return {
      async send(_prompt, sendOptions) {
        const custom = ((sendOptions?.["local"] ?? options["local"]) as { customTools: CustomTools }).customTools;
        let cancelled = false;
        return {
          async *stream() {
            yield { type: "assistant", message: { content: [{ type: "tool_call", name: tool, input: args }] } };
            let result: unknown;
            try {
              result = await custom[tool]!.execute(args);
            } catch (err) {
              result = { error: String(err) };
            }
            seen.toolResults.push(result);
            if (cancelled) throw new Error("Run cancelled");
            yield { type: "tool_result", name: tool, result };
          },
          async wait() {
            return cancelled ? { status: "cancelled" } : { status: "finished", result: "done" };
          },
          async cancel() {
            cancelled = true;
            seen.cancels++;
          },
        };
      },
      async [Symbol.asyncDispose]() {},
    };
  };
  return { factory, seen };
}

const graph = (withBlock: Record<string, unknown>, checkpoint = false): GraphSpec =>
  ({
    metadata: { name: "cursor-tool-gate" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "agent", type: "agent", provider: "cursor", with: { prompt: "go", output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "agent" },
      { from: "agent", to: "END" },
    ],
    runtime: { checkpoint: checkpoint ? { enabled: true, backend: "memory" } : { enabled: false } },
  }) as unknown as GraphSpec;

describe("Cursor adapter tool gate", () => {
  it("runs agent:beforeToolCall, agent:afterToolCall and the tool events once per custom tool call", async () => {
    let runs = 0;
    registerTool({ name: "cursor_gate_lookup", handler: () => ({ ok: ++runs }) });
    const { factory } = toolCallingAgent("cursor_gate_lookup", { q: "x" });
    const counts = { before: 0, after: 0 };
    const hooks: Hook[] = [
      // Scoped to the custom tool: an unscoped hook would also cover Cursor's
      // own tools, which it cannot see (APPROVAL_UNSUPPORTED).
      { name: "count-before", phase: "agent:beforeToolCall", where: { tool: "cursor_gate_lookup" }, handler: () => { counts.before++; } },
      { name: "count-after", phase: "agent:afterToolCall", handler: () => { counts.after++; } },
    ];
    const compiled = await compileGraph(graph({ tools: [{ function: "cursor_gate_lookup" }] }), {
      providers: [createCursorProvider({ apiKey: "test-key", agentFactory: factory })],
      hooks,
    });
    const events: string[] = [];
    compiled.events.subscribe((e) => { if (e.type.startsWith("agent.tool.")) events.push(e.type); });
    const r = await compiled.run({ input: {} });
    expect(r.status).toBe("completed");
    expect(runs).toBe(1);
    expect(counts).toEqual({ before: 1, after: 1 });
    expect(events).toEqual(["agent.tool.call", "agent.tool.result"]);
  });

  // permission: ask is refused on Cursor (its own tools would run unasked);
  // a hook scoped to the custom tool raises the same approval in invokeTool.
  async function approvalGraph(tool: string) {
    const counts = { runs: 0, before: 0, after: 0 };
    registerTool({ name: tool, handler: () => ({ wrote: ++counts.runs }) });
    const agent = toolCallingAgent(tool, { path: "a.txt" });
    const hooks: Hook[] = [
      {
        name: "approve-write",
        phase: "agent:beforeToolCall",
        where: { tool },
        handler: () => {
          counts.before++;
          return { kind: "interrupt", reason: "Approve write" };
        },
      },
      { name: "count-after", phase: "agent:afterToolCall", handler: () => { counts.after++; } },
    ];
    const compiled = await compileGraph(graph({ tools: [{ function: tool }] }, true), {
      providers: [createCursorProvider({ apiKey: "test-key", agentFactory: agent.factory })],
      hooks,
    });
    return { compiled, counts, seen: agent.seen, threadId: `${tool}-${Date.now()}` };
  }

  it("suspends the node when a custom tool call needs approval, then resumes the same thread", async () => {
    const { compiled, counts, seen, threadId } = await approvalGraph("cursor_gate_write");

    const paused = await compiled.run({ input: {}, threadId, onInterrupt: "fail" });
    expect(paused.status).toBe("interrupted");
    expect(paused.interrupts?.[0]?.kind).toBe("approval");
    expect(counts).toEqual({ runs: 0, before: 1, after: 0 });
    expect(seen.cancels).toBe(1);
    expect(seen.agents).toBe(1);

    const approved = await compiled.resume({ threadId, resume: true, onInterrupt: "fail" });
    expect(approved.status).toBe("completed");
    // The hook asks again when the node reruns; the stored answer approves it.
    expect(counts).toEqual({ runs: 1, before: 2, after: 1 });
    expect(seen.cancels).toBe(1);
    // The resumed node starts a new agent (no session resume yet).
    expect(seen.agents).toBe(2);
  });

  it("a denial on the paused thread reaches the model as a tool error and the tool does not run", async () => {
    const { compiled, counts, seen, threadId } = await approvalGraph("cursor_gate_deny");

    expect((await compiled.run({ input: {}, threadId, onInterrupt: "fail" })).status).toBe("interrupted");
    const denied = await compiled.resume({ threadId, resume: false, onInterrupt: "fail" });
    expect(denied.status).toBe("completed");
    expect(counts).toEqual({ runs: 0, before: 2, after: 0 });
    expect(seen.agents).toBe(2);
    expect(seen.toolResults.at(-1)).toEqual({ error: expect.stringContaining('Tool call "cursor_gate_deny" denied by human reviewer.') });
  });
});
