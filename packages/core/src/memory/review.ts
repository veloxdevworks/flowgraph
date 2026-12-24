/**
 * Undo and review for long-term memory writes.
 *
 *  - The undo journal keeps the state an item had before a write, so a host
 *    can offer "Memory updated · Undo" and put the item back.
 *  - The proposal store holds agent writes to org scope until someone in the
 *    org approves or rejects them.
 *
 * Both are optional host hooks (`MemoryHostOptions.review`). Without them
 * writes behave exactly as before.
 */
import { MemoryError, MEMORY_DEFAULT_LIMITS, type MemoryBackend, type MemoryLimits, type MemoryTuple, type StoredMemoryScope } from "./types.js";
import { scopeOfTuple, tupleKey } from "./scope.js";

/** How long undo entries and resolved proposals are kept (7 days). */
export const MEMORY_REVIEW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The stored state of an item before a write; null when the key did not exist. */
export interface MemoryPrevious {
  value: unknown;
  attrs: Record<string, unknown>;
  expiresAt: number | null;
  version: number;
}

export interface MemoryUndoEntry {
  id: string;
  tuple: MemoryTuple;
  scope: StoredMemoryScope;
  key: string;
  /** Version the write produced (0 after a delete). Undo only applies while the item is still at it. */
  version: number;
  previous: MemoryPrevious | null;
  createdAt: number;
  runId?: string | undefined;
  nodeId?: string | undefined;
}

/** Host-provided store of undo entries. */
export interface MemoryUndoJournal {
  record(entry: Omit<MemoryUndoEntry, "id">): Promise<string>;
  get(id: string): Promise<MemoryUndoEntry | undefined>;
  delete(id: string): Promise<void>;
  /** Drop entries created before `before`; returns how many. */
  sweep(before: number): Promise<number>;
}

export type MemoryProposalStatus = "pending" | "approved" | "rejected";

export interface MemoryProposal {
  id: string;
  tuple: MemoryTuple;
  scope: StoredMemoryScope;
  key: string;
  kind: "put" | "delete";
  value?: unknown;
  attrs?: Record<string, unknown> | undefined;
  status: MemoryProposalStatus;
  createdAt: number;
  /** Who proposed it: agent name, node id and run. */
  agent?: string | undefined;
  nodeId?: string | undefined;
  runId?: string | undefined;
  resolvedAt?: number | undefined;
  resolvedBy?: string | undefined;
}

export type NewMemoryProposal = Omit<MemoryProposal, "id" | "status" | "resolvedAt" | "resolvedBy"> & {
  /** Same key → the earlier proposal's id is returned and nothing new is stored (retried tool calls). */
  dedupeKey?: string | undefined;
};

/** Host-provided store of pending org writes. */
export interface MemoryProposalStore {
  propose(p: NewMemoryProposal): Promise<string>;
  get(id: string): Promise<MemoryProposal | undefined>;
  list(q: { org: string; status?: MemoryProposalStatus | undefined; limit?: number | undefined }): Promise<MemoryProposal[]>;
  /** Mark a pending proposal resolved; undefined when it is missing or no longer pending. */
  resolve(id: string, status: Exclude<MemoryProposalStatus, "pending">, by: string, now: number): Promise<MemoryProposal | undefined>;
  /**
   * Put an approval back to pending when applying it failed, so it can be
   * retried. Only an approval by `by` at `resolvedAt` is reopened; returns
   * false when it no longer matches. Optional: without it a failed approval
   * stays approved and the error says so.
   */
  reopen?(id: string, by: string, resolvedAt: number): Promise<boolean>;
  /** Drop resolved proposals resolved before `before`; returns how many. */
  sweep(before: number): Promise<number>;
}

export interface MemoryReviewHooks {
  journal?: MemoryUndoJournal | undefined;
  proposals?: MemoryProposalStore | undefined;
}

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
let seq = 0;
const newId = (prefix: string) => `${prefix}_${Date.now().toString(36)}${(seq++ % 1296).toString(36).padStart(2, "0")}${Math.random().toString(36).slice(2, 8)}`;

/** Process-local journal and proposal store (tests, ephemeral hosts). */
export function createInMemoryReviewStore(): { journal: MemoryUndoJournal; proposals: MemoryProposalStore } {
  const undo = new Map<string, MemoryUndoEntry>();
  const props = new Map<string, MemoryProposal>();
  const byDedupe = new Map<string, string>();
  return {
    journal: {
      async record(e) {
        const id = newId("mu");
        undo.set(id, clone({ ...e, id }));
        return id;
      },
      async get(id) {
        return clone(undo.get(id));
      },
      async delete(id) {
        undo.delete(id);
      },
      async sweep(before) {
        let n = 0;
        for (const [id, e] of [...undo]) if (e.createdAt < before) { undo.delete(id); n += 1; }
        return n;
      },
    },
    proposals: {
      async propose({ dedupeKey, ...p }) {
        const seen = dedupeKey !== undefined ? byDedupe.get(dedupeKey) : undefined;
        if (seen !== undefined && props.has(seen)) return seen;
        const id = newId("mp");
        props.set(id, clone({ ...p, id, status: "pending" as const }));
        if (dedupeKey !== undefined) byDedupe.set(dedupeKey, id);
        return id;
      },
      async get(id) {
        return clone(props.get(id));
      },
      async list(q) {
        return [...props.values()]
          .filter((p) => p.tuple.org === q.org && (q.status === undefined || p.status === q.status))
          .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1))
          .slice(0, q.limit ?? 100)
          .map(clone);
      },
      async resolve(id, status, by, now) {
        const p = props.get(id);
        if (!p || p.status !== "pending") return undefined;
        Object.assign(p, { status, resolvedBy: by, resolvedAt: now });
        return clone(p);
      },
      async reopen(id, by, resolvedAt) {
        const p = props.get(id);
        if (!p || p.status !== "approved" || p.resolvedBy !== by || p.resolvedAt !== resolvedAt) return false;
        p.status = "pending";
        delete p.resolvedBy;
        delete p.resolvedAt;
        return true;
      },
      async sweep(before) {
        let n = 0;
        for (const [id, p] of [...props]) if (p.status !== "pending" && (p.resolvedAt ?? 0) < before) { props.delete(id); n += 1; }
        return n;
      },
    },
  };
}

