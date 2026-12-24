/**
 * `/v1/memory/*`: the server's durable memory for remote hosts (Desktop,
 * another server) through `createHttpMemoryClient`, plus undo and the org
 * review queue.
 *
 * Every tuple must be in the caller's org, and user rows only the caller's
 * own. The server applies its own clock, caps limits at the defaults, and
 * namespaces op ids by org.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  approveMemoryProposal,
  containsSecret,
  MemoryError,
  MEMORY_DEFAULT_LIMITS,
  MEMORY_HARD_CAPS,
  rejectMemoryProposal,
  scopeOfTuple,
  undoMemoryWrite,
  type MemoryIdentity,
  type MemoryLimits,
  type MemoryProposal,
  type MemoryReviewHooks,
  type MemoryTuple,
  type MemoryWriteKind,
  type MemoryWriteOp,
} from "@flowgraph/core";
import type { Principal } from "../identity.js";
import type { RunService } from "../run-service.js";
import { ServerRequestError } from "../errors.js";
import { matchPath, readJsonBody, sendJson } from "./util.js";
import { sendError } from "./rest.js";

const WRITE_KINDS = new Set<MemoryWriteKind>(["put", "patch", "increment", "append", "delete"]);
const PROPOSAL_LIST_MAX = 200;

const forbidden = (msg: string) => new ServerRequestError(403, "MEMORY_SCOPE_FORBIDDEN", msg);
const bad = (msg: string) => new ServerRequestError(400, "MEMORY_REQUEST_INVALID", msg);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function tupleOf(v: unknown): MemoryTuple {
  if (!isObj(v)) throw bad("tuple is required");
  const t: MemoryTuple = {
    org: str(v["org"]) ?? "",
    project: str(v["project"]) ?? "",
    graph: str(v["graph"]) ?? "",
    usr: str(v["usr"]) ?? "",
    subjectType: str(v["subjectType"]) ?? "",
    subjectKey: str(v["subjectKey"]) ?? "",
  };
  scopeOfTuple(t);
  return t;
}

/** The caller may use this tuple: same org, and user rows only their own. */
function checkTuple(t: Pick<MemoryTuple, "org" | "usr">, id: MemoryIdentity): void {
  if (t.org !== id.org) throw forbidden(`memory in org "${t.org}" is not available to this caller`);
  if (t.usr !== "" && t.usr !== id.user) throw forbidden("user memory belongs to another user");
}

/** Client limits, never above this server's defaults (or the hard caps for scope sizes). */
function clampLimits(v: unknown): MemoryLimits {
  const l = isObj(v) ? v : {};
  const pick = (k: keyof MemoryLimits, cap: number) => Math.max(1, Math.min(num(l[k]) ?? (MEMORY_DEFAULT_LIMITS[k] as number), cap));
  return {
    keyChars: pick("keyChars", MEMORY_DEFAULT_LIMITS.keyChars),
    itemBytes: pick("itemBytes", MEMORY_HARD_CAPS.itemBytes),
    itemsPerScope: pick("itemsPerScope", MEMORY_HARD_CAPS.itemsPerScope),
    bytesPerScope: pick("bytesPerScope", MEMORY_HARD_CAPS.bytesPerScope),
    onFull: l["onFull"] === "reject" ? "reject" : "evict-oldest",
    subjectsPerType: pick("subjectsPerType", MEMORY_HARD_CAPS.subjectsPerType),
    attrKeys: pick("attrKeys", MEMORY_DEFAULT_LIMITS.attrKeys),
    attrChars: pick("attrChars", MEMORY_DEFAULT_LIMITS.attrChars),
  };
}

