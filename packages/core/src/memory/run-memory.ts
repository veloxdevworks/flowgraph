/**
 * Run memory: a key-value scratchpad shared by every node and agent of one
 * thread (`scope: run`).
 *
 * It lives in a reserved, checkpointed state channel instead of the
 * `fg_memory_*` tables, so it resumes, forks and time-travels with the thread
 * and is deleted with it. Writes use the same engine as long-term memory
 * (value rules, size limits, secret detection) against an in-process table
 * seeded from the channel, so `put`, `patch`, `append`, `increment` and
 * `delete` behave exactly as they do in other scopes.
 *
 * A node sees its own writes at once (a local overlay) and other nodes see
 * them from the next step, as with any state update. The channel's reducer
 * replays each write against the stored value, so writes from parallel
 * branches merge in order instead of one overwriting the other.
 */
import { applyMemoryWrite, matchesAttrs, type MemoryTable } from "./engine.js";
import { memoryAccessOf, restrictMemory } from "./access.js";
import { sandboxesOf } from "../sandbox/profile.js";
import type { MemoryReadOptions, MemorySearchOptions, MemoryWriteOptions, MemoryWriteOutcome, ScopedMemory } from "./handle.js";
import {
  MemoryError,
  MEMORY_DEFAULT_LIMITS,
  MEMORY_READ_PRECEDENCE,
  type MemoryLimits,
  type MemoryScopeName,
  type MemoryRecord,
  type MemoryRow,
  type MemoryTuple,
  type MemoryWriteKind,
} from "./types.js";

/** Reserved state channel holding the thread's run memory. */
export const RUN_MEMORY_CHANNEL = "__memory";

/** Limits for run memory: 8 KB per item, 500 items and 256 KB per thread; a full scope rejects. */
export const RUN_MEMORY_LIMITS: MemoryLimits = {
  ...MEMORY_DEFAULT_LIMITS,
  itemBytes: 8 * 1024,
  itemsPerScope: 500,
  bytesPerScope: 256 * 1024,
  onFull: "reject",
};

/** One stored item. */
export interface RunMemoryEntry {
  value: unknown;
  attrs: Record<string, string | number | boolean | null>;
  version: number;
  createdAt: number;
  updatedAt: number;
  /** Node id that last wrote it. */
  writtenBy: string | null;
}

/** The channel value: key → entry. */
export type RunMemoryState = Record<string, RunMemoryEntry>;

/**
 * What the channel stores per write. Engine kinds are replayed against the
 * current value; `set` / `replace` carry whole entries (subgraph merge-back
 * and seeding).
 */
export type RunMemoryOp =
  | {
      kind: MemoryWriteKind;
      key: string;
      value?: unknown;
      attrs?: Record<string, unknown> | undefined;
      field?: string | undefined;
      by?: number | undefined;
      max?: number | undefined;
      ifVersion?: number | undefined;
      nodeId?: string | undefined;
      at: number;
    }
  | { kind: "set"; key: string; entry: RunMemoryEntry }
  | { kind: "unset"; key: string }
  | { kind: "replace"; state: RunMemoryState };

/** The tuple run rows use inside the in-process table; never reaches a backend. */
const RUN_TUPLE: MemoryTuple = { org: "run", project: "", graph: "", usr: "", subjectType: "", subjectKey: "" };

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/** A single-tuple {@link MemoryTable} over a plain map, for the write engine. */
class RunTable implements MemoryTable {
  private nextId = 1;
  readonly rows = new Map<string, MemoryRow>();

  constructor(state: RunMemoryState | undefined) {
    for (const [key, e] of Object.entries(state ?? {})) {
      if (!e || typeof e !== "object") continue;
      this.rows.set(key, {
        ...RUN_TUPLE,
        id: this.nextId++,
        key,
        value: clone(e.value),
        attrs: { ...(e.attrs ?? {}) },
        bytes: Buffer.byteLength(JSON.stringify(e.value ?? null), "utf8"),
        version: e.version ?? 1,
        createdAt: e.createdAt ?? 0,
        updatedAt: e.updatedAt ?? 0,
        expiresAt: null,
        writtenBy: e.writtenBy ?? null,
        writtenByRun: null,
      });
    }
  }

