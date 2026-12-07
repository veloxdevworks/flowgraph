import { describe, expect, it } from "vitest";
import { MemorySaver } from "@langchain/langgraph";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { registerFunction } from "./nodes/function.js";
import { graphLintDiagnostics } from "./runtime/validate-graph.js";
import type { FlowgraphEvent } from "./events.js";

registerFunction("gateTookNext", () => "next");
registerFunction("gateTookEscalate", () => "escalate");

const MIN = 60_000;

function graph(gateWith: Record<string, unknown>, extra: { nodes?: unknown[]; edges?: unknown[] } = {}): GraphSpec {
  // The engine refuses unreachable nodes, so keep `escalate` only when a route names it.
  const full = fullGraph(gateWith, extra) as unknown as { nodes: { id: string }[]; edges: { from: string }[] };
  if (!JSON.stringify(gateWith["routes"] ?? null).includes("escalate")) {
    full.nodes = full.nodes.filter((n) => n.id !== "escalate");
    full.edges = full.edges.filter((e) => e.from !== "escalate");
  }
  return full as unknown as GraphSpec;
}

function fullGraph(gateWith: Record<string, unknown>, extra: { nodes?: unknown[]; edges?: unknown[] }): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "gate-deadlines" },
    state: { channels: { answer: { type: "object" }, path: { type: "string" } } },
    nodes: [
      { id: "gate", type: "hitl", with: { mode: "approve", message: "Ship it?", output: { to: "answer" }, ...gateWith } },
      { id: "next", type: "function", with: { fn: "gateTookNext", output: { to: "path" } } },
      { id: "escalate", type: "function", with: { fn: "gateTookEscalate", output: { to: "path" } } },
      ...((extra.nodes ?? []) as never[]),
    ],
    edges: [
      { from: "START", to: "gate" },
      { from: "gate", to: "next" },
      { from: "next", to: "END" },
      { from: "escalate", to: "END" },
      ...((extra.edges ?? []) as never[]),
    ],
  } as unknown as GraphSpec;
}

function collect(types: string[]): { events: FlowgraphEvent[]; sink: (e: FlowgraphEvent) => void } {
  const events: FlowgraphEvent[] = [];
  return { events, sink: (e) => void (types.includes(e.type) && events.push(e)) };
}

