import { describe, expect, it } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { validateSpec } from "./loader.js";

const gate = (id: string) => ({ id, type: "hitl", with: { mode: "approve", message: `${id}?` } });

function graph(edges: unknown[], nodes: unknown[] = [gate("legal"), gate("design"), { id: "after", type: "function", with: { fn: "x" } }]): GraphSpec {
  return { apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "gates" }, nodes, edges } as unknown as GraphSpec;
}
const found = (spec: GraphSpec) => validateSpec(spec).filter((d) => d.code === "PARALLEL_GATES_WAIT");

describe("lint: gates opened in the same step (R12)", () => {
  it("warns when one fan-out opens two gates", () => {
    const d = found(graph([
      { from: "START", to: ["legal", "design"] },
      { from: "legal", to: "after" },
      { from: "design", to: "after" },
      { from: "after", to: "END" },
    ]));
    expect(d).toHaveLength(1);
    expect(d[0]!.severity).toBe("warning");
    expect(d[0]!.message).toContain('"legal", "design"');
    expect(d[0]!.message).toContain("spawn");
  });

  it("counts separate edges from the same node", () => {
    expect(found(graph([
      { from: "START", to: "legal" },
      { from: "START", to: "design" },
      { from: "legal", to: "after" },
      { from: "design", to: "after" },
      { from: "after", to: "END" },
    ]))).toHaveLength(1);
  });

  it("is quiet for conditional branches and a single gate", () => {
    expect(found(graph([
      { from: "START", branch: [{ when: "{{ true }}", to: "legal" }, { default: true, to: "design" }] },
      { from: "legal", to: "after" },
      { from: "design", to: "after" },
      { from: "after", to: "END" },
    ]))).toEqual([]);
    expect(found(graph([
      { from: "START", to: ["legal", "after"] },
      { from: "legal", to: "END" },
      { from: "after", to: "END" },
    ], [gate("legal"), { id: "after", type: "function", with: { fn: "x" } }]))).toEqual([]);
  });
});
