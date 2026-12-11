import { describe, expect, it } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./index.js";
import { registerFunction } from "./nodes/function.js";

const ran: string[] = [];
registerFunction("r12-mark", async (input) => {
  ran.push(String((input as { name: string }).name));
  return { ok: true };
});

const gate = (id: string) => ({ id, type: "hitl", with: { mode: "approve", message: `${id}?` } });
const mark = (id: string) => ({ id, type: "function", with: { fn: "r12-mark" }, input: { name: id } });

function spec(): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "r12" },
    nodes: [gate("legal"), gate("design"), mark("after-legal"), mark("after-design")],
    edges: [
      { from: "START", to: ["legal", "design"] },
      { from: "legal", to: "after-legal" },
      { from: "design", to: "after-design" },
      { from: "after-legal", to: "END" },
      { from: "after-design", to: "END" },
    ],
    runtime: { checkpoint: { enabled: true, backend: "memory" } },
  } as unknown as GraphSpec;
}

/**
 * R12, confirmed: gates opened by one fan-out sit in the same step. Answering one of them
 * records its answer, but its branch's next node waits until every gate in that step is
 * answered, because a step finishes as a whole. Lint warns about this shape
 * (PARALLEL_GATES_WAIT) and points at `spawn`, which gives each branch its own run.
 * This test pins the behavior so a change to it is deliberate.
 */
describe("answering one of two gates opened in the same step (R12)", () => {
  it("keeps the answered branch waiting until the other gate is answered", async () => {
    ran.length = 0;
    const compiled = await compileGraph(spec());
    const r1 = await compiled.run({ threadId: "r12", onInterrupt: "fail" });
    expect(r1.status).toBe("interrupted");
    const byNode = (r: typeof r1, node: string) =>
      r.interrupts!.find((it) => (it.payload as { data: { __nodeId: string } }).data.__nodeId === node)!;

    const r2 = await compiled.resume({ threadId: "r12", resume: { [byNode(r1, "legal").id]: true }, onInterrupt: "fail" });
    expect(r2.status).toBe("interrupted");
    expect(r2.interrupts!.map((it) => (it.payload as { data: { __nodeId: string } }).data.__nodeId)).toEqual(["design"]);
    expect(ran).toEqual([]); // after-legal has not run yet

    const r3 = await compiled.resume({ threadId: "r12", resume: { [byNode(r2, "design").id]: true }, onInterrupt: "fail" });
    expect(r3.status).toBe("completed");
    expect([...ran].sort()).toEqual(["after-design", "after-legal"]);
  });
});
