/**
 * Long-term memory on a flowgraph server, over HTTP.
 *
 * `createHttpMemoryClient` gives a {@link MemoryBackend} whose calls go to the
 * server's `/v1/memory/*` routes, plus the review operations (undo, org
 * proposals). The server decides who may touch what: every tuple must be in
 * the caller's org, and the server applies its own limits and clock.
 *
 * Writes from an older build's positional op ids are not adopted remotely
 * (those ids only exist in local files).
 */
import {
  MemoryError,
  type MemoryBackend,
  type MemoryErrorCode,
  type MemoryListOptions,
  type MemoryRow,
  type MemorySimilarGroup,
  type MemorySimilarQuery,
  type MemoryThreadBinding,
  type MemoryTuple,
  type MemoryWriteOp,
  type MemoryWriteResult,
} from "./types.js";
import type { MemoryProposal, MemoryProposalStatus, MemoryProposalStore, UndoMemoryResult } from "./review.js";

export interface HttpMemoryClientOptions {
  /** Server origin, e.g. `https://flowgraph.example.com`. */
  baseUrl: string;
  /** Bearer token, or a function that returns a fresh one per request. */
  token?: string | (() => string | Promise<string>) | undefined;
  fetch?: typeof fetch | undefined;
  /** Per-request timeout. Default 30s. */
  timeoutMs?: number | undefined;
}

export interface HttpMemoryClient {
  /** Pass as `memory.backend` (with `review` as `memory.review`). */
  backend: MemoryBackend;
  /** Proposals are stored on the server; undo entries are recorded there on each write. */
  review: { proposals: MemoryProposalStore };
  undo(id: string): Promise<UndoMemoryResult>;
  listProposals(status?: MemoryProposalStatus): Promise<MemoryProposal[]>;
  /** Apply a pending proposal on the server and mark it approved. */
  approve(id: string): Promise<MemoryProposal>;
  reject(id: string): Promise<MemoryProposal>;
}

/** What `MemoryWriteOp` sends over the wire: plain data only. */
export function wireWriteOp(op: MemoryWriteOp): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(op)) {
    if (v === undefined || typeof v === "function") continue;
    // Positional adoption reads local rows; the server never has them.
    if (k === "legacyMatchIndex" || k === "legacyExact" || k === "legacySentinelId") continue;
    out[k] = v;
  }
  return out;
}

export function createHttpMemoryClient(opts: HttpMemoryClientOptions): HttpMemoryClient {
  const base = opts.baseUrl.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  const call = async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const token = typeof opts.token === "function" ? await opts.token() : opts.token;
    if (token) headers["authorization"] = `Bearer ${token}`;
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new MemoryError("MEMORY_BACKEND_UNAVAILABLE", `memory server unreachable: ${(err as Error).message}`);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const e = (json ?? {}) as { code?: string; error?: string; details?: Record<string, unknown> };
      let message = e.error ?? `memory server answered ${res.status}`;
      if (e.code && message.startsWith(`${e.code}: `)) message = message.slice(e.code.length + 2);
      if (e.code?.startsWith("MEMORY_")) throw new MemoryError(e.code as MemoryErrorCode, message, e.details);
      if (res.status === 401 || res.status === 403) throw new MemoryError("MEMORY_SCOPE_FORBIDDEN", message);
      throw new MemoryError("MEMORY_BACKEND_UNAVAILABLE", message, { status: res.status });
    }
    return json as T;
  };

  /** Asked once per client; a failed request is asked again. */
  let nodeNotes: Promise<boolean> | undefined;
  const backend: MemoryBackend = {
    kind: "http",
    durable: true,
    recordsUndo: true,
    async supportsNodeNotes() {
      nodeNotes ??= call<{ nodeNotes?: unknown }>("GET", "/v1/memory/capabilities").then(
        (c) => c.nodeNotes === true,
        (err: unknown) => {
          nodeNotes = undefined;
          // A server from before this route has no node notes; any other failure is not an answer.
          if (err instanceof MemoryError && err.details?.["status"] === 404) return false;
          throw err;
        },
      );
      return nodeNotes;
    },
    async get(tuple: MemoryTuple, key: string) {
      return (await call<{ row: MemoryRow | null }>("POST", "/v1/memory/get", { tuple, key })).row;
    },
    async list(tuple: MemoryTuple, o: MemoryListOptions = {}) {
      const { now: _now, ...rest } = o;
      return (await call<{ rows: MemoryRow[] }>("POST", "/v1/memory/list", { tuple, ...rest })).rows;
    },
    async write(op: MemoryWriteOp) {
      return call<MemoryWriteResult>("POST", "/v1/memory/write", { op: wireWriteOp(op) });
    },
    async similarSubjects(q: MemorySimilarQuery) {
      return (await call<{ groups: MemorySimilarGroup[] }>("POST", "/v1/memory/similar", q)).groups;
    },
    async bindThread(binding: MemoryThreadBinding) {
      await call("POST", "/v1/memory/threads", binding);
    },
    async getThread(threadId: string) {
      return (await call<{ binding: MemoryThreadBinding | null }>("GET", `/v1/memory/threads/${encodeURIComponent(threadId)}`)).binding;
    },
    // The server sweeps its own store.
    async sweep() {
      return 0;
    },
  };

  const proposals: MemoryProposalStore = {
    async propose(p) {
      return (await call<{ id: string }>("POST", "/v1/memory/proposals", p)).id;
    },
    async get(id) {
      return (await call<{ proposal: MemoryProposal | null }>("GET", `/v1/memory/proposals/${encodeURIComponent(id)}`)).proposal ?? undefined;
    },
    async list(q) {
      const qs = new URLSearchParams();
      if (q.status) qs.set("status", q.status);
      if (q.limit !== undefined) qs.set("limit", String(q.limit));
      return (await call<{ proposals: MemoryProposal[] }>("GET", `/v1/memory/proposals?${qs}`)).proposals;
    },
    async resolve(id, status) {
      try {
        return (await call<{ proposal: MemoryProposal }>("POST", `/v1/memory/proposals/${encodeURIComponent(id)}/resolve`, { status })).proposal;
      } catch (err) {
        if (err instanceof MemoryError && err.code === "MEMORY_PROPOSAL_NOT_FOUND") return undefined;
        throw err;
      }
    },
    async sweep() {
      return 0;
    },
  };

  return {
    backend,
    review: { proposals },
    undo: (id) => call<UndoMemoryResult>("POST", `/v1/memory/undo/${encodeURIComponent(id)}`, {}),
    listProposals: (status) => proposals.list({ org: "", status }),
    approve: async (id) => (await call<{ proposal: MemoryProposal }>("POST", `/v1/memory/proposals/${encodeURIComponent(id)}/approve`, {})).proposal,
    reject: async (id) => (await call<{ proposal: MemoryProposal }>("POST", `/v1/memory/proposals/${encodeURIComponent(id)}/reject`, {})).proposal,
  };
}
