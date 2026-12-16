import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { inspectGateHistory } from "./runtime/gate-history.js";

const loop = {
  apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "gate-history" },
  state: { channels: { verdict: { type: "object" } } },
  nodes: [{
    id: "review", type: "hitl",
    with: { mode: "review", message: "ok?", decision: ["approve", "revise"], output: { to: "verdict" }, routes: { revise: { to: "review" }, approve: { to: "END" } } },
  }],
  edges: [{ from: "START", to: "review" }],
} as unknown as GraphSpec;

describe("gate decision history", () => {
  it("keeps every answer in order, with actor and time, though the output channel is overwritten", async () => {
    const saver = new MemorySaver();
    const g = await compileGraph(loop, { checkpointer: saver });
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    g.events.subscribe((e) => { events.push(e as never); });
    const first = await g.run({ threadId: "t", onInterrupt: "fail" });
    expect(first.status).toBe("interrupted");
    const second = await g.resume({ threadId: "t", resume: { decision: "revise", feedback: "tighten" }, actor: "alice", onInterrupt: "fail" });
    expect(second.status).toBe("interrupted");
    const done = await g.resume({ threadId: "t", resume: { decision: "approve" }, actor: "bob", onInterrupt: "fail" });
    expect(done.status).toBe("completed");

    expect((done.state["verdict"] as { decision: string }).decision).toBe("approve");
    expect(done.state).not.toHaveProperty("__gateHistory");
    const history = await inspectGateHistory(saver, "t");
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({ nodeId: "review", mode: "review", decision: "revise", feedback: "tighten", actor: "alice", round: 1 });
    expect(history[1]).toMatchObject({ nodeId: "review", decision: "approve", actor: "bob", round: 2 });
    for (const h of history) {
      expect(h.interruptId).toEqual(expect.any(String));
      expect(Number.isNaN(Date.parse(h.resumedAt!))).toBe(false);
    }
    expect(history[0]!.interruptId).not.toBe(history[1]!.interruptId);
    expect(events.filter((e) => e.type === "interrupt.resumed" && e.data["actor"] === "alice")).not.toHaveLength(0);
  });

  it("records no actor when none is given", async () => {
    const saver = new MemorySaver();
    const g = await compileGraph(loop, { checkpointer: saver });
    await g.run({ threadId: "t2", onInterrupt: "fail" });
    await g.resume({ threadId: "t2", resume: { decision: "approve" }, onInterrupt: "fail" });
    const [entry] = await inspectGateHistory(saver, "t2");
    expect(entry).toMatchObject({ decision: "approve" });
    expect(entry).not.toHaveProperty("actor");
    expect(entry?.resumedAt).toBeTruthy();
  });

  it("names the gate on interrupt.raised and interrupt.resumed, like the history entry", async () => {
    const saver = new MemorySaver();
    const g = await compileGraph(loop, { checkpointer: saver });
    const events: Array<{ type: string; scope: { nodeId?: string }; data: Record<string, unknown> }> = [];
    g.events.subscribe((e) => { events.push(e as never); });
    await g.run({ threadId: "t3", onInterrupt: "fail" });
    const longFeedback = "x".repeat(5000);
    await g.resume({ threadId: "t3", resume: { decision: "revise", feedback: longFeedback }, actor: "alice", onInterrupt: "fail" });

    const raised = events.filter((e) => e.type === "interrupt.raised");
    expect(raised.length).toBeGreaterThan(0);
    expect(raised.every((e) => e.scope.nodeId === "review")).toBe(true);

    const resumed = events.find((e) => e.type === "interrupt.resumed");
    const [entry] = await inspectGateHistory(saver, "t3");
    expect(resumed?.scope.nodeId).toBe("review");
    expect(resumed?.data).toMatchObject({ interruptId: entry!.interruptId, nodeId: "review", decision: "revise", actor: "alice" });
    const feedback = resumed?.data["feedback"] as string;
    expect(feedback.startsWith("x".repeat(2048))).toBe(true);
    expect(feedback.length).toBeLessThan(2200);
    expect(entry!.feedback).toBe(longFeedback);
  });
});
