import { afterEach, describe, it, expect, vi } from "vitest";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { agentSpans, compileGraph, defineProvider, type FlowgraphEvent, type GraphSpec } from "@flowgraph/core";
import { otelSink } from "./index.js";

const spec = (runtime: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): GraphSpec =>
  ({
    ...extra,
    metadata: { name: "agent-spans" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "agent", type: "agent", provider: "spanner", with: { prompt: "go", output: { to: "answer" } } }],
    edges: [
      { from: "START", to: "agent" },
      { from: "agent", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false }, ...runtime },
  }) as unknown as GraphSpec;

/** A provider that reports a small span tree, the way the Claude and Cursor adapters do. */
function spanner(seen: { traceparent?: string }) {
  return defineProvider({
    name: "spanner",
    capabilities: { toolCalling: true, structuredOutput: false, streaming: false },
    async run(_req, ctx) {
      const secret = process.env["FG_SPAN_SECRET"] ? await ctx.node.secrets.get("FG_SPAN_SECRET") : undefined;
      const spans = agentSpans(ctx, { provider: "spanner", model: "m-1", prompt: `go${secret ? ` with ${secret}` : ""}`, system: "be brief" });
      seen.traceparent = spans.traceparent();
      const turn = spans.start("turn", "turn 1");
      const tool = spans.start("tool", "tool Bash", turn, { attrs: { "gen_ai.tool.name": "Bash" } });
      // A tool output that echoes a secret the run resolved.
      const result = `a\nb${secret ? ` ${secret}` : ""}`;
      ctx.emit("step", { type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }] }, durationMs: 3 });
      ctx.emit("step", { type: "status", status: "free text about /secret/path" });
      ctx.emit("tool.call", { tool: "Bash", args: { command: "ls" }, callId: "t1" });
      ctx.emit("tool.result", { tool: "Bash", result, callId: "t1", isError: false });
      spans.end(tool, { content: { args: { command: "ls" }, result } });
      spans.point("thinking", "thinking", turn, { content: { text: "hmm" } });
      spans.end(turn, { usage: { inputTokens: 10, outputTokens: 5 } });
      spans.finish({ usage: { inputTokens: 10, outputTokens: 5, costUSD: 0.01 } });
      return { output: { text: "ok" }, stopReason: "done" };
    },
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

async function exported(graph: GraphSpec, agentContent?: boolean) {
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const events: FlowgraphEvent[] = [];
  const compiled = await compileGraph(graph, {
    providers: [spanner({})],
    sinks: [
      otelSink({ tracer: tracerProvider.getTracer("test"), metricsEnabled: false, ...(agentContent !== undefined ? { agentContent } : {}) }),
      (e) => { events.push(e); },
    ],
  });
  expect((await compiled.run({})).status).toBe("completed");
  const spans = exporter.getFinishedSpans();
  await tracerProvider.shutdown();
  return { spans, events };
}

