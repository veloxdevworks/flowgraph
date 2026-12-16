/**
 * Postgres checkpoint retention.
 *
 * Channel values already live in `checkpoint_blobs`, one row per version.
 * Nothing deletes old versions, old writes, or finished threads. This subclass
 * keeps the newest checkpoints per thread namespace, keeps interrupt and
 * resume points, and deletes blobs no remaining checkpoint references.
 * `fg_memory_*` tables are never touched.
 */

import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import type pg from "pg";
import {
  CHECKPOINT_PIN_CHANNELS,
  ThreadRunGuard,
  abandonedActivePolicy,
  abandonedFallbackCutoff,
  selectRetainedCheckpointIds,
  threadDeletionRequested,
  failedDeletionRequested,
  finishedTtlRequested,
  defaultThreadRunOwner,
  type ThreadRunOwner,
  type ThreadRunInfo,

  type UsageRecord,
  type ActiveThreadMark,
  type CheckpointThreadStatus,
  type ResolvedCheckpointRetention,
} from "@flowgraph/core";
import { quoteSchema } from "./memory.js";

const PIN_LIST = [...CHECKPOINT_PIN_CHANNELS];

/**
 * Advisory-lock key that serializes active marks for one thread. It names
 * the schema, so savers on different schemas of one database do not wait on
 * each other. Hashed with `hashtextextended(key, 0)`.
 */
export function activeMarkLockKey(schema: string, threadId: string): string {
  return `flowgraph:checkpoint:active:${JSON.stringify([schema, threadId])}`;
}

/**
 * Forward-only migrations for component "checkpoint", under a transaction
 * advisory lock so concurrent hosts apply each version once. Separate from
 * the memory migrations and from LangGraph's own checkpoint_migrations.
 */
