/**
 * Scope tuple construction and validation.
 */
import { createHash } from "node:crypto";
import { MemoryError, type MemoryScopeName, type MemoryTuple, MEMORY_SCOPES, AGENT_SCOPE_PROJECT, AGENT_SCOPE_NAME_RE } from "./types.js";

export interface MemoryBinding {
  org: string;
  project: string;
  /** Root graph name (subgraphs inherit it). */
  graph: string;
  /** Empty string when no user is known. */
  user: string;
  subject?: { type: string; key: string } | undefined;
  /** AGENT.md name of the agent this handle acts for (agent scope); absent outside agent nodes. */
  agent?: string | undefined;
}

export const EMPTY_TUPLE: MemoryTuple = { org: "", project: "", graph: "", usr: "", subjectType: "", subjectKey: "" };

export function isMemoryScopeName(s: unknown): s is MemoryScopeName {
  return typeof s === "string" && (MEMORY_SCOPES as readonly string[]).includes(s);
}

/**
 * Build the tuple for a scope from a pre-bound binding. Throws
 * MEMORY_SCOPE_UNAVAILABLE when the binding lacks the level (no user / no subject).
 */
export function tupleForScope(binding: MemoryBinding, scope: MemoryScopeName): MemoryTuple {
  const base = { ...EMPTY_TUPLE, org: binding.org };
  if (binding.project === AGENT_SCOPE_PROJECT) {
    throw new MemoryError("MEMORY_SCOPE_INVALID", `project "${AGENT_SCOPE_PROJECT}" is reserved for agent memory`);
  }
  switch (scope) {
    case "org":
      return base;
    case "project":
      return { ...base, project: binding.project };
    case "graph":
      return { ...base, project: binding.project, graph: binding.graph };
    case "user":
      if (!binding.user) {
        throw new MemoryError(
          "MEMORY_SCOPE_UNAVAILABLE",
          "user scope is unavailable: this run has no user identity (set FLOWGRAPH_USER or git config user.email)",
        );
      }
      return { ...base, project: binding.project, graph: binding.graph, usr: binding.user };
    case "agent":
      if (!binding.agent) {
        throw new MemoryError(
          "MEMORY_SCOPE_UNAVAILABLE",
          "agent scope is unavailable: only an agent node that uses an agent definition (with.agent) has an agent scope",
        );
      }
      if (!AGENT_SCOPE_NAME_RE.test(binding.agent)) {
        throw new MemoryError(
          "MEMORY_SCOPE_UNAVAILABLE",
          `agent scope is unavailable: agent name ${JSON.stringify(binding.agent)} must match ${AGENT_SCOPE_NAME_RE}`,
        );
      }
      return { ...base, project: AGENT_SCOPE_PROJECT, graph: binding.agent };
    case "run":
      throw new MemoryError(
        "MEMORY_SCOPE_UNAVAILABLE",
        "run scope is kept in the thread's state, not in the memory backend",
      );
    case "subject":
      if (!binding.subject) {
        throw new MemoryError(
          "MEMORY_SCOPE_UNAVAILABLE",
          "subject scope is unavailable: runtime.memory.subject is not declared or did not resolve for this run",
        );
      }
      return { ...base, project: binding.project, subjectType: binding.subject.type, subjectKey: binding.subject.key };
    default:
      throw new MemoryError("MEMORY_SCOPE_INVALID", `unknown scope "${String(scope)}"`);
  }
}

/** Backend scopes that are actually available for this binding, in the given order (`run` is never a backend scope). */
export function availableScopes(binding: MemoryBinding, order: readonly MemoryScopeName[]): MemoryScopeName[] {
  return order.filter((s) =>
    s === "run" ? false : s === "user" ? !!binding.user : s === "subject" ? !!binding.subject : s === "agent" ? !!binding.agent : true,
  );
}

/** Validate that a tuple has one of the five legal shapes; return its scope name. */
export function scopeOfTuple(t: MemoryTuple): MemoryScopeName {
  if (!t.org) throw new MemoryError("MEMORY_SCOPE_INVALID", "org must be non-empty");
  if ((t.subjectType === "") !== (t.subjectKey === "")) {
    throw new MemoryError("MEMORY_SCOPE_INVALID", "subject type and key must both be set or both be empty");
  }
  if (t.subjectType !== "") {
    if (t.graph !== "" || t.usr !== "" || t.project === "") {
      throw new MemoryError("MEMORY_SCOPE_INVALID", "subject scope requires a project and no graph/user");
    }
    return "subject";
  }
  if (t.usr !== "") {
    if (t.graph === "") throw new MemoryError("MEMORY_SCOPE_INVALID", "user scope requires a graph");
    if (t.project === "") throw new MemoryError("MEMORY_SCOPE_INVALID", "user scope requires a project");
    return "user";
  }
  if (t.project === AGENT_SCOPE_PROJECT && t.subjectType === "" && t.usr === "") {
    if (!AGENT_SCOPE_NAME_RE.test(t.graph)) {
      throw new MemoryError("MEMORY_SCOPE_INVALID", "agent scope requires a valid agent name");
    }
    return "agent";
  }
  if (t.graph !== "") {
    if (t.project === "") throw new MemoryError("MEMORY_SCOPE_INVALID", "graph scope requires a project");
    return "graph";
  }
  return t.project !== "" ? "project" : "org";
}

export function tupleKey(t: MemoryTuple): string {
  return [t.org, t.project, t.graph, t.usr, t.subjectType, t.subjectKey].join("\u0000");
}

const SUBJECT_KEY_RE = /^[A-Za-z0-9._:/@-]+$/;
export const SUBJECT_TYPE_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Normalize a rendered subject key: trim, optional sha256, ≤128 chars of
 * `[A-Za-z0-9._:/@-]`. Returns undefined for empty/nullish input.
 */
export function normalizeSubjectKey(raw: unknown, opts: { hash?: boolean } = {}): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string" && typeof raw !== "number") {
    throw new MemoryError("MEMORY_SUBJECT_UNRESOLVED", `subject key must render to a string, got ${typeof raw}`);
  }
  const s = String(raw).trim();
  if (s === "" || s === "null" || s === "undefined") return undefined;
  if (opts.hash) return `sha256:${createHash("sha256").update(s).digest("hex")}`;
  if (s.toLowerCase().startsWith("sha256:")) {
    throw new MemoryError(
      "MEMORY_SUBJECT_UNRESOLVED",
      `subject key "${s.slice(0, 40)}…" uses the reserved "sha256:" prefix (hashed keys); remove it or use hash: true`,
    );
  }
  if (s.length > 128) {
    throw new MemoryError("MEMORY_SUBJECT_UNRESOLVED", `subject key is longer than 128 characters (use hash: true)`);
  }
  if (!SUBJECT_KEY_RE.test(s)) {
    throw new MemoryError(
      "MEMORY_SUBJECT_UNRESOLVED",
      `subject key "${s}" has characters outside [A-Za-z0-9._:/@-] (use hash: true)`,
    );
  }
  return s;
}
