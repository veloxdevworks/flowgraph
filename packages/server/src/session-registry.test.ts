import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendEventJournal, loadEventJournal } from "./graph-source.js";
import { SessionRegistry } from "./session-registry.js";
import type { ServerEvent } from "./types.js";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fg-registry-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const event = (seq: number, type = "log"): ServerEvent =>
  ({ id: `e${seq}`, type, ts: "2026-01-01T00:00:00.000Z", runId: "r", threadId: "t", graph: "g", scope: {}, data: {}, seq }) as ServerEvent;

const open = (maxEvents = 100, persist: typeof appendEventJournal = appendEventJournal) =>
  new SessionRegistry(maxEvents, {
    onPersist: (threadId, ev) => persist(dir, threadId, ev),
    loadJournal: (threadId) => loadEventJournal(dir, threadId),
  });

function start(registry: SessionRegistry) {
  registry.create({ threadId: "t", runId: "r", graphName: "g", yaml: "graph" });
  registry.setStatus("t", "running");
}

function replay(registry: SessionRegistry, afterSeq: number): number[] {
  const seqs: number[] = [];
  registry.subscribe("t", (ev) => seqs.push(ev.seq), afterSeq)();
  return seqs;
}

describe("event numbering", () => {
  it("numbers on from the journal after a restart", () => {
    const before = open();
    start(before);
    for (const seq of [0, 1, 2]) before.pushEvent("t", event(seq));

    const after = open();
    start(after);
    // A new process numbers from 0 again.
    for (const seq of [0, 1]) after.pushEvent("t", event(seq));
    expect(replay(after, 2)).toEqual([3, 4]);
    expect(replay(after, 0)).toEqual([1, 2, 3, 4]);
    expect(loadEventJournal(dir, "t").map((e) => e.seq)).toEqual([0, 1, 2, 3, 4]);
  });

  it("keeps engine numbers that move forward, gaps included, and numbers the server's own events", () => {
    const registry = open();
    start(registry);
    for (const seq of [40, 44, -1]) registry.pushEvent("t", event(seq));
    expect(replay(registry, 44)).toEqual([45]);
  });

  it("reads a journal whose numbers restarted as one sequence", () => {
    for (const seq of [0, 1, 2, 0, 1, -1]) appendEventJournal(dir, "t", event(seq));
    expect(loadEventJournal(dir, "t").map((e) => e.seq)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(replay(open(), 2)).toEqual([3, 4, 5]);
  });
});

describe("finished runs", () => {
  it.each(["completed", "error", "cancelled"] as const)("drops the events and graph of a %s run and replays from the journal", (status) => {
    const registry = open();
    start(registry);
    for (const seq of [0, 1, 2]) registry.pushEvent("t", event(seq));
    registry.setStatus("t", status);

    expect(registry.get("t")).toMatchObject({ status, runId: "r", events: [], yaml: "" });
    expect(registry.eventsOf("t").map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(replay(registry, 0)).toEqual([1, 2]);
    // The replay's subscriber is gone, so the events are dropped again.
    expect(registry.get("t")?.events).toEqual([]);
  });

  it("keeps events while someone watches, and records late ones", () => {
    const registry = open();
    start(registry);
    const seen: number[] = [];
    const unsubscribe = registry.subscribe("t", (ev) => seen.push(ev.seq));
    registry.pushEvent("t", event(0));
    registry.setStatus("t", "error");
    registry.pushEvent("t", event(-1, "run.error"));
    expect(seen).toEqual([0, 1]);
    expect(registry.get("t")?.events).toHaveLength(2);
    unsubscribe();
    expect(registry.get("t")?.events).toEqual([]);
    registry.pushEvent("t", event(-1));
    expect(registry.get("t")?.events).toEqual([]);
    expect(replay(registry, -1)).toEqual([0, 1, 2]);
  });

  it("keeps a run that waits to be resumed", () => {
    const registry = open();
    start(registry);
    registry.pushEvent("t", event(0));
    registry.setStatus("t", "interrupted");
    expect(registry.get("t")).toMatchObject({ yaml: "graph", events: [{ seq: 0 }] });
  });

  it("keeps everything in memory when the journal misses an event", () => {
    let fail = false;
    const registry = open(100, (d, threadId, ev) => (fail ? false : appendEventJournal(d, threadId, ev)));
    start(registry);
    registry.pushEvent("t", event(0));
    fail = true;
    registry.pushEvent("t", event(1));
    registry.setStatus("t", "completed");
    expect(replay(registry, -1)).toEqual([0, 1]);

    // Also when writing fails only after the events were dropped.
    fail = false;
    registry.create({ threadId: "u", runId: "r", graphName: "g", yaml: "" });
    registry.pushEvent("u", event(0));
    registry.setStatus("u", "completed");
    expect(registry.get("u")?.onDisk).toBe(true);
    fail = true;
    registry.pushEvent("u", event(1));
    expect(registry.eventsOf("u").map((e) => e.seq)).toEqual([0, 1]);
  });

  it("keeps everything in memory without a journal", () => {
    const registry = new SessionRegistry();
    start(registry);
    registry.pushEvent("t", event(0));
    registry.setStatus("t", "completed");
    expect(registry.get("t")?.events).toHaveLength(1);
  });

  it("replays at most the buffer size from the journal", () => {
    const registry = open(2);
    start(registry);
    for (const seq of [0, 1, 2]) registry.pushEvent("t", event(seq));
    registry.setStatus("t", "completed");
    expect(replay(registry, -1)).toEqual([1, 2]);
  });

  it("forgets a thread nobody started once its last watcher leaves", () => {
    const registry = open();
    const first = registry.subscribe("t", () => undefined);
    const second = registry.subscribe("t", () => undefined);
    first();
    expect(registry.get("t")).toBeDefined();
    second();
    expect(registry.get("t")).toBeUndefined();
  });
});
