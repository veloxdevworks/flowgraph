/**
 * `ctx.memory` — a scoped memory handle pre-bound to the run's
 * (org, project, graph, user, subject). There is no way to name another
 * graph, user or subject through it.
 */
import { createHash } from "node:crypto";
import { parseDuration } from "../runtime/duration.js";
import { assertStorableText, containsSecret, writeFingerprint } from "./engine.js";
import type { MemoryReviewHooks } from "./review.js";
import { availableScopes, isMemoryScopeName, tupleForScope, tupleKey, type MemoryBinding } from "./scope.js";
import {
  MemoryError,
  MEMORY_READ_PRECEDENCE,
  MEMORY_SUBJECT_DEFAULT_LIMITS,
  MEMORY_SUBJECT_DEFAULT_TTL_MS,
  MEMORY_DEFAULT_LIMITS,
  type MemoryBackend,
  type MemoryLimits,
  type MemoryRecord,
  type MemoryRow,
  type MemoryScopeName,
  type MemoryTuple,
  type MemoryWriteKind,
  type MemoryWriteOp,
  type StoredMemoryScope,
} from "./types.js";

export interface MemoryWriteOptions {
  attrs?: Record<string, unknown> | undefined;
  /** Per-item TTL ("7d", "12h" or ms). Ignored for subject scope (subject TTL applies). */
  /** null removes an existing TTL. */
  ttl?: string | number | null | undefined;
  /** CAS: expected current version; 0 = create only. */
  ifVersion?: number | undefined;
  /**
   * Caller-chosen identity for this write within the node attempt. The first
   * payload stored for the key is the one a retry returns; a later call with
   * the same key and a different payload does not write again. A second call
   * in the same attempt is a second write. Ignored when the attempt has no
   * thread and task id (nothing to replay against).
   */
  idempotencyKey?: string | undefined;
}

export interface MemoryReadOptions {
  /** Scopes to consult, in order. Default: run > user > subject > graph > agent > project > org. */
  scopes?: MemoryScopeName[] | undefined;
}

export interface MemorySearchOptions extends MemoryReadOptions {
  prefix?: string | undefined;
  attrs?: Record<string, unknown> | undefined;
  /** Default 20, max 200. */
  limit?: number | undefined;
  /** Collapse the same key across scopes, narrowest wins (default true). */
  dedupe?: boolean | undefined;
}

export interface MemorySimilarOptions {
  /** Subject type; defaults to the graph's declared subject type and must equal it. */
  type?: string | undefined;
  /** Exact attr equality. */
  match?: Record<string, unknown> | undefined;
  /** Extra exact attr filters (merged with match). */
  where?: Record<string, unknown> | undefined;
  prefix?: string | undefined;
  /** Max subjects (default 5, max 50). */
  limit?: number | undefined;
  /** Items per subject (default 2, max 10). */
  perSubject?: number | undefined;
}

export interface MemorySimilarSubject {
  subject: { type: string; key: string };
  /** Newest first; scope is "subject". */
  items: MemoryRecord[];
}

export interface MemoryWriteOutcome {
  version: number;
  value: unknown;
  /** True when this write was a replay of an already-applied op. */
  deduped: boolean;
}

export interface MemoryScopeInfo {
  /** Agent definition name, when this handle acts for an agent (agent scope). */
  agent?: string | undefined;
  org: string;
  project: string;
  graph: string;
  user?: string | undefined;
  subject?: { type: string; key: string } | undefined;
}