export async function migratePostgresCheckpointRetention(pool: pg.Pool, schema: string): Promise<number> {
  const s = quoteSchema(schema);
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `flowgraph:checkpoint:migrate:${schema}`,
    ]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${s}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${s}.fg_schema_migrations (
      component  TEXT    NOT NULL,
      version    INTEGER NOT NULL,
      applied_at BIGINT  NOT NULL,
      PRIMARY KEY (component, version)
    )`);
    const currentRow = await client.query<{ v: number | null }>(
      `SELECT MAX(version) AS v FROM ${s}.fg_schema_migrations WHERE component = 'checkpoint'`,
    );
    const current = currentRow.rows[0]?.v ?? 0;
    const latest = 8;
    if (current > latest) {
      throw new Error(
        `postgres schema ${schema}: checkpoint schema version ${current} is newer than this flowgraph supports (${latest}); upgrade flowgraph`,
      );
    }
    let applied = 0;
    if (current < 1) {
      await client.query(`
        CREATE TABLE ${s}.fg_checkpoint_threads (
          thread_id  TEXT PRIMARY KEY,
          status     TEXT NOT NULL CHECK (status IN ('active', 'paused', 'finished')),
          updated_at BIGINT NOT NULL,
          deletable  INTEGER NOT NULL DEFAULT 0,
          finished_ttl_ms BIGINT,
          max_finished INTEGER
        );
        CREATE INDEX fg_checkpoint_threads_finished
          ON ${s}.fg_checkpoint_threads (updated_at) WHERE status = 'finished';
        CREATE TABLE ${s}.fg_checkpoint_pins (
          thread_id     TEXT NOT NULL,
          checkpoint_ns TEXT NOT NULL DEFAULT '',
          checkpoint_id TEXT NOT NULL,
          reason        TEXT NOT NULL,
          pinned_at     BIGINT NOT NULL,
          PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
        );
      `);
      await client.query(
        `INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 1, $1)`,
        [Date.now()],
      );
      applied += 1;
    }
    if (current < 2) {
      await client.query(`ALTER TABLE ${s}.fg_checkpoint_threads ADD COLUMN IF NOT EXISTS deletable INTEGER NOT NULL DEFAULT 0`);
      await client.query(`ALTER TABLE ${s}.fg_checkpoint_threads ADD COLUMN IF NOT EXISTS finished_ttl_ms BIGINT`);
      await client.query(`ALTER TABLE ${s}.fg_checkpoint_threads ADD COLUMN IF NOT EXISTS max_finished INTEGER`);
      await client.query(
        `INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 2, $1)`,
        [Date.now()],
      );
      applied += 1;
    }
    if (current < 3) {
      await client.query(`ALTER TABLE ${s}.fg_checkpoint_threads ADD COLUMN IF NOT EXISTS active_mark TEXT`);
      await client.query(
        `INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 3, $1)`,
        [Date.now()],
      );
      applied += 1;
    }
    if (current < 4) {
      // Active rows record the policy a sweep applies if their run is abandoned:
      // active_ttl_ms (0 = never) plus the finished TTL and cap. NULL marks a
      // row stamped before this column existed.
      await client.query(`ALTER TABLE ${s}.fg_checkpoint_threads ADD COLUMN IF NOT EXISTS active_ttl_ms BIGINT`);
      // Keeps the sweep's scan of active rows off finished and paused ones.
      await client.query(
        `CREATE INDEX IF NOT EXISTS fg_checkpoint_threads_active
           ON ${s}.fg_checkpoint_threads (updated_at) WHERE status = 'active'`,
      );
      await client.query(
        `INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 4, $1)`,
        [Date.now()],
      );
      applied += 1;
    }
    if (current < 5) {
      await client.query(`CREATE TABLE ${s}.fg_thread_run_claims (thread_id TEXT PRIMARY KEY, token TEXT NOT NULL, created_at BIGINT NOT NULL)`);
      await client.query(`INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 5, $1)`, [Date.now()]);
      applied += 1;
    }
    if (current < 6) {
      await client.query(`ALTER TABLE ${s}.fg_thread_run_claims ADD COLUMN owner JSONB`);
      await client.query(`INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 6, $1)`, [Date.now()]);
      applied += 1;
    }
    if (current < 7) {
      // Adds the `failed` thread status and the TTL a failed row carries. A build that predates this version
      // refuses the schema at open (newer checkpoint schema), so it never meets a row it cannot place.
      await client.query(`ALTER TABLE ${s}.fg_checkpoint_threads DROP CONSTRAINT IF EXISTS fg_checkpoint_threads_status_check`);
      await client.query(
        `ALTER TABLE ${s}.fg_checkpoint_threads ADD CONSTRAINT fg_checkpoint_threads_status_check
           CHECK (status IN ('active', 'paused', 'finished', 'failed'))`,
      );
      await client.query(`ALTER TABLE ${s}.fg_checkpoint_threads ADD COLUMN IF NOT EXISTS failed_ttl_ms BIGINT`);
      await client.query(
        `CREATE INDEX IF NOT EXISTS fg_checkpoint_threads_failed
           ON ${s}.fg_checkpoint_threads (updated_at) WHERE status = 'failed'`,
      );
      await client.query(`INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 7, $1)`, [Date.now()]);
      applied += 1;
    }
    if (current < 8) {
      // Backfills `failed` for threads that failed before version 7: paused rows whose newest root checkpoint
      // still holds an `__error__` write (the test `inspectThreadLastRun` applies). Gate-paused, finished and
      // active threads are untouched. `deletable` and `failed_ttl_ms` stay as they are: the sweep applies the
      // current `failedTtl` to failed rows without one. The version bump keeps older builds from opening it.
      await client.query(
        `UPDATE ${s}.fg_checkpoint_threads t SET status = 'failed'
         WHERE t.status = 'paused'
           AND EXISTS (
             SELECT 1 FROM ${s}.checkpoint_writes w
             WHERE w.thread_id = t.thread_id AND w.checkpoint_ns = '' AND w.channel = '__error__'
               AND w.checkpoint_id = (
                 SELECT MAX(c.checkpoint_id) FROM ${s}.checkpoints c
                 WHERE c.thread_id = t.thread_id AND c.checkpoint_ns = ''
               )
           )`,
      );
      await client.query(`INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('checkpoint', 8, $1)`, [Date.now()]);
      applied += 1;
    }
    const usageVersion = Number((await client.query<{ v: number | null }>(
      `SELECT MAX(version) AS v FROM ${s}.fg_schema_migrations WHERE component = 'usage'`,
    )).rows[0]?.v ?? 0);
    if (usageVersion > 1) throw new Error("Usage schema is newer than this flowgraph supports");
    if (usageVersion < 1) {
      await client.query(`CREATE TABLE ${s}.fg_run_usage (thread_id TEXT PRIMARY KEY, record JSONB NOT NULL)`);
      await client.query(`INSERT INTO ${s}.fg_schema_migrations (component, version, applied_at) VALUES ('usage', 1, $1)`, [Date.now()]);
    }
    const replayVersion=Number((await client.query<{v:number|null}>(`SELECT MAX(version) AS v FROM ${s}.fg_schema_migrations WHERE component='replay'`)).rows[0]?.v??0);
    if(replayVersion>1)throw new Error("Replay schema is newer than this flowgraph supports");
    if(replayVersion<1){
      await client.query(`CREATE TABLE ${s}.fg_run_replay(thread_id TEXT NOT NULL,task TEXT NOT NULL,entries JSONB NOT NULL,PRIMARY KEY(thread_id,task))`);
      await client.query(`INSERT INTO ${s}.fg_schema_migrations(component,version,applied_at) VALUES('replay',1,$1)`,[Date.now()]);
    }
    await client.query("COMMIT");
    return applied;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

interface IdRow {
  checkpoint_id: string;
}
interface ThreadRow {
  thread_id: string;
  status: string;
  updated_at: string | number;
  finished_ttl_ms: string | number | null;
  max_finished: string | number | null;
  deletable: number;
}
interface ActiveRow {
  thread_id: string;
  updated_at: string | number;
  active_mark: string | null;
  active_ttl_ms: string | number | null;
  finished_ttl_ms: string | number | null;
  max_finished: string | number | null;
}

export interface FlowgraphPostgresSaverOptions {
  schema?: string;
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  clock?: () => number;
}

/**
 * PostgresSaver that prunes checkpoints and unreferenced channel blobs.
 * The pool field on the parent is private, so retention reaches it through
 * the instance that `super` already stored.
 */
export class FlowgraphPostgresSaver extends PostgresSaver {
  readonly retention: ResolvedCheckpointRetention;
  private readonly schemaName: string;
  private readonly q: string;
  private readonly threadPolicy = new Map<string, ResolvedCheckpointRetention>();
  private readonly runs = new ThreadRunGuard();
  private lastSweepAt = 0;
  private readonly clock: () => number;

  constructor(pool: pg.Pool, retention: ResolvedCheckpointRetention, options?: FlowgraphPostgresSaverOptions) {
    const schema = options?.schema ?? "public";
    super(pool, undefined, { schema });
    this.schemaName = schema;
    this.retention = retention;
    this.q = quoteSchema(schema);
    this.clock = options?.clock ?? Date.now;
  }

  private db(): pg.Pool {
    return (this as unknown as { pool: pg.Pool }).pool;
  }

  override async setup(): Promise<void> {
    await super.setup();
    await migratePostgresCheckpointRetention(this.db(), this.schemaName);
    await this.sweep();
  }

  override async put(
    config: Parameters<PostgresSaver["put"]>[0],
    checkpoint: Parameters<PostgresSaver["put"]>[1],
    metadata: Parameters<PostgresSaver["put"]>[2],
    newVersions: Parameters<PostgresSaver["put"]>[3],
  ): Promise<Awaited<ReturnType<PostgresSaver["put"]>>> {
    const threadId = config.configurable?.thread_id;
    const policy = typeof threadId === "string" ? this.policyFor(threadId) : this.retention;
    if (typeof threadId === "string" && policy.enabled && threadDeletionRequested(policy)) {
      // Each checkpoint is activity. The run's mark stays so a restore still matches it.
      await this.touch(threadId, "active", this.clock(), policy, null, this.db(), true);
    }
    const result = await super.put(config, checkpoint, metadata, newVersions);
    if (typeof threadId !== "string" || !policy.enabled) return result;
    const ns = config.configurable?.checkpoint_ns ?? "";
    const deleted = await this.pruneNamespace(threadId, ns, policy);
    const droppedWrites = await this.compactWrites(threadId, ns);
    await this.maybeVacuum(deleted + droppedWrites, policy);
    return result;
  }

  override async putWrites(
    config: Parameters<PostgresSaver["putWrites"]>[0],
    writes: Parameters<PostgresSaver["putWrites"]>[1],
    taskId: Parameters<PostgresSaver["putWrites"]>[2],
  ): Promise<void> {
    await super.putWrites(config, writes, taskId);
    const threadIdEarly = config.configurable?.thread_id;
    if (typeof threadIdEarly === "string" && !this.policyFor(threadIdEarly).enabled) return;
    const channel = writes.find(([name]) => CHECKPOINT_PIN_CHANNELS.has(String(name)))?.[0];
    const threadId = config.configurable?.thread_id;
    const checkpointId = config.configurable?.checkpoint_id;
    if (channel === undefined || typeof threadId !== "string" || typeof checkpointId !== "string") return;
    await this.addPin(threadId, config.configurable?.checkpoint_ns ?? "", checkpointId, String(channel), this.clock());
  }

  override async deleteThread(threadId: string): Promise<void> {
    const counted = await this.db().query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM ${this.q}.checkpoints WHERE thread_id = $1`,
      [threadId],
    );
    await super.deleteThread(threadId);
    const pool = this.db();
    await pool.query(`DELETE FROM ${this.q}.fg_checkpoint_pins WHERE thread_id = $1`, [threadId]);
    await pool.query(`DELETE FROM ${this.q}.fg_checkpoint_threads WHERE thread_id = $1`, [threadId]);
    await pool.query(`DELETE FROM ${this.q}.fg_run_replay WHERE thread_id = $1`, [threadId]);
    await pool.query(`DELETE FROM ${this.q}.fg_memory_threads WHERE thread_id = $1`, [threadId]).catch((err: { code?: string }) => {
      if (err.code !== "42P01") throw err;
    });
    // fg_thread_owners and fg_memory_ops are left in place. Ownership outlives
    // the checkpoints, and memory replay records belong to the memory sweeper.
    await this.maybeVacuum(Number(counted.rows[0]?.n ?? 0), this.retention);
  }

  /**
   * Sweep path. One transaction re-reads the thread row and deletes only if
   * it is still that finished record. A run that marked the thread active
   * first is left alone, including from another saver on this database.
   */
  private async deleteFinishedIfUnchanged(threadId: string, updatedAt: number, status: "finished" | "failed" = "finished"): Promise<void> {
    if (this.runs.held(threadId)) return;
    // A missing fg_memory_threads aborts the transaction if the DELETE runs
    // inside it. Look the table up before BEGIN. Retry a deadlock; replicas
    // can lock checkpoint rows in a different order than a run's put.
    const dropMemoryThreads = await this.memoryThreadsTableExists();
    for (let attempt = 0; attempt < 5; attempt++) {
      const client = await this.db().connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [activeMarkLockKey(this.schemaName, threadId)]);
        if ((await client.query(`SELECT 1 FROM ${this.q}.fg_thread_run_claims WHERE thread_id = $1`, [threadId])).rowCount) {
          await client.query("COMMIT"); return;
        }
        const locked = await client.query<{ status: string; updated_at: string; deletable: number }>(
          `SELECT status, updated_at, deletable FROM ${this.q}.fg_checkpoint_threads
           WHERE thread_id = $1 FOR UPDATE`,
          [threadId],
        );
        const row = locked.rows[0];
        if (!row || row.status !== status || Number(row.deletable) !== 1 || Number(row.updated_at) !== updatedAt) {
          await client.query("COMMIT");
          return;
        }
        for (const table of ["checkpoints", "checkpoint_blobs", "checkpoint_writes", "fg_checkpoint_pins", "fg_checkpoint_threads", "fg_run_replay"]) {
          await client.query(`DELETE FROM ${this.q}.${table} WHERE thread_id = $1`, [threadId]);
        }
        if (dropMemoryThreads) {
          await client.query(`DELETE FROM ${this.q}.fg_memory_threads WHERE thread_id = $1`, [threadId]);
        }
        await client.query("COMMIT");
        return;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        const code = (err as { code?: string }).code;
        if (code === "40P01" && attempt < 4) continue;
        throw err;
      } finally {
        client.release();
      }
    }
  }

  /** True once `fg_memory_threads` exists. A false result is checked again later. */
  private memoryThreadsPresent: boolean | null = null;
  private async memoryThreadsTableExists(): Promise<boolean> {
    if (this.memoryThreadsPresent === true) return true;
    const found = await this.db().query<{ ok: string | null }>(
      `SELECT to_regclass(format('%I.fg_memory_threads', $1::text)) AS ok`,
      [this.schemaName],
    );
    this.memoryThreadsPresent = found.rows[0]?.ok != null;
    return this.memoryThreadsPresent;
  }

  noteThreadPolicy(threadId: string, policy: ResolvedCheckpointRetention): void {
    this.threadPolicy.set(threadId, policy);
  }

  async initializeThreadReplay(threadId:string,task:string,entries:Record<string,unknown>):Promise<void> {
    await this.db().query(`INSERT INTO ${this.q}.fg_run_replay(thread_id,task,entries) VALUES($1,$2,$3::jsonb) ON CONFLICT(thread_id,task) DO NOTHING`,[threadId,task,JSON.stringify(entries)]);
  }
  async readThreadReplay(threadId:string,task:string):Promise<Record<string,unknown>|undefined> {
    return (await this.db().query<{entries:Record<string,unknown>}>(`SELECT entries FROM ${this.q}.fg_run_replay WHERE thread_id=$1 AND task=$2`,[threadId,task])).rows[0]?.entries;
  }
  async writeThreadReplay(threadId:string,task:string,entries:Record<string,unknown>):Promise<void> {
    await this.db().query(`INSERT INTO ${this.q}.fg_run_replay(thread_id,task,entries) VALUES($1,$2,$3::jsonb) ON CONFLICT(thread_id,task) DO UPDATE SET entries=excluded.entries`,[threadId,task,JSON.stringify(entries)]);
  }
  async compareThreadReplay(threadId:string,task:string,index:string,expected:unknown,value:unknown):Promise<boolean> {
    if(expected!==undefined){
      return !!(await this.db().query(
        `UPDATE ${this.q}.fg_run_replay SET entries=CASE WHEN $4::jsonb IS NULL THEN entries-$3::text ELSE jsonb_set(entries,ARRAY[$3::text],$4::jsonb,true) END
         WHERE thread_id=$1 AND task=$2 AND entries->$3::text IS NOT DISTINCT FROM $5::jsonb RETURNING task`,
        [threadId,task,index,value===undefined?null:JSON.stringify(value),JSON.stringify(expected)],
      )).rowCount;
    }
    return !!(await this.db().query(
      `INSERT INTO ${this.q}.fg_run_replay AS current(thread_id,task,entries) VALUES($1,$2,$5::jsonb)
       ON CONFLICT(thread_id,task) DO UPDATE
       SET entries=CASE WHEN $4::jsonb IS NULL THEN current.entries-$3::text ELSE jsonb_set(current.entries,ARRAY[$3::text],$4::jsonb,true) END
       WHERE current.entries->$3::text IS NULL RETURNING task`,
      [threadId,task,index,value===undefined?null:JSON.stringify(value),JSON.stringify(value===undefined?{}:{[index]:value})],
    )).rowCount;
  }
  async listThreadReplay(threadId:string):Promise<Array<{task:string;entries:Record<string,unknown>}>> {
    return (await this.db().query<{task:string;entries:Record<string,unknown>}>(`SELECT task,entries FROM ${this.q}.fg_run_replay WHERE thread_id=$1 ORDER BY task`,[threadId])).rows;
  }

  async readThreadUsage(threadId: string): Promise<UsageRecord | undefined> {
    return (await this.db().query<{ record: UsageRecord }>(
      `SELECT record FROM ${this.q}.fg_run_usage WHERE thread_id = $1`, [threadId],
    )).rows[0]?.record;
  }

  async writeThreadUsage(threadId: string, record: UsageRecord): Promise<void> {
    await this.db().query(
      `INSERT INTO ${this.q}.fg_run_usage (thread_id, record) VALUES ($1, $2::jsonb)
       ON CONFLICT (thread_id) DO UPDATE SET record = excluded.record`,
      [threadId, JSON.stringify(record)],
    );
  }

  async compareThreadUsage(threadId: string, revision: number, record: UsageRecord): Promise<boolean> {
    const result = await this.db().query(
      `INSERT INTO ${this.q}.fg_run_usage AS current (thread_id, record)
       SELECT $1, $2::jsonb WHERE $3::bigint = 0 OR EXISTS (SELECT 1 FROM ${this.q}.fg_run_usage WHERE thread_id = $1)
       ON CONFLICT (thread_id) DO UPDATE SET record = excluded.record
       WHERE COALESCE((current.record->>'revision')::bigint, 0) = $3::bigint
       RETURNING thread_id`, [threadId, JSON.stringify(record), revision],
    );
    return !!result.rowCount;
  }

  /** Non-expiring execution claims are independent of checkpoint retention. */
  async acquireThreadRun(threadId: string, owner: ThreadRunOwner = defaultThreadRunOwner()): Promise<{ release(): Promise<void> } | null> {
    const token = crypto.randomUUID();
    const client = await this.db().connect();
    let acquired = false;
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [activeMarkLockKey(this.schemaName, threadId)]);
      acquired = !!(await client.query(
        `INSERT INTO ${this.q}.fg_thread_run_claims (thread_id, token, created_at, owner)
         VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (thread_id) DO NOTHING RETURNING token`,
        [threadId, token, this.clock(), JSON.stringify(owner)],
      )).rowCount;
      await client.query("COMMIT");
    } catch (err) { await client.query("ROLLBACK").catch(() => undefined); throw err; }
    finally { client.release(); }
    if (!acquired) return null;
    return {
      release: async () => {
        const removed = await this.db().query(
          `DELETE FROM ${this.q}.fg_thread_run_claims WHERE thread_id = $1 AND token = $2`,
          [threadId, token],
        );
        if (!removed.rowCount) throw new Error(`Thread "${threadId}" execution claim changed before release`);
        if ((await this.savedThreadStatus(threadId))?.status === "finished" && threadDeletionRequested(this.policyFor(threadId))) {
          await this.sweep().catch(() => undefined);
        }
      },
    };
  }

  async inspectThreadRun(threadId: string): Promise<ThreadRunInfo | undefined> {
    const row = (await this.db().query<{ token: string; created_at: string; owner: ThreadRunOwner | null }>(
      `SELECT token, created_at, owner FROM ${this.q}.fg_thread_run_claims WHERE thread_id = $1`, [threadId],
    )).rows[0];
    return row ? { threadId, token: row.token, createdAt: Number(row.created_at), owner: row.owner } : undefined;
  }

  async releaseThreadRun(threadId: string, token: string): Promise<boolean> {
    const client = await this.db().connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [activeMarkLockKey(this.schemaName, threadId)]);
      const removed = !!(await client.query(`DELETE FROM ${this.q}.fg_thread_run_claims WHERE thread_id = $1 AND token = $2`, [threadId, token])).rowCount;
      if (removed) await client.query(
        `UPDATE ${this.q}.fg_checkpoint_threads SET status = 'paused', updated_at = $1, deletable = 0,
         finished_ttl_ms = NULL, max_finished = NULL, failed_ttl_ms = NULL, active_mark = NULL, active_ttl_ms = NULL
         WHERE thread_id = $2 AND status = 'active'`, [this.clock(), threadId],
      );
      await client.query("COMMIT"); return removed;
    } catch (err) { await client.query("ROLLBACK").catch(() => undefined); throw err; }
    finally { client.release(); }
  }

  async markThreadActive(threadId: string): Promise<ActiveThreadMark | undefined> {
    const policy = this.policyFor(threadId);
    if (!policy.enabled) return undefined;
    const mark = crypto.randomUUID();
    const markedAt = this.clock();
    const client = await this.db().connect();
    try {
      await client.query("BEGIN");
      // Serialize marks for this thread in this schema, including the case
      // where the row does not exist yet.
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        activeMarkLockKey(this.schemaName, threadId),
      ]);
      const found = await client.query<{ status: CheckpointThreadStatus; updated_at: string | number }>(
        `SELECT status, updated_at FROM ${this.q}.fg_checkpoint_threads WHERE thread_id = $1 FOR UPDATE`,
        [threadId],
      );
      const row = found.rows[0];
      const prior = row ? { status: row.status, updatedAt: Number(row.updated_at) } : undefined;
      await this.touch(threadId, "active", markedAt, policy, mark, client);
      await client.query("COMMIT");
      return { mark, prior, markedAt };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async savedThreadStatus(threadId: string): Promise<{ status: CheckpointThreadStatus; updatedAt: number } | undefined> {
    const found = await this.db().query<{ status: CheckpointThreadStatus; updated_at: string | number }>(
      `SELECT status, updated_at FROM ${this.q}.fg_checkpoint_threads WHERE thread_id = $1`,
      [threadId],
    );
    const row = found.rows[0];
    if (!row) return undefined;
    return { status: row.status, updatedAt: Number(row.updated_at) };
  }

  async restoreThreadStatus(
    threadId: string,
    prior: { status: CheckpointThreadStatus; updatedAt: number } | undefined,
    activeMark: string,
    markedAt?: number,
  ): Promise<void> {
    if (prior?.status === "active") return;
    // A row written since the mark carries a newer timestamp and stays.
    const at = markedAt ?? null;
    if (!prior) {
      await this.db().query(
        `DELETE FROM ${this.q}.fg_checkpoint_threads
         WHERE thread_id = $1 AND status = 'active' AND active_mark = $2 AND ($3::bigint IS NULL OR updated_at = $3::bigint)`,
        [threadId, activeMark, at],
      );
      return;
    }
    const policy = this.policyFor(threadId);
    const finished = prior.status === "finished" && threadDeletionRequested(policy);
    const failed = prior.status === "failed" && failedDeletionRequested(policy);
    const deletable = finished || failed ? 1 : 0;
    await this.db().query(
      `UPDATE ${this.q}.fg_checkpoint_threads
       SET status = $2, updated_at = $3, deletable = $4, finished_ttl_ms = $5, max_finished = $6,
           failed_ttl_ms = $9, active_mark = NULL, active_ttl_ms = NULL
       WHERE thread_id = $1 AND status = 'active' AND active_mark = $7
         AND ($8::bigint IS NULL OR updated_at = $8::bigint)`,
      [
        threadId,
        prior.status,
        prior.updatedAt,
        deletable,
        finished ? policy.finishedTtlMs : null,
        finished ? policy.maxFinishedThreads : null,
        activeMark,
        at,
        failed ? policy.failedTtlMs : null,
      ],
    );
  }

  async noteThreadWaiting(threadId: string, activeMark: string): Promise<boolean> {
    const now = this.clock();
    const result = await this.db().query(
      `UPDATE ${this.q}.fg_checkpoint_threads
       SET status = 'paused', updated_at = $1, deletable = 0, finished_ttl_ms = NULL, max_finished = NULL,
           failed_ttl_ms = NULL, active_ttl_ms = NULL
       WHERE thread_id = $2 AND status = 'active' AND active_mark = $3`,
      [now, threadId, activeMark],
    );
    if ((result.rowCount ?? 0) === 0) return false;
    await this.pinHead(threadId, now);
    return true;
  }

  async noteThreadAnswered(threadId: string, activeMark: string): Promise<boolean> {
    const policy = this.policyFor(threadId);
    const result = await this.db().query(
      `UPDATE ${this.q}.fg_checkpoint_threads
       SET status = 'active', updated_at = $1, deletable = 0, finished_ttl_ms = $2, max_finished = $3,
           failed_ttl_ms = NULL, active_ttl_ms = $4
       WHERE thread_id = $5 AND status = 'paused' AND active_mark = $6`,
      [this.clock(), policy.finishedTtlMs, policy.maxFinishedThreads, policy.activeTtlMs ?? 0, threadId, activeMark],
    );
    return (result.rowCount ?? 0) > 0;
  }

  beginThreadRun(threadId: string): number {
    return this.runs.begin(threadId);
  }

  endThreadRun(threadId: string, status: CheckpointThreadStatus, token = 0, resumed = false, releaseOnly = false): void {
    this.runs.end(threadId, status, token, resumed, releaseOnly);
  }

  async noteThreadStatus(threadId: string, status: CheckpointThreadStatus, now = this.clock()): Promise<void> {
    const policy = this.policyFor(threadId);
    if (!policy.enabled) return;
    // A failed thread is resumable, so its head is pinned like a paused one's.
    if (status === "paused" || status === "failed") await this.pinHead(threadId, now);
    await this.touch(threadId, status, now, policy);
    if (status === "failed") {
      if (failedDeletionRequested(policy) && now - this.lastSweepAt >= 60_000) {
        this.lastSweepAt = now;
        await this.sweep(now);
      }
      return;
    }
    if (status !== "finished") return;
    const cap = policy.maxFinishedThreads;
    let overCap = false;
    if (cap !== null && cap > 0) {
      const counted = await this.db().query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM ${this.q}.fg_checkpoint_threads
         WHERE deletable = 1 AND status = 'finished' AND max_finished IS NOT NULL`,
      );
      overCap = Number(counted.rows[0]?.n ?? 0) > cap;
    }
    if (cap === 0 || overCap || now - this.lastSweepAt >= 60_000) {
      this.lastSweepAt = now;
      await this.sweep(now);
    }
  }

  async sweep(now = this.clock()): Promise<void> {
    this.lastSweepAt = now;
    await this.reclaimAbandoned(now);
    // A finished row recorded before `finishedTtl` was set carries no TTL and no cap. Apply the current ones.
    // A row with either set was configured when it was written and is left alone.
    if (finishedTtlRequested(this.retention)) {
      await this.db().query(
        `UPDATE ${this.q}.fg_checkpoint_threads SET deletable = 1, finished_ttl_ms = $1, max_finished = $2
         WHERE status = 'finished' AND deletable = 0 AND finished_ttl_ms IS NULL AND max_finished IS NULL`,
        [this.retention.finishedTtlMs, this.retention.maxFinishedThreads],
      );
    }
    const aged = await this.db().query<ThreadRow>(
      `SELECT thread_id, status, updated_at, finished_ttl_ms, max_finished, deletable
       FROM ${this.q}.fg_checkpoint_threads
       WHERE deletable = 1 AND status = 'finished' AND finished_ttl_ms IS NOT NULL`,
    );
    for (const row of aged.rows) {
      const ttl = Number(row.finished_ttl_ms);
      if (!Number.isFinite(ttl) || now - Number(row.updated_at) < ttl) continue;
      await this.deleteFinishedIfUnchanged(row.thread_id, Number(row.updated_at));
    }
    // A failed row recorded before `failedTtl` was set (or backfilled by migration 8) carries no TTL. Apply the current one.
    if (failedDeletionRequested(this.retention)) {
      await this.db().query(
        `UPDATE ${this.q}.fg_checkpoint_threads SET deletable = 1, failed_ttl_ms = $1
         WHERE status = 'failed' AND deletable = 0 AND failed_ttl_ms IS NULL`,
        [this.retention.failedTtlMs],
      );
    }
    const failedRows = await this.db().query<ThreadRow & { failed_ttl_ms: string | number | null }>(
      `SELECT thread_id, status, updated_at, finished_ttl_ms, max_finished, deletable, failed_ttl_ms
       FROM ${this.q}.fg_checkpoint_threads
       WHERE deletable = 1 AND status = 'failed' AND failed_ttl_ms IS NOT NULL`,
    );
    for (const row of failedRows.rows) {
      const ttl = Number(row.failed_ttl_ms);
      if (!Number.isFinite(ttl) || now - Number(row.updated_at) < ttl) continue;
      await this.deleteFinishedIfUnchanged(row.thread_id, Number(row.updated_at), "failed");
    }
    const capped = await this.db().query<ThreadRow>(
      `SELECT thread_id, status, updated_at, finished_ttl_ms, max_finished, deletable
       FROM ${this.q}.fg_checkpoint_threads
       WHERE deletable = 1 AND status = 'finished' AND max_finished IS NOT NULL
       ORDER BY max_finished ASC, updated_at ASC, thread_id ASC`,
    );
    const groups = new Map<number, ThreadRow[]>();
    for (const row of capped.rows) {
      const cap = Number(row.max_finished);
      const list = groups.get(cap) ?? [];
      list.push(row);
      groups.set(cap, list);
    }
    for (const [cap, rows] of groups) {
      if (rows.length <= cap) continue;
      let removed = 0;
      const need = rows.length - cap;
      for (const row of rows) {
        if (removed >= need) break;
        if (this.runs.held(row.thread_id)) continue;
        await this.deleteFinishedIfUnchanged(row.thread_id, Number(row.updated_at));
        removed += 1;
      }
    }
    if (this.retention.vacuum === "always") await this.maybeVacuum(1, { ...this.retention, vacuum: "always" });
  }

  /**
   * An active row with no activity for its `activeTtl` belongs to a run that
   * stopped without recording a status. Turn it into a finished row as of its
   * last activity so the finished-thread rules apply. The update matches the
   * row as listed (status, timestamp, mark), and waits on a mark holding the
   * row, so a run that marked or checkpointed in between keeps it. Threads
   * this process holds are skipped.
   */
  private async reclaimAbandoned(now: number): Promise<void> {
    const rows = await this.db().query<ActiveRow>(
      `SELECT thread_id, updated_at, active_mark, active_ttl_ms, finished_ttl_ms, max_finished
       FROM ${this.q}.fg_checkpoint_threads
       WHERE status = 'active'
         AND NOT EXISTS (SELECT 1 FROM ${this.q}.fg_thread_run_claims AS claim WHERE claim.thread_id = fg_checkpoint_threads.thread_id)
         AND ((active_ttl_ms > 0 AND updated_at <= $1::bigint - active_ttl_ms)
           OR (active_ttl_ms IS NULL AND updated_at <= $2::bigint))`,
      [now, abandonedFallbackCutoff(this.retention, now)],
    );
    const num = (v: string | number | null): number | null => (v === null ? null : Number(v));
    for (const row of rows.rows) {
      const updatedAt = Number(row.updated_at);
      const activeTtl = num(row.active_ttl_ms);
      const policy = abandonedActivePolicy({
        updatedAt,
        now,
        held: this.runs.held(row.thread_id),
        recorded:
          activeTtl === null
            ? undefined
            : { activeTtlMs: activeTtl, finishedTtlMs: num(row.finished_ttl_ms), maxFinishedThreads: num(row.max_finished) },
        fallback: this.retention,
      });
      if (!policy) continue;
      await this.db().query(
        `UPDATE ${this.q}.fg_checkpoint_threads
         SET status = 'finished', deletable = 1, finished_ttl_ms = $1, max_finished = $2,
             active_mark = NULL, active_ttl_ms = NULL
         WHERE thread_id = $3 AND status = 'active' AND updated_at = $4 AND active_mark IS NOT DISTINCT FROM $5
           AND NOT EXISTS (SELECT 1 FROM ${this.q}.fg_thread_run_claims AS claim WHERE claim.thread_id = fg_checkpoint_threads.thread_id)`,
        [policy.finishedTtlMs, policy.maxFinishedThreads, row.thread_id, updatedAt, row.active_mark],
      );
    }
  }

  /** Blocking VACUUM only when the policy asks for `always`. `auto` does not lock the tables. */
  private async maybeVacuum(deleted: number, policy: ResolvedCheckpointRetention): Promise<void> {
    if (!policy.enabled || policy.vacuum !== "always" || deleted <= 0) return;
    for (const table of ["checkpoints", "checkpoint_blobs", "checkpoint_writes", "fg_checkpoint_threads"]) {
      await this.db().query(`VACUUM ${this.q}.${table}`);
    }
  }

  /**
   * Drop pending writes only after a child checkpoint row exists.
   * Writes stored under an id that is not inserted yet belong to a queued put.
   */
  private async compactWrites(threadId: string, ns: string): Promise<number> {
    const result = await this.db().query(
      `DELETE FROM ${this.q}.checkpoint_writes w
       WHERE w.thread_id = $1 AND w.checkpoint_ns = $2
         AND EXISTS (
           SELECT 1 FROM ${this.q}.checkpoints child
           WHERE child.thread_id = w.thread_id
             AND child.checkpoint_ns = w.checkpoint_ns
             AND child.parent_checkpoint_id = w.checkpoint_id
         )
         AND NOT EXISTS (
           SELECT 1 FROM ${this.q}.fg_checkpoint_pins p
           WHERE p.thread_id = w.thread_id
             AND p.checkpoint_ns = w.checkpoint_ns
             AND p.checkpoint_id = w.checkpoint_id
         )`,
      [threadId, ns],
    );
    return result.rowCount ?? 0;
  }

  private policyFor(threadId: string): ResolvedCheckpointRetention {
    return this.threadPolicy.get(threadId) ?? this.retention;
  }

  private async touch(
    threadId: string,
    status: CheckpointThreadStatus,
    now: number,
    policy: ResolvedCheckpointRetention,
    activeMark: string | null = null,
    db: { query: pg.Pool["query"] } = this.db(),
    keepActiveMark = false,
  ): Promise<void> {
    const failed = status === "failed" && failedDeletionRequested(policy);
    const deletable = (status === "finished" && threadDeletionRequested(policy)) || failed ? 1 : 0;
    // An active row carries the policy a sweep applies if its run is abandoned.
    const active = status === "active";
    const keepsFinished = (deletable === 1 && !failed) || active;
    await db.query(
      `INSERT INTO ${this.q}.fg_checkpoint_threads AS t
         (thread_id, status, updated_at, deletable, finished_ttl_ms, max_finished, active_mark, active_ttl_ms, failed_ttl_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $10)
       ON CONFLICT (thread_id) DO UPDATE SET
         status = EXCLUDED.status,
         updated_at = EXCLUDED.updated_at,
         deletable = EXCLUDED.deletable,
         finished_ttl_ms = EXCLUDED.finished_ttl_ms,
         max_finished = EXCLUDED.max_finished,
         failed_ttl_ms = EXCLUDED.failed_ttl_ms,
         active_mark = CASE WHEN $9::boolean AND t.status = 'active' THEN t.active_mark ELSE EXCLUDED.active_mark END,
         active_ttl_ms = EXCLUDED.active_ttl_ms`,
      [
        threadId,
        status,
        now,
        deletable,
        keepsFinished ? policy.finishedTtlMs : null,
        keepsFinished ? policy.maxFinishedThreads : null,
        activeMark,
        active ? (policy.activeTtlMs ?? 0) : null,
        keepActiveMark,
        failed ? policy.failedTtlMs : null,
      ],
    );
  }

  private async addPin(
    threadId: string,
    ns: string,
    checkpointId: string,
    reason: string,
    now: number,
  ): Promise<void> {
    const cap = this.policyFor(threadId).maxInterruptPoints;
    if (cap <= 0) return;
    await this.db().query(
      `INSERT INTO ${this.q}.fg_checkpoint_pins (thread_id, checkpoint_ns, checkpoint_id, reason, pinned_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (thread_id, checkpoint_ns, checkpoint_id)
       DO UPDATE SET reason = EXCLUDED.reason, pinned_at = EXCLUDED.pinned_at`,
      [threadId, ns, checkpointId, reason, now],
    );
    await this.db().query(
      `DELETE FROM ${this.q}.fg_checkpoint_pins p
       WHERE p.thread_id = $1 AND p.checkpoint_ns = $2
         AND p.checkpoint_id NOT IN (
           SELECT checkpoint_id FROM ${this.q}.fg_checkpoint_pins
           WHERE thread_id = $1 AND checkpoint_ns = $2
           ORDER BY pinned_at DESC
           LIMIT $3
         )`,
      [threadId, ns, cap],
    );
  }

  private async pinHead(threadId: string, now: number): Promise<void> {
    const heads = await this.db().query<{ checkpoint_ns: string; checkpoint_id: string }>(
      `SELECT DISTINCT ON (checkpoint_ns) checkpoint_ns, checkpoint_id
       FROM ${this.q}.checkpoints
       WHERE thread_id = $1
       ORDER BY checkpoint_ns, checkpoint_id DESC`,
      [threadId],
    );
    for (const head of heads.rows) await this.addPin(threadId, head.checkpoint_ns, head.checkpoint_id, "paused", now);
  }

  private async pruneNamespace(threadId: string, ns: string, policy: ResolvedCheckpointRetention): Promise<number> {
    const client = await this.db().connect();
    try {
      await client.query("BEGIN");
      const listed = await client.query<IdRow & { parent_checkpoint_id: string | null }>(
        `SELECT checkpoint_id, parent_checkpoint_id FROM ${this.q}.checkpoints
         WHERE thread_id = $1 AND checkpoint_ns = $2
         ORDER BY checkpoint_id DESC`,
        [threadId, ns],
      );
      const ids = listed.rows.map((row) => row.checkpoint_id);
      if (ids.length === 0) {
        await client.query("COMMIT");
        return 0;
      }
      const interrupts = await client.query<IdRow>(
        `SELECT DISTINCT checkpoint_id FROM ${this.q}.checkpoint_writes
         WHERE thread_id = $1 AND checkpoint_ns = $2 AND channel = ANY($3::text[])`,
        [threadId, ns, PIN_LIST],
      );
      const pins = await client.query<IdRow>(
        `SELECT checkpoint_id FROM ${this.q}.fg_checkpoint_pins
         WHERE thread_id = $1 AND checkpoint_ns = $2
         ORDER BY pinned_at DESC`,
        [threadId, ns],
      );
      const parentOf = new Map(listed.rows.map((row) => [row.checkpoint_id, row.parent_checkpoint_id]));
      const keep = selectRetainedCheckpointIds({
        idsNewestFirst: ids,
        parentOf,
        maxCheckpoints: policy.maxCheckpoints,
        interruptIds: interrupts.rows.map((row) => row.checkpoint_id),
        explicitPinsNewestFirst: pins.rows.map((row) => row.checkpoint_id),
        maxInterruptPoints: policy.maxInterruptPoints,
      });
      const drop = ids.filter((id) => !keep.has(id));
      if (drop.length === 0) {
        await client.query("COMMIT");
        return 0;
      }
      // Only ids this transaction listed and chose to drop. NOT IN (keep)
      // also deletes writes for a checkpoint LangGraph has not stored yet.
      for (let i = 0; i < drop.length; i += 500) {
        const chunk = drop.slice(i, i + 500);
        await client.query(
          `DELETE FROM ${this.q}.checkpoints
           WHERE thread_id = $1 AND checkpoint_ns = $2 AND checkpoint_id = ANY($3::text[])`,
          [threadId, ns, chunk],
        );
        await client.query(
          `DELETE FROM ${this.q}.checkpoint_writes
           WHERE thread_id = $1 AND checkpoint_ns = $2 AND checkpoint_id = ANY($3::text[])`,
          [threadId, ns, chunk],
        );
        await client.query(
          `DELETE FROM ${this.q}.fg_checkpoint_pins
           WHERE thread_id = $1 AND checkpoint_ns = $2 AND checkpoint_id = ANY($3::text[])`,
          [threadId, ns, chunk],
        );
      }
      await client.query(
        `DELETE FROM ${this.q}.checkpoint_blobs b
         WHERE b.thread_id = $1 AND b.checkpoint_ns = $2
           AND NOT EXISTS (
             SELECT 1 FROM ${this.q}.checkpoints c
             WHERE c.thread_id = b.thread_id
               AND c.checkpoint_ns = b.checkpoint_ns
               AND (c.checkpoint -> 'channel_versions' ->> b.channel) = b.version
           )`,
        [threadId, ns],
      );
      await client.query("COMMIT");
      return drop.length;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}