describe("hitl timeout and remind", () => {
  it("stores deadlineAt and remindAt on the interrupt and arms no in-process timer", async () => {
    let armed = 0;
    const compiled = await compileGraph(graph({ timeout: "2h", remind: ["30m", "90m"] }), {
      checkpointer: new MemorySaver(),
      scheduleTimeout: () => {
        armed += 1;
        return { unref() {} };
      },
    });
    const before = Date.now();
    const result = await compiled.run({ threadId: "t1", onInterrupt: "fail" });
    expect(result.status).toBe("interrupted");
    const gate = result.interrupts![0]!;
    expect(Date.parse(gate.deadlineAt!) - before).toBeGreaterThanOrEqual(120 * MIN - 1000);
    expect(gate.remindAt).toHaveLength(2);
    expect(Date.parse(gate.remindAt![0]!)).toBeLessThan(Date.parse(gate.remindAt![1]!));
    // The host owns the clock for human gates.
    expect(armed).toBe(0);
    // getState reports the same timestamps the run raised.
    const snap = await compiled.getState("t1", { applyWaitTimeouts: false });
    expect(snap!.interrupts[0]!.deadlineAt).toBe(gate.deadlineAt);
    expect(snap!.interrupts[0]!.remindAt).toEqual(gate.remindAt);
  });

  it("emits each reminder once across sweeps and a restart, then expires the gate once", async () => {
    const saver = new MemorySaver();
    const spec = graph({ timeout: "2h", remind: ["30m", "90m"] });
    const first = await compileGraph(spec, { checkpointer: saver });
    const t0 = Date.now();
    await first.run({ threadId: "t2", onInterrupt: "fail" });

    const seen = collect(["interrupt.remind", "interrupt.expired"]);
    const s1 = await first.sweepGates("t2", { now: t0 + 31 * MIN, sinks: [seen.sink] });
    expect(s1.reminders).toHaveLength(1);
    expect(s1.expired).toHaveLength(0);
    expect(seen.events.map((e) => e.type)).toEqual(["interrupt.remind"]);
    expect(seen.events[0]!.data).toMatchObject({ noticeId: s1.reminders[0]!.noticeId });
    expect(seen.events[0]!.scope.nodeId).toBe("gate");

    // Same watermark: nothing new.
    const s2 = await first.sweepGates("t2", { now: t0 + 31 * MIN, since: s1.checkedAt, sinks: [seen.sink] });
    expect(s2.reminders).toHaveLength(0);

    // A restarted host (new compiled graph, same checkpointer) with its saved watermark.
    const restarted = await compileGraph(spec, { checkpointer: saver });
    const s3 = await restarted.sweepGates("t2", { now: t0 + 91 * MIN, since: s2.checkedAt, sinks: [seen.sink] });
    expect(s3.reminders).toHaveLength(1);
    expect(s3.reminders[0]!.noticeId).not.toBe(s1.reminders[0]!.noticeId);

    const s4 = await restarted.sweepGates("t2", { now: t0 + 121 * MIN, since: s3.checkedAt, sinks: [seen.sink] });
    expect(s4.reminders).toHaveLength(0);
    expect(s4.expired).toHaveLength(1);
    expect(s4.result?.status).toBe("completed");
    expect(s4.result?.state.answer).toMatchObject({ timedOut: true, approved: false });
    expect(s4.result?.state.path).toBe("next");

    const s5 = await restarted.sweepGates("t2", { now: t0 + 200 * MIN, since: s4.checkedAt, sinks: [seen.sink] });
    expect(s5.expired).toHaveLength(0);
    expect(seen.events.map((e) => e.type)).toEqual(["interrupt.remind", "interrupt.remind", "interrupt.expired"]);
  });

  it("skips a reminder that is due when the gate has already expired", async () => {
    const compiled = await compileGraph(graph({ timeout: "1h", remind: ["30m"] }), { checkpointer: new MemorySaver() });
    const t0 = Date.now();
    await compiled.run({ threadId: "t3", onInterrupt: "fail" });
    const sweep = await compiled.sweepGates("t3", { now: t0 + 2 * 60 * MIN });
    expect(sweep.reminders).toHaveLength(0);
    expect(sweep.expired).toHaveLength(1);
  });

  it("leaves a gate answered before its deadline alone", async () => {
    const compiled = await compileGraph(graph({ timeout: "1h" }), { checkpointer: new MemorySaver() });
    const t0 = Date.now();
    await compiled.run({ threadId: "t4", onInterrupt: "fail" });
    const done = await compiled.resume({ threadId: "t4", resume: true });
    expect(done.state.answer).toMatchObject({ approved: true });
    const sweep = await compiled.sweepGates("t4", { now: t0 + 2 * 60 * MIN });
    expect(sweep.expired).toHaveLength(0);
    expect(sweep.result).toBeUndefined();
  });

  it("routes.timeout alone sends only an expiry to its target; answers follow the edges", async () => {
    const spec = graph({ timeout: "1h", routes: { timeout: "escalate" } });
    expect(graphLintDiagnostics(spec).filter((d) => d.severity === "error")).toEqual([]);
    const compiled = await compileGraph(spec, { checkpointer: new MemorySaver() });

    await compiled.run({ threadId: "answered", onInterrupt: "fail" });
    const answered = await compiled.resume({ threadId: "answered", resume: false });
    expect(answered.state.path).toBe("next");

    const t0 = Date.now();
    await compiled.run({ threadId: "expired", onInterrupt: "fail" });
    const sweep = await compiled.sweepGates("expired", { now: t0 + 2 * 60 * MIN });
    expect(sweep.result?.status).toBe("completed");
    expect(sweep.result?.state.path).toBe("escalate");
    expect(sweep.result?.state.answer).toMatchObject({ timedOut: true });
  });

  it("works with routes.timeout on a question gate", async () => {
    const spec = graph({ mode: "question", message: "Why?", timeout: "1h", routes: { timeout: "escalate" } });
    expect(graphLintDiagnostics(spec).filter((d) => d.severity === "error")).toEqual([]);
    const compiled = await compileGraph(spec, { checkpointer: new MemorySaver() });
    const t0 = Date.now();
    await compiled.run({ threadId: "q", onInterrupt: "fail" });
    const sweep = await compiled.sweepGates("q", { now: t0 + 2 * 60 * MIN });
    expect(sweep.result?.state.path).toBe("escalate");
  });

  it("treats timeout as one more outcome when the gate routes on its answers", async () => {
    const spec = graph({ timeout: "1h", routes: { approved: "next", rejected: "next", timeout: "escalate" } });
    expect(graphLintDiagnostics(spec).filter((d) => d.severity === "error")).toEqual([]);
    const compiled = await compileGraph(spec, { checkpointer: new MemorySaver() });
    const t0 = Date.now();
    await compiled.run({ threadId: "r", onInterrupt: "fail" });
    const sweep = await compiled.sweepGates("r", { now: t0 + 2 * 60 * MIN });
    expect(sweep.result?.state.path).toBe("escalate");
  });

  it("expires only the overdue gate when two gates are open", async () => {
    const spec = graph(
      { timeout: "1h" },
      {
        nodes: [{ id: "other", type: "hitl", with: { mode: "approve", message: "Other?" } }],
        edges: [
          { from: "START", to: "other" },
          { from: "other", to: "END" },
        ],
      },
    );
    const compiled = await compileGraph(spec, { checkpointer: new MemorySaver() });
    const t0 = Date.now();
    const run = await compiled.run({ threadId: "two", onInterrupt: "fail" });
    expect(run.interrupts).toHaveLength(2);
    const sweep = await compiled.sweepGates("two", { now: t0 + 2 * 60 * MIN });
    expect(sweep.expired).toHaveLength(1);
    expect(sweep.result?.status).toBe("interrupted");
    expect(sweep.result?.interrupts).toHaveLength(1);
    expect(sweep.result?.interrupts?.[0]?.reason).toBe("Other?");
  });

  it("keeps the first deadline when an invalid answer re-prompts, and never re-prompts an expiry", async () => {
    const spec = graph({ mode: "choice", message: "Pick", choices: ["a", "b"], timeout: "1h" });
    const compiled = await compileGraph(spec, { checkpointer: new MemorySaver() });
    const t0 = Date.now();
    const first = await compiled.run({ threadId: "re", onInterrupt: "fail" });
    const deadline = first.interrupts![0]!.deadlineAt;
    await new Promise((r) => setTimeout(r, 5));
    const reprompt = await compiled.resume({ threadId: "re", resume: "zzz" });
    expect(reprompt.interrupts![0]!.validationError).toBeDefined();
    expect(reprompt.interrupts![0]!.deadlineAt).toBe(deadline);
    const sweep = await compiled.sweepGates("re", { now: t0 + 2 * 60 * MIN });
    expect(sweep.result?.status).toBe("completed");
    expect(sweep.result?.state.answer).toMatchObject({ timedOut: true });
  });

  it("validates an answer that carries timedOut next to real fields instead of treating it as an expiry", async () => {
    const spec = graph({
      mode: "form",
      message: "Intake",
      schema: { type: "object", required: ["title"], properties: { title: { type: "string" } } },
      timeout: "1h",
    });
    const compiled = await compileGraph(spec, { checkpointer: new MemorySaver() });
    await compiled.run({ threadId: "mixed", onInterrupt: "fail" });
    const seen = collect(["interrupt.expired"]);
    const bad = await compiled.resume({ threadId: "mixed", resume: { title: 7, timedOut: true }, sinks: [seen.sink] });
    expect(bad.status).toBe("interrupted");
    expect(bad.interrupts![0]!.validationError).toBeDefined();
    const good = await compiled.resume({ threadId: "mixed", resume: { title: "x", timedOut: true }, sinks: [seen.sink] });
    expect(good.status).toBe("completed");
    expect(good.state.answer).toMatchObject({ title: "x" });
    expect(seen.events).toHaveLength(0);
  });

  it("treats { timedOut: true } as an ordinary answer on a gate without timeout", async () => {
    const compiled = await compileGraph(graph({ mode: "question", message: "Why?" }), { checkpointer: new MemorySaver() });
    await compiled.run({ threadId: "plain", onInterrupt: "fail" });
    const seen = collect(["interrupt.expired"]);
    const done = await compiled.resume({ threadId: "plain", resume: { answer: "because" }, sinks: [seen.sink] });
    expect(done.state.answer).toMatchObject({ answer: "because" });
    expect(seen.events).toHaveLength(0);
  });
});

describe("gate deadline lint", () => {
  const codes = (spec: GraphSpec) => graphLintDiagnostics(spec).map((d) => d.code);

  it("flags a timeout route without a timeout", () => {
    expect(codes(graph({ routes: { timeout: "escalate" } }))).toContain("GATE_TIMEOUT_ROUTE_WITHOUT_TIMEOUT");
  });

  it("flags an unknown timeout target", () => {
    expect(codes(graph({ timeout: "1h", routes: { timeout: "nowhere" } }))).toContain("GATE_TIMEOUT_ROUTE_UNKNOWN_TARGET");
  });

  it("warns about a reminder at or after the deadline", () => {
    expect(codes(graph({ timeout: "1h", remind: ["2h"] }))).toContain("GATE_REMIND_AFTER_TIMEOUT");
  });

  it("requires a timeout outcome route when a timed gate routes on its answers", () => {
    expect(codes(graph({ timeout: "1h", routes: { approved: "next", rejected: "next" } }))).toContain("HITL_ROUTE_MISSING");
  });
});
