import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { compileGraph, inspectThreadLastRun, registerFunction, resolveCheckpointRetention, type CheckpointRetentionInput, type GraphSpec } from "@flowgraph/core";
import { createSqliteCheckpointer } from "./index.js";
import { openDatabase } from "./memory.js";
import { FlowgraphSqliteSaver, migrateSqliteCheckpointRetention } from "./retention.js";

const DAY = 86_400_000;
const T0 = 1_700_000_000_000;

const tmpFiles: string[] = [];
const dbs: Array<{ close(): void }> = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const file of tmpFiles.splice(0)) for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
});

function tmpDb(): string {
  const file = path.join(os.tmpdir(), `fg-failed-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
  tmpFiles.push(file);
  return file;
}

function saverAt(retention: CheckpointRetentionInput, file = tmpDb()) {
  const db = openDatabase(file);
  dbs.push(db);
  const clock = { now: T0 };
  const saver = new FlowgraphSqliteSaver(db, resolveCheckpointRetention(retention), { clock: () => clock.now });
  saver.prepare();
  return { saver, clock, db, file };
}

async function put(saver: FlowgraphSqliteSaver, threadId: string): Promise<void> {
  await saver.put(
    { configurable: { thread_id: threadId, checkpoint_ns: "" } },
    { v: 4, id: "c0001", ts: new Date(T0).toISOString(), channel_values: { n: 1 }, channel_versions: { n: 1 }, versions_seen: {} },
    { source: "loop", step: 1, parents: {} },
    { n: 1 },
  );
}

const has = (saver: FlowgraphSqliteSaver, threadId: string): boolean =>
  !!(saver as unknown as { sqlite: { prepare(sql: string): { get(...a: unknown[]): unknown } } }).sqlite.prepare(`SELECT 1 FROM checkpoints WHERE thread_id = ?`).get(threadId);

describe("sqlite failed thread status", () => {
  it("rebuilds a version 8 thread table to accept failed and keeps its rows", () => {
    const { db } = saverAt({});
    const row = (id: string, status: string) =>
      db.prepare(`INSERT INTO fg_checkpoint_threads (thread_id, status, updated_at, deletable) VALUES (?, ?, ?, 0)`).run(id, status, T0);
    // Put the file back to what a build before this change left: the old CHECK, no failed_ttl_ms, schema version 8.
    db.exec(`
      DROP TABLE fg_checkpoint_threads;
      CREATE TABLE fg_checkpoint_threads (
        thread_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'finished')),
        updated_at INTEGER NOT NULL,
        deletable INTEGER NOT NULL DEFAULT 0,
        finished_ttl_ms INTEGER, max_finished INTEGER, active_mark TEXT, active_ttl_ms INTEGER
      ) WITHOUT ROWID;
      DELETE FROM fg_schema_migrations WHERE component = 'checkpoint' AND version >= 9;
    `);
    row("old-paused", "paused");
    row("old-done", "finished");
    expect(() => row("nope", "failed")).toThrow();

    expect(migrateSqliteCheckpointRetention(db)).toBe(2);
    expect((db.prepare(`SELECT thread_id, status FROM fg_checkpoint_threads ORDER BY thread_id`).all() as Array<{ thread_id: string; status: string }>))
      .toEqual([{ thread_id: "old-done", status: "finished" }, { thread_id: "old-paused", status: "paused" }]);
    row("now-failed", "failed");
    const indexes = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'fg_checkpoint_threads'`).all() as Array<{ name: string }>).map((i) => i.name);
    expect(indexes).toEqual(expect.arrayContaining(["fg_checkpoint_threads_finished", "fg_checkpoint_threads_active", "fg_checkpoint_threads_failed"]));
    expect(migrateSqliteCheckpointRetention(db)).toBe(0);
  });

  it("makes a build that does not know the migration refuse the database, not write to it", () => {
    const { db } = saverAt({});
    db.prepare(`INSERT INTO fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 11, 1)`).run();
    expect(() => migrateSqliteCheckpointRetention(db)).toThrow(/checkpoint schema version 11 is newer than this flowgraph supports \(10\); upgrade flowgraph/);
  });

  it("backfills failed on a version 9 database: error write -> failed, gate -> paused, finished untouched", async () => {
    const { saver, db, clock } = saverAt({});
    const failedTtl = saverAt({ failedTtl: "30d" });
    void clock;
    const write = (d: typeof db, thread: string, channel: string, checkpointId = "c0001", ns = "") =>
      d.prepare(`INSERT INTO writes (thread_id,checkpoint_ns,checkpoint_id,task_id,idx,channel,type,value) VALUES (?,?,?,?,?,?,?,?)`)
        .run(thread, ns, checkpointId, "task", 0, channel, "json", Buffer.from('"x"'));
    const row = (d: typeof db, thread: string, status: string) =>
      d.prepare(`INSERT INTO fg_checkpoint_threads (thread_id, status, updated_at, deletable) VALUES (?, ?, ?, 0)`).run(thread, status, T0);
    for (const s of [saver, failedTtl.saver]) await put(s, "old-failed"), await put(s, "gate"), await put(s, "done"), await put(s, "superseded");
    for (const d of [db, failedTtl.db]) {
      // A later checkpoint supersedes the error on "superseded".
      d.prepare(`INSERT INTO checkpoints (thread_id,checkpoint_ns,checkpoint_id,parent_checkpoint_id,type,checkpoint,metadata) SELECT thread_id,checkpoint_ns,'c0002',checkpoint_id,type,checkpoint,metadata FROM checkpoints WHERE thread_id='superseded'`).run();
      write(d, "old-failed", "__error__");
      write(d, "gate", "__interrupt__");
      write(d, "done", "__error__"); // a stale error on a finished thread must not matter
      write(d, "superseded", "__error__");
      row(d, "old-failed", "paused"); row(d, "gate", "paused"); row(d, "done", "finished"); row(d, "superseded", "paused");
      d.prepare(`DELETE FROM fg_schema_migrations WHERE component = 'checkpoint' AND version = 10`).run();
      d.prepare(`DELETE FROM fg_checkpoint_threads WHERE thread_id NOT IN ('old-failed','gate','done','superseded')`).run();
    }
    expect(migrateSqliteCheckpointRetention(db)).toBe(1);
    const status = (d: typeof db) => Object.fromEntries((d.prepare(`SELECT thread_id, status FROM fg_checkpoint_threads`).all() as Array<{ thread_id: string; status: string }>).map((r) => [r.thread_id, r.status]));
    expect(status(db)).toEqual({ "old-failed": "failed", gate: "paused", done: "finished", superseded: "paused" });

    // The sweep applies the current failedTtl to the reconciled thread, and only to it.
    migrateSqliteCheckpointRetention(failedTtl.db);
    failedTtl.saver.sweep(T0 + 29 * DAY);
    expect(has(failedTtl.saver, "old-failed")).toBe(true);
    failedTtl.saver.sweep(T0 + 30 * DAY);
    expect(has(failedTtl.saver, "old-failed")).toBe(false);
    expect(has(failedTtl.saver, "gate")).toBe(true);
    expect(has(failedTtl.saver, "done")).toBe(true);
    // Without failedTtl nothing is ever deleted.
    saver.sweep(T0 + 400 * DAY);
    expect(has(saver, "old-failed")).toBe(true);
    // A reconciled thread resumes to active.
    expect(saver.markThreadActive("old-failed")?.prior).toEqual({ status: "failed", updatedAt: T0 });
    expect(saver.savedThreadStatus("old-failed")?.status).toBe("active");
  });

  it("keeps a failed thread when only finishedTtl is set, and deletes it only after failedTtl", async () => {
    const { saver } = saverAt({ finishedTtl: "1d", maxFinishedThreads: null });
    await put(saver, "bad");
    saver.noteThreadStatus("bad", "failed", T0);
    expect(saver.savedThreadStatus("bad")).toEqual({ status: "failed", updatedAt: T0 });
    saver.sweep(T0 + 400 * DAY);
    expect(has(saver, "bad")).toBe(true);

    const withTtl = saverAt({ failedTtl: "30d" });
    await put(withTtl.saver, "bad");
    withTtl.saver.noteThreadStatus("bad", "failed", T0);
    withTtl.saver.sweep(T0 + 30 * DAY - 1);
    expect(has(withTtl.saver, "bad")).toBe(true);
    withTtl.saver.sweep(T0 + 30 * DAY);
    expect(has(withTtl.saver, "bad")).toBe(false);
    expect(withTtl.saver.savedThreadStatus("bad")).toBeUndefined();
  });

  it("a failed thread that is resumed is active again and is not swept as failed", async () => {
    const { saver } = saverAt({ failedTtl: "1d" });
    await put(saver, "again");
    saver.noteThreadStatus("again", "failed", T0);
    const mark = saver.markThreadActive("again");
    expect(mark?.prior).toEqual({ status: "failed", updatedAt: T0 });
    expect(saver.savedThreadStatus("again")?.status).toBe("active");
    saver.sweep(T0 + 5 * DAY);
    expect(has(saver, "again")).toBe(true);
    // A resume that stops before it starts puts the failed row back.
    saver.restoreThreadStatus("again", mark!.prior, mark!.mark, mark!.markedAt);
    expect(saver.savedThreadStatus("again")?.status).toBe("failed");
  });
});

