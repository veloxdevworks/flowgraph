import { describe, it, expect, beforeAll } from "vitest";
import { compileGraph } from "./compiler.js";
import { registerFunction } from "./nodes/function.js";
import type { GraphSpec } from "@flowgraph/spec";
import type { FlowgraphEvent } from "./events.js";

beforeAll(() => {
  registerFunction("stepA", async () => {
    await new Promise((r) => setTimeout(r, 30));
    return "a";
  });
  registerFunction("stepB", async () => {
    await new Promise((r) => setTimeout(r, 30));
    return "b";
  });
  registerFunction("stepC", async () => {
    await new Promise((r) => setTimeout(r, 30));
    return "c";
  });
});

function threeStepSpec(): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "pause-continue" },
    state: {
      channels: {
        a: { type: "string" },
        b: { type: "string" },
        c: { type: "string" },
      },
    },
    nodes: [
      { id: "n1", type: "function", with: { fn: "stepA", output: { to: "a" } } },
      { id: "n2", type: "function", with: { fn: "stepB", output: { to: "b" } } },
      { id: "n3", type: "function", with: { fn: "stepC", output: { to: "c" } } },
    ],
    edges: [
      { from: "START", to: "n1" },
      { from: "n1", to: "n2" },
      { from: "n2", to: "n3" },
      { from: "n3", to: "END" },
    ],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec;
}

describe("pause / continueRun", () => {
  it("pauses after the in-flight node and continues the rest without re-running completed nodes", async () => {
    const events: FlowgraphEvent[] = [];
    const compiled = await compileGraph(threeStepSpec(), {
      sinks: [(ev) => { events.push(ev); }],
    });

    const pause = new AbortController();
    const threadId = "pause-t1";

    // Abort pause after the first node completes.
    const unsub = compiled.events.subscribe((ev) => {
      if (ev.type === "node.end" && ev.scope.nodeId === "n1") {
        pause.abort();
      }
    });

    const paused = await compiled.run({
      threadId,
      pauseSignal: pause.signal,
      onInterrupt: "fail",
    });
    unsub();

    expect(paused.status).toBe("paused");
    expect(paused.state["a"]).toBe("a");
    expect(paused.state["b"] == null).toBe(true);
    expect(paused.state["c"] == null).toBe(true);
    expect(events.some((e) => e.type === "run.paused")).toBe(true);

    const endsBeforeContinue = events.filter((e) => e.type === "node.end").map((e) => e.scope.nodeId);
    expect(endsBeforeContinue).toEqual(["n1"]);

    const continued = await compiled.continueRun({
      threadId,
      onInterrupt: "fail",
    });

    expect(continued.status).toBe("completed");
    expect(continued.state["a"]).toBe("a");
    expect(continued.state["b"]).toBe("b");
    expect(continued.state["c"]).toBe("c");
    expect(events.some((e) => e.type === "run.continued")).toBe(true);

    const allEnds = events.filter((e) => e.type === "node.end").map((e) => e.scope.nodeId);
    expect(allEnds).toEqual(["n1", "n2", "n3"]);
  });

  it("runs to completion when pauseSignal is never aborted", async () => {
    const pause = new AbortController();
    const compiled = await compileGraph(threeStepSpec());
    const result = await compiled.run({
      threadId: "pause-t2",
      pauseSignal: pause.signal,
      onInterrupt: "fail",
    });
    expect(result.status).toBe("completed");
    expect(result.state["a"]).toBe("a");
    expect(result.state["b"]).toBe("b");
    expect(result.state["c"]).toBe("c");
  });

  it("resumeFrom continues from a historical checkpoint id", async () => {
    const compiled = await compileGraph(threeStepSpec());
    const threadId = "resume-from-t1";
    const pause = new AbortController();
    const unsub = compiled.events.subscribe((ev) => {
      if (ev.type === "node.end" && ev.scope.nodeId === "n1") pause.abort();
    });
    const paused = await compiled.run({
      threadId,
      pauseSignal: pause.signal,
      onInterrupt: "fail",
    });
    unsub();
    expect(paused.status).toBe("paused");

    const history = await compiled.getStateHistory(threadId);
    expect(history.length).toBeGreaterThan(0);
    const afterN1 = history.find((s) => s.values["a"] === "a" && s.values["b"] == null);
    expect(afterN1?.checkpointId).toBeTruthy();

    const resumed = await compiled.resumeFrom({
      threadId,
      checkpointId: afterN1!.checkpointId!,
      resume: true,
      onInterrupt: "fail",
    });
    expect(resumed.status).toBe("completed");
    expect(resumed.state["a"]).toBe("a");
    expect(resumed.state["b"]).toBe("b");
    expect(resumed.state["c"]).toBe("c");
  });

  it("step advances a single superstep", async () => {
    const compiled = await compileGraph(threeStepSpec());
    const threadId = "step-t1";
    const pause = new AbortController();
    const unsub = compiled.events.subscribe((ev) => {
      if (ev.type === "node.end" && ev.scope.nodeId === "n1") pause.abort();
    });
    await compiled.run({ threadId, pauseSignal: pause.signal, onInterrupt: "fail" });
    unsub();

    const stepped = await compiled.step({ threadId, onInterrupt: "fail" });
    expect(stepped.status).toBe("paused");
    expect(stepped.state["a"]).toBe("a");
    expect(stepped.state["b"]).toBe("b");
    expect(stepped.state["c"] ?? undefined).toBeUndefined();
    expect((await compiled.getState(threadId))?.next).toEqual(["n3"]);

    const last = await compiled.step({ threadId, onInterrupt: "fail" });
    expect(last.status).toBe("completed");
    expect(last.state["c"]).toBe("c");
    expect((await compiled.getState(threadId))?.next).toEqual([]);
  });

  it("step does not mutate the shared spec or limit concurrent runs", async () => {
    const spec = threeStepSpec();
    (spec.runtime as Record<string, unknown>)["recursionLimit"] = 10;
    const compiled = await compileGraph(spec);
    const threadId = "step-shared";
    const pause = new AbortController();
    const unsub = compiled.events.subscribe((ev) => {
      if (ev.type === "node.end" && ev.scope.nodeId === "n1") pause.abort();
    });
    await compiled.run({ threadId, pauseSignal: pause.signal, onInterrupt: "fail" });
    unsub();

    // A full run on another thread overlapping the step must not inherit any
    // step-only limit (the old implementation set runtime.recursionLimit = 1).
    const seenLimits: unknown[] = [];
    const unsubSeen = compiled.events.subscribe((ev) => {
      if (ev.type === "node.start") seenLimits.push(compiled.spec.runtime?.recursionLimit);
    });
    const [stepped, other] = await Promise.all([
      compiled.step({ threadId, onInterrupt: "fail" }),
      compiled.run({ threadId: "step-shared-other", onInterrupt: "fail" }),
    ]);
    expect(stepped.status).toBe("paused");
    expect(other.status).toBe("completed");
    expect(other.state["c"]).toBe("c");
    unsubSeen();
    expect(seenLimits.length).toBeGreaterThan(0);
    expect(new Set(seenLimits)).toEqual(new Set([10]));
    expect(compiled.spec.runtime?.recursionLimit).toBe(10);
  });

  it("step without a checkpointer fails clearly", async () => {
    const spec = threeStepSpec();
    (spec.runtime as Record<string, unknown>)["checkpoint"] = { enabled: false };
    const compiled = await compileGraph(spec);
    await expect(compiled.step({ threadId: "x" })).rejects.toThrow(/needs a checkpointer/);
  });
});

