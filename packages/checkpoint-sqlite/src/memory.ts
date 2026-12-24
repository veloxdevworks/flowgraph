/**
 * SQLite scoped-memory backend. Lives in the checkpointer's database file and
 * shares its connection: `openSqliteBackend(path)` returns both the LangGraph
 * checkpointer and the memory backend.
 */
import Database from "better-sqlite3";
import type { Database as DB, Statement } from "better-sqlite3";
import {
  EngineMemoryBackend,
  checkGraphNameArgs,
  checkThreadOwnerArgs,
  type ThreadOwnerClaim,
  type ThreadOwnerRecord,
  type ThreadOwnerRegistry,
  type GraphNameClaim,
  type GraphNameRecord,
  type GraphNameRegistry,
  type MemoryRow,
  type StoredMemoryScope,
  AGENT_SCOPE_PROJECT,
  NODE_NOTES_PROJECT_PREFIX,
  type MemorySimilarQuery,
  type MemoryTable,
  type MemoryThreadBinding,
  type MemoryTuple,
  type MemoryProposal,
  type MemoryProposalStatus,
  type MemoryProposalStore,
  type MemoryUndoEntry,
  type MemoryUndoJournal,
  MEMORY_REVIEW_RETENTION_MS,
} from "@flowgraph/core";

export type SqliteDatabase = DB;

interface Migration {
  version: number;
  sql: string;
}

/** Forward-only migrations for component "memory". */
export const MEMORY_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE fg_memory_items (
  id             INTEGER PRIMARY KEY,
  org            TEXT    NOT NULL,
  project        TEXT    NOT NULL DEFAULT '',
  graph          TEXT    NOT NULL DEFAULT '',
  usr            TEXT    NOT NULL DEFAULT '',
  subject_type   TEXT    NOT NULL DEFAULT '',
  subject_key    TEXT    NOT NULL DEFAULT '',
  key            TEXT    NOT NULL CHECK (length(key) BETWEEN 1 AND 256),
  value          TEXT    NOT NULL CHECK (json_valid(value)),
  attrs          TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(attrs)),
  bytes          INTEGER NOT NULL,
  version        INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  expires_at     INTEGER,
  last_read_at   INTEGER,
  written_by_run TEXT,
  written_by     TEXT,
  UNIQUE (org, project, graph, usr, subject_type, subject_key, key),
  CHECK (org <> ''),
  CHECK ((subject_type = '') = (subject_key = '')
     AND (subject_type = '' OR (graph = '' AND usr = '' AND project <> ''))
     AND (usr = '' OR graph <> '')
     AND (graph = '' OR project <> ''))
);
CREATE INDEX fg_memory_scope_recent
  ON fg_memory_items (org, project, graph, usr, subject_type, subject_key, updated_at);
CREATE INDEX fg_memory_expires
  ON fg_memory_items (expires_at) WHERE expires_at IS NOT NULL;