  private byId(id: number): MemoryRow | undefined {
    for (const r of this.rows.values()) if (r.id === id) return r;
    return undefined;
  }
  find(_t: MemoryTuple, key: string) {
    const r = this.rows.get(key);
    return r ? clone(r) : undefined;
  }
  insert(row: Omit<MemoryRow, "id">) {
    this.rows.set(row.key, clone({ ...row, id: this.nextId++ }));
  }
  update(row: MemoryRow) {
    this.rows.set(row.key, clone(row));
  }
  remove(id: number) {
    const r = this.byId(id);
    if (r) this.rows.delete(r.key);
  }
  removeExpired() {}
  usage() {
    let bytes = 0;
    for (const r of this.rows.values()) bytes += r.bytes;
    return { items: this.rows.size, bytes };
  }
  oldest(_t: MemoryTuple, limit: number, excludeKey: string) {
    return [...this.rows.values()]
      .filter((r) => r.key !== excludeKey)
      .sort((a, b) => a.updatedAt - b.updatedAt || a.id - b.id)
      .slice(0, limit)
      .map(clone);
  }
  list(_t: MemoryTuple, prefix: string | undefined, _now: number, limit?: number) {
    const out = [...this.rows.values()]
      .filter((r) => !prefix || r.key.startsWith(prefix))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
      .map(clone);
    return limit !== undefined && limit >= 0 ? out.slice(0, limit) : out;
  }
  similar() {
    return [];
  }
  touchSubject() {}
  oldestSubjects() {
    return [];
  }
  removeSubject() {
    return 0;
  }
  opGet() {
    return undefined;
  }
  opGetMany() {
    return new Map();
  }
  opPut() {}
  putThread() {}
  getThread() {
    return undefined;
  }
  sweep() {
    return 0;
  }

  toState(): RunMemoryState {
    const out: RunMemoryState = {};
    for (const r of this.rows.values()) {
      out[r.key] = {
        value: clone(r.value),
        attrs: { ...r.attrs },
        version: r.version,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
        writtenBy: r.writtenBy,
      };
    }
    return out;
  }
}

function applyOne(table: RunTable, op: Extract<RunMemoryOp, { at: number }>) {
  try {
    return writeRun(table, op);
  } catch (err) {
    // The engine names the tuple's backend scope; say "run" instead.
    if (err instanceof MemoryError && err.code === "MEMORY_SCOPE_FULL") {
      const usage = table.usage();
      throw new MemoryError(
        "MEMORY_SCOPE_FULL",
        `run scope is full (${usage.items} items, ${usage.bytes} bytes; limits ${RUN_MEMORY_LIMITS.itemsPerScope} items, ${RUN_MEMORY_LIMITS.bytesPerScope} bytes)`,
        { scope: "run", items: usage.items, bytes: usage.bytes },
      );
    }
    throw err;
  }
}

function writeRun(table: RunTable, op: Extract<RunMemoryOp, { at: number }>) {
  return applyMemoryWrite(table, {
    kind: op.kind,
    tuple: RUN_TUPLE,
    key: op.key,
    value: op.value,
    attrs: op.attrs,
    field: op.field,
    by: op.by,
    max: op.max,
    ifVersion: op.ifVersion,
    limits: RUN_MEMORY_LIMITS,
    writtenBy: op.nodeId,
    now: op.at,
  });
}

/**
 * Channel reducer: apply each op in order to the stored value. An op that no
 * longer applies (a CAS that lost to a parallel branch, a scope that filled
 * up meanwhile) is skipped; the node that wrote it already got its result.
 */
export function reduceRunMemory(cur: RunMemoryState | undefined, incoming: unknown): RunMemoryState {
  const ops = (Array.isArray(incoming) ? incoming : incoming == null ? [] : [incoming]) as RunMemoryOp[];
  if (ops.length === 0) return cur ?? {};
  let table = new RunTable(cur);
  for (const op of ops) {
    if (!op || typeof op !== "object") continue;
    if (op.kind === "replace") {
      table = new RunTable(op.state);
      continue;
    }
    if (op.kind === "set") {
      table.rows.delete(op.key);
      const t = new RunTable({ [op.key]: op.entry });
      const row = t.rows.get(op.key);
      if (row) table.insert(row);
      continue;
    }
    if (op.kind === "unset") {
      table.rows.delete(op.key);
      continue;
    }
    try {
      applyOne(table, op);
    } catch {
      // Skipped: see above.
    }
  }
  return table.toState();
}

/** Ops that turn `before` into `after` (subgraph merge-back). */
export function diffRunMemory(before: RunMemoryState | undefined, after: RunMemoryState | undefined): RunMemoryOp[] {
  const ops: RunMemoryOp[] = [];
  const b = before ?? {};
  const a = after ?? {};
  for (const [key, entry] of Object.entries(a)) {
    const prev = b[key];
    if (!prev || prev.version !== entry.version || prev.updatedAt !== entry.updatedAt) ops.push({ kind: "set", key, entry });
  }
  for (const key of Object.keys(b)) if (!(key in a)) ops.push({ kind: "unset", key });
  return ops;
}