describe("a pause right before an approval gate", () => {
  const gated = (): GraphSpec => ({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "pause-gate" },
    state: { channels: { a: { type: "string" } } },
    nodes: [
      { id: "work", type: "function", with: { fn: "stepA", output: { to: "a" } } },
      { id: "gate", type: "hitl", with: { mode: "approve", message: "Ship it?" } },
    ],
    edges: [
      { from: "START", to: "work" },
      { from: "work", to: "gate" },
      { from: "gate", to: "END" },
    ],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec);

  async function pausedBeforeGate(threadId: string) {
    const compiled = await compileGraph(gated());
    const pause = new AbortController();
    const unsub = compiled.events.subscribe((ev) => {
      if (ev.type === "node.start" && ev.scope.nodeId === "work") pause.abort();
    });
    const paused = await compiled.run({ threadId, pauseSignal: pause.signal, onInterrupt: "fail" });
    unsub();
    expect(paused.status).toBe("paused");
    return compiled;
  }

  it("continue stops at the gate instead of answering it", async () => {
    const compiled = await pausedBeforeGate("pause-gate-1");
    const continued = await compiled.continueRun({ threadId: "pause-gate-1", onInterrupt: "fail" });
    expect(continued.status).toBe("interrupted");
    expect(continued.state["outputs"]).not.toHaveProperty("gate");
    const answered = await compiled.resume({ threadId: "pause-gate-1", resume: false, onInterrupt: "fail" });
    expect(answered.state["outputs"]).not.toMatchObject({ gate: { approved: true } });
  });

  it("a resume value sent to a paused thread does not answer the gate either", async () => {
    const compiled = await pausedBeforeGate("pause-gate-2");
    const resumed = await compiled.resume({ threadId: "pause-gate-2", resume: true, onInterrupt: "fail" });
    expect(resumed.status).toBe("interrupted");
    const approved = await compiled.resume({ threadId: "pause-gate-2", resume: true, onInterrupt: "fail" });
    expect(approved.status).toBe("completed");
    expect(approved.state["outputs"]).toMatchObject({ gate: { approved: true } });
  });
});
