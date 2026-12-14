import { describe, it, expect } from "vitest";
import { agentSpans, capSpanContent, traceIdForRun, AGENT_SPAN_CONTENT_MAX } from "./agent-spans.js";
import type { ProviderRunContext } from "./types.js";

function recorder(root: Partial<Parameters<typeof agentSpans>[1]> = {}) {
  const events: Array<{ type: string; data: Record<string, unknown> }> = [];
  const ctx = {
    node: { nodeId: "n", meta: { runId: "run-9" } },
    callId: "c-1",
    emit: (type: string, data: unknown) => { events.push({ type, data: data as Record<string, unknown> }); },
  } as unknown as Pick<ProviderRunContext, "emit" | "callId" | "node">;
  return { events, spans: agentSpans(ctx, { provider: "p", model: "m", ...root }) };
}

describe("agent spans", () => {
  it("caps each content field and says which were cut", () => {
    const big = "x".repeat(AGENT_SPAN_CONTENT_MAX + 10);
    const capped = capSpanContent({ args: { big }, result: "small", text: big, truncated: ["result"] });
    expect(typeof capped.args).toBe("string");
    expect((capped.args as string).length).toBeLessThan(AGENT_SPAN_CONTENT_MAX + 50);
    expect(capped.result).toBe("small");
    expect(capped.truncated?.sort()).toEqual(["args", "result", "text"]);
  });

  it("finish() closes open children as incomplete before the root", () => {
    const { events, spans } = recorder();
    const turn = spans.start("turn", "turn 1");
    spans.start("tool", "tool x", turn);
    spans.finish();
    const ends = events.filter((e) => e.type === "span.end").map((e) => [e.data["kind"], e.data["status"]]);
    expect(ends).toEqual([["tool", "incomplete"], ["turn", "incomplete"], ["invoke_agent", "ok"]]);
    expect(events.every((e) => e.data["callId"] === "c-1")).toBe(true);
  });

  it("keeps the prompt and system prompt as the invoke_agent span's content, capped", () => {
    const { events, spans } = recorder({ prompt: "p".repeat(AGENT_SPAN_CONTENT_MAX + 5), system: "be brief" });
    const turn = spans.start("turn", "turn 1");
    spans.end(turn);
    spans.finish({ content: { text: "done" } });
    const ends = events.filter((e) => e.type === "span.end");
    expect(ends[0]!.data["content"]).toBeUndefined();
    const root = ends.at(-1)!.data["content"] as Record<string, unknown>;
    expect(root["system"]).toBe("be brief");
    expect(root["text"]).toBe("done");
    expect((root["prompt"] as string).length).toBeLessThan(AGENT_SPAN_CONTENT_MAX + 50);
    expect(root["truncated"]).toEqual(["prompt"]);
    // Nothing is sent on start.
    expect(events.filter((e) => e.type === "span.start").some((e) => "content" in e.data)).toBe(false);
  });

  it("derives one trace id per run for the fallback traceparent", () => {
    const { spans } = recorder();
    expect(spans.traceparent()).toBe(`00-${traceIdForRun("run-9")}-${spans.rootId}-01`);
    expect(spans.rootId).toMatch(/^[0-9a-f]{16}$/);
  });
});
