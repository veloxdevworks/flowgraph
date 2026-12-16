import { afterEach, describe, expect, it } from "vitest";
import pg from "pg";
import { resolveCheckpointRetention, type CheckpointRetentionInput } from "@flowgraph/core";
import { FlowgraphPostgresSaver } from "./retention.js";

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

/** Two savers on one schema: `old` wrote the rows, `current` is the later config that sweeps. */
async function setup(before: CheckpointRetentionInput, after: CheckpointRetentionInput) {
  const schema = `fg_finadopt_${Math.random().toString(36).slice(2, 10)}`;
  schemas.push(schema);
  const pool = new pg.Pool({ connectionString: DB!, max: 4 });
  pools.push(pool);
  const make = async (r: CheckpointRetentionInput) => {
    const saver = new FlowgraphPostgresSaver(pool, resolveCheckpointRetention(r), { schema, clock: () => T0 });
    await saver.setup();
    return saver;
  };
  return { pool, schema, old: await make(before), current: await make(after) };
}

async function put(saver: FlowgraphPostgresSaver, threadId: string): Promise<void> {
  await saver.put(
    { configurable: { thread_id: threadId, checkpoint_ns: "" } },
    { v: 4, id: "c0001", ts: new Date(T0).toISOString(), channel_values: { n: 1 }, channel_versions: { n: "1" }, versions_seen: {} },
    { source: "loop", step: 1, parents: {} },
    { n: "1" },
  );
}

const has = async (pool: pg.Pool, schema: string, threadId: string): Promise<boolean> =>
  Number((await pool.query(`SELECT COUNT(*)::int AS n FROM "${schema}".checkpoints WHERE thread_id = $1`, [threadId])).rows[0]?.n) > 0;
const row = async (pool: pg.Pool, schema: string, threadId: string) =>
  (await pool.query(`SELECT status, deletable, finished_ttl_ms, max_finished FROM "${schema}".fg_checkpoint_threads WHERE thread_id = $1`, [threadId])).rows[0];

describe.skipIf(!DB)("postgres finished rows recorded without a TTL", () => {
  it("adopts the current finishedTtl and deletes the row after it", async () => {
    const { pool, schema, old, current } = await setup({}, { finishedTtl: "7d" });
    await put(old, "done");
    await old.noteThreadStatus("done", "finished", T0);
    expect(await row(pool, schema, "done")).toMatchObject({ deletable: 0, finished_ttl_ms: null });
    await current.sweep(T0 + 7 * DAY - 1);
    expect(await has(pool, schema, "done")).toBe(true);
    expect(Number((await row(pool, schema, "done")).finished_ttl_ms)).toBe(7 * DAY);
    expect((await row(pool, schema, "done")).deletable).toBe(1);
    await current.sweep(T0 + 7 * DAY);
    expect(await has(pool, schema, "done")).toBe(false);
  });

  it("records the configured maxFinishedThreads on the adopted row", async () => {
    const { pool, schema, old, current } = await setup({}, { finishedTtl: "7d", maxFinishedThreads: 5 });
    await put(old, "done");
    await old.noteThreadStatus("done", "finished", T0);
    await current.sweep(T0 + DAY);
    expect(Number((await row(pool, schema, "done")).max_finished)).toBe(5);
  });

  it("changes nothing without finishedTtl", async () => {
    const { pool, schema, old, current } = await setup({}, { failedTtl: "1d" });
    await put(old, "done");
    await old.noteThreadStatus("done", "finished", T0);
    await current.sweep(T0 + 400 * DAY);
    expect(await has(pool, schema, "done")).toBe(true);
    expect((await row(pool, schema, "done")).deletable).toBe(0);
  });

  it("leaves a paused row untouched and keeps the failed adoption", async () => {
    const { pool, schema, old, current } = await setup({}, { finishedTtl: "7d", failedTtl: "30d" });
    await put(old, "gate");
    await put(old, "bad");
    await old.noteThreadStatus("gate", "paused", T0);
    await old.noteThreadStatus("bad", "failed", T0);
    await current.sweep(T0 + 29 * DAY);
    expect(await has(pool, schema, "bad")).toBe(true);
    await current.sweep(T0 + 30 * DAY);
    expect(await has(pool, schema, "bad")).toBe(false);
    expect(await has(pool, schema, "gate")).toBe(true);
    expect(await row(pool, schema, "gate")).toMatchObject({ status: "paused", deletable: 0, finished_ttl_ms: null });
  });
});