describe("a run that fails and is resumed", () => {
  it("records failed, resumes to completed, and inspect reports each", async () => {
    let attempts = 0;
    registerFunction("failsOnce", () => {
      if (++attempts === 1) throw new Error("boom");
      return { ok: true };
    });
    const spec = {
      apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "failed-status" },
      state: { channels: { out: { type: "object" } } },
      nodes: [{ id: "n", type: "function", with: { fn: "failsOnce", output: { to: "out" } } }],
      edges: [{ from: "START", to: "n" }, { from: "n", to: "END" }],
    } as unknown as GraphSpec;
    const file = tmpDb();
    const saver = createSqliteCheckpointer({ path: file }) as unknown as FlowgraphSqliteSaver;
    const graph = await compileGraph(spec, { checkpointer: saver });
    const first = await graph.run({ threadId: "t" });
    expect(first.status).toBe("error");
    expect(await saver.savedThreadStatus("t")).toMatchObject({ status: "failed" });
    expect(await inspectThreadLastRun(saver, "t")).toMatchObject({ status: "failed", error: expect.stringContaining("boom"), at: expect.any(String) });

    const second = await graph.resume({ threadId: "t", resume: null });
    expect(second.status).toBe("completed");
    expect(await saver.savedThreadStatus("t")).toMatchObject({ status: "finished" });
    expect(await inspectThreadLastRun(saver, "t")).toMatchObject({ status: "completed", at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
  });
});
