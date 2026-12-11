import { describe, it, expect } from "vitest";
import type { SDKMessage, RunResult } from "@cursor/sdk";
import type { ProviderRunContext } from "@flowgraph/core";
import { createCursorProvider, type CursorAgentFactory } from "./provider.js";

/**
 * Fixtures typed with the SDK's own message types (@cursor/sdk 1.5), so a
 * shape the SDK changes fails to compile here instead of passing silently.
 */
const ids = { agent_id: "agent-1", run_id: "run-1" } as const;

const localRun: SDKMessage[] = [
  { type: "system", subtype: "init", ...ids, tools: ["shell", "read_file"] },
  { type: "thinking", ...ids, text: "Look at the README first.", thinking_duration_ms: 420 },
  {
    type: "assistant",
    ...ids,
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Reading it. " },
        { type: "tool_use", id: "call-1", name: "read_file", input: { path: "README.md" } },
      ],
    },
  },
  { type: "tool_call", ...ids, call_id: "call-1", name: "read_file", status: "running", args: { path: "README.md" } },
  { type: "tool_call", ...ids, call_id: "call-1", name: "read_file", status: "completed", args: { path: "README.md" }, result: "# Hello" },
  { type: "tool_call", ...ids, call_id: "call-2", name: "shell", status: "running", args: { command: "false" } },
  { type: "tool_call", ...ids, call_id: "call-2", name: "shell", status: "error", result: "exit 1", truncated: { result: true } },
  { type: "task", ...ids, status: "started", text: "subtask" },
  { type: "summary", ...ids, status: "completed" },
  { type: "status", ...ids, status: "FINISHED" },
  { type: "assistant", ...ids, message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
  { type: "usage", ...ids, usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 900, cacheWriteTokens: 0, totalTokens: 1280 } },
];

function factory(stream: unknown[], wait: Partial<RunResult> = { id: "run-1", status: "finished" }): CursorAgentFactory {
  return async () => ({
    async send() {
      return {
        async *stream() {
          for (const m of stream) yield m;
        },
        async wait() {
          return { id: "run-1", status: "finished", ...wait } as RunResult;
        },
      };
    },
    async [Symbol.asyncDispose]() {},
  });
}

function fakeCtx(events: Array<{ type: string; data: unknown }>): ProviderRunContext {
  return {
    node: { nodeId: "agent" } as ProviderRunContext["node"],
    emit: (type, data) => { events.push({ type, data }); },
    invokeTool: async () => undefined,
    checkToolCall: async (_n, a) => a,
    reportToolResult: async (_n, _a, r) => r,
  };
}

const req = { prompt: "Summarize the README", tools: [], permission: "auto" as const };