function toRecord(r: MemoryRow): MemoryRecord {
  return {
    key: r.key,
    value: r.value,
    attrs: r.attrs,
    scope: "run",
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    expiresAt: null,
  };
}

export interface RunMemoryWriteArgs {
  value?: unknown;
  attrs?: Record<string, unknown> | undefined;
  field?: string | undefined;
  by?: number | undefined;
  max?: number | undefined;
  ifVersion?: number | undefined;
}

/** One node attempt's view of run memory: the stored value plus its own writes. */
export interface RunMemory {
  get(key: string): MemoryRecord | null;
  list(opts?: { prefix?: string | undefined; attrs?: Record<string, unknown> | undefined; limit?: number | undefined }): MemoryRecord[];
  write(kind: MemoryWriteKind, key: string, args: RunMemoryWriteArgs): { version: number; value: unknown };
  /** Everything this attempt can see, as stored. */
  snapshot(): RunMemoryState;
  /** Apply whole-entry ops (an embedded subgraph's changes) and record them. */
  merge(ops: RunMemoryOp[]): void;
}

/**
 * Run memory for one node attempt. `push` receives each committed op; the
 * engine adds them to the node's state update.
 */
export function createRunMemory(
  stored: RunMemoryState | undefined,
  push: (op: RunMemoryOp) => void,
  nodeId: string,
  now: () => number = Date.now,
): RunMemory {
  const table = new RunTable(stored);
  return {
    get(key) {
      const r = table.find(RUN_TUPLE, key);
      return r ? toRecord(r) : null;
    },
    list(opts = {}) {
      const rows = table.list(RUN_TUPLE, opts.prefix, 0).filter((r) => matchesAttrs(r, opts.attrs));
      const limit = opts.limit ?? rows.length;
      return rows.slice(0, Math.max(0, limit)).map(toRecord);
    },
    write(kind, key, args) {
      const op: RunMemoryOp = {
        kind,
        key,
        ...(args.value !== undefined ? { value: args.value } : {}),
        ...(args.attrs !== undefined ? { attrs: args.attrs } : {}),
        ...(args.field !== undefined ? { field: args.field } : {}),
        ...(args.by !== undefined ? { by: args.by } : {}),
        ...(args.max !== undefined ? { max: args.max } : {}),
        ...(args.ifVersion !== undefined ? { ifVersion: args.ifVersion } : {}),
        nodeId,
        at: now(),
      };
      const r = applyOne(table, op);
      push(op);
      return { version: r.version, value: r.value };
    },
    snapshot() {
      return table.toState();
    },
    merge(ops) {
      if (ops.length === 0) return;
      const next = reduceRunMemory(table.toState(), ops);
      table.rows.clear();
      for (const row of new RunTable(next).rows.values()) table.insert(row);
      for (const op of ops) push(op);
    },
  };
}