CREATE TABLE fg_memory_ops (
  op_id      TEXT    PRIMARY KEY,
  version    INTEGER NOT NULL,
  value      TEXT,
  applied_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX fg_memory_ops_applied ON fg_memory_ops (applied_at);
CREATE TABLE fg_threads (
  thread_id    TEXT PRIMARY KEY,
  org          TEXT NOT NULL,
  project      TEXT NOT NULL,
  graph        TEXT NOT NULL,
  usr          TEXT NOT NULL DEFAULT '',
  subject_type TEXT NOT NULL DEFAULT '',
  subject_key  TEXT NOT NULL DEFAULT '',
  principal_id TEXT,
  created_at   INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE fg_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
`,
  },
  {
    // Op-id dedupe only matches the same write: tuple, key, kind and arguments.
    version: 2,
    sql: `ALTER TABLE fg_memory_ops ADD COLUMN fingerprint TEXT;`,
  },
  {
    // Covering index for the per-type subject cap and cross-subject search
    // (group by subject without reading rows); memory-specific table names.
    // Files first migrated by an earlier release created fg_memory_subject_recent
    // in version 1; fresh files never do, hence IF EXISTS.
    version: 3,
    sql: `
CREATE INDEX fg_memory_subject_keys
  ON fg_memory_items (org, project, subject_type, subject_key, updated_at, expires_at, key) WHERE subject_type <> '';
DROP INDEX IF EXISTS fg_memory_subject_recent;
ALTER TABLE fg_threads RENAME TO fg_memory_threads;
ALTER TABLE fg_meta RENAME TO fg_memory_meta;
`,
  },
  {
    // Graph-name ownership for multi-user servers: the first registrant of a
    // name within an org owns it.
    version: 4,
    sql: `
CREATE TABLE fg_graph_names (
  org        TEXT    NOT NULL,
  name       TEXT    NOT NULL,
  owner      TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org, name)
) WITHOUT ROWID;
`,
  },
  {
    // Thread ownership for multi-user servers: the principal that started a
    // thread id first owns it.
    version: 5,
    sql: `
CREATE TABLE fg_thread_owners (
  thread_id  TEXT    NOT NULL PRIMARY KEY,
  owner      TEXT    NOT NULL,
  org        TEXT    NOT NULL,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
`,
  },
  {
    // Undo journal (the item before each write) and the review queue for
    // agent writes to org scope. Both are swept after seven days.
    version: 6,
    sql: `
CREATE TABLE fg_memory_undo (
  id         TEXT    NOT NULL PRIMARY KEY,
  tuple      TEXT    NOT NULL,
  scope      TEXT    NOT NULL,
  key        TEXT    NOT NULL,
  version    INTEGER NOT NULL,
  previous   TEXT,
  created_at INTEGER NOT NULL,
  run_id     TEXT,
  node_id    TEXT
) WITHOUT ROWID;
CREATE INDEX fg_memory_undo_created ON fg_memory_undo (created_at);
CREATE TABLE fg_memory_proposals (
  id          TEXT    NOT NULL PRIMARY KEY,
  org         TEXT    NOT NULL,
  tuple       TEXT    NOT NULL,
  scope       TEXT    NOT NULL,
  key         TEXT    NOT NULL,
  kind        TEXT    NOT NULL CHECK (kind IN ('put', 'delete')),
  value       TEXT,
  attrs       TEXT,
  status      TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at  INTEGER NOT NULL,
  agent       TEXT,
  node_id     TEXT,
  run_id      TEXT,
  dedupe_key  TEXT UNIQUE,
  resolved_at INTEGER,
  resolved_by TEXT
) WITHOUT ROWID;
CREATE INDEX fg_memory_proposals_org ON fg_memory_proposals (org, status, created_at);
`,
  },
];

/** Apply pending migrations in one IMMEDIATE transaction. Forward-only. */
export function migrateMemorySchema(db: DB): number {
  db.exec(`CREATE TABLE IF NOT EXISTS fg_schema_migrations (
    component  TEXT    NOT NULL,
    version    INTEGER NOT NULL,
    applied_at INTEGER NOT NULL,
    PRIMARY KEY (component, version)
  ) WITHOUT ROWID`);
  const apply = db.transaction(() => {
    const row = db.prepare(`SELECT MAX(version) AS v FROM fg_schema_migrations WHERE component = 'memory'`).get() as
      | { v: number | null }
      | undefined;
    const current = row?.v ?? 0;
    const latest = MEMORY_MIGRATIONS[MEMORY_MIGRATIONS.length - 1]?.version ?? 0;
    if (current > latest) {
      throw new Error(
        `${db.name}: memory schema version ${current} is newer than this flowgraph supports (${latest}); upgrade flowgraph`,
      );
    }
    let applied = 0;
    for (const m of MEMORY_MIGRATIONS) {
      if (m.version <= current) continue;
      db.exec(m.sql);
      db.prepare(`INSERT INTO fg_schema_migrations (component, version, applied_at) VALUES ('memory', ?, ?)`).run(
        m.version,
        Date.now(),
      );
      applied += 1;
    }
    return applied;
  });
  return apply.immediate();
}

interface RawRow {
  id: number;
  org: string;
  project: string;
  graph: string;
  usr: string;
  subject_type: string;
  subject_key: string;
  key: string;
  value: string;
  attrs: string;
  bytes: number;
  version: number;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  written_by: string | null;
  written_by_run: string | null;
  last_read_at?: number | null;
}

function fromRaw(r: RawRow): MemoryRow {
  return {
    id: r.id,
    org: r.org,
    project: r.project,
    graph: r.graph,
    usr: r.usr,
    subjectType: r.subject_type,
    subjectKey: r.subject_key,
    key: r.key,
    value: JSON.parse(r.value) as unknown,
    attrs: JSON.parse(r.attrs) as MemoryRow["attrs"],
    bytes: r.bytes,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
    writtenBy: r.written_by,
    writtenByRun: r.written_by_run,
    lastReadAt: r.last_read_at ?? null,
  };
}

const T = `org = ? AND project = ? AND graph = ? AND usr = ? AND subject_type = ? AND subject_key = ?`;
const LIVE = `(expires_at IS NULL OR expires_at > ?)`;
const tp = (t: MemoryTuple) => [t.org, t.project, t.graph, t.usr, t.subjectType, t.subjectKey];

class SqliteMemoryTable implements MemoryTable {
  private readonly s: Record<string, Statement>;
  private readonly similarCache = new Map<string, Statement>();

  constructor(private readonly db: DB) {
    const p = (sql: string) => db.prepare(sql);
    this.s = {
      find: p(`SELECT * FROM fg_memory_items WHERE ${T} AND key = ?`),
      insert: p(`INSERT INTO fg_memory_items
        (org, project, graph, usr, subject_type, subject_key, key, value, attrs, bytes, version,
         created_at, updated_at, expires_at, written_by, written_by_run)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      update: p(`UPDATE fg_memory_items SET value = ?, attrs = ?, bytes = ?, version = ?, updated_at = ?,
        expires_at = ?, written_by = ?, written_by_run = ? WHERE id = ?`),
      remove: p(`DELETE FROM fg_memory_items WHERE id = ?`),
      removeExpired: p(`DELETE FROM fg_memory_items WHERE ${T} AND expires_at IS NOT NULL AND expires_at <= ?`),
      usage: p(`SELECT COUNT(*) AS items, COALESCE(SUM(bytes), 0) AS bytes FROM fg_memory_items WHERE ${T} AND ${LIVE}`),
      // Least recently used (written or read) first; pinned rows are never evicted.
      oldest: p(`SELECT * FROM fg_memory_items WHERE ${T} AND key <> ? AND ${LIVE}
        AND COALESCE(json_extract(attrs, '$.pinned'), 0) <> 1
        ORDER BY MAX(updated_at, COALESCE(last_read_at, 0)) ASC, id ASC LIMIT ?`),
      touchRead: p(`UPDATE fg_memory_items SET last_read_at = ? WHERE id = ?`),
      list: p(`SELECT * FROM fg_memory_items WHERE ${T} AND ${LIVE}
        AND (? IS NULL OR substr(key, 1, length(?)) = ?) ORDER BY updated_at DESC, id DESC LIMIT ?`),
      touchSubject: p(`UPDATE fg_memory_items SET expires_at = ?
        WHERE org = ? AND project = ? AND graph = '' AND usr = '' AND subject_type = ? AND subject_key = ?`),
      oldestSubjects: p(`SELECT subject_key AS k, MAX(updated_at) AS last FROM fg_memory_items
        WHERE org = ? AND project = ? AND subject_type = ? AND subject_type <> ''
          AND subject_key <> ? AND ${LIVE}
        GROUP BY subject_key ORDER BY last DESC, k DESC LIMIT -1 OFFSET ?`),
      removeSubject: p(`DELETE FROM fg_memory_items
        WHERE org = ? AND project = ? AND graph = '' AND usr = '' AND subject_type = ? AND subject_key = ?`),
      opGet: p(`SELECT version, value, fingerprint FROM fg_memory_ops WHERE op_id = ?`),
      opPut: p(`INSERT OR REPLACE INTO fg_memory_ops (op_id, version, value, applied_at, fingerprint) VALUES (?, ?, ?, ?, ?)`),
      putThread: p(`INSERT INTO fg_memory_threads
        (thread_id, org, project, graph, usr, subject_type, subject_key, principal_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (thread_id) DO NOTHING`),
      getThread: p(`SELECT * FROM fg_memory_threads WHERE thread_id = ?`),
      sweepItems: p(`DELETE FROM fg_memory_items WHERE expires_at IS NOT NULL AND expires_at <= ?`),
      sweepOps: p(`DELETE FROM fg_memory_ops WHERE applied_at < ?`),
    };
  }

  find(t: MemoryTuple, key: string) {
    const r = this.s["find"]!.get(...tp(t), key) as RawRow | undefined;
    return r ? fromRaw(r) : undefined;
  }
  insert(row: Omit<MemoryRow, "id">) {
    this.s["insert"]!.run(
      ...tp(row), row.key, JSON.stringify(row.value), JSON.stringify(row.attrs), row.bytes, row.version,
      row.createdAt, row.updatedAt, row.expiresAt, row.writtenBy, row.writtenByRun,
    );
  }
  update(row: MemoryRow) {
    this.s["update"]!.run(
      JSON.stringify(row.value), JSON.stringify(row.attrs), row.bytes, row.version, row.updatedAt,
      row.expiresAt, row.writtenBy, row.writtenByRun, row.id,
    );
  }
  remove(id: number) {
    this.s["remove"]!.run(id);
  }
  touchRead(ids: readonly number[], now: number) {
    for (const id of ids) this.s["touchRead"]!.run(now, id);
  }
  removeExpired(t: MemoryTuple, now: number) {
    this.s["removeExpired"]!.run(...tp(t), now);
  }
  usage(t: MemoryTuple, now: number) {
    return this.s["usage"]!.get(...tp(t), now) as { items: number; bytes: number };
  }
  oldest(t: MemoryTuple, limit: number, excludeKey: string, now: number) {
    return (this.s["oldest"]!.all(...tp(t), excludeKey, now, limit) as RawRow[]).map(fromRaw);
  }
  list(t: MemoryTuple, prefix: string | undefined, now: number, limit?: number) {
    const pfx = prefix ?? null;
    return (this.s["list"]!.all(...tp(t), now, pfx, pfx, pfx, limit ?? -1) as RawRow[]).map(fromRaw);
  }
  similar(q: MemorySimilarQuery & { now: number }) {
    // Filter on one table alias; the same filter (and params) is used twice.
    const filter = (a: string): { sql: string; params: unknown[] } => {
      const conds = [
        // Subject rows always have graph = '' and usr = '' (table CHECK), so
        // those terms are left out and the covering subject index is used.
        `${a}.org = ?`, `${a}.project = ?`, `${a}.subject_type = ?`,
        `${a}.subject_type <> ''`, `${a}.subject_key <> ''`, `${a}.subject_key <> ?`,
        `(${a}.expires_at IS NULL OR ${a}.expires_at > ?)`,
      ];
      const params: unknown[] = [q.org, q.project, q.subjectType, q.excludeSubjectKey ?? "", q.now];
      if (q.prefix !== undefined) {
        conds.push(`substr(${a}.key, 1, length(?)) = ?`);
        params.push(q.prefix, q.prefix);
      }
      for (const [k, v] of Object.entries(q.attrs ?? {})) {
        const path = `$."${k}"`;
        if (v === null) {
          conds.push(`json_type(${a}.attrs, ?) = 'null'`);
          params.push(path);
        } else if (typeof v === "boolean") {
          conds.push(`json_type(${a}.attrs, ?) = '${v ? "true" : "false"}'`);
          params.push(path);
        } else if (typeof v === "number") {
          conds.push(`json_type(${a}.attrs, ?) IN ('integer', 'real') AND json_extract(${a}.attrs, ?) = ?`);
          params.push(path, path, v);
        } else {
          conds.push(`json_type(${a}.attrs, ?) = 'text' AND json_extract(${a}.attrs, ?) = ?`);
          params.push(path, path, String(v));
        }
      }
      return { sql: conds.join(" AND "), params };
    };
    // Pick the subjects first (grouped over the covering subject index when
    // there is no attrs filter), then rank rows of those subjects only.
    // CROSS JOIN keeps s as the outer loop in sqlite.
    const fs = filter("f");
    const fi = filter("i");
    const sql = `WITH s AS (
        SELECT f.subject_key AS sk, MAX(f.updated_at) AS last FROM fg_memory_items f
        WHERE ${fs.sql}
        GROUP BY f.subject_key ORDER BY last DESC, sk ASC LIMIT ?
      ),
      m AS (
        SELECT i.*, s.last AS last,
          ROW_NUMBER() OVER (PARTITION BY i.subject_key ORDER BY i.updated_at DESC, i.id DESC) AS rn
        FROM s CROSS JOIN fg_memory_items i
        WHERE i.subject_key = s.sk AND ${fi.sql}
      )
      SELECT * FROM m WHERE rn <= ? ORDER BY last DESC, subject_key ASC, rn ASC`;
    const params = [...fs.params, q.limit, ...fi.params, q.perSubject];
    let stmt = this.similarCache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      if (this.similarCache.size > 64) this.similarCache.clear();
      this.similarCache.set(sql, stmt);
    }
    return (stmt.all(...params) as RawRow[]).map(fromRaw);
  }
  touchSubject(org: string, project: string, type: string, key: string, expiresAt: number) {
    this.s["touchSubject"]!.run(expiresAt, org, project, type, key);
  }
  oldestSubjects(org: string, project: string, type: string, now: number, excludeKey: string, keepNewest: number) {
    const rows = this.s["oldestSubjects"]!.all(org, project, type, excludeKey, now, keepNewest) as Array<{ k: string }>;
    return rows.map((r) => r.k).reverse();
  }
  removeSubject(org: string, project: string, type: string, key: string) {
    return this.s["removeSubject"]!.run(org, project, type, key).changes;
  }
  opGet(opId: string) {
    const r = this.s["opGet"]!.get(opId) as { version: number; value: string | null; fingerprint: string | null } | undefined;
    return r
      ? { version: r.version, value: r.value === null ? null : (JSON.parse(r.value) as unknown), fingerprint: r.fingerprint }
      : undefined;
  }
  opGetMany(opIds: readonly string[]) {
    const out = new Map<string, { version: number; value: unknown; fingerprint: string | null }>();
    if (opIds.length === 0) return out;
    const ph = opIds.map(() => "?").join(", ");
    const rows = this.db.prepare(
      `SELECT op_id, version, value, fingerprint FROM fg_memory_ops WHERE op_id IN (${ph})`,
    ).all(...opIds) as Array<{ op_id: string; version: number; value: string | null; fingerprint: string | null }>;
    for (const r of rows) {
      out.set(r.op_id, {
        version: r.version,
        value: r.value === null ? null : (JSON.parse(r.value) as unknown),
        fingerprint: r.fingerprint,
      });
    }
    return out;
  }
  opPut(opId: string, result: { version: number; value: unknown }, now: number, fingerprint: string | null) {
    this.s["opPut"]!.run(opId, result.version, JSON.stringify(result.value ?? null), now, fingerprint);
  }
  putThread(b: MemoryThreadBinding) {
    this.s["putThread"]!.run(
      b.threadId, b.org, b.project, b.graph, b.usr, b.subjectType, b.subjectKey, b.principalId ?? null,
      b.createdAt ?? Date.now(),
    );
  }
  getThread(threadId: string) {
    const r = this.s["getThread"]!.get(threadId) as
      | {
          thread_id: string; org: string; project: string; graph: string; usr: string;
          subject_type: string; subject_key: string; principal_id: string | null; created_at: number;
        }
      | undefined;
    if (!r) return undefined;
    return {
      threadId: r.thread_id,
      org: r.org,
      project: r.project,
      graph: r.graph,
      usr: r.usr,
      subjectType: r.subject_type,
      subjectKey: r.subject_key,
      principalId: r.principal_id,
      createdAt: r.created_at,
    };
  }
  sweep(now: number, opsBefore: number) {
    const n = this.s["sweepItems"]!.run(now).changes;
    this.s["sweepOps"]!.run(opsBefore);
    return n;
  }
}