describe("Cursor stream parsing", () => {
  it("reports Cursor's own tool calls by call_id, with real names, args and results", async () => {
    const events: Array<{ type: string; data: unknown }> = [];
    const provider = createCursorProvider({ apiKey: "k", agentFactory: factory(localRun) });
    const result = await provider.run(req, fakeCtx(events));

    const calls = events.filter((e) => e.type === "tool.call").map((e) => e.data);
    const results = events.filter((e) => e.type === "tool.result").map((e) => e.data);
    // tool_use block and the running message are the same call: reported once.
    expect(calls).toEqual([
      { tool: "read_file", args: { path: "README.md" }, callId: "call-1" },
      { tool: "shell", args: { command: "false" }, callId: "call-2" },
    ]);
    expect(results).toEqual([
      { tool: "read_file", result: "# Hello", callId: "call-1" },
      { tool: "shell", result: "exit 1", callId: "call-2", isError: true, truncated: { result: true } },
    ]);
    expect(result.steps?.filter((s) => s.type === "tool_result")).toHaveLength(2);
    const root = events.find((e) => e.type === "span.end" && (e.data as { kind: string }).kind === "invoke_agent")!;
    expect((root.data as { content?: unknown }).content).toMatchObject({ prompt: "Summarize the README" });
  });

  it("emits thinking, task, summary and status as steps", async () => {
    const events: Array<{ type: string; data: unknown }> = [];
    const provider = createCursorProvider({ apiKey: "k", agentFactory: factory(localRun) });
    await provider.run(req, fakeCtx(events));
    const stepTypes = events
      .filter((e) => e.type === "step")
      .map((e) => (e.data as { type: string }).type);
    expect(stepTypes).toEqual(expect.arrayContaining(["thinking", "task", "summary", "status"]));
    const thinking = events.find((e) => e.type === "step" && (e.data as { type: string }).type === "thinking");
    expect(thinking?.data).toEqual({ type: "thinking", text: "Look at the README first.", durationMs: 420 });
  });

  it("keeps an unknown message type as a step marker", async () => {
    const events: Array<{ type: string; data: unknown }> = [];
    const provider = createCursorProvider({ apiKey: "k", agentFactory: factory([{ type: "plan_update", ...ids, steps: 3 }]) });
    await provider.run(req, fakeCtx(events));
    expect(events.some((e) => e.type === "step" && (e.data as { type: string }).type === "plan_update")).toBe(true);
  });

  it("uses the SDK's reported usage instead of a character estimate", async () => {
    const events: Array<{ type: string; data: unknown }> = [];
    const provider = createCursorProvider({ apiKey: "k", agentFactory: factory(localRun) });
    const result = await provider.run(req, fakeCtx(events));
    expect(result.usage).toMatchObject({ inputTokens: 1200, outputTokens: 80, totalTokens: 1280 });
    expect(events.filter((e) => e.type === "usage").map((e) => e.data)).toEqual([
      { inputTokens: 1200, outputTokens: 80, totalTokens: 1280 },
    ]);
  });

  it("prefers RunResult.usage from wait() over the stream's usage messages", async () => {
    const provider = createCursorProvider({
      apiKey: "k",
      agentFactory: factory(localRun, {
        usage: { inputTokens: 1500, outputTokens: 90, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1590 },
        durationMs: 3000,
      }),
    });
    const result = await provider.run(req, fakeCtx([]));
    expect(result.usage).toMatchObject({ inputTokens: 1500, outputTokens: 90, totalTokens: 1590 });
  });

  it("falls back to the character estimate when nothing reports usage", async () => {
    const provider = createCursorProvider({
      apiKey: "k",
      agentFactory: factory([{ type: "assistant", ...ids, message: { role: "assistant", content: [{ type: "text", text: "abcd" }] } }], {
        result: "abcdefgh",
      }),
    });
    const result = await provider.run(req, fakeCtx([]));
    expect(result.usage).toMatchObject({ inputTokens: Math.ceil(req.prompt.length / 4), outputTokens: 2 });
  });

  it("does not double-report flowgraph's own tools, which report themselves", async () => {
    const events: Array<{ type: string; data: unknown }> = [];
    const provider = createCursorProvider({
      apiKey: "k",
      agentFactory: factory([
        { type: "tool_call", ...ids, call_id: "c", name: "lookup", status: "running", args: {} },
        { type: "tool_call", ...ids, call_id: "c", name: "lookup", status: "completed", result: { ok: true } },
      ]),
    });
    await provider.run(
      { ...req, tools: [{ name: "lookup", kind: "function" }] },
      fakeCtx(events),
    );
    expect(events.filter((e) => e.type === "tool.call" || e.type === "tool.result")).toEqual([]);
  });

  it("reports the call as spans: invoke_agent → turn → tools, thinking and markers", async () => {
    const events: Array<{ type: string; data: unknown }> = [];
    const provider = createCursorProvider({ apiKey: "k", runtime: "local", agentFactory: factory(localRun) });
    await provider.run(req, fakeCtx(events));
    const ends = events.filter((e) => e.type === "span.end").map((e) => e.data as Record<string, unknown>);
    const root = ends.find((d) => d["kind"] === "invoke_agent")!;
    const turn = ends.find((d) => d["kind"] === "turn")!;
    expect(turn["parentSpanId"]).toBe(root["spanId"]);
    expect(turn["usage"]).toMatchObject({ inputTokens: 1200, outputTokens: 80, cacheReadTokens: 900 });
    expect(root["attrs"]).toMatchObject({ "flowgraph.runtime": "local", "cursor.agent_id": "agent-1", "cursor.run_id": "run-1", "cursor.status": "FINISHED" });

    const read = ends.find((d) => d["name"] === "tool read_file")!;
    expect(read["parentSpanId"]).toBe(turn["spanId"]);
    expect(read["content"]).toEqual({ args: { path: "README.md" }, result: "# Hello" });
    const shell = ends.find((d) => d["name"] === "tool shell")!;
    expect(shell["status"]).toBe("error");
    expect((shell["content"] as { truncated?: string[] }).truncated).toEqual(["result"]);

    const thinking = ends.find((d) => d["kind"] === "thinking")!;
    expect(thinking["durationMs"]).toBe(420);
    expect(thinking["content"]).toEqual({ text: "Look at the README first." });
    expect(ends.some((d) => d["kind"] === "compaction")).toBe(true);
    expect(ends.some((d) => d["kind"] === "marker" && d["name"] === "task started")).toBe(true);
    expect(events.filter((e) => e.type === "span.start")).toHaveLength(ends.length);
  });

  it("gives each schema repair its own turn span", async () => {
    const events: Array<{ type: string; data: unknown }> = [];
    let n = 0;
    const provider = createCursorProvider({
      apiKey: "k",
      agentFactory: async () => ({
        async send() {
          n++;
          return {
            async *stream() {},
            async wait() {
              return { id: `run-${n}`, status: "finished", result: n === 1 ? "not json" : '{"ok":true}' };
            },
          };
        },
        async [Symbol.asyncDispose]() {},
      }),
    });
    await provider.run({ ...req, schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } }, fakeCtx(events));
    const turns = events.filter((e) => e.type === "span.end" && (e.data as { kind: string }).kind === "turn");
    expect(turns.map((t) => (t.data as { name: string }).name)).toEqual(["turn 1", "turn 2"]);
    expect((turns[1]!.data as { attrs: Record<string, unknown> }).attrs["flowgraph.turn.purpose"]).toBe("output.repair");
  });

  it("closes the turn and root as errors when a run fails, leaving running tools incomplete", async () => {
    const events: Array<{ type: string; data: unknown }> = [];
    const provider = createCursorProvider({
      apiKey: "k",
      agentFactory: factory([{ type: "tool_call", ...ids, call_id: "x", name: "shell", status: "running", args: {} }], { status: "error" }),
    });
    await expect(provider.run(req, fakeCtx(events))).rejects.toThrow(/failed/);
    const ends = events.filter((e) => e.type === "span.end").map((e) => e.data as Record<string, unknown>);
    expect(ends.find((d) => d["name"] === "tool shell")!["status"]).toBe("incomplete");
    expect(ends.find((d) => d["kind"] === "turn")!["status"]).toBe("error");
    expect(ends.find((d) => d["kind"] === "invoke_agent")!["status"]).toBe("error");
  });
});