describe("agent spans", () => {
  it("become child spans of the node span: invoke_agent → turn → leaves", async () => {
    const exporter = new InMemorySpanExporter();
    const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const seen: { traceparent?: string } = {};
    const compiled = await compileGraph(spec(), {
      providers: [spanner(seen)],
      sinks: [otelSink({ tracer: tracerProvider.getTracer("test"), metricsEnabled: false, agentContent: true })],
    });
    expect((await compiled.run({})).status).toBe("completed");

    const spans = exporter.getFinishedSpans();
    const byName = (n: string) => spans.find((s) => s.name === n)!;
    const parentOf = (s: (typeof spans)[number]) => s.parentSpanContext?.spanId;
    const node = byName("node agent");
    const invoke = byName("invoke_agent spanner");
    const turn = byName("turn 1");
    const tool = byName("tool Bash");
    const thinking = byName("thinking");
    expect(parentOf(invoke)).toBe(node.spanContext().spanId);
    expect(parentOf(turn)).toBe(invoke.spanContext().spanId);
    expect(parentOf(tool)).toBe(turn.spanContext().spanId);
    expect(parentOf(thinking)).toBe(turn.spanContext().spanId);
    expect(invoke.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
    expect(tool.attributes["gen_ai.operation.name"]).toBe("execute_tool");
    expect(turn.attributes["gen_ai.usage.input_tokens"]).toBe(10);
    expect(tool.attributes["flowgraph.content.args"]).toBe('{"command":"ls"}');

    // The adapter was handed the tracer's real context for its child process.
    expect(seen.traceparent).toBe(`00-${invoke.spanContext().traceId}-${invoke.spanContext().spanId}-01`);
    await tracerProvider.shutdown();
  });

  it("land in the event log as agent.span.start / agent.span.end with content", async () => {
    const events: FlowgraphEvent[] = [];
    const compiled = await compileGraph(spec(), { providers: [spanner({})], sinks: [(e) => { events.push(e); }] });
    await compiled.run({});
    const ends = events.filter((e) => e.type === "agent.span.end").map((e) => e.data as Record<string, unknown>);
    expect(ends.map((d) => d["kind"])).toEqual(["tool", "thinking", "turn", "invoke_agent"]);
    expect(ends[0]!["content"]).toEqual({ args: { command: "ls" }, result: "a\nb" });
    expect(ends.at(-1)!["content"]).toEqual({ prompt: "go", system: "be brief" });
    expect(events.find((e) => e.type === "agent.span.start")?.scope.nodeId).toBe("agent");
  });

  it("drop content when the graph sets runtime.telemetry.agentContent: false", async () => {
    const events: FlowgraphEvent[] = [];
    const compiled = await compileGraph(spec({ telemetry: { agentContent: false } }), {
      providers: [spanner({})],
      sinks: [(e) => { events.push(e); }],
    });
    await compiled.run({});
    const ends = events.filter((e) => e.type === "agent.span.end").map((e) => e.data as Record<string, unknown>);
    expect(ends).toHaveLength(4);
    expect(ends.some((d) => "content" in d)).toBe(false);
    expect(ends.find((d) => d["kind"] === "turn")!["usage"]).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it("agentContent: false also drops tool args, tool results and step payloads", async () => {
    const { events } = await exported(spec({ telemetry: { agentContent: false } }));
    const call = events.find((e) => e.type === "agent.tool.call")!.data as Record<string, unknown>;
    const result = events.find((e) => e.type === "agent.tool.result")!.data as Record<string, unknown>;
    const step = events.find((e) => e.type === "agent.step" && (e.data as { type?: string }).type === "assistant")!.data as Record<string, unknown>;
    expect(call).toEqual({ tool: "Bash", callId: "t1" });
    expect(result).toEqual({ tool: "Bash", callId: "t1", isError: false });
    expect(step).toEqual({ type: "assistant", durationMs: 3 });
    // A free-text status is not a label, so it goes too.
    expect(events.some((e) => e.type === "agent.step" && (e.data as { type?: string }).type === "status" && !("status" in (e.data as object)))).toBe(true);
    expect(JSON.stringify(events)).not.toContain("/secret/path");
    expect(JSON.stringify(events)).not.toContain("hmm");
    expect(JSON.stringify(events)).not.toContain('"command"');
  });

  it("are exported to OTel without content unless the sink opts in", async () => {
    const { spans } = await exported(spec());
    const tool = spans.find((s) => s.name === "tool Bash")!;
    expect(tool.attributes["gen_ai.tool.name"]).toBe("Bash");
    expect(Object.keys(tool.attributes).some((k) => k.startsWith("flowgraph.content."))).toBe(false);
  });

  it("redact resolved secrets from span content, in the event log and the OTel export", async () => {
    const secret = "fg-span-secret-90210";
    vi.stubEnv("FG_SPAN_SECRET", secret);
    const { spans, events } = await exported(spec({}, { secrets: ["FG_SPAN_SECRET"] }), true);
    const end = events.find((e) => e.type === "agent.span.end" && (e.data as { kind?: string }).kind === "tool")!;
    const content = (end.data as { content: { result: string } }).content;
    expect(content.result.startsWith("a\nb")).toBe(true);
    expect(JSON.stringify(events)).not.toContain(secret);
    const tool = spans.find((s) => s.name === "tool Bash")!;
    expect(String(tool.attributes["flowgraph.content.result"])).not.toContain(secret);
    const root = events.find((e) => e.type === "agent.span.end" && (e.data as { kind?: string }).kind === "invoke_agent")!;
    expect((root.data as { content: { prompt: string } }).content.prompt.startsWith("go with ")).toBe(true);
    const invoke = spans.find((s) => s.name === "invoke_agent spanner")!;
    expect(String(invoke.attributes["flowgraph.content.prompt"]).startsWith("go with ")).toBe(true);
    expect(String(invoke.attributes["flowgraph.content.prompt"])).not.toContain(secret);
    expect(String(tool.attributes["flowgraph.content.result"]).startsWith("a\nb")).toBe(true);
  });
});