export interface ScopedMemory {
  readonly scope: MemoryScopeInfo;
  readonly durable: boolean;
  /**
   * False when only `run` scope works (the graph has no `runtime.memory`).
   * Absent means long-term scopes are available.
   */
  readonly longTerm?: boolean | undefined;
  get(key: string, opts?: MemoryReadOptions): Promise<MemoryRecord | null>;
  search(opts?: MemorySearchOptions): Promise<MemoryRecord[]>;
  /**
   * Other subjects of this graph's subject type in the same org/project whose
   * items match `match`/`where` attrs, most recently active first. The run's own
   * subject is excluded; user and graph scopes are never read.
   */
  similarSubjects(opts?: MemorySimilarOptions): Promise<MemorySimilarSubject[]>;
  put(scope: MemoryScopeName, key: string, value: unknown, opts?: MemoryWriteOptions): Promise<MemoryWriteOutcome>;
  /** Shallow-merge `value` into the stored object (atomic). */
  patch(scope: MemoryScopeName, key: string, value: Record<string, unknown>, opts?: MemoryWriteOptions): Promise<MemoryWriteOutcome>;
  /** Atomically add `by` (default 1) to `field` of the stored object; field "" bumps a bare number. */
  increment(scope: MemoryScopeName, key: string, field?: string, by?: number, opts?: MemoryWriteOptions): Promise<MemoryWriteOutcome>;
  /** Atomically append to a bounded list (default max 100; oldest dropped). */
  append(scope: MemoryScopeName, key: string, item: unknown, opts?: MemoryWriteOptions & { max?: number }): Promise<MemoryWriteOutcome>;
  delete(scope: MemoryScopeName, key: string, opts?: Pick<MemoryWriteOptions, "ifVersion">): Promise<MemoryWriteOutcome>;
  /**
   * Read-modify-write with optimistic concurrency: `fn` receives the current
   * value (undefined when absent) and returns the next one; retried on
   * MEMORY_VERSION_CONFLICT up to `retries` times (default 5).
   */
  update(
    scope: MemoryScopeName,
    key: string,
    fn: (current: unknown, version: number) => unknown | Promise<unknown>,
    opts?: Omit<MemoryWriteOptions, "ifVersion"> & { retries?: number },
  ): Promise<MemoryWriteOutcome>;
  /**
   * Queue a write for review instead of applying it. Present only when the
   * host supplies a proposal store; the builtin agent tools use it for org scope.
   */
  propose?(
    scope: MemoryScopeName,
    kind: "put" | "delete",
    key: string,
    value?: unknown,
    opts?: { attrs?: Record<string, unknown> | undefined; nodeId?: string | undefined },
  ): Promise<{ id: string }>;
}

export interface MemoryPolicy {
  /** Limits for org/project/graph/user scopes. */
  limits: MemoryLimits;
  /** Limits for subject scope. */
  subjectLimits: MemoryLimits;
  subjectTtlMs: number;
  /** Declared `runtime.memory.subject.type` (similarSubjects is limited to it). */
  subjectType?: string | undefined;
}

export function defaultMemoryPolicy(): MemoryPolicy {
  return {
    limits: { ...MEMORY_DEFAULT_LIMITS },
    subjectLimits: { ...MEMORY_DEFAULT_LIMITS, ...MEMORY_SUBJECT_DEFAULT_LIMITS },
    subjectTtlMs: MEMORY_SUBJECT_DEFAULT_TTL_MS,
  };
}

/** Where a write comes from; used to derive replay-safe op ids. */
export interface MemoryOpSource {
  threadId?: string | undefined;
  checkpointNs?: string | undefined;
  taskId?: string | undefined;
  nodeId?: string | undefined;
  runId?: string | undefined;
  /**
   * Namespace and node id an older build used for this attempt's positional
   * ids. A tool call was stored on the outermost agent's namespace and node id.
   */
  legacyCheckpointNs?: string | undefined;
  legacyNodeId?: string | undefined;
  /**
   * Write numbers for an older build, shared by every tool call of one agent
   * attempt and counted in call order. A nested agent reuses the enclosing
   * call's cursor. Each call's own handle starts at zero; this cursor does not.
   */
  legacyCursor?: LegacyWriteCursor | undefined;
  /**
   * Called after each write commits (not when it throws). Hosts turn this
   * into a `memory.write` event; it carries no value.
   */
  onWrite?: ((write: MemoryWriteNotice) => void) | undefined;
  /** Host undo journal and proposal store. With a journal, each committed write gets an undo id. */
  review?: MemoryReviewHooks | undefined;
  /** Agent definition proposing writes (shown in the review queue). */
  agent?: string | undefined;
}

/** What a committed write reports to {@link MemoryOpSource.onWrite}. */
export interface MemoryWriteNotice {
  op: MemoryWriteKind;
  /** `node` for a node's own notes (with.memory.node). */
  scope: StoredMemoryScope;
  key: string;
  /** Version after the write; 0 after a delete of a missing key. */
  version: number;
  /** True when this was a replay of an already-applied write (nothing changed). */
  deduped: boolean;
  /** Pass to `undoMemoryWrite` to put the item back; set when the host keeps an undo journal. */
  undoId?: string | undefined;
}

