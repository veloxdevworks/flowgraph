import { describe, it, expect } from "vitest";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { agentSpans, compileGraph, defineProvider, type FlowgraphEvent, type GraphSpec } from "@flowgraph/core";
import { otelSink } from "./index.js";

const spec = (runtime: Record<string, unknown> = {}): GraphSpec =>
  ({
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
      const spans = agentSpans(ctx, { provider: "spanner", model: "m-1" });
      seen.traceparent = spans.traceparent();
      const turn = spans.start("turn", "turn 1");
      const tool = spans.start("tool", "tool Bash", turn, { attrs: { "gen_ai.tool.name": "Bash" } });
      spans.end(tool, { content: { args: { command: "ls" }, result: "a\nb" } });
      spans.point("thinking", "thinking", turn, { content: { text: "hmm" } });
      spans.end(turn, { usage: { inputTokens: 10, outputTokens: 5 } });
      spans.finish({ usage: { inputTokens: 10, outputTokens: 5, costUSD: 0.01 } });
      return { output: { text: "ok" }, stopReason: "done" };
    },
  });
}

describe("agent spans", () => {
  it("become child spans of the node span: invoke_agent → turn → leaves", async () => {
    const exporter = new InMemorySpanExporter();
    const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const seen: { traceparent?: string } = {};
    const compiled = await compileGraph(spec(), {
      providers: [spanner(seen)],
      sinks: [otelSink({ tracer: tracerProvider.getTracer("test"), metricsEnabled: false })],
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
});