function writeOpOf(v: unknown, id: MemoryIdentity): MemoryWriteOp {
  if (!isObj(v)) throw bad("op is required");
  const kind = v["kind"] as MemoryWriteKind;
  if (!WRITE_KINDS.has(kind)) throw bad(`op.kind must be one of: ${[...WRITE_KINDS].join(", ")}`);
  const tuple = tupleOf(v["tuple"]);
  checkTuple(tuple, id);
  const key = str(v["key"]);
  if (key === undefined) throw bad("op.key is required");
  const opId = str(v["opId"]);
  return {
    kind,
    tuple,
    key,
    ...("value" in v ? { value: v["value"] } : {}),
    ...(isObj(v["attrs"]) ? { attrs: v["attrs"] } : {}),
    ...(str(v["field"]) !== undefined ? { field: str(v["field"]) } : {}),
    ...(num(v["by"]) !== undefined ? { by: num(v["by"]) } : {}),
    ...(num(v["max"]) !== undefined ? { max: num(v["max"]) } : {}),
    ...(num(v["ifVersion"]) !== undefined ? { ifVersion: num(v["ifVersion"]) } : {}),
    ...(num(v["ttlMs"]) !== undefined ? { ttlMs: num(v["ttlMs"]) } : {}),
    ...(v["clearTtl"] === true ? { clearTtl: true } : {}),
    ...(num(v["subjectTtlMs"]) !== undefined ? { subjectTtlMs: num(v["subjectTtlMs"]) } : {}),
    // Op ids are per org, so one org's replay record never answers another's write.
    ...(opId !== undefined ? { opId: `${id.org}\u0001${opId}` } : {}),
    ...(str(v["fingerprint"]) !== undefined ? { fingerprint: str(v["fingerprint"]) } : {}),
    ...(v["rejectFingerprintMismatch"] === true ? { rejectFingerprintMismatch: true } : {}),
    ...(str(v["writtenByRun"]) !== undefined ? { writtenByRun: str(v["writtenByRun"]) } : {}),
    // Who wrote it is the caller, not what the client says.
    ...(id.user ? { writtenBy: id.user } : str(v["writtenBy"]) !== undefined ? { writtenBy: str(v["writtenBy"]) } : {}),
    capturePrevious: v["capturePrevious"] === true,
    limits: clampLimits(v["limits"]),
    now: Date.now(),
  };
}

function memoryStatus(code: string): number {
  if (code.endsWith("_NOT_FOUND")) return 404;
  if (code === "MEMORY_SCOPE_FORBIDDEN") return 403;
  if (code === "MEMORY_VERSION_CONFLICT" || code === "MEMORY_UNDO_CONFLICT" || code === "MEMORY_SCOPE_FULL" || code === "MEMORY_IDEMPOTENCY_CONFLICT") return 409;
  if (code === "MEMORY_BACKEND_UNAVAILABLE") return 503;
  return 400;
}

function sendMemoryError(res: ServerResponse, err: unknown): void {
  if (err instanceof MemoryError) {
    const message = err.message.startsWith(`${err.code}: `) ? err.message.slice(err.code.length + 2) : err.message;
    sendJson(res, memoryStatus(err.code), { error: message, code: err.code, ...(err.details ? { details: err.details } : {}) });
    return;
  }
  sendError(res, err);
}

function needReview<K extends keyof MemoryReviewHooks>(review: MemoryReviewHooks | undefined, k: K): NonNullable<MemoryReviewHooks[K]> {
  const v = review?.[k];
  if (!v) throw new ServerRequestError(404, "MEMORY_REVIEW_UNAVAILABLE", "This server's memory store keeps no undo journal or review queue");
  return v as NonNullable<MemoryReviewHooks[K]>;
}