/** Legacy numbering an enclosing tool call hands to a nested agent. */
export const LEGACY_TOOL_SCOPE: unique symbol = Symbol.for("flowgraph.legacyToolScope");

export interface LegacyToolScope {
  checkpointNs: string;
  nodeId: string;
  cursor: LegacyWriteCursor;
}

/**
 * Positional indexes an older build assigned, and the rows already adopted.
 * One cursor per agent attempt, shared by that attempt's tool calls.
 */
export interface LegacyWriteCursor {
  /** Next write number, in call order. */
  nextIndex(): number;
  /** False when `opId` was already adopted in this attempt. */
  claim(opId: string): boolean;
}

export function createLegacyWriteCursor(): LegacyWriteCursor {
  let next = 0;
  const claimed = new Set<string>();
  return {
    nextIndex() {
      return next++;
    },
    claim(opId) {
      if (claimed.has(opId)) return false;
      claimed.add(opId);
      return true;
    },
  };
}

function replayHash(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

/**
 * Op id an older build stored for write number `index` (0-based) of this node
 * attempt: sha256 of thread, checkpoint namespace, task, node and index.
 * Current builds still recognize these rows.
 */
export function memoryPositionalOpId(source: MemoryOpSource, index: number): string | undefined {
  if (!source.threadId || !source.taskId || !Number.isInteger(index) || index < 0) return undefined;
  return replayHash([source.threadId, source.checkpointNs ?? "", source.taskId, source.nodeId ?? "", String(index)]);
}

/**
 * Fingerprint of an idempotency key bound to one operation: the key, the kind,
 * the scope tuple and the memory key. The payload is not part of it, so a
 * retry of the same operation keeps the first value. A different kind, scope
 * or memory key is a different fingerprint.
 */
function idempotencyFingerprint(key: string, kind: string, tuple: MemoryTuple, memoryKey: string): string {
  return replayHash(["idem", key, kind, tupleKey(tuple), memoryKey]);
}

const IDEMPOTENCY_KEY_MAX = 1024;

function validateIdempotencyKey(key: unknown): string {
  if (typeof key !== "string" || key.length < 1 || key.length > IDEMPOTENCY_KEY_MAX) {
    throw new MemoryError("MEMORY_KEY_INVALID", `idempotencyKey must be a string of 1 to ${IDEMPOTENCY_KEY_MAX} characters`);
  }
  assertStorableText("idempotencyKey", key);
  return key;
}

interface ReplayAssignment {
  opId?: string | undefined;
  fingerprint?: string | undefined;
  legacyMatchIndex?: number | undefined;
  legacyExact?: boolean | undefined;
  legacyClaim?: ((opId: string) => boolean) | undefined;
  legacyOpIdAt?: ((index: number) => string) | undefined;
  legacySentinelId?: string | undefined;
  rejectFingerprintMismatch?: boolean | undefined;
  /** Recorded only after the write commits, so a rejected reuse does not burn the slot. */
  commitIdem?: { key: string; fingerprint: string } | undefined;
}

export function rowToRecord(row: MemoryRow, scope: MemoryScopeName): MemoryRecord {
  return {
    key: row.key,
    value: row.value,
    attrs: row.attrs,
    scope,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
  };
}

function toTtlMs(ttl: string | number | null | undefined): number | undefined {
  if (ttl === undefined || ttl === null) return undefined;
  return typeof ttl === "number" ? ttl : parseDuration(ttl);
}

function checkScope(scope: unknown): MemoryScopeName {
  if (!isMemoryScopeName(scope)) {
    throw new MemoryError("MEMORY_SCOPE_INVALID", `scope must be one of run, org, project, graph, agent, user, subject (got ${JSON.stringify(scope)})`);
  }
  return scope;
}

export function createScopedMemory(
  backend: MemoryBackend,
  binding: MemoryBinding,
  policy: MemoryPolicy,
  source: MemoryOpSource = {},
): ScopedMemory {
  // Replay ids name the write, not its position in the attempt. `occurrences`
  // counts identical writes (same fingerprint) so two increments of one key
  // both apply, and a retry of both matches either order. Positional ids from
  // older builds are read back through legacyOpIdAt.
  const canDedupe = !!(source.threadId && source.taskId);
  const occurrences = new Map<string, number>();
  /** Idempotency key → fingerprint of the operation it was bound to in this attempt. */
  const idemBound = new Map<string, string>();
  let skipLegacy = false;
  const sourceParts = [source.threadId ?? "", source.checkpointNs ?? "", source.taskId ?? "", source.nodeId ?? ""];
  // Positional ids use the namespace and node id an older build wrote. The
  // sentinel stays on the current identity, so one attempt skipping the scan
  // does not hide another node's older rows.
  const legacySource: MemoryOpSource = {
    threadId: source.threadId,
    checkpointNs: source.legacyCheckpointNs ?? source.checkpointNs,
    taskId: source.taskId,
    nodeId: source.legacyNodeId ?? source.nodeId,
  };
  const legacyOpIdAt = canDedupe ? (index: number) => memoryPositionalOpId(legacySource, index)! : undefined;
  const legacySentinelId = canDedupe ? replayHash([...sourceParts, "v2-nolegacy"]) : undefined;
  const claimedLegacy = new Set<string>();
  const claimLegacy = source.legacyCursor
    ? (id: string) => source.legacyCursor!.claim(id)
    : (id: string) => {
        if (claimedLegacy.has(id)) return false;
        claimedLegacy.add(id);
        return true;
      };

  const assignReplay = (fingerprint: string, mode: "content" | "idem", idemKey?: string): ReplayAssignment => {
    if (mode === "idem" && idemKey !== undefined) {
      const bound = idemBound.get(idemKey);
      if (bound !== undefined && bound !== fingerprint) {
        throw new MemoryError(
          "MEMORY_IDEMPOTENCY_CONFLICT",
          `idempotency key ${JSON.stringify(idemKey)} was already used for a different operation (kind, scope, or key)`,
        );
      }
      const occKey = `idem\0${idemKey}`;
      const n = occurrences.get(occKey) ?? 0;
      if (!canDedupe) return { fingerprint, commitIdem: { key: idemKey, fingerprint } };
      return {
        fingerprint,
        opId: replayHash([...sourceParts, "v2", "idem", idemKey, String(n)]),
        rejectFingerprintMismatch: true,
        commitIdem: { key: idemKey, fingerprint },
      };
    }
    const n = occurrences.get(fingerprint) ?? 0;
    occurrences.set(fingerprint, n + 1);
    if (!canDedupe || !legacyOpIdAt || !legacySentinelId) return { fingerprint };
    const assigned: ReplayAssignment = {
      fingerprint,
      opId: replayHash([...sourceParts, "v2", fingerprint, String(n)]),
    };
    // Once this attempt has seen no positional rows, later writes skip that read.
    // A shared cursor numbers every tool call of the agent attempt the way an
    // older build did, and adopts only that exact row.
    // An older build took the next number before the scope check, so a write
    // that threw there still consumed a number. This one takes the number only
    // after that check. An idempotencyKey write takes no number; an older
    // build had no such option and would have numbered that call.
    if (mode === "content" && !skipLegacy) {
      assigned.legacyOpIdAt = legacyOpIdAt;
      assigned.legacyClaim = claimLegacy;
      if (source.legacyCursor) {
        assigned.legacyMatchIndex = source.legacyCursor.nextIndex();
        assigned.legacyExact = true;
      } else {
        assigned.legacyMatchIndex = n;
        assigned.legacySentinelId = legacySentinelId;
      }
    }
    return assigned;
  };

  const journal = source.review?.journal;
  const proposals = source.review?.proposals;

  const readScopes = (scopes: MemoryScopeName[] | undefined) =>
    availableScopes(binding, (scopes ?? [...MEMORY_READ_PRECEDENCE]).map(checkScope));

  const write = async (
    kind: MemoryWriteKind,
    scope: MemoryScopeName,
    key: string,
    extra: Partial<MemoryWriteOp>,
    opts: MemoryWriteOptions | undefined,
    preset?: ReplayAssignment,
  ): Promise<MemoryWriteOutcome> => {
    const s = checkScope(scope);
    const tuple = tupleForScope(binding, s);
    let assigned = preset;
    if (!assigned) {
      const idem = opts?.idempotencyKey !== undefined ? validateIdempotencyKey(opts.idempotencyKey) : undefined;
      const fingerprint = idem
        ? idempotencyFingerprint(idem, kind, tuple, key)
        : (extra.fingerprint ??
          writeFingerprint({
            kind,
            tuple,
            key,
            value: extra.value,
            attrs: opts?.attrs,
            field: extra.field,
            by: extra.by,
            max: extra.max,
            ifVersion: opts?.ifVersion,
            ttlMs: toTtlMs(opts?.ttl),
          }));
      assigned = assignReplay(fingerprint, idem ? "idem" : "content", idem);
    }
    const op: MemoryWriteOp = {
      kind,
      tuple,
      key,
      ...extra,
      attrs: opts?.attrs,
      ifVersion: opts?.ifVersion,
      ttlMs: toTtlMs(opts?.ttl),
      ...(opts?.ttl === null ? { clearTtl: true } : {}),
      subjectTtlMs: policy.subjectTtlMs,
      opId: assigned.opId,
      fingerprint: extra.fingerprint ?? assigned.fingerprint,
      legacyMatchIndex: assigned.legacyMatchIndex,
      legacyExact: assigned.legacyExact,
      legacyClaim: assigned.legacyClaim,
      legacyOpIdAt: assigned.legacyOpIdAt,
      legacySentinelId: assigned.legacySentinelId,
      rejectFingerprintMismatch: assigned.rejectFingerprintMismatch,
      limits: s === "subject" ? policy.subjectLimits : policy.limits,
      writtenBy: binding.user || undefined,
      writtenByRun: source.runId,
      ...(journal || backend.recordsUndo ? { capturePrevious: true } : {}),
    };
    const r = await backend.write(op);
    let undoId: string | undefined = r.undoId;
    if (!undoId && journal && !r.deduped && r.previous !== undefined) {
      try {
        undoId = await journal.record({
          tuple,
          scope: s,
          key,
          version: r.version,
          previous: r.previous,
          createdAt: op.now ?? Date.now(),
          runId: source.runId,
          nodeId: source.nodeId,
        });
      } catch {
        // The write committed; it just can't be undone from the notice.
      }
    }
    if (r.legacyAbsent) {
      skipLegacy = true;
      assigned.legacyMatchIndex = undefined;
      assigned.legacyExact = undefined;
      assigned.legacyClaim = undefined;
      assigned.legacyOpIdAt = undefined;
      assigned.legacySentinelId = undefined;
    }
    if (assigned.commitIdem) {
      occurrences.set(`idem\0${assigned.commitIdem.key}`, (occurrences.get(`idem\0${assigned.commitIdem.key}`) ?? 0) + 1);
      idemBound.set(assigned.commitIdem.key, assigned.commitIdem.fingerprint);
    }
    if (source.onWrite) {
      try {
        source.onWrite({ op: kind, scope: s, key, version: r.version, deduped: r.deduped, ...(undoId ? { undoId } : {}) });
      } catch {
        // A listener must not fail a write that already committed.
      }
    }
    return { version: r.version, value: r.value, deduped: r.deduped };
  };

  const scopeInfo: MemoryScopeInfo = Object.freeze({
    org: binding.org,
    project: binding.project,
    graph: binding.graph,
    ...(binding.user ? { user: binding.user } : {}),
    ...(binding.subject ? { subject: { ...binding.subject } } : {}),
    ...(binding.agent ? { agent: binding.agent } : {}),
  });

  return {
    scope: scopeInfo,
    durable: backend.durable,
    async get(key, opts) {
      for (const s of readScopes(opts?.scopes)) {
        const row = await backend.get(tupleForScope(binding, s), key);
        if (row) return rowToRecord(row, s);
      }
      return null;
    },
    async search(opts = {}) {
      const limit = Math.max(0, Math.min(opts.limit ?? 20, 200));
      const dedupe = opts.dedupe !== false;
      const seen = new Set<string>();
      const out: MemoryRecord[] = [];
      // Narrowest scope first, so with dedupe the narrowest copy of a key wins.
      const scopes = readScopes(opts.scopes).sort(
        (a, b) => MEMORY_READ_PRECEDENCE.indexOf(a) - MEMORY_READ_PRECEDENCE.indexOf(b),
      );
      for (const s of scopes) {
        if (out.length >= limit) break;
        const rows = await backend.list(tupleForScope(binding, s), {
          prefix: opts.prefix,
          attrs: opts.attrs,
          limit: dedupe ? limit : limit - out.length,
        });
        for (const r of rows) {
          if (out.length >= limit) break;
          if (dedupe) {
            if (seen.has(r.key)) continue;
            seen.add(r.key);
          }
          out.push(rowToRecord(r, s));
        }
      }
      return out;
    },
    async similarSubjects(opts = {}) {
      const declared = policy.subjectType ?? binding.subject?.type;
      if (!declared) {
        throw new MemoryError(
          "MEMORY_SUBJECT_UNDECLARED",
          "similarSubjects needs runtime.memory.subject (the subject type to search)",
        );
      }
      const type = opts.type ?? declared;
      if (type !== declared) {
        throw new MemoryError(
          "MEMORY_SUBJECT_TYPE_MISMATCH",
          `similarSubjects type "${type}" but this graph binds "${declared}"`,
        );
      }
      const groups = await backend.similarSubjects({
        org: binding.org,
        project: binding.project,
        subjectType: type,
        excludeSubjectKey: binding.subject?.key ?? "",
        attrs: { ...(opts.match ?? {}), ...(opts.where ?? {}) },
        prefix: opts.prefix,
        limit: opts.limit ?? 5,
        perSubject: opts.perSubject ?? 2,
      });
      return groups.map((g) => ({
        subject: { type, key: g.subjectKey },
        items: g.items.map((r) => rowToRecord(r, "subject")),
      }));
    },
    put(scope, key, value, opts) {
      return write("put", scope, key, { value }, opts);
    },
    patch(scope, key, value, opts) {
      return write("patch", scope, key, { value }, opts);
    },
    increment(scope, key, field = "count", by = 1, opts) {
      return write("increment", scope, key, { field, by }, opts);
    },
    append(scope, key, item, opts) {
      return write("append", scope, key, { value: item, max: opts?.max }, opts);
    },
    delete(scope, key, opts) {
      return write("delete", scope, key, {}, opts);
    },
    async update(scope, key, fn, opts) {
      const s = checkScope(scope);
      const tuple = tupleForScope(binding, s);
      const retries = Math.max(0, opts?.retries ?? 5);
      const idem = opts?.idempotencyKey !== undefined ? validateIdempotencyKey(opts.idempotencyKey) : undefined;
      // The computed value may differ on a replay (it depends on the current
      // value). Without an idempotency key, dedupe on the target alone so the
      // CAS loop still counts once. The id is assigned once for every attempt
      // of this call, including version-conflict retries.
      const fingerprint = idem ? idempotencyFingerprint(idem, "update", tuple, key) : replayHash([tupleKey(tuple), key, "update"]);
      const assigned = assignReplay(fingerprint, idem ? "idem" : "content", idem);
      for (let attempt = 0; ; attempt++) {
        const row = await backend.get(tuple, key);
        const version = row?.version ?? 0;
        const next = await fn(row ? row.value : undefined, version);
        try {
          return await write("put", s, key, { value: next, fingerprint }, { ...opts, ifVersion: version }, assigned);
        } catch (err) {
          if (err instanceof MemoryError && err.code === "MEMORY_VERSION_CONFLICT" && attempt < retries) {
            await new Promise((r) => setTimeout(r, Math.random() * Math.min(200, 4 * 2 ** attempt)));
            continue;
          }
          throw err;
        }
      }
    },
    ...(proposals
      ? {
          async propose(
            scope: MemoryScopeName,
            kind: "put" | "delete",
            key: string,
            value?: unknown,
            opts?: { attrs?: Record<string, unknown> | undefined; nodeId?: string | undefined },
          ) {
            const s = checkScope(scope);
            const tuple = tupleForScope(binding, s);
            assertStorableText("key", key);
            if (kind === "put") {
              assertStorableText(`value for "${key}"`, value);
              if (containsSecret(`${key}\n${JSON.stringify(value ?? null)}\n${JSON.stringify(opts?.attrs ?? {})}`)) {
                throw new MemoryError("MEMORY_SECRET_DETECTED", `refusing to store "${key}": the value looks like it contains a credential`, { key });
              }
            }
            // A retried tool call proposes once.
            const dedupeKey = canDedupe
              ? replayHash([...sourceParts, "propose", tupleKey(tuple), key, kind, JSON.stringify(value ?? null), JSON.stringify(opts?.attrs ?? null)])
              : undefined;
            const id = await proposals.propose({
              tuple,
              scope: s,
              key,
              kind,
              ...(kind === "put" ? { value, attrs: opts?.attrs } : {}),
              createdAt: Date.now(),
              agent: source.agent ?? binding.agent,
              nodeId: opts?.nodeId ?? source.nodeId,
              runId: source.runId,
              dedupeKey,
            });
            return { id };
          },
        }
      : {}),
  };
}
