import { describe, expect, it } from "vitest";
import { GraphSpecSchema, type GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { registerFunction } from "./nodes/function.js";
import type { Hook } from "./hooks/types.js";

function graph(nodes: unknown[], edges: unknown[], runtime: Record<string, unknown> = {}): GraphSpec {
  return GraphSpecSchema.parse({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "error-policy" },
    state: { channels: { seen: { type: "array", reducer: "append" }, out: { type: "array", reducer: "append" } } },
    nodes,
    edges,
    runtime,
  });
}

const mark = (id: string, fn = "epMark") => ({
  id,
  type: "function",
  with: { fn, output: { to: "seen" } },
  input: { id, from: "{{ lastError.nodeId }}", routedTo: "{{ lastError.routedTo }}" },
});

registerFunction("epMark", (input) => [(input as { id: string }).id]);

const retryHook = (nodeId: string) => ({ hooks: [{ on: "node:error", where: { nodeId }, do: "retry" }] });

describe("a failed hook retry goes through on.error", () => {
  it("routes a plain node to its on.error handler", async () => {
    let calls = 0;
    registerFunction("epAlwaysFails", () => {
      calls++;
      throw Object.assign(new Error(`attempt ${calls} failed`), { code: "STILL_DOWN" });
    });
    const seen: unknown[] = [];
    registerFunction("epHandler", (input) => {
      seen.push(input);
      return ["h"];
    });
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epAlwaysFails" }, on: { error: "route:h" } }, mark("next"), mark("h", "epHandler")],
      [
        { from: "START", to: "work" },
        { from: "work", to: "next" },
        { from: "next", to: "END" },
        { from: "h", to: "END" },
      ],
      retryHook("work"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("completed");
    expect(calls).toBe(2);
    expect(r.state["seen"]).toEqual(["h"]);
    // h sees the retry's error, not the first one.
    expect(seen).toEqual([{ id: "h", from: "work", routedTo: "h" }]);
    expect(r.issues).toContainEqual(
      expect.objectContaining({ code: "ERROR_ROUTED", nodeId: "work", detail: expect.objectContaining({ error: "attempt 2 failed", code: "STILL_DOWN", routedTo: "h" }) }),
    );
  });

  it("continues when on.error is continue", async () => {
    let calls = 0;
    registerFunction("epAlwaysFailsContinue", () => {
      calls++;
      throw new Error("down");
    });
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epAlwaysFailsContinue" }, on: { error: "continue" } }, mark("next")],
      [
        { from: "START", to: "work" },
        { from: "work", to: "next" },
        { from: "next", to: "END" },
      ],
      retryHook("work"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("completed");
    expect(calls).toBe(2);
    expect(r.state["seen"]).toEqual(["next"]);
    expect(r.issues).toContainEqual(expect.objectContaining({ code: "ERROR_SWALLOWED", nodeId: "work" }));
  });

  it("fails the run without an on.error policy", async () => {
    let calls = 0;
    registerFunction("epAlwaysFailsBare", () => {
      calls++;
      throw new Error("down");
    });
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epAlwaysFailsBare" } }],
      [
        { from: "START", to: "work" },
        { from: "work", to: "END" },
      ],
      retryHook("work"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("error");
    expect(calls).toBe(2);
  });

  it("asks the hooks only once", async () => {
    let calls = 0;
    let asked = 0;
    registerFunction("epAlwaysFailsOnce", () => {
      calls++;
      throw new Error("down");
    });
    const hook: Hook = { phase: "node:error", handler: () => (asked++, { kind: "retry" }) };
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epAlwaysFailsOnce" }, on: { error: "route:h" } }, mark("h")],
      [
        { from: "START", to: "work" },
        { from: "work", to: "END" },
        { from: "h", to: "END" },
      ],
    );
    const r = await (await compileGraph(spec, { hooks: [hook] })).run();
    expect(r.status).toBe("completed");
    expect({ calls, asked }).toEqual({ calls: 2, asked: 1 });
    expect(r.state["seen"]).toEqual(["h"]);
  });
});

const fan = (fn: string, on?: string, over = "{{ [0, 1, 2] }}") => ({
  id: "fan",
  type: "map",
  ...(on ? { on: { error: on } } : {}),
  with: {
    over,
    as: "n",
    node: { type: "function", with: { fn }, input: { n: "{{ n }}" } },
    collect: { to: "out" },
  },
});

describe("map items and hook retries", () => {
  it("re-runs a failed item when a hook asks", async () => {
    const attempts = new Map<number, number>();
    registerFunction("epFlakyItem", (input) => {
      const n = (input as { n: number }).n;
      attempts.set(n, (attempts.get(n) ?? 0) + 1);
      if (n === 1 && attempts.get(n) === 1) throw new Error("flaky");
      return `item ${n}`;
    });
    const spec = graph(
      [fan("epFlakyItem", "route:h"), mark("next"), mark("h")],
      [
        { from: "START", to: "fan" },
        { from: "fan", to: "next" },
        { from: "next", to: "END" },
        { from: "h", to: "END" },
      ],
      retryHook("fan"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("completed");
    expect(Object.fromEntries(attempts)).toEqual({ 0: 1, 1: 2, 2: 1 });
    expect(r.state["out"]).toEqual(["item 0", "item 1", "item 2"]);
    expect(r.state["seen"]).toEqual(["next"]);
  });

  it("routes an item whose retry fails to its on.error handler", async () => {
    let calls = 0;
    registerFunction("epBadItem", (input) => {
      const n = (input as { n: number }).n;
      if (n !== 1) return `item ${n}`;
      calls++;
      throw new Error(`item 1 attempt ${calls}`);
    });
    const seen: unknown[] = [];
    registerFunction("epMapHandler", (input) => {
      seen.push(input);
      return ["h"];
    });
    const spec = graph(
      [fan("epBadItem", "route:h"), mark("next"), mark("h", "epMapHandler")],
      [
        { from: "START", to: "fan" },
        { from: "fan", to: "next" },
        { from: "next", to: "END" },
        { from: "h", to: "END" },
      ],
      retryHook("fan"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("completed");
    expect(calls).toBe(2);
    expect(r.state["seen"]).toEqual(["h"]);
    expect(seen).toEqual([{ id: "h", from: "fan[1]", routedTo: "h" }]);
    expect(r.issues).toContainEqual(
      expect.objectContaining({ code: "ERROR_ROUTED", nodeId: "fan[1]", detail: expect.objectContaining({ error: "item 1 attempt 2" }) }),
    );
  });
});

describe("several map items routing", () => {
  it("takes the route of the lowest failing item, whatever finishes first", async () => {
    // Item i fails after a delay; lower items fail later, so arrival order is the reverse of index order.
    registerFunction("epRouteItem", async (input) => {
      const n = (input as { n: number }).n;
      await new Promise((resolve) => setTimeout(resolve, (4 - n) * 15 + Math.random() * 5));
      throw new Error(String(n));
    });
    const hook: Hook = {
      phase: "node:error",
      where: { nodeId: "fan" },
      handler: (ctx) => ({ kind: "route", to: `h${(ctx.payload.error as Error).message}` }),
    };
    const handlers = [0, 1, 2, 3].map((i) => mark(`h${i}`));
    const spec = graph(
      [fan("epRouteItem", undefined, "{{ [0, 1, 2, 3] }}"), mark("next"), ...handlers],
      [
        { from: "START", to: "fan" },
        { from: "fan", to: "next" },
        { from: "next", to: "END" },
        ...handlers.map((h) => ({ from: h.id, to: "END" })),
      ],
    );
    const compiled = await compileGraph(spec, { hooks: [hook] });
    for (let i = 0; i < 10; i++) {
      const r = await compiled.run();
      expect(r.status).toBe("completed");
      expect(r.state["seen"]).toEqual(["h0"]);
    }
  });

  it("is stable across varied item timings", async () => {
    registerFunction("epRouteItemRandom", async (input) => {
      const n = (input as { n: number }).n;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 4));
      if (n % 2 === 1) throw new Error(String(n));
      return n;
    });
    const hook: Hook = {
      phase: "node:error",
      where: { nodeId: "fan" },
      handler: (ctx) => ({ kind: "route", to: `h${(ctx.payload.error as Error).message}` }),
    };
    const handlers = [1, 3, 5].map((i) => mark(`h${i}`));
    const spec = graph(
      [fan("epRouteItemRandom", undefined, "{{ [0, 1, 2, 3, 4, 5] }}"), mark("next"), ...handlers],
      [
        { from: "START", to: "fan" },
        { from: "fan", to: "next" },
        { from: "next", to: "END" },
        ...handlers.map((h) => ({ from: h.id, to: "END" })),
      ],
    );
    const compiled = await compileGraph(spec, { hooks: [hook] });
    const routes = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const r = await compiled.run();
      routes.add(JSON.stringify(r.state["seen"]));
    }
    expect([...routes]).toEqual([JSON.stringify(["h1"])]);
  });
});

describe("route:END still ends the run", () => {
  registerFunction("epBoom", () => {
    throw new Error("boom");
  });

  it("for a node:error hook", async () => {
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epBoom" } }, mark("next")],
      [
        { from: "START", to: "work" },
        { from: "work", to: "next" },
        { from: "next", to: "END" },
      ],
      { hooks: [{ on: "node:error", where: { nodeId: "work" }, do: "route:END" }] },
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("completed");
    expect(r.state["seen"]).toEqual([]);
  });

  it("for a node:error hook retry that fails again", async () => {
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epBoom" }, on: { error: "route:END" } }, mark("next")],
      [
        { from: "START", to: "work" },
        { from: "work", to: "next" },
        { from: "next", to: "END" },
      ],
      retryHook("work"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("completed");
    expect(r.state["seen"]).toEqual([]);
  });

  it("for a map on.error", async () => {
    const spec = graph(
      [fan("epBoom", "route:END"), mark("next")],
      [
        { from: "START", to: "fan" },
        { from: "fan", to: "next" },
        { from: "next", to: "END" },
      ],
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("completed");
    expect(r.state["seen"]).toEqual([]);
  });
});

describe("reduceRouting", () => {
  it("keeps the lowest map item route in any write order", async () => {
    const { reduceRouting } = await import("./runtime/routing-policy.js");
    const writes = [{ fan: { mapRoute: "h2", index: 2 } }, { fan: { mapRoute: "h0", index: 0 } }, { fan: { mapRoute: "h1", index: 1 } }];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0]]) {
      const state = order.reduce<Record<string, unknown>>((cur, i) => reduceRouting(cur, writes[i]!), { fan: null });
      expect(state["fan"]).toEqual({ mapRoute: "h0", index: 0 });
    }
    // A reset or a plain destination still replaces it.
    expect(reduceRouting({ fan: { mapRoute: "h0", index: 0 } }, { fan: null })).toEqual({ fan: null });
    expect(reduceRouting({ fan: { mapRoute: "h0", index: 0 } }, { fan: "next" })).toEqual({ fan: "next" });
  });
});
