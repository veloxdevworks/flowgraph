import { describe, it, expect } from "vitest";
import { compileGraph, registerTool, type GraphSpec, type Hook } from "@flowgraph/core";
import { createClaudeProvider, type ClaudeSdkDeps } from "./provider.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;

/**
 * A stand-in for the SDK's agent loop: the model asks for one tool, the SDK
 * calls it (the in-process MCP handler, or canUseTool for a native tool) and
 * turns a throw into a tool error, as the real SDK does. After an abort the
 * iteration fails, as the real query does.
 */
function fakeSdk(call: { mcp?: string; native?: string; args: Record<string, unknown> }) {
  const seen = { canUseTool: [] as unknown[] };
  let tools: Array<{ name: string; handler: Handler }> = [];
  const deps: ClaudeSdkDeps = {
    createSdkMcpServer: (opts) => {
      tools = (opts as { tools: typeof tools }).tools;
      return {};
    },
    tool: ((name: string, _description: string, _schema: unknown, handler: Handler) => ({ name, handler })) as unknown as ClaudeSdkDeps["tool"],
    query: (req) =>
      (async function* () {
        const options = req.options as { abortController: AbortController; canUseTool?: (n: string, i: unknown) => Promise<unknown> };
        const name = call.mcp ? `mcp__flowgraph-tools__${call.mcp}` : call.native!;
        yield { type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name, input: call.args }] } };
        let content: unknown;
        if (call.mcp) {
          try {
            content = (await tools.find((t) => t.name === call.mcp)!.handler(call.args)).content;
          } catch (err) {
            content = [{ type: "text", text: `Error: ${String(err)}` }];
          }
        } else {
          const decision = await options.canUseTool!(call.native!, call.args);
          seen.canUseTool.push(decision);
          content = [{ type: "text", text: JSON.stringify(decision) }];
        }
        if (options.abortController.signal.aborted) throw Object.assign(new Error("Claude Code process aborted by user"), { name: "AbortError" });
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content }] } };
        yield { type: "result", subtype: "success", result: "done" };
      })(),
  };
  return { deps, seen };
}

const graph = (withBlock: Record<string, unknown>, checkpoint = false): GraphSpec =>
  ({
    metadata: { name: "claude-tool-gate" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "agent", type: "agent", provider: "claude", with: { prompt: "go", output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "agent" },
      { from: "agent", to: "END" },
    ],
    runtime: { checkpoint: checkpoint ? { enabled: true, backend: "memory" } : { enabled: false } },
  }) as unknown as GraphSpec;

describe("Claude adapter tool gate", () => {
  it("runs agent:beforeToolCall, agent:afterToolCall and the tool events once per flowgraph tool call", async () => {
    let runs = 0;
    registerTool({ name: "claude_gate_lookup", handler: () => ({ ok: ++runs }) });
    const { deps } = fakeSdk({ mcp: "claude_gate_lookup", args: { q: "x" } });
    const counts = { before: 0, after: 0 };
    const hooks: Hook[] = [
      { name: "count-before", phase: "agent:beforeToolCall", handler: () => { counts.before++; } },
      { name: "count-after", phase: "agent:afterToolCall", handler: () => { counts.after++; } },
    ];
    const compiled = await compileGraph(graph({ tools: [{ function: "claude_gate_lookup" }] }), {
      providers: [createClaudeProvider({ deps })],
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

  it("suspends the node when a flowgraph tool call needs approval, instead of returning a tool error", async () => {
    let runs = 0;
    registerTool({ name: "claude_gate_write", handler: () => ({ wrote: ++runs }) });
    const { deps } = fakeSdk({ mcp: "claude_gate_write", args: { path: "a.txt" } });
    const compiled = await compileGraph(graph({ tools: [{ function: "claude_gate_write" }], permission: "ask" }, true), {
      providers: [createClaudeProvider({ deps })],
    });

    const paused = await compiled.run({ input: {}, threadId: `claude-gate-${Date.now()}`, onInterrupt: "fail" });
    expect(paused.status).toBe("interrupted");
    expect(paused.state["answer"] ?? undefined).toBeUndefined();
    expect(runs).toBe(0);

    const approved = await compiled.run({ input: {}, threadId: `claude-gate-ok-${Date.now()}`, onInterrupt: "approve" });
    expect(approved.status).toBe("completed");
    expect(runs).toBe(1);
  });

  it("suspends the node when canUseTool raises an approval request, instead of denying the tool", async () => {
    const { deps, seen } = fakeSdk({ native: "Bash", args: { command: "ls" } });
    const compiled = await compileGraph(graph({ permission: "ask" }, true), { providers: [createClaudeProvider({ deps })] });

    const paused = await compiled.run({ input: {}, threadId: `claude-native-${Date.now()}`, onInterrupt: "fail" });
    expect(paused.status).toBe("interrupted");
    expect(seen.canUseTool).toEqual([{ behavior: "deny", message: "Paused for approval.", interrupt: true }]);

    seen.canUseTool.length = 0;
    const approved = await compiled.run({ input: {}, threadId: `claude-native-ok-${Date.now()}`, onInterrupt: "approve" });
    expect(approved.status).toBe("completed");
    expect(seen.canUseTool.at(-1)).toMatchObject({ behavior: "allow", updatedInput: { command: "ls" } });
  });
});
