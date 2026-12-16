import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveCheckpointRetention, type CheckpointRetentionInput } from "@flowgraph/core";
import { openDatabase } from "./memory.js";
import { FlowgraphSqliteSaver } from "./retention.js";

const DAY = 86_400_000;
const T0 = 1_700_000_000_000;

const tmpFiles: string[] = [];
const dbs: Array<{ close(): void }> = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const file of tmpFiles.splice(0)) for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
});

/** Two savers on one file: `before` wrote the rows, `after` is the later config that sweeps. */
function setup(before: CheckpointRetentionInput, after: CheckpointRetentionInput) {
  const file = path.join(os.tmpdir(), `fg-finished-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
  tmpFiles.push(file);
  const db = openDatabase(file);
  dbs.push(db);
  const make = (r: CheckpointRetentionInput) => {
    const saver = new FlowgraphSqliteSaver(db, resolveCheckpointRetention(r), { clock: () => T0 });
    saver.prepare();
    return saver;
  };
  return { db, old: make(before), current: make(after) };
}

async function put(saver: FlowgraphSqliteSaver, threadId: string): Promise<void> {
  await saver.put(
    { configurable: { thread_id: threadId, checkpoint_ns: "" } },
    { v: 4, id: "c0001", ts: new Date(T0).toISOString(), channel_values: { n: 1 }, channel_versions: { n: 1 }, versions_seen: {} },
    { source: "loop", step: 1, parents: {} },
    { n: 1 },
  );
}

const has = (db: ReturnType<typeof openDatabase>, threadId: string): boolean =>
  !!db.prepare(`SELECT 1 FROM checkpoints WHERE thread_id = ?`).get(threadId);

describe("sqlite finished rows recorded without a TTL", () => {
  it("adopts the current finishedTtl and deletes the row after it", async () => {
    const { db, old, current } = setup({}, { finishedTtl: "7d" });
    await put(old, "done");
    old.noteThreadStatus("done", "finished", T0);
    expect(db.prepare(`SELECT deletable, finished_ttl_ms FROM fg_checkpoint_threads WHERE thread_id = 'done'`).get()).toEqual({ deletable: 0, finished_ttl_ms: null });
    current.sweep(T0 + 7 * DAY - 1);
    expect(has(db, "done")).toBe(true);
    expect(db.prepare(`SELECT deletable, finished_ttl_ms FROM fg_checkpoint_threads WHERE thread_id = 'done'`).get()).toEqual({ deletable: 1, finished_ttl_ms: 7 * DAY });
    current.sweep(T0 + 7 * DAY);
    expect(has(db, "done")).toBe(false);
  });

  it("records the configured maxFinishedThreads on the adopted row", async () => {
    const { db, old, current } = setup({}, { finishedTtl: "7d", maxFinishedThreads: 5 });
    await put(old, "done");
    old.noteThreadStatus("done", "finished", T0);
    current.sweep(T0 + DAY);
    expect(db.prepare(`SELECT max_finished FROM fg_checkpoint_threads WHERE thread_id = 'done'`).get()).toEqual({ max_finished: 5 });
  });

  it("changes nothing without finishedTtl", async () => {
    const { db, old, current } = setup({}, { failedTtl: "1d" });
    await put(old, "done");
    old.noteThreadStatus("done", "finished", T0);
    current.sweep(T0 + 400 * DAY);
    expect(has(db, "done")).toBe(true);
    expect(db.prepare(`SELECT deletable FROM fg_checkpoint_threads WHERE thread_id = 'done'`).get()).toEqual({ deletable: 0 });
  });

  it("leaves a paused row untouched and keeps the failed adoption", async () => {
    const { db, old, current } = setup({}, { finishedTtl: "7d", failedTtl: "30d" });
    await put(old, "gate");
    await put(old, "bad");
    old.noteThreadStatus("gate", "paused", T0);
    old.noteThreadStatus("bad", "failed", T0);
    current.sweep(T0 + 29 * DAY);
    expect(has(db, "bad")).toBe(true);
    current.sweep(T0 + 30 * DAY);
    expect(has(db, "bad")).toBe(false);
    expect(has(db, "gate")).toBe(true);
    expect(db.prepare(`SELECT status, deletable, finished_ttl_ms FROM fg_checkpoint_threads WHERE thread_id = 'gate'`).get()).toEqual({ status: "paused", deletable: 0, finished_ttl_ms: null });
  });
});
