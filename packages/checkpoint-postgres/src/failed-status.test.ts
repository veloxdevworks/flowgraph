import { afterEach, describe, expect, it } from "vitest";
import pg from "pg";
import { resolveCheckpointRetention, type CheckpointRetentionInput } from "@flowgraph/core";
import { FlowgraphPostgresSaver, migratePostgresCheckpointRetention } from "./retention.js";

const DB = process.env["FLOWGRAPH_TEST_POSTGRES_URL"];
const DAY = 86_400_000;
const T0 = 1_700_000_000_000;

const pools: pg.Pool[] = [];
const schemas: string[] = [];
afterEach(async () => {
  const pending = schemas.splice(0);
  const live = pools.splice(0);
  if (DB && pending.length > 0) {
    const admin = new pg.Pool({ connectionString: DB });
    try {
      for (const schema of pending) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  }
  for (const pool of live) await pool.end();
});

function schemaName(): string {
  const schema = `fg_failed_${Math.random().toString(36).slice(2, 10)}`;
  schemas.push(schema);
  return schema;
}

async function saverAt(retention: CheckpointRetentionInput, schema = schemaName()) {
  const pool = new pg.Pool({ connectionString: DB!, max: 4 });
  pools.push(pool);
  const clock = { now: T0 };
  const saver = new FlowgraphPostgresSaver(pool, resolveCheckpointRetention(retention), { schema, clock: () => clock.now });
  await saver.setup();
  return { saver, pool, schema };
}

async function put(saver: FlowgraphPostgresSaver, threadId: string): Promise<void> {
  await saver.put(
    { configurable: { thread_id: threadId, checkpoint_ns: "" } },
    { v: 4, id: "c0001", ts: new Date(T0).toISOString(), channel_values: { n: 1 }, channel_versions: { n: "1" }, versions_seen: {} },
    { source: "loop", step: 1, parents: {} },
    { n: "1" },
  );
}

const count = async (pool: pg.Pool, schema: string, threadId: string): Promise<number> =>
  Number((await pool.query<{ n: string }>(`SELECT COUNT(*) AS n FROM "${schema}".checkpoints WHERE thread_id = $1`, [threadId])).rows[0]?.n ?? 0);

describe.skipIf(!DB)("postgres failed thread status", () => {
  it("adds failed to a version 6 thread table and keeps its rows", async () => {
    const { pool, schema } = await saverAt({});
    // Put the schema back to what a build before this change left.
    await pool.query(`ALTER TABLE "${schema}".fg_checkpoint_threads DROP CONSTRAINT fg_checkpoint_threads_status_check`);
    await pool.query(`ALTER TABLE "${schema}".fg_checkpoint_threads ADD CONSTRAINT fg_checkpoint_threads_status_check CHECK (status IN ('active', 'paused', 'finished'))`);
    await pool.query(`ALTER TABLE "${schema}".fg_checkpoint_threads DROP COLUMN failed_ttl_ms`);
    await pool.query(`DROP INDEX "${schema}".fg_checkpoint_threads_failed`);
    await pool.query(`DELETE FROM "${schema}".fg_schema_migrations WHERE component = 'checkpoint' AND version >= 7`);
    await pool.query(`INSERT INTO "${schema}".fg_checkpoint_threads (thread_id, status, updated_at) VALUES ('old', 'paused', 1)`);
    await expect(pool.query(`INSERT INTO "${schema}".fg_checkpoint_threads (thread_id, status, updated_at) VALUES ('x', 'failed', 1)`)).rejects.toThrow();

    expect(await migratePostgresCheckpointRetention(pool, schema)).toBe(2);
    await pool.query(`INSERT INTO "${schema}".fg_checkpoint_threads (thread_id, status, updated_at) VALUES ('x', 'failed', 1)`);
    expect((await pool.query(`SELECT status FROM "${schema}".fg_checkpoint_threads WHERE thread_id = 'old'`)).rows[0]?.status).toBe("paused");
    expect(await migratePostgresCheckpointRetention(pool, schema)).toBe(0);
  });

  it("makes a build that does not know the migration refuse the schema", async () => {
    const { pool, schema } = await saverAt({});
    await pool.query(`INSERT INTO "${schema}".fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 9, 1)`);
    await expect(migratePostgresCheckpointRetention(pool, schema)).rejects.toThrow(/checkpoint schema version 9 is newer than this flowgraph supports \(8\); upgrade flowgraph/);
  });

  it("backfills failed on a version 7 schema: error write -> failed, gate -> paused, finished untouched", async () => {
    const { saver, pool, schema } = await saverAt({ failedTtl: "30d" });
    const s = `"${schema}"`;
    for (const t of ["old-failed", "gate", "done", "superseded"]) await put(saver, t);
    await pool.query(`INSERT INTO ${s}.checkpoints (thread_id,checkpoint_ns,checkpoint_id,parent_checkpoint_id,checkpoint,metadata) SELECT thread_id,checkpoint_ns,'c0002',checkpoint_id,checkpoint,metadata FROM ${s}.checkpoints WHERE thread_id='superseded'`);
    const write = (thread: string, channel: string) =>
      pool.query(`INSERT INTO ${s}.checkpoint_writes (thread_id,checkpoint_ns,checkpoint_id,task_id,idx,channel,type,blob) VALUES ($1,'','c0001','task',0,$2,'json',$3)`, [thread, channel, Buffer.from('"x"')]);
    await write("old-failed", "__error__"); await write("gate", "__interrupt__"); await write("done", "__error__"); await write("superseded", "__error__");
    await pool.query(`DELETE FROM ${s}.fg_checkpoint_threads`);
    for (const [t, st] of [["old-failed", "paused"], ["gate", "paused"], ["done", "finished"], ["superseded", "paused"]]) {
      await pool.query(`INSERT INTO ${s}.fg_checkpoint_threads (thread_id, status, updated_at) VALUES ($1, $2, $3)`, [t, st, T0]);
    }
    await pool.query(`DELETE FROM ${s}.fg_schema_migrations WHERE component = 'checkpoint' AND version = 8`);
    expect(await migratePostgresCheckpointRetention(pool, schema)).toBe(1);
    const rows = (await pool.query<{ thread_id: string; status: string }>(`SELECT thread_id, status FROM ${s}.fg_checkpoint_threads`)).rows;
    expect(Object.fromEntries(rows.map((r) => [r.thread_id, r.status]))).toEqual({ "old-failed": "failed", gate: "paused", done: "finished", superseded: "paused" });

    await saver.sweep(T0 + 29 * DAY);
    expect(await count(pool, schema, "old-failed")).toBe(1);
    await saver.sweep(T0 + 30 * DAY);
    expect(await count(pool, schema, "old-failed")).toBe(0);
    expect(await count(pool, schema, "gate")).toBe(1);
    expect(await count(pool, schema, "done")).toBe(1);
  });

  it("keeps a failed thread unless failedTtl is set, and a resumed one is not swept", async () => {
    const keep = await saverAt({ finishedTtl: "1d" });
    await put(keep.saver, "bad");
    await keep.saver.noteThreadStatus("bad", "failed", T0);
    expect(await keep.saver.savedThreadStatus("bad")).toEqual({ status: "failed", updatedAt: T0 });
    await keep.saver.sweep(T0 + 400 * DAY);
    expect(await count(keep.pool, keep.schema, "bad")).toBe(1);

    const { saver, pool, schema } = await saverAt({ failedTtl: "30d" });
    await put(saver, "bad");
    await put(saver, "resumed");
    await saver.noteThreadStatus("bad", "failed", T0);
    await saver.noteThreadStatus("resumed", "failed", T0);
    const mark = await saver.markThreadActive("resumed");
    expect(mark?.prior).toEqual({ status: "failed", updatedAt: T0 });
    expect((await saver.savedThreadStatus("resumed"))?.status).toBe("active");
    await saver.sweep(T0 + 30 * DAY - 1);
    expect(await count(pool, schema, "bad")).toBe(1);
    await saver.sweep(T0 + 30 * DAY);
    expect(await count(pool, schema, "bad")).toBe(0);
    expect(await count(pool, schema, "resumed")).toBe(1);
  });
});
