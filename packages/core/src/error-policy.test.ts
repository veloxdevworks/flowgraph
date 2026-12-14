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

  it("replaces a legacy plain-string route with an item route, then keeps the lowest index", async () => {
    const { reduceRouting, routedTarget } = await import("./runtime/routing-policy.js");
    // A checkpoint written before item routes were tagged holds a plain string.
    let state = reduceRouting({ fan: "h-old" }, { fan: { mapRoute: "h2", index: 2 } });
    expect(state["fan"]).toEqual({ mapRoute: "h2", index: 2 });
    state = reduceRouting(state, { fan: { mapRoute: "h1", index: 1 } });
    state = reduceRouting(state, { fan: { mapRoute: "h3", index: 3 } });
    expect(state["fan"]).toEqual({ mapRoute: "h1", index: 1 });
    expect(routedTarget(state["fan"])).toBe("h1");
    expect(routedTarget("h-old")).toBe("h-old");
  });
});

describe("{{ lastError }} after several map items route", () => {
  const lastErrorMark = (id: string, sink: unknown[]) => {
    registerFunction(`epLast_${id}`, (input) => {
      sink.push(input);
      return [id];
    });
    return {
      id,
      type: "function",
      with: { fn: `epLast_${id}`, output: { to: "seen" } },
      input: { id, from: "{{ lastError.nodeId }}", message: "{{ lastError.message }}", routedTo: "{{ lastError.routedTo }}" },
    };
  };

  for (const order of ["lowest first", "lowest last"] as const) {
    it(`is the winning item's error (${order})`, async () => {
      registerFunction(`epLastItem_${order}`, async (input) => {
        const n = (input as { n: number }).n;
        const delay = order === "lowest first" ? n * 15 : (4 - n) * 15;
        await new Promise((resolve) => setTimeout(resolve, delay));
        throw new Error(`item ${n} down`);
      });
      const hook: Hook = {
        phase: "node:error",
        where: { nodeId: "fan" },
        handler: (ctx) => ({ kind: "route", to: `h${(ctx.payload.error as Error).message.split(" ")[1]}` }),
      };
      const sink: unknown[] = [];
      const handlers = [0, 1, 2, 3].map((i) => lastErrorMark(`h${i}`, sink));
      const after = lastErrorMark("after", sink);
      const spec = graph(
        [fan(`epLastItem_${order}`, undefined, "{{ [0, 1, 2, 3] }}"), mark("next"), ...handlers, after],
        [
          { from: "START", to: "fan" },
          { from: "fan", to: "next" },
          { from: "next", to: "END" },
          { from: "h0", to: "after" },
          { from: "after", to: "END" },
          ...handlers.slice(1).map((h) => ({ from: h.id, to: "END" })),
        ],
      );
      const r = await (await compileGraph(spec, { hooks: [hook] })).run();
      expect(r.status).toBe("completed");
      expect(r.state["seen"]).toEqual(["h0", "after"]);
      // The handler and the nodes after it read the item whose route won.
      expect(sink).toEqual([
        { id: "h0", from: "fan[0]", message: "item 0 down", routedTo: "h0" },
        { id: "after", from: "fan[0]", message: "item 0 down", routedTo: "h0" },
      ]);
    });
  }
});