export interface SqliteMemoryBackend extends EngineMemoryBackend {
  readonly db: SqliteDatabase;
}

/**
 * Scoped memory over an open better-sqlite3 connection. Runs migrations.
 * Each write is one BEGIN IMMEDIATE transaction, so increments/appends/CAS are
 * atomic across processes sharing the file (WAL + busy_timeout).
 */
export function createSqliteMemoryBackend(db: SqliteDatabase): SqliteMemoryBackend {
  migrateMemorySchema(db);
  const table = new SqliteMemoryTable(db);
  const backend = new EngineMemoryBackend("sqlite", db.name !== ":memory:", table, <R>(fn: () => R): R =>
    db.transaction(fn).immediate(),
  ) as SqliteMemoryBackend;
  Object.defineProperty(backend, "db", { value: db, enumerable: false });
  return backend;
}

/** Sweep expired rows when the last sweep is older than `intervalMs`. */
export async function maybeSweep(backend: SqliteMemoryBackend, intervalMs: number, now = Date.now()): Promise<number> {
  const db = backend.db;
  const last = db.prepare(`SELECT value FROM fg_memory_meta WHERE key = 'memory.last_sweep'`).get() as
    | { value: string }
    | undefined;
  if (last && now - Number(last.value) < intervalMs) return 0;
  let n = await backend.sweep(now);
  // Undo entries and resolved proposals past the review window.
  const before = now - MEMORY_REVIEW_RETENTION_MS;
  n += db.prepare(`DELETE FROM fg_memory_undo WHERE created_at < ?`).run(before).changes;
  n += db.prepare(`DELETE FROM fg_memory_proposals WHERE status <> 'pending' AND resolved_at < ?`).run(before).changes;
  db.prepare(
    `INSERT INTO fg_memory_meta (key, value) VALUES ('memory.last_sweep', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(String(now));
  return n;
}

export function openDatabase(dbPath: string, busyTimeoutMs = 5_000): SqliteDatabase {
  const db = new Database(dbPath);
  // Must be set before the header is rewritten (journal_mode) and before any
  // table exists, or incremental_vacuum cannot give free pages back.
  const tables = db
    .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
    .get() as { n: number } | undefined;
  if ((tables?.n ?? 0) === 0) db.pragma("auto_vacuum = INCREMENTAL");
  db.pragma(`busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
  if (dbPath !== ":memory:") db.pragma("journal_mode = WAL");
  return db;
}

/**
 * Graph-name registry in the memory database (table fg_graph_names, memory
 * schema 4). Runs migrations. A claim is one INSERT OR IGNORE plus a read, in
 * one IMMEDIATE transaction, so processes sharing the file agree on the owner.
 */
export function createSqliteGraphNameRegistry(db: SqliteDatabase): GraphNameRegistry {
  migrateMemorySchema(db);
  const insert = db.prepare(`INSERT OR IGNORE INTO fg_graph_names (org, name, owner, created_at) VALUES (?, ?, ?, ?)`);
  const select = db.prepare(`SELECT org, name, owner, created_at FROM fg_graph_names WHERE org = ? AND name = ?`);
  type Raw = { org: string; name: string; owner: string; created_at: number };
  const rec = (r: Raw): GraphNameRecord => ({ org: r.org, name: r.name, owner: r.owner, createdAt: Number(r.created_at) });
  const claim = db.transaction((org: string, name: string, owner: string, now: number): GraphNameClaim => {
    const created = insert.run(org, name, owner, now).changes === 1;
    return { ...rec(select.get(org, name) as Raw), created };
  });
  return {
    async claim(org, name, owner, now = Date.now()) {
      checkGraphNameArgs(org, name, owner);
      return claim.immediate(org, name, owner, now);
    },
    async get(org, name) {
      checkGraphNameArgs(org, name);
      const r = select.get(org, name) as Raw | undefined;
      return r ? rec(r) : undefined;
    },
  };
}

/**
 * Thread-owner registry in the memory database (table fg_thread_owners, memory
 * schema 5). Runs migrations. A claim is one INSERT OR IGNORE plus a read, in
 * one IMMEDIATE transaction, so processes sharing the file agree on the owner.
 */
export function createSqliteThreadOwnerRegistry(db: SqliteDatabase): ThreadOwnerRegistry {
  migrateMemorySchema(db);
  const insert = db.prepare(`INSERT OR IGNORE INTO fg_thread_owners (thread_id, owner, org, created_at) VALUES (?, ?, ?, ?)`);
  const select = db.prepare(`SELECT thread_id, owner, org, created_at FROM fg_thread_owners WHERE thread_id = ?`);
  type Raw = { thread_id: string; owner: string; org: string; created_at: number };
  const rec = (r: Raw): ThreadOwnerRecord => ({ threadId: r.thread_id, owner: r.owner, org: r.org, createdAt: Number(r.created_at) });
  const claim = db.transaction((threadId: string, owner: string, org: string, now: number): ThreadOwnerClaim => {
    const created = insert.run(threadId, owner, org, now).changes === 1;
    return { ...rec(select.get(threadId) as Raw), created };
  });
  return {
    async claim(threadId, owner, org, now = Date.now()) {
      checkThreadOwnerArgs(threadId, owner, org);
      return claim.immediate(threadId, owner, org, now);
    },
    async get(threadId) {
      checkThreadOwnerArgs(threadId);
      const r = select.get(threadId) as Raw | undefined;
      return r ? rec(r) : undefined;
    },
  };
}

// ── host browsing (Desktop's Memory screen, admin tools) ────────────────────

/** The scope a stored row belongs to, derived from which tuple columns are set. */
export function memoryRowScope(row: Pick<MemoryRow, "project" | "graph" | "usr" | "subjectType">): StoredMemoryScope {
  if (row.project.startsWith(NODE_NOTES_PROJECT_PREFIX)) return "node";
  if (row.subjectType) return "subject";
  if (row.usr) return "user";
  if (row.project === AGENT_SCOPE_PROJECT && row.graph) return "agent";
  if (row.graph) return "graph";
  if (row.project) return "project";
  return "org";
}

/** SQL: the row is a node's note (see nodeTuple). */
const NODE_NOTES_ROW = `substr(project, 1, ${NODE_NOTES_PROJECT_PREFIX.length}) = '${NODE_NOTES_PROJECT_PREFIX}'`;

export interface BrowseMemoryOptions {
  /** Only rows of this org. */
  org?: string | undefined;
  /** Only rows of these scopes. */
  scopes?: readonly StoredMemoryScope[] | undefined;
  project?: string | undefined;
  /** Only this flow's rows, the notes its agent nodes keep included. */
  graph?: string | undefined;
  /** Only this agent's memory (agent scope rows of that AGENT.md name). */
  agent?: string | undefined;
  /** Key prefix. */
  prefix?: string | undefined;
  /** Default 100, max 500. */
  limit?: number | undefined;
  offset?: number | undefined;
  /** Include rows past their expiry that the sweep has not removed yet. Default false. */
  includeExpired?: boolean | undefined;
  now?: number | undefined;
}

export interface BrowsedMemoryItem extends MemoryRow {
  scope: StoredMemoryScope;
}

/**
 * Every stored item matching the filter, newest first, across scopes and
 * threads. For hosts that show memory to the people who own it; it is not
 * part of the run-time API, which stays bound to one run's scope.
 */
export function browseMemoryItems(
  db: SqliteDatabase,
  opts: BrowseMemoryOptions = {},
): { items: BrowsedMemoryItem[]; total: number } {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (opts.org !== undefined) {
    conds.push("org = ?");
    params.push(opts.org);
  }
  if (opts.project !== undefined) {
    conds.push("project = ?");
    params.push(opts.project);
  }
  if (opts.graph !== undefined) {
    // Node notes keep "<flow>#<node key>" here; a node key has no "#".
    conds.push(`(graph = ? OR (${NODE_NOTES_ROW} AND substr(graph, 1, length(?) + 1) = ? || '#' AND instr(substr(graph, length(?) + 2), '#') = 0))`);
    params.push(opts.graph, opts.graph, opts.graph, opts.graph);
  }
  if (opts.agent !== undefined) {
    conds.push("(project = ? AND graph = ? AND usr = '' AND subject_type = '')");
    params.push(AGENT_SCOPE_PROJECT, opts.agent);
  }
  if (opts.prefix) {
    conds.push("substr(key, 1, length(?)) = ?");
    params.push(opts.prefix, opts.prefix);
  }
  if (!opts.includeExpired) {
    conds.push("(expires_at IS NULL OR expires_at > ?)");
    params.push(opts.now ?? Date.now());
  }
  if (opts.scopes && opts.scopes.length > 0) {
    const scopeSql: Record<StoredMemoryScope, string> = {
      // Run memory lives in thread state, never in this table.
      run: "0",
      subject: "subject_type <> ''",
      user: "(subject_type = '' AND usr <> '')",
      graph: `(subject_type = '' AND usr = '' AND graph <> '' AND project <> '${AGENT_SCOPE_PROJECT}' AND NOT ${NODE_NOTES_ROW})`,
      // Node notes: project "@node:<project>", graph "<flow>#<node key>" (see nodeOfTuple).
      node: `(${NODE_NOTES_ROW})`,
      // Agent rows: project "@agent", graph = agent name (see AGENT_SCOPE_PROJECT).
      agent: `(subject_type = '' AND usr = '' AND project = '${AGENT_SCOPE_PROJECT}' AND graph <> '')`,
      project: "(subject_type = '' AND graph = '' AND project <> '')",
      org: "(subject_type = '' AND project = '')",
    };
    conds.push(`(${opts.scopes.map((s) => scopeSql[s]).join(" OR ")})`);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const offset = Math.max(0, opts.offset ?? 0);
  const d = db;
  const total = (d.prepare(`SELECT COUNT(*) AS n FROM fg_memory_items ${where}`).get(...params) as { n: number }).n;
  const rows = d
    .prepare(`SELECT * FROM fg_memory_items ${where} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as RawRow[];
  return {
    items: rows.map((r) => {
      const row = fromRaw(r);
      return { ...row, scope: memoryRowScope(row) };
    }),
    total,
  };
}

interface RawUndo {
  id: string;
  tuple: string;
  scope: string;
  key: string;
  version: number;
  previous: string | null;
  created_at: number;
  run_id: string | null;
  node_id: string | null;
}

interface RawProposal {
  id: string;
  tuple: string;
  scope: string;
  key: string;
  kind: "put" | "delete";
  value: string | null;
  attrs: string | null;
  status: MemoryProposalStatus;
  created_at: number;
  agent: string | null;
  node_id: string | null;
  run_id: string | null;
  resolved_at: number | null;
  resolved_by: string | null;
}

const opt = <K extends string, V>(k: K, v: V | null): { [P in K]?: V } => (v === null ? {} : ({ [k]: v } as { [P in K]: V }));

function proposalFromRaw(r: RawProposal): MemoryProposal {
  return {
    id: r.id,
    tuple: JSON.parse(r.tuple) as MemoryTuple,
    scope: r.scope as StoredMemoryScope,
    key: r.key,
    kind: r.kind,
    ...(r.value !== null ? { value: JSON.parse(r.value) as unknown } : {}),
    ...(r.attrs !== null ? { attrs: JSON.parse(r.attrs) as Record<string, unknown> } : {}),
    status: r.status,
    createdAt: r.created_at,
    ...opt("agent", r.agent),
    ...opt("nodeId", r.node_id),
    ...opt("runId", r.run_id),
    ...opt("resolvedAt", r.resolved_at),
    ...opt("resolvedBy", r.resolved_by),
  };
}

let reviewSeq = 0;
const reviewId = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}${(reviewSeq++ % 1296).toString(36).padStart(2, "0")}${Math.random().toString(36).slice(2, 8)}`;

/**
 * Undo journal and org proposal store in the same file as memory
 * (`MemoryHostOptions.review`). Runs memory migrations.
 */
export function createSqliteMemoryReview(db: SqliteDatabase): { journal: MemoryUndoJournal; proposals: MemoryProposalStore } {
  migrateMemorySchema(db);
  const s = {
    undoPut: db.prepare(`INSERT INTO fg_memory_undo (id, tuple, scope, key, version, previous, created_at, run_id, node_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    undoGet: db.prepare(`SELECT * FROM fg_memory_undo WHERE id = ?`),
    undoDel: db.prepare(`DELETE FROM fg_memory_undo WHERE id = ?`),
    undoSweep: db.prepare(`DELETE FROM fg_memory_undo WHERE created_at < ?`),
    propByDedupe: db.prepare(`SELECT id FROM fg_memory_proposals WHERE dedupe_key = ?`),
    propPut: db.prepare(`INSERT INTO fg_memory_proposals
      (id, org, tuple, scope, key, kind, value, attrs, created_at, agent, node_id, run_id, dedupe_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    propGet: db.prepare(`SELECT * FROM fg_memory_proposals WHERE id = ?`),
    propList: db.prepare(`SELECT * FROM fg_memory_proposals WHERE org = ? AND (? IS NULL OR status = ?)
      ORDER BY created_at DESC, id ASC LIMIT ?`),
    propResolve: db.prepare(`UPDATE fg_memory_proposals SET status = ?, resolved_by = ?, resolved_at = ?
      WHERE id = ? AND status = 'pending'`),
    propReopen: db.prepare(`UPDATE fg_memory_proposals SET status = 'pending', resolved_by = NULL, resolved_at = NULL
      WHERE id = ? AND status = 'approved' AND resolved_by = ? AND resolved_at = ?`),
    propSweep: db.prepare(`DELETE FROM fg_memory_proposals WHERE status <> 'pending' AND resolved_at < ?`),
  };
  return {
    journal: {
      async record(e) {
        const id = reviewId("mu");
        s.undoPut.run(id, JSON.stringify(e.tuple), e.scope, e.key, e.version, e.previous === null ? null : JSON.stringify(e.previous),
          e.createdAt, e.runId ?? null, e.nodeId ?? null);
        return id;
      },
      async get(id) {
        const r = s.undoGet.get(id) as RawUndo | undefined;
        if (!r) return undefined;
        return {
          id: r.id,
          tuple: JSON.parse(r.tuple) as MemoryTuple,
          scope: r.scope as StoredMemoryScope,
          key: r.key,
          version: r.version,
          previous: r.previous === null ? null : (JSON.parse(r.previous) as MemoryUndoEntry["previous"]),
          createdAt: r.created_at,
          ...opt("runId", r.run_id),
          ...opt("nodeId", r.node_id),
        };
      },
      async delete(id) {
        s.undoDel.run(id);
      },
      async sweep(before) {
        return s.undoSweep.run(before).changes;
      },
    },
    proposals: {
      async propose({ dedupeKey, ...p }) {
        return db.transaction(() => {
          if (dedupeKey !== undefined) {
            const seen = s.propByDedupe.get(dedupeKey) as { id: string } | undefined;
            if (seen) return seen.id;
          }
          const id = reviewId("mp");
          s.propPut.run(id, p.tuple.org, JSON.stringify(p.tuple), p.scope, p.key, p.kind,
            p.kind === "put" ? JSON.stringify(p.value ?? null) : null,
            p.attrs !== undefined ? JSON.stringify(p.attrs) : null,
            p.createdAt, p.agent ?? null, p.nodeId ?? null, p.runId ?? null, dedupeKey ?? null);
          return id;
        }).immediate();
      },
      async get(id) {
        const r = s.propGet.get(id) as RawProposal | undefined;
        return r ? proposalFromRaw(r) : undefined;
      },
      async list(q) {
        const st = q.status ?? null;
        return (s.propList.all(q.org, st, st, q.limit ?? 100) as RawProposal[]).map(proposalFromRaw);
      },
      async resolve(id, status, by, now) {
        const n = s.propResolve.run(status, by, now, id).changes;
        if (n === 0) return undefined;
        return proposalFromRaw(s.propGet.get(id) as RawProposal);
      },
      async reopen(id, by, resolvedAt) {
        return s.propReopen.run(id, by, resolvedAt).changes > 0;
      },
      async sweep(before) {
        return s.propSweep.run(before).changes;
      },
    },
  };
}
