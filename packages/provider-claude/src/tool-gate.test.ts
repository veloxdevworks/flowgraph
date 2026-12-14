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
  const seen = { canUseTool: [] as unknown[], queries: 0, toolResults: [] as unknown[] };
  let tools: Array<{ name: string; handler: Handler }> = [];
  const deps: ClaudeSdkDeps = {
    createSdkMcpServer: (opts) => {
      tools = (opts as { tools: typeof tools }).tools;
      return {};
    },
    tool: ((name: string, _description: string, _schema: unknown, handler: Handler) => ({ name, handler })) as unknown as ClaudeSdkDeps["tool"],
    query: (req) =>
      (async function* () {
        seen.queries++;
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
        seen.toolResults.push(content);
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

  it("suspends the node when a flowgraph tool call needs approval, then resumes the same thread", async () => {
    let runs = 0;
    registerTool({ name: "claude_gate_write", handler: () => ({ wrote: ++runs }) });
    const { deps, seen } = fakeSdk({ mcp: "claude_gate_write", args: { path: "a.txt" } });
    const counts = { before: 0, after: 0 };
    const hooks: Hook[] = [
      { name: "count-before", phase: "agent:beforeToolCall", handler: () => { counts.before++; } },
      { name: "count-after", phase: "agent:afterToolCall", handler: () => { counts.after++; } },
    ];
    const compiled = await compileGraph(graph({ tools: [{ function: "claude_gate_write" }], permission: "ask" }, true), {
      providers: [createClaudeProvider({ deps })],
      hooks,
    });
    const threadId = `claude-gate-${Date.now()}`;

    const paused = await compiled.run({ input: {}, threadId, onInterrupt: "fail" });
    expect(paused.status).toBe("interrupted");
    expect(paused.interrupts?.[0]?.kind).toBe("approval");
    expect(paused.state["answer"] ?? undefined).toBeUndefined();
    expect(runs).toBe(0);
    // permission: ask asks before the hooks run.
    expect(counts).toEqual({ before: 0, after: 0 });
    expect(seen.queries).toBe(1);

    const approved = await compiled.resume({ threadId, resume: true, onInterrupt: "fail" });
    expect(approved.status).toBe("completed");
    expect(runs).toBe(1);
    expect(counts).toEqual({ before: 1, after: 1 });
    // The resumed node starts a new query (no SDK session resume yet).
    expect(seen.queries).toBe(2);
  });

  it("a denial on the paused thread reaches the model as a tool error and the tool does not run", async () => {
    let runs = 0;
    registerTool({ name: "claude_gate_deny", handler: () => ({ wrote: ++runs }) });
    const { deps, seen } = fakeSdk({ mcp: "claude_gate_deny", args: { path: "a.txt" } });
    const compiled = await compileGraph(graph({ tools: [{ function: "claude_gate_deny" }], permission: "ask" }, true), {
      providers: [createClaudeProvider({ deps })],
    });
    const threadId = `claude-gate-deny-${Date.now()}`;

    expect((await compiled.run({ input: {}, threadId, onInterrupt: "fail" })).status).toBe("interrupted");
    const denied = await compiled.resume({ threadId, resume: false, onInterrupt: "fail" });
    expect(denied.status).toBe("completed");
    expect(runs).toBe(0);
    expect(seen.queries).toBe(2);
    expect(seen.toolResults.at(-1)).toEqual([{ type: "text", text: expect.stringContaining('Tool call "claude_gate_deny" denied by human reviewer.') }]);
  });

  it("suspends the node when canUseTool raises an approval request, then resumes the same thread", async () => {
    const { deps, seen } = fakeSdk({ native: "Bash", args: { command: "ls" } });
    const compiled = await compileGraph(graph({ permission: "ask" }, true), { providers: [createClaudeProvider({ deps })] });
    const threadId = `claude-native-${Date.now()}`;

    const paused = await compiled.run({ input: {}, threadId, onInterrupt: "fail" });
    expect(paused.status).toBe("interrupted");
    expect(seen.canUseTool).toEqual([{ behavior: "deny", message: "Paused for approval.", interrupt: true }]);

    const approved = await compiled.resume({ threadId, resume: true, onInterrupt: "fail" });
    expect(approved.status).toBe("completed");
    expect(seen.queries).toBe(2);
    expect(seen.canUseTool).toHaveLength(2);
    expect(seen.canUseTool[1]).toMatchObject({ behavior: "allow", updatedInput: { command: "ls" } });
  });

  it("a denial of a native tool on the paused thread reaches the model as a denial", async () => {
    const { deps, seen } = fakeSdk({ native: "Bash", args: { command: "ls" } });
    const compiled = await compileGraph(graph({ permission: "ask" }, true), { providers: [createClaudeProvider({ deps })] });
    const threadId = `claude-native-deny-${Date.now()}`;

    expect((await compiled.run({ input: {}, threadId, onInterrupt: "fail" })).status).toBe("interrupted");
    const denied = await compiled.resume({ threadId, resume: false, onInterrupt: "fail" });
    expect(denied.status).toBe("completed");
    expect(seen.queries).toBe(2);
    expect(seen.canUseTool[1]).toEqual({ behavior: "deny", message: 'Tool call "Bash" denied by human reviewer.' });
  });
});
