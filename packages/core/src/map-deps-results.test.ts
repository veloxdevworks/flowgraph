import { describe, expect, it } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./index.js";
import { registerFunction } from "./nodes/function.js";

function spec(fn: string, withExtra: Record<string, unknown>, tasks: unknown[], checkpoint = false): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "map-deps-results" },
    state: { channels: { tasks: { type: "array", default: tasks }, results: { type: "array" } } },
    nodes: [
      {
        id: "build",
        type: "map",
        with: {
          over: "{{ state.tasks }}",
          as: "t",
          dependsOn: "{{ t.after }}",
          node: { type: "function", with: { fn }, input: { name: "{{ t.name }}", deps: "{{ deps }}" } },
          collect: { to: "results" },
          ...withExtra,
        },
      },
    ],
    edges: [
      { from: "START", to: "build" },
      { from: "build", to: "END" },
    ],
    runtime: { checkpoint: checkpoint ? { enabled: true, backend: "memory" } : { enabled: false } },
  } as unknown as GraphSpec;
}

describe("map dependsOn: {{ deps }} (R15)", () => {
  it("gives each item its finished dependencies' results, keyed by item id", async () => {
    const seen: Record<string, unknown> = {};
    registerFunction("r15-ids", async (input) => {
      const { name, deps } = input as { name: string; deps: unknown };
      seen[name] = deps;
      return `${name}-out`;
    });
    const tasks = [
      { name: "schema" },
      { name: "api", after: ["schema"] },
      { name: "ui", after: ["api", "schema"] },
    ];
    const result = await (await compileGraph(spec("r15-ids", { id: "{{ t.name }}" }, tasks))).run({ input: {} });
    expect(result.status).toBe("completed");
    expect(seen).toEqual({
      schema: {},
      api: { schema: "schema-out" },
      ui: { api: "api-out", schema: "schema-out" },
    });
    expect(result.state["results"]).toEqual(["schema-out", "api-out", "ui-out"]);
  });

  it("keys by index without with.id", async () => {
    const seen: Record<string, unknown> = {};
    registerFunction("r15-index", async (input) => {
      const { name, deps } = input as { name: string; deps: unknown };
      seen[name] = deps;
      return { built: name };
    });
    const tasks = [{ name: "a" }, { name: "b", after: 0 }];
    await (await compileGraph(spec("r15-index", {}, tasks))).run({ input: {} });
    expect(seen).toEqual({ a: {}, b: { "0": { built: "a" } } });
  });

  it("carries deps across a checkpointed run", async () => {
    const seen: Record<string, unknown> = {};
    registerFunction("r15-ckpt", async (input) => {
      const { name, deps } = input as { name: string; deps: unknown };
      seen[name] = deps;
      return name.toUpperCase();
    });
    const tasks = [{ name: "x" }, { name: "y", after: ["x"] }, { name: "z", after: ["y"] }];
    const result = await (await compileGraph(spec("r15-ckpt", { id: "{{ t.name }}" }, tasks, true))).run({ input: {}, threadId: "r15" });
    expect(result.status).toBe("completed");
    expect(seen).toEqual({ x: {}, y: { x: "X" }, z: { y: "Y" } });
  });
});