export async function handleMemoryRest(
  req: IncomingMessage,
  res: ServerResponse,
  service: RunService,
  url: URL,
  principal?: Principal,
): Promise<boolean> {
  const { pathname } = url;
  if (!pathname.startsWith("/v1/memory/")) return false;
  const method = req.method ?? "GET";
  const maxBodyBytes = service.config.maxBodyBytes ?? 2_000_000;
  const body = async (): Promise<Record<string, unknown>> => {
    const b = await readJsonBody(req, maxBodyBytes);
    return isObj(b) ? b : {};
  };

  try {
    const route = `${method} ${pathname}`;
    if (route === "GET /v1/memory/capabilities") {
      const { backend } = await service.memoryHost(principal);
      sendJson(res, 200, { nodeNotes: (await backend.supportsNodeNotes?.()) ?? false });
      return true;
    }
    if (route === "POST /v1/memory/get") {
      const { backend, identity } = await service.memoryHost(principal);
      const b = await body();
      const t = tupleOf(b["tuple"]);
      checkTuple(t, identity);
      const key = str(b["key"]);
      if (key === undefined) throw bad("key is required");
      sendJson(res, 200, { row: await backend.get(t, key) });
      return true;
    }
    if (route === "POST /v1/memory/list") {
      const { backend, identity } = await service.memoryHost(principal);
      const b = await body();
      const t = tupleOf(b["tuple"]);
      checkTuple(t, identity);
      const rows = await backend.list(t, {
        prefix: str(b["prefix"]),
        attrs: isObj(b["attrs"]) ? b["attrs"] : undefined,
        limit: num(b["limit"]),
      });
      sendJson(res, 200, { rows });
      return true;
    }
    if (route === "POST /v1/memory/write") {
      const { backend, review, identity } = await service.memoryHost(principal);
      const op = writeOpOf((await body())["op"], identity);
      const scope = scopeOfTuple(op.tuple);
      const journal = op.capturePrevious ? review?.journal : undefined;
      const { previous, ...r } = await backend.write(op);
      let undoId: string | undefined;
      if (journal && !r.deduped && previous !== undefined) {
        undoId = await journal.record({
          tuple: op.tuple, scope, key: op.key, version: r.version, previous, createdAt: op.now!,
          ...(op.writtenByRun ? { runId: op.writtenByRun } : {}),
        });
      }
      sendJson(res, 200, { ...r, ...(undoId ? { undoId } : {}) });
      return true;
    }
    if (route === "POST /v1/memory/similar") {
      const { backend, identity } = await service.memoryHost(principal);
      const b = await body();
      const org = str(b["org"]) ?? "";
      checkTuple({ org, usr: "" }, identity);
      const groups = await backend.similarSubjects({
        org,
        project: str(b["project"]) ?? "",
        subjectType: str(b["subjectType"]) ?? "",
        excludeSubjectKey: str(b["excludeSubjectKey"]),
        attrs: isObj(b["attrs"]) ? b["attrs"] : undefined,
        prefix: str(b["prefix"]),
        limit: num(b["limit"]) ?? 10,
        perSubject: num(b["perSubject"]) ?? 3,
      });
      sendJson(res, 200, { groups });
      return true;
    }
    if (route === "POST /v1/memory/threads") {
      const { backend, identity } = await service.memoryHost(principal);
      const b = await body();
      const threadId = str(b["threadId"]);
      if (!threadId) throw bad("threadId is required");
      const t = tupleOf(b);
      checkTuple(t, identity);
      await backend.bindThread({ threadId, ...t, principalId: identity.principalId ?? null, createdAt: Date.now() });
      sendJson(res, 200, { ok: true });
      return true;
    }
    {
      const m = matchPath<"threadId">(pathname, "/v1/memory/threads/:threadId");
      if (m && method === "GET") {
        const { backend, identity } = await service.memoryHost(principal);
        const binding = await backend.getThread(m.threadId);
        const mine = binding && binding.org === identity.org && (binding.usr === "" || binding.usr === identity.user);
        sendJson(res, 200, { binding: mine ? binding : null });
        return true;
      }
    }
    {
      const m = matchPath<"id">(pathname, "/v1/memory/undo/:id");
      if (m && method === "POST") {
        const { backend, review, identity } = await service.memoryHost(principal);
        const journal = needReview(review, "journal");
        const entry = await journal.get(m.id);
        if (!entry) throw new MemoryError("MEMORY_UNDO_NOT_FOUND", `no undo entry ${JSON.stringify(m.id)}`);
        checkTuple(entry.tuple, identity);
        sendJson(res, 200, await undoMemoryWrite(backend, journal, m.id, { by: identity.user ?? "undo" }));
        return true;
      }
    }
    if (pathname === "/v1/memory/proposals") {
      const { review, identity } = await service.memoryHost(principal);
      const store = needReview(review, "proposals");
      if (method === "GET") {
        const status = url.searchParams.get("status");
        if (status !== null && status !== "pending" && status !== "approved" && status !== "rejected") throw bad("status must be pending, approved or rejected");
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, PROPOSAL_LIST_MAX);
        const proposals = await store.list({ org: identity.org, ...(status ? { status } : {}), limit });
        sendJson(res, 200, { proposals: proposals });
        return true;
      }
      if (method === "POST") {
        const b = await body();
        const t = tupleOf(b["tuple"]);
        checkTuple(t, identity);
        const kind = b["kind"] === "delete" ? "delete" : b["kind"] === "put" ? "put" : undefined;
        const key = str(b["key"]);
        if (!kind || !key) throw bad("kind (put or delete) and key are required");
        const attrs = isObj(b["attrs"]) ? b["attrs"] : undefined;
        if (kind === "put" && containsSecret(`${key}\n${JSON.stringify(b["value"] ?? null)}\n${JSON.stringify(attrs ?? {})}`)) {
          throw new MemoryError("MEMORY_SECRET_DETECTED", `refusing to store "${key}": the value looks like it contains a credential`, { key });
        }
        const id = await store.propose({
          tuple: t,
          scope: scopeOfTuple(t),
          key,
          kind,
          ...(kind === "put" ? { value: b["value"], ...(attrs ? { attrs } : {}) } : {}),
          createdAt: Date.now(),
          agent: str(b["agent"]),
          nodeId: str(b["nodeId"]),
          runId: str(b["runId"]),
          // Dedupe keys are per org too.
          ...(str(b["dedupeKey"]) ? { dedupeKey: `${identity.org}\u0001${str(b["dedupeKey"])}` } : {}),
        });
        sendJson(res, 200, { id });
        return true;
      }
    }
    {
      const m = matchPath<"id" | "action">(pathname, "/v1/memory/proposals/:id/:action");
      if (m && method === "POST") {
        const { backend, review, identity } = await service.memoryHost(principal);
        const store = needReview(review, "proposals");
        const p = await store.get(m.id);
        if (!p || p.tuple.org !== identity.org) throw new MemoryError("MEMORY_PROPOSAL_NOT_FOUND", `no proposal ${JSON.stringify(m.id)}`);
        const by = identity.user ?? identity.principalId ?? "server";
        let out: MemoryProposal;
        if (m.action === "approve") out = await approveMemoryProposal(backend, store, m.id, by);
        else if (m.action === "reject") out = await rejectMemoryProposal(store, m.id, by);
        else if (m.action === "resolve") {
          const status = (await body())["status"];
          if (status !== "approved" && status !== "rejected") throw bad("status must be approved or rejected");
          const done = await store.resolve(m.id, status, by, Date.now());
          if (!done) throw new MemoryError("MEMORY_PROPOSAL_NOT_FOUND", `no pending proposal ${JSON.stringify(m.id)}`);
          out = done;
        } else return false;
        sendJson(res, 200, { proposal: out });
        return true;
      }
    }
    {
      const m = matchPath<"id">(pathname, "/v1/memory/proposals/:id");
      if (m && method === "GET") {
        const { review, identity } = await service.memoryHost(principal);
        const p = await needReview(review, "proposals").get(m.id);
        sendJson(res, 200, { proposal: p && p.tuple.org === identity.org ? p : null });
        return true;
      }
    }
  } catch (err) {
    sendMemoryError(res, err);
    return true;
  }
  return false;
}
