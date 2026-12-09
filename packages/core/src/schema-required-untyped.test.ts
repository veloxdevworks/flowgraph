import { describe, expect, it } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { validateSpec } from "./loader.js";

function agentGraph(schema: unknown): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "untyped" },
    nodes: [{ id: "plan", type: "agent", provider: "mock", with: { prompt: "plan", schema } }],
    edges: [
      { from: "START", to: "plan" },
      { from: "plan", to: "END" },
    ],
  } as unknown as GraphSpec;
}

const untyped = (spec: GraphSpec) => validateSpec(spec).filter((d) => d.code === "SCHEMA_REQUIRED_UNTYPED");

describe("lint: a required schema field with no type (R18)", () => {
  it("warns for a required field without a type, including one missing from properties", () => {
    const found = untyped(agentGraph({
      type: "object",
      required: ["tasks", "summary", "ghost"],
      properties: { tasks: { description: "the tasks" }, summary: { type: "string" } },
    }));
    expect(found.map((d) => [d.severity, d.path])).toEqual([
      ["warning", "nodes.plan.with.schema.properties.tasks"],
      ["warning", "nodes.plan.with.schema.properties.ghost"],
    ]);
    expect(found[1]!.message).toContain("not listed under properties");
  });

  it("walks nested objects and array items, and accepts enum, const, $ref and anyOf", () => {
    const found = untyped(agentGraph({
      type: "object",
      required: ["a", "b", "c", "d", "list"],
      properties: {
        a: { enum: ["x", "y"] },
        b: { const: 1 },
        c: { $ref: "#/definitions/c" },
        d: { anyOf: [{ type: "string" }, { type: "null" }] },
        list: { type: "array", items: { type: "object", required: ["id"], properties: { id: {} } } },
      },
    }));
    expect(found.map((d) => d.path)).toEqual(["nodes.plan.with.schema.properties.list.items.properties.id"]);
  });

  it("is quiet for a fully typed schema", () => {
    expect(untyped(agentGraph({ type: "object", required: ["x"], properties: { x: { type: "array", items: { type: "string" } } } }))).toEqual([]);
  });
});