describe("map item hook retry details", () => {
  it("records the retry's error when on.error is continue", async () => {
    let calls = 0;
    registerFunction("epItemContinue", (input) => {
      const n = (input as { n: number }).n;
      if (n !== 1) return `item ${n}`;
      calls++;
      throw new Error(`attempt ${calls}`);
    });
    const spec = graph(
      [fan("epItemContinue", "continue"), mark("next")],
      [
        { from: "START", to: "fan" },
        { from: "fan", to: "next" },
        { from: "next", to: "END" },
      ],
      retryHook("fan"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("completed");
    expect(calls).toBe(2);
    expect(r.state["seen"]).toEqual(["next"]);
    const issue = r.issues?.find((i) => i.code === "ERROR_SWALLOWED" && i.nodeId === "fan[1]");
    expect(issue?.message).toBe('map item/node "fan[1]" failed: attempt 2');
    expect(issue?.detail).toEqual(expect.objectContaining({ error: "attempt 2" }));
  });

  it("emits node.start once for a retried item", async () => {
    let calls = 0;
    registerFunction("epItemEvents", (input) => {
      const n = (input as { n: number }).n;
      if (n === 0 && ++calls === 1) throw new Error("flaky");
      return n;
    });
    const spec = graph(
      [fan("epItemEvents", undefined, "{{ [0] }}")],
      [
        { from: "START", to: "fan" },
        { from: "fan", to: "END" },
      ],
      retryHook("fan"),
    );
    const compiled = await compileGraph(spec);
    const events: string[] = [];
    compiled.events.subscribe((e) => {
      if ((e.data as { nodeId?: string }).nodeId === "fan[0]" && e.type.startsWith("node.")) events.push(e.type);
    });
    const r = await compiled.run();
    expect(r.status).toBe("completed");
    expect(events).toEqual(["node.start", "node.retry", "node.end"]);
  });
});

describe("a failed hook retry that must not be recovered", () => {
  it("passes a flow fail through", async () => {
    let calls = 0;
    registerFunction("epRetryFails", async () => {
      calls++;
      if (calls === 1) throw new Error("down");
      const { FlowFailureError } = await import("./runtime/failure.js");
      throw new FlowFailureError("give up");
    });
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epRetryFails" }, on: { error: "route:h" } }, mark("h")],
      [
        { from: "START", to: "work" },
        { from: "work", to: "END" },
        { from: "h", to: "END" },
      ],
      retryHook("work"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("error");
    expect(calls).toBe(2);
    expect(r.state["seen"] ?? []).toEqual([]);
    expect(r.issues ?? []).not.toContainEqual(expect.objectContaining({ code: "ERROR_ROUTED" }));
  });

  it("passes a routing failure through", async () => {
    let calls = 0;
    registerFunction("epRetryNoMatch", () => {
      calls++;
      if (calls === 1) throw new Error("down");
      throw Object.assign(new Error("router has no matching route and no default"), { code: "NO_MATCH" });
    });
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epRetryNoMatch" }, on: { error: "route:h" } }, mark("h")],
      [
        { from: "START", to: "work" },
        { from: "work", to: "END" },
        { from: "h", to: "END" },
      ],
      retryHook("work"),
    );
    const r = await (await compileGraph(spec)).run();
    expect(r.status).toBe("error");
    expect(calls).toBe(2);
    expect(r.state["seen"] ?? []).toEqual([]);
    expect(r.issues ?? []).not.toContainEqual(expect.objectContaining({ code: "ERROR_ROUTED" }));
  });
});

describe("an interrupt during a hook retry", () => {
  const checkpointed = { checkpoint: { enabled: true, backend: "memory" } };

  it("suspends a plain node and resumes it", async () => {
    let calls = 0;
    registerFunction("epRetryAsks", (_input, ctx) => {
      calls++;
      if (calls % 2 === 1) throw new Error("down");
      return [ctx.interrupt<string>({ reason: "approve retry" })];
    });
    const spec = graph(
      [{ id: "work", type: "function", with: { fn: "epRetryAsks", output: { to: "out" } }, on: { error: "route:h" } }, mark("h")],
      [
        { from: "START", to: "work" },
        { from: "work", to: "END" },
        { from: "h", to: "END" },
      ],
      { ...retryHook("work"), ...checkpointed },
    );
    const compiled = await compileGraph(spec);
    const threadId = `ep-interrupt-${Date.now()}`;
    const first = await compiled.run({ threadId });
    expect(first.status).toBe("interrupted");
    const resumed = await compiled.resume({ threadId, resume: "ok" });
    expect(resumed.status).toBe("completed");
    expect(resumed.state["out"]).toEqual(["ok"]);
    expect(resumed.state["seen"] ?? []).toEqual([]);
  });

  it("suspends a map item and resumes it", async () => {
    let calls = 0;
    registerFunction("epItemRetryAsks", (input, ctx) => {
      const n = (input as { n: number }).n;
      if (n !== 0) return `item ${n}`;
      calls++;
      if (calls % 2 === 1) throw new Error("down");
      return ctx.interrupt<string>({ reason: "approve retry" });
    });
    const spec = graph(
      [fan("epItemRetryAsks", "route:h", "{{ [0, 1] }}"), mark("h")],
      [
        { from: "START", to: "fan" },
        { from: "fan", to: "END" },
        { from: "h", to: "END" },
      ],
      { ...retryHook("fan"), ...checkpointed },
    );
    const compiled = await compileGraph(spec);
    const threadId = `ep-item-interrupt-${Date.now()}`;
    const first = await compiled.run({ threadId });
    expect(first.status).toBe("interrupted");
    const resumed = await compiled.resume({ threadId, resume: "ok" });
    expect(resumed.status).toBe("completed");
    expect(resumed.state["out"]).toEqual(["ok", "item 1"]);
    expect(resumed.state["seen"] ?? []).toEqual([]);
  });
});
