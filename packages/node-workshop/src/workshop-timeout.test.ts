import { describe, expect, it } from "vitest";
import { compileGraph, gateDeadlineDiagnostics } from "@flowgraph/core";
import type { GraphSpec } from "@flowgraph/spec";
import "./index.js";
import type { WorkshopContract } from "./index.js";

const HOUR = 3_600_000;

function graph(extra: Record<string, unknown>, withEscalate = false): GraphSpec {
  const nodes: unknown[] = [
    {
      id: "ws",
      type: "workshop",
      with: {
        message: "Workshop the feature",
        agenda: ["scope", "risks"],
        schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        requireCoverage: true,
        output: { to: "brief" },
        ...extra,
      },
    },
    { id: "after", type: "hitl", with: { mode: "approve", message: "after" } },
  ];
  const edges: unknown[] = [
    { from: "START", to: "ws" },
    { from: "ws", to: "after" },
    { from: "after", to: "END" },
  ];
  if (withEscalate) {
    nodes.push({ id: "escalate", type: "hitl", with: { mode: "approve", message: "escalate" } });
    edges.push({ from: "escalate", to: "END" });
  }
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "workshop-timeout" },
    state: { channels: { brief: { type: "object" } } },
    nodes,
    edges,
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec;
}

describe("workshop timeout", () => {
  it("puts deadlineAt and remindAt on the contract", async () => {
    const compiled = await compileGraph(graph({ timeout: "1d", remind: ["4h"], allowPartial: true }), {});
    const run = await compiled.run({ threadId: "c", onInterrupt: "fail" });
    const data = (run.interrupts![0]!.payload as { data: WorkshopContract }).data;
    expect(data.timeout).toBe("1d");
    expect(typeof data.deadlineAt).toBe("string");
    expect(data.remindAt).toHaveLength(1);
  });

  it("with allowPartial, an expired gate writes an incomplete session without schema or coverage checks", async () => {
    const compiled = await compileGraph(graph({ timeout: "1h", allowPartial: true }), {});
    const t0 = Date.now();
    await compiled.run({ threadId: "p", onInterrupt: "fail" });
    const sweep = await compiled.sweepGates("p", { now: t0 + 2 * HOUR });
    expect(sweep.expired).toHaveLength(1);
    expect(sweep.result?.status).toBe("interrupted");
    expect(sweep.result?.interrupts?.[0]?.reason).toBe("after");
    expect(sweep.result?.state.brief).toMatchObject({
      endedReason: "timeout",
      complete: false,
      timedOut: true,
      output: {},
    });
  });

  it("routes.timeout sends an expired session to its target", async () => {
    const compiled = await compileGraph(graph({ timeout: "1h", routes: { timeout: "escalate" } }, true), {});
    const t0 = Date.now();
    await compiled.run({ threadId: "r", onInterrupt: "fail" });
    const sweep = await compiled.sweepGates("r", { now: t0 + 2 * HOUR });
    expect(sweep.result?.interrupts?.[0]?.reason).toBe("escalate");
    expect(sweep.result?.state.brief).toMatchObject({ endedReason: "timeout", complete: false });
  });

  it("a finished session still follows the ordinary edges when routes.timeout is set", async () => {
    const compiled = await compileGraph(graph({ timeout: "1h", routes: { timeout: "escalate" } }, true), {});
    await compiled.run({ threadId: "ok", onInterrupt: "fail" });
    const done = await compiled.resume({
      threadId: "ok",
      resume: { output: { title: "x" }, coverage: { scope: true, risks: true } },
    });
    expect(done.interrupts?.[0]?.reason).toBe("after");
  });

  it("without allowPartial or a timeout route, an expiry fails the node once instead of re-prompting", async () => {
    const spec = graph({ timeout: "1h" });
    expect(gateDeadlineDiagnostics(spec).map((d) => d.code)).toContain("WORKSHOP_TIMEOUT_UNHANDLED");
    const compiled = await compileGraph(spec, {});
    const t0 = Date.now();
    await compiled.run({ threadId: "f", onInterrupt: "fail" });
    const sweep = await compiled.sweepGates("f", { now: t0 + 2 * HOUR });
    expect(sweep.result?.status).toBe("error");
    expect(sweep.result?.error).toMatchObject({ code: "WORKSHOP_TIMED_OUT" });
    expect(sweep.result?.interrupts ?? []).toHaveLength(0);
  });
});