export interface UndoMemoryResult {
  scope: StoredMemoryScope;
  key: string;
  /** "restored": the earlier value is back. "deleted": the write created the key, so it was removed. */
  outcome: "restored" | "deleted";
  version: number;
}

/**
 * Put an item back the way it was before the journaled write. Refuses with
 * `MEMORY_UNDO_CONFLICT` when the item has changed since, so an undo never
 * clobbers a later write. The entry is used up either way it succeeds.
 */
export async function undoMemoryWrite(
  backend: MemoryBackend,
  journal: MemoryUndoJournal,
  id: string,
  opts: { limits?: MemoryLimits | undefined; by?: string | undefined; now?: number | undefined } = {},
): Promise<UndoMemoryResult> {
  const entry = await journal.get(id);
  if (!entry) throw new MemoryError("MEMORY_UNDO_NOT_FOUND", `no undo entry ${JSON.stringify(id)} (it may have expired or been used)`);
  const now = opts.now ?? Date.now();
  const limits = opts.limits ?? MEMORY_DEFAULT_LIMITS;
  const ifVersion = entry.version;
  const prev = entry.previous;
  try {
    if (!prev || (prev.expiresAt !== null && prev.expiresAt <= now)) {
      const r = await backend.write({ kind: "delete", tuple: entry.tuple, key: entry.key, ifVersion, limits, now, writtenBy: opts.by ?? "undo" });
      await journal.delete(id);
      return { scope: entry.scope, key: entry.key, outcome: "deleted", version: r.version };
    }
    const r = await backend.write({
      kind: "put",
      tuple: entry.tuple,
      key: entry.key,
      value: prev.value,
      attrs: prev.attrs,
      ifVersion,
      ...(entry.scope === "subject" ? {} : prev.expiresAt !== null ? { ttlMs: prev.expiresAt - now } : { clearTtl: true }),
      limits,
      // The value was stored before; restoring it is not a new disclosure.
      allowSecrets: true,
      writtenBy: opts.by ?? "undo",
      now,
    });
    await journal.delete(id);
    return { scope: entry.scope, key: entry.key, outcome: "restored", version: r.version };
  } catch (err) {
    if (err instanceof MemoryError && err.code === "MEMORY_VERSION_CONFLICT") {
      throw new MemoryError(
        "MEMORY_UNDO_CONFLICT",
        `"${entry.key}" changed after this write, so it can't be undone`,
        { key: entry.key, scope: entry.scope },
      );
    }
    throw err;
  }
}

/**
 * Approve a pending proposal and apply it to its scope.
 *
 * The proposal is claimed (marked approved) before anything is written, so a
 * rejection that races the approval either wins before the claim, and nothing
 * is written, or fails because the proposal is no longer pending. If the write
 * then fails, the claim is undone (`reopen`) so approving again is safe.
 */
export async function approveMemoryProposal(
  backend: MemoryBackend,
  store: MemoryProposalStore,
  id: string,
  by: string,
  opts: { limits?: MemoryLimits | undefined; now?: number | undefined } = {},
): Promise<MemoryProposal> {
  const p = await store.get(id);
  if (!p || p.status !== "pending") throw new MemoryError("MEMORY_PROPOSAL_NOT_FOUND", `no pending proposal ${JSON.stringify(id)}`);
  const now = opts.now ?? Date.now();
  const claimed = await store.resolve(id, "approved", by, now);
  if (!claimed) throw new MemoryError("MEMORY_PROPOSAL_NOT_FOUND", `proposal ${JSON.stringify(id)} was resolved by someone else`);
  try {
    await backend.write({
      kind: claimed.kind,
      tuple: claimed.tuple,
      key: claimed.key,
      ...(claimed.kind === "put" ? { value: claimed.value, attrs: claimed.attrs } : {}),
      limits: opts.limits ?? MEMORY_DEFAULT_LIMITS,
      writtenBy: by,
      writtenByRun: claimed.runId,
      now,
    });
  } catch (err) {
    const reopened = store.reopen ? await store.reopen(id, by, now).catch(() => false) : false;
    if (!reopened && err instanceof Error) {
      err.message = `${err.message} (proposal ${JSON.stringify(id)} is marked approved but was not applied)`;
    }
    throw err;
  }
  return claimed;
}

/** Mark a pending proposal rejected; nothing is written. */
export async function rejectMemoryProposal(store: MemoryProposalStore, id: string, by: string, now = Date.now()): Promise<MemoryProposal> {
  const done = await store.resolve(id, "rejected", by, now);
  if (!done) throw new MemoryError("MEMORY_PROPOSAL_NOT_FOUND", `no pending proposal ${JSON.stringify(id)}`);
  return done;
}

/** Sweep both stores past the retention window. */
export async function sweepMemoryReview(hooks: MemoryReviewHooks, now = Date.now(), retentionMs = MEMORY_REVIEW_RETENTION_MS): Promise<number> {
  const before = now - retentionMs;
  return (await hooks.journal?.sweep(before) ?? 0) + (await hooks.proposals?.sweep(before) ?? 0);
}

/** Tuple identity check used by stores. */
export function proposalTupleKey(t: MemoryTuple): string {
  scopeOfTuple(t);
  return tupleKey(t);
}
