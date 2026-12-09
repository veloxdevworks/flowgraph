import { describe, expect, it } from "vitest";
import { GraphSpecSchema } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { registerFunction } from "./nodes/function.js";

function boom(name: string, code = "UPSTREAM_DOWN") {
  registerFunction(name, async () => {
    throw Object.assign(new Error("service returned 503"), { code });
  });
}

function capture(name: string) {
  const seen: unknown[] = [];
  registerFunction(name, async (input) => {
    seen.push(input);
    return "handled";
  });
  return seen;
}

function graph(nodes: unknown[], edges: unknown[], extra: Record<string, unknown> = {}) {
  return GraphSpecSchema.parse({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "error-route" },
    state: { channels: { items: { type: "array", default: [1] } } },
    nodes,
    edges,
    ...extra,
  });
}

const attention = (fn: string) => ({
  id: "attention",
  type: "function",
  with: { fn },
  input: {
    node: "{{ lastError.nodeId }}",
    code: "{{ lastError.code }}",
    message: "{{ lastError.message }}",
    routedTo: "{{ lastError.routedTo }}",
  },
});

describe("on.error: route: records the error (R7)", () => {
  it("gives the routed node lastError and an ERROR_ROUTED issue", async () => {
    boom("r7-boom");
    const seen = capture("r7-attention");
    const spec = graph(
      [
        { id: "work", type: "function", with: { fn: "r7-boom" }, on: { error: "route:attention" } },
        attention("r7-attention"),
      ],
      [
        { from: "START", to: "work" },
        { from: "work", to: "END" },
        { from: "attention", to: "END" },
      ],
    );
    const result = await (await compileGraph(spec)).run();
    expect(result.status).toBe("completed");
    expect(seen).toEqual([{ node: "work", code: "UPSTREAM_DOWN", message: "service returned 503", routedTo: "attention" }]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "ERROR_ROUTED",
        nodeId: "work",
        detail: expect.objectContaining({ code: "UPSTREAM_DOWN", error: "service returned 503", routedTo: "attention" }),
      }),
    );
  });

  it("records the error when a node:error hook routes", async () => {
    boom("r7-hook-boom", "HOOK_CODE");
    const seen = capture("r7-hook-attention");
    const spec = graph(
      [
        { id: "work", type: "function", with: { fn: "r7-hook-boom" } },
        attention("r7-hook-attention"),
      ],
      [
        { from: "START", to: "work" },
        { from: "work", to: "END" },
        { from: "attention", to: "END" },
      ],
      { runtime: { hooks: [{ on: "node:error", where: { nodeId: "work" }, do: "route:attention" }] } },
    );
    const result = await (await compileGraph(spec)).run();
    expect(result.status).toBe("completed");
    expect(seen).toEqual([{ node: "work", code: "HOOK_CODE", message: "service returned 503", routedTo: "attention" }]);
  });

  it("is null before any error", async () => {
    const seen: unknown[] = [];
    registerFunction("r7-none", async (input) => {
      seen.push(input);
      return "ok";
    });
    const spec = graph(
      [{ id: "only", type: "function", with: { fn: "r7-none" }, input: { e: "{{ lastError }}" } }],
      [
        { from: "START", to: "only" },
        { from: "only", to: "END" },
      ],
    );
    await (await compileGraph(spec)).run();
    expect(seen).toEqual([{ e: null }]);
  });
});

describe("a subgraph's fail reaches the parent's on.error route (R8)", () => {
  const child = graph(
    [{ id: "stop", type: "fail", with: { reason: "design lint failed" } }],
    [{ from: "START", to: "stop" }],
  );

  it("routes a child's fail and records it", async () => {
    const seen = capture("r8-attention");
    const spec = graph(
      [
        { id: "design", type: "subgraph", spec: child, on: { error: "route:attention" } },
        attention("r8-attention"),
      ],
      [
        { from: "START", to: "design" },
        { from: "design", to: "END" },
        { from: "attention", to: "END" },
      ],
    );
    const result = await (await compileGraph(spec)).run();
    expect(result.status).toBe("completed");
    expect(seen).toEqual([{ node: "design", code: "FLOW_FAILED", message: "design lint failed", routedTo: "attention" }]);
  });

  it("still ends the run under continue or a continue hook", async () => {
    const spec = graph(
      [{ id: "design", type: "subgraph", spec: child, on: { error: "continue" } }],
      [
        { from: "START", to: "design" },
        { from: "design", to: "END" },
      ],
      { runtime: { hooks: [{ on: "node:error", do: "continue" }] } },
    );
    const result = await (await compileGraph(spec)).run();
    expect(result.status).toBe("error");
    expect(result.error).toMatchObject({ code: "FLOW_FAILED", message: "design lint failed" });
  });

  it("does not let a node:error hook swallow a routed subgraph's fail", async () => {
    const seen = capture("r8-hook-attention");
    const spec = graph(
      [
        { id: "design", type: "subgraph", spec: child, on: { error: "route:attention" } },
        attention("r8-hook-attention"),
      ],
      [
        { from: "START", to: "design" },
        { from: "design", to: "END" },
        { from: "attention", to: "END" },
      ],
      { runtime: { hooks: [{ on: "node:error", do: "continue" }] } },
    );
    const result = await (await compileGraph(spec)).run();
    expect(result.status).toBe("completed");
    expect(seen).toHaveLength(1);
  });

  it("routes a mapped subgraph item's fail", async () => {
    const seen = capture("r8-map-attention");
    const spec = graph(
      [
        {
          id: "m",
          type: "map",
          on: { error: "route:attention" },
          with: { over: "{{ state.items }}", node: { type: "subgraph", spec: child } },
        },
        attention("r8-map-attention"),
      ],
      [
        { from: "START", to: "m" },
        { from: "m", to: "END" },
        { from: "attention", to: "END" },
      ],
    );
    const result = await (await compileGraph(spec)).run();
    expect(result.status).toBe("completed");
    expect(seen).toEqual([{ node: "m[0]", code: "FLOW_FAILED", message: "design lint failed", routedTo: "attention" }]);
  });
});

describe("lint: a node reached only through on.error (R18)", () => {
  it("does not warn NO_INBOUND_EDGE for an on.error route target", async () => {
    const { validateSpec } = await import("./loader.js");
    const spec = graph(
      [
        { id: "work", type: "function", with: { fn: "x" }, on: { error: "route:attention" } },
        { id: "attention", type: "function", with: { fn: "y" } },
      ],
      [
        { from: "START", to: "work" },
        { from: "work", to: "END" },
        { from: "attention", to: "END" },
      ],
    );
    expect(validateSpec(spec).filter((d) => d.code === "NO_INBOUND_EDGE")).toEqual([]);
  });

  it("does not warn for a map body's on.error route target", async () => {
    const { validateSpec } = await import("./loader.js");
    const spec = graph(
      [
        { id: "m", type: "map", with: { over: "{{ state.items }}", node: { type: "function", with: { fn: "x" }, on: { error: "route:attention" } } } },
        { id: "attention", type: "function", with: { fn: "y" } },
      ],
      [
        { from: "START", to: "m" },
        { from: "m", to: "END" },
        { from: "attention", to: "END" },
      ],
    );
    expect(validateSpec(spec).filter((d) => d.code === "NO_INBOUND_EDGE")).toEqual([]);
  });
});
