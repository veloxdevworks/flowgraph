import { describe, it, expect } from "vitest";
import type { ProviderRunContext } from "@flowgraph/core";
import { createClaudeProvider } from "./provider.js";

type Ev = { type: string; data: Record<string, unknown> };

/** A query() stream shaped like the SDK's own messages: a tool call, a subagent, and a result. */
const stream: unknown[] = [
  { type: "system", subtype: "init", session_id: "sess-1", model: "claude-sonnet-5" },
  {
    type: "assistant",
    parent_tool_use_id: null,
    request_id: "req_1",
    message: {
      id: "msg_1",
      model: "claude-sonnet-5",
      content: [
        { type: "thinking", thinking: "List first." },
        { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls" } },
      ],
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 },
    },
  },
  { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "tu_1", content: "a.txt" }] } },
  {
    type: "assistant",
    parent_tool_use_id: null,
    request_id: "req_2",
    message: { id: "msg_2", content: [{ type: "tool_use", id: "tu_2", name: "Task", input: { prompt: "check" } }], usage: { input_tokens: 150, output_tokens: 10 } },
  },
  {
    type: "assistant",
    parent_tool_use_id: "tu_2",
    request_id: "req_3",
    message: { id: "msg_3", content: [{ type: "tool_use", id: "tu_3", name: "Read", input: { file_path: "a.txt" } }], usage: { input_tokens: 80, output_tokens: 5 } },
  },
  {
    type: "user",
    parent_tool_use_id: "tu_2",
    message: { content: [{ type: "tool_result", tool_use_id: "tu_3", content: [{ type: "text", text: "nope" }], is_error: true }] },
  },
  { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "tu_2", content: "done" }] } },
  { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 9000 } },
  {
    type: "assistant",
    parent_tool_use_id: null,
    request_id: "req_4",
    message: { id: "msg_4", content: [{ type: "text", text: "All done." }], usage: { input_tokens: 200, output_tokens: 8 } },
  },
  {
    type: "result",
    subtype: "success",
    result: "All done.",
    num_turns: 3,
    total_cost_usd: 0.0123,
    session_id: "sess-1",
    usage: { input_tokens: 450, output_tokens: 38 },
  },
];

function run(messages: unknown[]) {
  const events: Ev[] = [];
  const provider = createClaudeProvider({
    deps: {
      query: async function* () {
        for (const m of messages) yield m;
      },
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
    },
  });
  const ctx: ProviderRunContext = {
    node: { nodeId: "agent", meta: { runId: "run-1" } } as unknown as ProviderRunContext["node"],
    callId: "call-1",
    emit: (type, data) => { events.push({ type, data: data as Record<string, unknown> }); },
    invokeTool: async () => undefined,
    checkToolCall: async (_n, a) => a,
    reportToolResult: async (_n, _a, r) => r,
  };
  return { events, done: provider.run({ prompt: "go", system: "be brief", tools: [], permission: "auto" }, ctx) };
}

