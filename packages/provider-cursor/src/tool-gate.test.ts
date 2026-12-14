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
  const seen = { cancels: 0 };
  const factory: CursorAgentFactory = async (options) => ({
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
  });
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

  it("suspends the node when a custom tool call needs approval, instead of returning a tool error", async () => {
    let runs = 0;
    registerTool({ name: "cursor_gate_write", handler: () => ({ wrote: ++runs }) });
    const { factory, seen } = toolCallingAgent("cursor_gate_write", { path: "a.txt" });
    // permission: ask is refused on Cursor (its own tools would run unasked);
    // a hook scoped to the custom tool raises the same approval in invokeTool.
    const approve: Hook = {
      name: "approve-write",
      phase: "agent:beforeToolCall",
      where: { tool: "cursor_gate_write" },
      handler: () => ({ kind: "interrupt", reason: "Approve write" }),
    };
    const compiled = await compileGraph(graph({ tools: [{ function: "cursor_gate_write" }] }, true), {
      providers: [createCursorProvider({ apiKey: "test-key", agentFactory: factory })],
      hooks: [approve],
    });

    const paused = await compiled.run({ input: {}, threadId: `cursor-gate-${Date.now()}`, onInterrupt: "fail" });
    expect(paused.status).toBe("interrupted");
    expect(runs).toBe(0);
    expect(seen.cancels).toBe(1);

    const approved = await compiled.run({ input: {}, threadId: `cursor-gate-ok-${Date.now()}`, onInterrupt: "approve" });
    expect(approved.status).toBe("completed");
    expect(runs).toBe(1);
  });
});