/** True for a value that looks like a run memory channel value. */
export function isRunMemoryState(v: unknown): v is RunMemoryState {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Thrown for a long-term scope when the graph has no `runtime.memory`. */
export function runOnlyError(scope: string): MemoryError {
  return new MemoryError(
    "MEMORY_NOT_CONFIGURED",
    `memory scope "${scope}" needs runtime.memory in the graph spec (only "run" scope works without it)`,
  );
}

/** Where the engine keeps a node attempt's {@link RunMemory} on its context. */
export const RUN_MEMORY = Symbol.for("flowgraph.runMemory");

/** The attempt's run memory, if the engine attached one. */
export function runMemoryOf(ctx: object | undefined): RunMemory | undefined {
  return ctx ? ((ctx as Record<symbol, unknown>)[RUN_MEMORY] as RunMemory | undefined) : undefined;
}

/**
 * A node's `ctx.memory`: the long-term handle with run memory added, limited
 * by the node's sandbox profiles (see access.ts).
 */
export function nodeMemory(durable: ScopedMemory | undefined, run: RunMemory, ctx: object): ScopedMemory {
  return restrictMemory(withRunMemory(durable, run), memoryAccessOf(sandboxesOf(ctx)));
}

/**
 * The memory handle for a node: `ctx.memory` when the graph declares
 * `runtime.memory`, otherwise a handle for run memory alone. Built-in nodes
 * use this; `ctx.memory` itself stays absent without `runtime.memory`.
 */
export function memoryOf(ctx: { memory?: ScopedMemory | undefined }): ScopedMemory | undefined {
  if (ctx.memory) return ctx.memory;
  const run = runMemoryOf(ctx);
  return run ? nodeMemory(undefined, run, ctx) : undefined;
}

function checkRunScope(scope: unknown): MemoryScopeName {
  if (typeof scope !== "string" || !(MEMORY_READ_PRECEDENCE as readonly string[]).includes(scope)) {
    throw new MemoryError("MEMORY_SCOPE_INVALID", `scope must be one of ${MEMORY_READ_PRECEDENCE.join(", ")} (got ${JSON.stringify(scope)})`);
  }
  return scope as MemoryScopeName;
}

/**
 * `ctx.memory` with run scope: `run` reads and writes go to `run`, every other
 * scope to `base` (the backend handle). Without `base` (no `runtime.memory`)
 * only `run` works; default reads then consult `run` alone.
 */
export function withRunMemory(base: ScopedMemory | undefined, run: RunMemory): ScopedMemory {
  const defaultScopes = (): MemoryScopeName[] => (base ? [...MEMORY_READ_PRECEDENCE] : ["run"]);
  const durable = (scope: MemoryScopeName): ScopedMemory => {
    if (!base) throw runOnlyError(scope);
    return base;
  };
  const runWrite = (kind: MemoryWriteKind, key: string, args: RunMemoryWriteArgs, opts?: MemoryWriteOptions): MemoryWriteOutcome => {
    const r = run.write(kind, key, {
      ...args,
      ...(opts?.attrs !== undefined ? { attrs: opts.attrs } : {}),
      ...(opts?.ifVersion !== undefined ? { ifVersion: opts.ifVersion } : {}),
    });
    return { version: r.version, value: r.value, deduped: false };
  };

  return {
    scope: base?.scope ?? Object.freeze({ org: "", project: "", graph: "" }),
    durable: base?.durable ?? false,
    longTerm: !!base && base.longTerm !== false,
    async get(key, opts?: MemoryReadOptions) {
      const scopes = (opts?.scopes ?? defaultScopes()).map(checkRunScope);
      // Consecutive backend scopes go to the backend in one call.
      let pending: MemoryScopeName[] = [];
      const flush = async () => {
        if (pending.length === 0) return null;
        const batch = pending;
        pending = [];
        return durable(batch[0]!).get(key, { scopes: batch });
      };
      for (const s of scopes) {
        if (s !== "run") {
          pending.push(s);
          continue;
        }
        const hit = await flush();
        if (hit) return hit;
        const rec = run.get(key);
        if (rec) return rec;
      }
      return flush();
    },
    async search(opts: MemorySearchOptions = {}) {
      const limit = Math.max(0, Math.min(opts.limit ?? 20, 200));
      const dedupe = opts.dedupe !== false;
      const scopes = (opts.scopes ?? defaultScopes()).map(checkRunScope);
      const out: MemoryRecord[] = scopes.includes("run") ? run.list({ prefix: opts.prefix, attrs: opts.attrs, limit }) : [];
      const rest = scopes.filter((s) => s !== "run");
      if (rest.length === 0 || out.length >= limit) return out.slice(0, limit);
      const seen = new Set(out.map((r) => r.key));
      const more = await durable(rest[0]!).search({ ...opts, scopes: rest, limit: dedupe ? limit : limit - out.length });
      for (const r of more) {
        if (out.length >= limit) break;
        if (dedupe && seen.has(r.key)) continue;
        out.push(r);
      }
      return out;
    },
    similarSubjects(opts) {
      return durable("subject").similarSubjects(opts);
    },
    async put(scope, key, value, opts) {
      if (checkRunScope(scope) === "run") return runWrite("put", key, { value }, opts);
      return durable(scope).put(scope, key, value, opts);
    },
    async patch(scope, key, value, opts) {
      if (checkRunScope(scope) === "run") return runWrite("patch", key, { value }, opts);
      return durable(scope).patch(scope, key, value, opts);
    },
    async increment(scope, key, field = "count", by = 1, opts) {
      if (checkRunScope(scope) === "run") return runWrite("increment", key, { field, by }, opts);
      return durable(scope).increment(scope, key, field, by, opts);
    },
    async append(scope, key, item, opts) {
      if (checkRunScope(scope) === "run") return runWrite("append", key, { value: item, max: opts?.max }, opts);
      return durable(scope).append(scope, key, item, opts);
    },
    async delete(scope, key, opts) {
      if (checkRunScope(scope) === "run") return runWrite("delete", key, {}, opts);
      return durable(scope).delete(scope, key, opts);
    },
    async update(scope, key, fn, opts) {
      if (checkRunScope(scope) !== "run") return durable(scope).update(scope, key, fn, opts);
      // A node attempt is the only writer of its overlay, so the read and the
      // write cannot interleave with another writer.
      const cur = run.get(key);
      const next = await fn(cur ? cur.value : undefined, cur?.version ?? 0);
      return runWrite("put", key, { value: next }, { ...opts, ifVersion: cur?.version ?? 0 });
    },
    ...(base?.propose ? { propose: base.propose.bind(base) } : {}),
  };
}