describe("Claude agent spans", () => {
  it("builds invoke_agent → turns → tools, with subagents under the tool that started them", async () => {
    const { events, done } = run(stream);
    await done;
    const ends = events.filter((e) => e.type === "span.end").map((e) => e.data);
    const byName = (n: string) => ends.find((d) => d["name"] === n)!;
    const root = ends.find((d) => d["kind"] === "invoke_agent")!;
    expect(root["callId"]).toBe("call-1");
    expect(root["usage"]).toMatchObject({ inputTokens: 450, outputTokens: 38, costUSD: 0.0123 });
    expect(root["attrs"]).toMatchObject({ "claude.session_id": "sess-1", "flowgraph.turns": 3 });
    expect(root["content"]).toMatchObject({ prompt: "go", system: "be brief" });

    const turns = ends.filter((d) => d["kind"] === "turn");
    // Three top-level turns plus one inside the subagent.
    expect(turns).toHaveLength(4);
    expect(turns.every((t) => t["callId"] === "call-1")).toBe(true);
    const firstTurn = turns.find((t) => (t["attrs"] as Record<string, unknown>)["gen_ai.response.id"] === "msg_1")!;
    expect(firstTurn["parentSpanId"]).toBe(root["spanId"]);
    expect(firstTurn["usage"]).toMatchObject({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 });
    expect((firstTurn["attrs"] as Record<string, unknown>)["claude.request_id"]).toBe("req_1");

    const bash = byName("tool Bash");
    expect(bash["parentSpanId"]).toBe(firstTurn["spanId"]);
    expect(bash["content"]).toEqual({ args: { command: "ls" }, result: "a.txt" });
    expect(byName("thinking")["content"]).toEqual({ text: "List first." });

    const task = byName("tool Task");
    const subagent = ends.find((d) => d["kind"] === "subagent")!;
    expect(subagent["parentSpanId"]).toBe(task["spanId"]);
    const subTurn = turns.find((t) => t["parentSpanId"] === subagent["spanId"])!;
    const read = byName("tool Read");
    expect(read["parentSpanId"]).toBe(subTurn["spanId"]);
    expect(read["status"]).toBe("error");

    expect(ends.some((d) => d["kind"] === "compaction")).toBe(true);
    // Every span that started also ended.
    expect(events.filter((e) => e.type === "span.start")).toHaveLength(ends.length);
  });

  it("names tool calls and results by tool, paired by tool_use_id", async () => {
    const { events, done } = run(stream);
    await done;
    const calls = events.filter((e) => e.type === "tool.call").map((e) => e.data);
    const results = events.filter((e) => e.type === "tool.result").map((e) => e.data);
    expect(calls.map((c) => c["tool"])).toEqual(["Bash", "Task", "Read"]);
    expect(results.map((r) => [r["tool"], r["callId"]])).toEqual([
      ["Bash", "tu_1"],
      ["Read", "tu_3"],
      ["Task", "tu_2"],
    ]);
    expect(results.find((r) => r["tool"] === "Read")!["isError"]).toBe(true);
  });

  it("closes open spans as incomplete when the call fails", async () => {
    const { events, done } = run([stream[0], stream[1], { type: "result", subtype: "error_during_execution", errors: ["boom"] }]);
    await expect(done).rejects.toThrow("boom");
    const ends = events.filter((e) => e.type === "span.end").map((e) => e.data);
    expect(ends.find((d) => d["kind"] === "invoke_agent")!["status"]).toBe("error");
    expect(ends.find((d) => d["name"] === "tool Bash")!["status"]).toBe("error");
    expect(events.filter((e) => e.type === "span.start")).toHaveLength(ends.length);
  });

  it("hands the CLI a TRACEPARENT under the invoke_agent span", async () => {
    let env: Record<string, string> | undefined;
    const events: Ev[] = [];
    const provider = createClaudeProvider({
      deps: {
        query: async function* (req) {
          env = req.options["env"] as Record<string, string>;
          yield { type: "result", subtype: "success", result: "ok" };
        },
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });
    await provider.run(
      { prompt: "go", tools: [], permission: "auto" },
      {
        node: { nodeId: "a", meta: { runId: "r" } } as unknown as ProviderRunContext["node"],
        emit: (type, data) => { events.push({ type, data: data as Record<string, unknown> }); },
        invokeTool: async () => undefined,
        checkToolCall: async (_n, a) => a,
        reportToolResult: async (_n, _a, r) => r,
      },
    );
    const root = events.find((e) => e.type === "span.start")!.data;
    expect(env!["TRACEPARENT"]).toMatch(new RegExp(`^00-[0-9a-f]{32}-${root["spanId"] as string}-01$`));
  });

  it("adds the host's extra env for the CLI, read at each call, without touching the key or TRACEPARENT", async () => {
    let env: Record<string, string> | undefined;
    let port = 1;
    const provider = createClaudeProvider({
      apiKey: "sk-set",
      env: () => ({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}`, ANTHROPIC_API_KEY: "sk-other", TRACEPARENT: "x" }),
      deps: {
        query: async function* (req) {
          env = req.options["env"] as Record<string, string>;
          yield { type: "result", subtype: "success", result: "ok" };
        },
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });
    const ctx = {
      node: { nodeId: "a", meta: { runId: "r" } } as unknown as ProviderRunContext["node"],
      emit: () => {},
      invokeTool: async () => undefined,
      checkToolCall: async (_n: string, a: unknown) => a,
      reportToolResult: async (_n: string, _a: unknown, r: unknown) => r,
    };
    port = 4318;
    await provider.run({ prompt: "go", tools: [], permission: "auto" }, ctx);
    expect(env!["OTEL_EXPORTER_OTLP_ENDPOINT"]).toBe("http://127.0.0.1:4318");
    expect(env!["ANTHROPIC_API_KEY"]).toBe("sk-set");
    expect(env!["TRACEPARENT"]).toMatch(/^00-/);
  });
});
