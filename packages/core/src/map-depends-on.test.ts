import { describe, expect, it } from "vitest";
import { MapWithSchema, type GraphSpec } from "@flowgraph/spec";
import { pendingInterrupts } from "./compiler.js";
import { compileGraph, type FlowgraphEvent } from "./index.js";
import { registerFunction } from "./nodes/function.js";
import type { NodeRunContext } from "./context.js";

type Task = { name: string; after?: unknown; gate?: boolean };

function spec(fn: string, extra: Record<string, unknown> = {}, checkpoint = false): GraphSpec {
  return {
    metadata: { name: "map-depends-on" },
    state: { channels: { tasks: { type: "array" }, results: { type: "array" } } },
    nodes: [
      {
        id: "build",
        type: "map",
        with: {
          over: "{{ state.tasks }}",
          as: "t",
          id: "{{ t.name }}",
          dependsOn: "{{ t.after }}",
          node: { type: "function", with: { fn }, input: { name: "{{ t.name }}", gate: "{{ t.gate }}" } },
          collect: { to: "results" },
          ...extra,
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

/** Records start/finish order and the peak number of items running at once. */
function recorder(fn: string, delayMs = 15) {
  const log: string[] = [];
  let active = 0;
  let peak = 0;
  registerFunction(fn, async (input) => {
    const { name } = input as { name: string };
    log.push(`start:${name}`);
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, delayMs));
    active--;
    log.push(`end:${name}`);
    return `built ${name}`;
  });
  return { log, peak: () => peak, starts: () => log.filter((e) => e.startsWith("start:")) };
}

const before = (log: string[], a: string, b: string) => {
  expect(log.indexOf(a)).toBeGreaterThanOrEqual(0);
  expect(log.indexOf(b)).toBeGreaterThan(log.indexOf(a));
};

describe("map with.dependsOn", () => {
  it("starts an item only after its dependencies finish and collects in input order", async () => {
    const rec = recorder("dep-order");
    const tasks: Task[] = [
      { name: "app", after: ["lib", "util"] },
      { name: "lib", after: "util" },
      { name: "util" },
      { name: "docs", after: null },
    ];
    const r = await (await compileGraph(spec("dep-order"))).run({ input: { tasks } });
    expect(r.status).toBe("completed");
    before(rec.log, "end:util", "start:lib");
    before(rec.log, "end:lib", "start:app");
    before(rec.log, "end:util", "start:app");
    // Independent items share the first wave.
    expect(rec.log.slice(0, 2).sort()).toEqual(["start:docs", "start:util"]);
    expect(r.state["results"]).toEqual(["built app", "built lib", "built util", "built docs"]);
  });

  it("keeps the concurrency limit within a wave", async () => {
    const rec = recorder("dep-limit");
    const tasks: Task[] = [
      { name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }, { name: "e" },
      { name: "z", after: ["a", "b", "c", "d", "e"] },
    ];
    const r = await (await compileGraph(spec("dep-limit", { concurrency: 2 }))).run({ input: { tasks } });
    expect(r.status).toBe("completed");
    expect(rec.peak()).toBe(2);
    expect(rec.log.at(-2)).toBe("start:z");
    expect(r.state["results"]).toHaveLength(6);
  });

  it("takes integer indexes without with.id", async () => {
    const rec = recorder("dep-index");
    const s = spec("dep-index");
    delete ((s.nodes[0] as { with: Record<string, unknown> }).with)["id"];
    const tasks: Task[] = [{ name: "second", after: 1 }, { name: "first" }, { name: "third", after: [0, 1] }];
    const r = await (await compileGraph(s)).run({ input: { tasks } });
    expect(r.status).toBe("completed");
    expect(rec.starts()).toEqual(["start:first", "start:second", "start:third"]);
    expect(r.state["results"]).toEqual(["built second", "built first", "built third"]);
  });

  it("treats an item skipped by its body when as finished, so its dependents start", async () => {
    const rec = recorder("dep-when");
    const s = spec("dep-when");
    const body = (s.nodes[0] as unknown as { with: { node: Record<string, unknown> } }).with.node;
    body["when"] = "{{ t.name != 'skipped' }}";
    const tasks: Task[] = [{ name: "skipped" }, { name: "dependent", after: "skipped" }];
    const r = await (await compileGraph(s)).run({ input: { tasks } });
    expect(r.status).toBe("completed");
    expect(rec.starts()).toEqual(["start:dependent"]);
  });

  it.each([
    ["a cycle", [{ name: "a", after: "b" }, { name: "b", after: "a" }, { name: "c" }], "MAP_DEPENDENCY_CYCLE", /cycle item 0 \("a"\) -> item 1 \("b"\) -> item 0/],
    ["a self-dependency", [{ name: "a" }, { name: "b", after: "b" }], "MAP_DEPENDENCY_CYCLE", /"b"\) depends on itself/],
    ["an unknown id", [{ name: "a" }, { name: "b", after: "nope" }], "MAP_DEPENDENCY_UNKNOWN", /"nope", which is not the id/],
    ["an out-of-range index", [{ name: "a" }, { name: "b", after: 2 }], "MAP_DEPENDENCY_UNKNOWN", /index 2, but "over" has 2 items/],
    ["a duplicate id", [{ name: "a" }, { name: "a" }], "MAP_ITEM_ID_DUPLICATE", /items 0 and 1 both have id "a"/],
    ["a missing id", [{ name: "a" }, { after: "a" }], "MAP_ITEM_ID_INVALID", /item 1 id rendered null/],
  ])("rejects %s before any item starts", async (_label, tasks, code, message) => {
    const rec = recorder(`dep-reject-${code}-${tasks.length}-${String(_label).length}`);
    const r = await (await compileGraph(spec(`dep-reject-${code}-${tasks.length}-${String(_label).length}`))).run({ input: { tasks } });
    expect(r.status).toBe("error");
    expect((r.error as { code?: string } | undefined)?.code).toBe(code);
    expect(r.error?.message).toMatch(message);
    expect(rec.log).toEqual([]);
  });

  it("rejects id strings when the map has no with.id", async () => {
    const rec = recorder("dep-no-id");
    const s = spec("dep-no-id");
    delete ((s.nodes[0] as { with: Record<string, unknown> }).with)["id"];
    const r = await (await compileGraph(s)).run({ input: { tasks: [{ name: "a" }, { name: "b", after: "a" }] } });
    expect((r.error as { code?: string } | undefined)?.code).toBe("MAP_DEPENDENCY_UNKNOWN");
    expect(r.error?.message).toMatch(/ids need with\.id/);
    expect(rec.log).toEqual([]);
  });

  it("does not start dependents of a failed item", async () => {
    const ran: string[] = [];
    registerFunction("dep-fail", (input) => {
      const { name } = input as { name: string };
      ran.push(name);
      if (name === "lib") throw new Error("lib broke");
      return name;
    });
    const tasks: Task[] = [{ name: "lib" }, { name: "app", after: "lib" }, { name: "docs" }];
    const r = await (await compileGraph(spec("dep-fail"))).run({ input: { tasks } });
    expect(r.status).toBe("error");
    expect(r.error?.message).toMatch(/lib broke/);
    expect(ran.sort()).toEqual(["docs", "lib"]);

    // A swallowed failure still blocks its dependents; independent items finish.
    ran.length = 0;
    const events: FlowgraphEvent[] = [];
    const s = spec("dep-fail");
    (s.nodes[0] as { on?: unknown }).on = { error: "continue" };
    const tolerated = await (await compileGraph(s, { sinks: [(e) => { events.push(e); }] })).run({
      input: { tasks: [...tasks, { name: "site", after: "docs" }] },
    });
    expect(tolerated.status).toBe("completed");
    expect(ran.sort()).toEqual(["docs", "lib", "site"]);
    expect(tolerated.state["results"]).toEqual(["docs", "site"]);
    expect(events.filter((e) => e.type === "node.skipped").map((e) => (e.data as { nodeId: string }).nodeId)).toEqual(["build[1]"]);
  });

  it("resumes an interrupted item without re-running finished items, then starts its dependents", async () => {
    const ran: string[] = [];
    registerFunction("dep-gate", (input, ctx: NodeRunContext) => {
      const { name, gate } = input as { name: string; gate?: boolean };
      if (gate) ctx.interrupt({ reason: `approve ${name}` });
      ran.push(name);
      return name;
    });
    const tasks: Task[] = [
      { name: "base" },
      { name: "lib", after: "base", gate: true },
      { name: "tool", after: "base" },
      { name: "app", after: ["lib", "tool"] },
    ];
    const compiled = await compileGraph(spec("dep-gate", {}, true));
    const threadId = `map-dep-gate-${Date.now()}`;
    const first = await compiled.run({ input: { tasks }, threadId, onInterrupt: "fail" });
    expect(first.status).toBe("interrupted");
    // base's wave finished; tool finished beside the parked lib; app has not started.
    expect(ran.sort()).toEqual(["base", "tool"]);
    expect(JSON.stringify(first.interrupts)).toMatch(/approve lib/);

    ran.length = 0;
    const resumed = await compiled.resume({ threadId, resume: { approved: true }, onInterrupt: "fail" });
    expect(resumed.status).toBe("completed");
    expect(ran).toEqual(["lib", "app"]);
    expect(resumed.state["results"]).toEqual(["base", "lib", "tool", "app"]);
  });

  it("reuses memoized items when a loop returns to the map, with unchanged keys", async () => {
    const seen: string[] = [];
    registerFunction("dep-memo", (input) => {
      seen.push((input as { name: string }).name);
      return (input as { name: string }).name.toUpperCase();
    });
    registerFunction("dep-memo-round", (input) => (input as { round: number }).round + 1);
    const memoKeys = async (extra: Record<string, unknown>) => {
      const events: FlowgraphEvent[] = [];
      const s = spec("dep-memo", { memoize: true, ...extra });
      s.state!.channels["round"] = { type: "number", default: 0 } as never;
      s.nodes.push(
        { id: "bump", type: "function", with: { fn: "dep-memo-round", output: { to: "round" } }, input: { round: "{{ state.round }}" } } as never,
        { id: "again", type: "router", with: { routes: [{ name: "again", when: "{{ state.round < 2 }}", to: "build" }, { name: "done", default: true, to: "END" }] } } as never,
      );
      s.edges = [{ from: "START", to: "build" }, { from: "build", to: "bump" }, { from: "bump", to: "again" }] as never;
      const r = await (await compileGraph(s, { sinks: [(e) => { events.push(e); }] })).run({
        input: { tasks: [{ name: "b", after: "a" }, { name: "a" }] },
      });
      expect(r.status).toBe("completed");
      expect(r.state["results"]).toEqual(["B", "A"]);
      expect(r.state["round"]).toBe(2);
      return events
        .filter((e) => e.type === "custom.map.memo")
        .map((e) => e.data as { index: number; key: string; hit: boolean });
    };
    const withDeps = await memoKeys({});
    // The second round is all hits: nothing re-runs.
    expect(seen.sort()).toEqual(["a", "b"]);
    expect(withDeps).toHaveLength(4);
    expect(withDeps.filter((m) => m.hit).map((m) => m.index).sort()).toEqual([0, 1]);

    // Same keys as a map without dependsOn: ordering does not enter the memo key.
    const plain = await memoKeys({ dependsOn: undefined, id: undefined });
    const keys = (rows: typeof plain) => rows.filter((m) => !m.hit).sort((x, y) => x.index - y.index).map((m) => m.key);
    expect(keys(withDeps)).toHaveLength(2);
    expect(keys(plain)).toEqual(keys(withDeps));
  });

  it("ignores with.id without dependsOn", async () => {
    registerFunction("dep-plain", (input) => (input as { name: string }).name);
    const s = spec("dep-plain");
    const w = (s.nodes[0] as { with: Record<string, unknown> }).with;
    delete w["dependsOn"];
    const r = await (await compileGraph(s)).run({ input: { tasks: [{ name: "x" }, { name: "x" }] } });
    // with.id alone is not checked: duplicate ids only matter to dependsOn.
    expect(r.status).toBe("completed");
    expect(r.state["results"]).toEqual(["x", "x"]);
  });

  it("requires id and dependsOn to be templates", () => {
    const base = { over: "{{ state.tasks }}", node: { type: "function", with: { fn: "x" } } };
    expect(MapWithSchema.safeParse({ ...base, dependsOn: "{{ item.after }}", id: "{{ item.name }}" }).success).toBe(true);
    expect(MapWithSchema.safeParse({ ...base, id: "{{ item.name }}" }).success).toBe(true);
    expect(JSON.stringify(MapWithSchema.safeParse({ ...base, dependsOn: "a" }).error?.issues)).toMatch(/dependsOn must be a template/);
    expect(JSON.stringify(MapWithSchema.safeParse({ ...base, dependsOn: ["a"] }).error?.issues)).toMatch(/dependsOn/);
    expect(JSON.stringify(MapWithSchema.safeParse({ ...base, id: "a" }).error?.issues)).toMatch(/id must be a template/);
  });

  it("maps a later wave's interrupted Send back to its item index", () => {
    const { taskRoots } = pendingInterrupts({
      values: { __mapCollect: { m: { round: "r", items: [], wave: [3, 5] } } },
      tasks: [
        { name: "mapw_m", path: ["__pregel_push", 0], interrupts: [{ value: {} }] },
        { name: "mapw_m", path: ["__pregel_push", 1], interrupts: [{ value: {} }] },
      ],
    });
    expect(taskRoots[0]!("m[3]")).toBe(true);
    expect(taskRoots[0]!("m[0]")).toBe(false);
    expect(taskRoots[1]!("m[5]")).toBe(true);
    expect(taskRoots[1]!("m[1]")).toBe(false);
  });
});
