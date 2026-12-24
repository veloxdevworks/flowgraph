/**
 * Offline diagnostics for runtime.memory and memory nodes.
 */
import type { GraphSpec, Diagnostic } from "@flowgraph/spec";
import { walkNodes } from "../discover-skills.js";
import { MEMORY_HARD_CAPS, MEMORY_RECALL_MAX_TOKENS } from "./types.js";

const WRITE_OPS = new Set(["put", "patch", "increment", "append", "delete"]);

function durableCheckpoint(spec: GraphSpec): string | undefined {
  const ck = spec.runtime?.checkpoint;
  if (!ck || ck.enabled === false) return undefined;
  const b = ck.backend ?? "memory";
  return b === "sqlite" || b === "postgres" ? b : undefined;
}

/** Host-independent memory diagnostics (part of `validateSpec`). */
export function memoryLintDiagnostics(spec: GraphSpec): Diagnostic[] {
  const out: Diagnostic[] = [];
  const mem = spec.runtime?.memory;

  const wantsDurable = !!mem && (mem.backend ?? "checkpoint") === "checkpoint";
  if (wantsDurable) {
    const ck = durableCheckpoint(spec);
    if (!ck) {
      out.push({
        severity: "error",
        code: "MEMORY_BACKEND_UNAVAILABLE",
        message: "runtime.memory needs a durable checkpointer; set runtime.checkpoint.backend: sqlite (or runtime.memory.backend: memory for tests)",
        path: "runtime.memory.backend",
      });
    }
  }
  if (mem?.backend === "memory") {
    out.push({
      severity: "warning",
      code: "MEMORY_BACKEND_EPHEMERAL",
      message: "runtime.memory.backend: memory is process-local and lost on exit; use it for tests only",
      path: "runtime.memory.backend",
    });
  }

  const limits = mem?.limits;
  if (limits) {
    for (const [k, capV] of Object.entries(MEMORY_HARD_CAPS)) {
      const v = (limits as Record<string, unknown>)[k];
      if (typeof v === "number" && v > capV) {
        out.push({
          severity: "error",
          code: "MEMORY_LIMIT_EXCEEDS_CAP",
          message: `runtime.memory.limits.${k} is ${v}; the hard cap is ${capV}`,
          path: `runtime.memory.limits.${k}`,
        });
      }
    }
  }

  const noteKeys = new Map<string, string>();
  walkNodes(spec, (node, path) => {
    if ((node as { type?: unknown }).type === "agent") {
      const own = ((node as { with?: { memory?: { node?: { key?: unknown } } } }).with?.memory?.node ?? {}).key;
      if (typeof own === "string") {
        const id = String((node as { id?: unknown }).id ?? "?");
        const other = noteKeys.get(own);
        if (other === undefined) noteKeys.set(own, id);
        else {
          out.push({
            severity: "error",
            code: "MEMORY_NODE_KEY_DUPLICATE",
            message: `agent nodes "${other}" and "${id}" both keep notes under with.memory.node.key "${own}"; give each its own key`,
            path: `${path}.with.memory.node.key`,
          });
        }
      }
    }
    if ((node as { type?: unknown }).type === "agent") {
      out.push(...agentMemoryDiagnostics(spec, node as Record<string, unknown>, path));
      return;
    }
    if ((node as { type?: unknown }).type !== "memory") return;
    const id = String((node as { id?: unknown }).id ?? "?");
    const w = ((node as { with?: Record<string, unknown> }).with ?? {}) as Record<string, unknown>;
    const op = String(w["op"] ?? "");
    const scopes = [
      ...(typeof w["scope"] === "string" ? [w["scope"]] : []),
      ...(Array.isArray(w["scopes"]) ? (w["scopes"] as unknown[]) : []),
    ];
    // Run memory needs nothing; long-term scopes (and promote) need runtime.memory.
    if (!mem && (op === "promote" || scopes.some((s) => s !== "run"))) {
      out.push({
        severity: "error",
        code: "MEMORY_NOT_CONFIGURED",
        message: `memory node "${id}" uses long-term memory (${op === "promote" ? "promote" : scopes.filter((s) => s !== "run").join(", ")}), which needs runtime.memory`,
        path,
      });
    }
    if (scopes.includes("subject") && mem && !mem.subject) {
      out.push({
        severity: "error",
        code: "MEMORY_SUBJECT_UNDECLARED",
        message: `memory node "${id}" uses scope subject but runtime.memory.subject is not declared`,
        path: `nodes.${id}.with.scope`,
      });
    }
    if (mem && WRITE_OPS.has(op) && w["scope"] === undefined) {
      out.push({
        severity: "warning",
        code: "MEMORY_SCOPE_IMPLICIT",
        message: `memory node "${id}" writes without a scope; it defaults to graph. Name the scope explicitly`,
        path: `nodes.${id}.with.scope`,
      });
    }
    if (scopes.includes("agent") && typeof w["agent"] !== "string") {
      out.push({
        severity: "error",
        code: "MEMORY_SCOPE_UNAVAILABLE",
        message: `memory node "${id}" uses scope agent; only an agent node with an agent definition (with.agent), or a memory node naming one (with.agent), has agent memory`,
        path: `nodes.${id}.with.scope`,
      });
    }
    if (scopes.includes("user")) out.push(userDeprecated(`memory node "${id}"`, `nodes.${id}.with.scope`));
  });

  return out;
}

/** User scope is deprecated: it splits what a flow learns by who ran it. */
function userDeprecated(who: string, path: string): Diagnostic {
  return {
    severity: "warning",
    code: "MEMORY_USER_SCOPE_DEPRECATED",
    message:
      `${who} uses user scope, which is deprecated: two people running the same flow would get different results. ` +
      `Use graph scope, and move existing items with \`flowgraph memory migrate-user\`.`,
    path,
  };
}

/** Diagnostics for an agent node's `with.memory` (recall, similarSubjects, remember). */
function agentMemoryDiagnostics(spec: GraphSpec, node: Record<string, unknown>, path: string): Diagnostic[] {
  const w = (node["with"] ?? {}) as Record<string, unknown>;
  const am = w["memory"] as Record<string, unknown> | undefined;
  if (!am || typeof am !== "object") return [];
  const out: Diagnostic[] = [];
  const id = String(node["id"] ?? "?");
  const base = `${path}.with.memory`;
  const mem = spec.runtime?.memory;
  const declaredType = mem?.subject?.type;
  if (!mem) {
    // Without runtime.memory only run scope works: recall blocks must name
    // scopes: [run] (or omit scopes, which then reads run alone) and remember
    // may write run only.
    const recallBlocks = Array.isArray(am["recall"]) ? (am["recall"] as Array<Record<string, unknown>>) : [];
    const longTermRecall = recallBlocks.some(
      (b) => b["similarSubjects"] !== undefined || (Array.isArray(b["scopes"]) && (b["scopes"] as unknown[]).some((s) => s !== "run")),
    );
    const aw = am["agentWrites"] as Record<string, unknown> | undefined;
    const longTermWrites = !!aw && Array.isArray(aw["scopes"]) && (aw["scopes"] as unknown[]).some((s) => s !== "run");
    const search = (am["tools"] as Record<string, unknown> | undefined)?.["search"];
    const longTermSearch =
      search === true ||
      (!!search && typeof search === "object" && !(Array.isArray((search as Record<string, unknown>)["scopes"]) &&
        ((search as Record<string, unknown>)["scopes"] as unknown[]).every((s) => s === "run")));
    if (longTermRecall || longTermWrites || longTermSearch || am["node"] !== undefined) {
      out.push({
        severity: "error",
        code: "MEMORY_NOT_CONFIGURED",
        message: `agent node "${id}" uses long-term memory in with.memory but the graph has no runtime.memory block (only scope run works without it)`,
        path: base,
      });
    }
  }
  const maxTokens = am["maxTokens"];
  if (typeof maxTokens === "number" && maxTokens > MEMORY_RECALL_MAX_TOKENS) {
    out.push({
      severity: "error",
      code: "MEMORY_LIMIT_EXCEEDS_CAP",
      message: `agent node "${id}" with.memory.maxTokens is ${maxTokens}; the hard cap is ${MEMORY_RECALL_MAX_TOKENS}`,
      path: `${base}.maxTokens`,
    });
  }
  const subjectUndeclared = (what: string, p: string) => {
    if (mem && !mem.subject) {
      out.push({
        severity: "error",
        code: "MEMORY_SUBJECT_UNDECLARED",
        message: `agent node "${id}" ${what} but runtime.memory.subject is not declared`,
        path: p,
      });
    }
  };
  const recall = Array.isArray(am["recall"]) ? (am["recall"] as Array<Record<string, unknown>>) : [];
  const seen = new Set<string>();
  recall.forEach((b, i) => {
    const bid = String(b["id"] ?? "");
    const p = `${base}.recall[${i}]`;
    if (seen.has(bid)) {
      out.push({
        severity: "error",
        code: "MEMORY_RECALL_ID_DUPLICATE",
        message: `agent node "${id}": recall id "${bid}" is defined twice`,
        path: `${p}.id`,
      });
    }
    seen.add(bid);
    const scopes = Array.isArray(b["scopes"]) ? (b["scopes"] as unknown[]) : [];
    if (scopes.includes("subject")) subjectUndeclared(`recalls scope subject (block "${bid}")`, `${p}.scopes`);
    const sim = b["similarSubjects"] as Record<string, unknown> | undefined;
    if (sim && typeof sim === "object") {
      if (!declaredType) {
        subjectUndeclared(`uses similarSubjects (block "${bid}")`, `${p}.similarSubjects`);
      } else if (typeof sim["type"] === "string" && sim["type"] !== declaredType) {
        out.push({
          severity: "error",
          code: "MEMORY_SUBJECT_TYPE_MISMATCH",
          message: `agent node "${id}": similarSubjects.type "${sim["type"]}" but this graph binds "${declaredType}"`,
          path: `${p}.similarSubjects.type`,
        });
      }
    }
  });
  const writes = am["agentWrites"] as Record<string, unknown> | undefined;
  const writeScopes = writes && Array.isArray(writes["scopes"]) ? (writes["scopes"] as unknown[]) : [];
  if (writeScopes.includes("subject")) {
    subjectUndeclared("lets the remember tool write scope subject", `${base}.agentWrites.scopes`);
  }
  const wide = writeScopes.filter((s) => s === "org" || s === "project");
  if (wide.length > 0) {
    out.push({
      severity: "warning",
      code: "MEMORY_AGENT_WRITES_WIDE",
      message:
        `agent node "${id}" lets the model write ${wide.join(" and ")} scope; anything it stores (including prompt-injected text) ` +
        `is recalled by every user and graph in that ${wide.includes("org") ? "org" : "project"}. Prefer user, subject or graph scope.`,
      path: `${base}.agentWrites.scopes`,
    });
  }
  const searchCfg = (am["tools"] as Record<string, unknown> | undefined)?.["search"];
  const searchScopes =
    searchCfg && typeof searchCfg === "object" && Array.isArray((searchCfg as Record<string, unknown>)["scopes"])
      ? ((searchCfg as Record<string, unknown>)["scopes"] as unknown[])
      : [];
  const named = [...recall.flatMap((b) => (Array.isArray(b["scopes"]) ? (b["scopes"] as unknown[]) : [])), ...writeScopes, ...searchScopes];
  if (named.includes("agent") && typeof w["agent"] !== "string") {
    out.push({
      severity: "error",
      code: "MEMORY_SCOPE_UNAVAILABLE",
      message: `agent node "${id}" uses memory scope agent but has no agent definition (with.agent); agent memory belongs to an AGENT.md`,
      path: base,
    });
  }
  if (named.includes("user")) out.push(userDeprecated(`agent node "${id}"`, base));
  return out;
}

/**
 * Host-specific checks: which durable checkpoint backends this host can put
 * memory in (the CLI supports sqlite and postgres).
 */
export function memoryHostDiagnostics(
  spec: GraphSpec,
  host: { memoryBackends: readonly string[]; hostName: string },
): Diagnostic[] {
  const mem = spec.runtime?.memory;
  const wantsDurable = !!mem && (mem.backend ?? "checkpoint") === "checkpoint";
  const ck = durableCheckpoint(spec);
  if (!wantsDurable || !ck || host.memoryBackends.includes(ck)) return [];
  return [
    {
      severity: "error",
      code: "MEMORY_BACKEND_UNAVAILABLE",
      message: `${host.hostName} cannot store runtime.memory in a ${ck} checkpointer yet (supported: ${host.memoryBackends.join(", ") || "none"})`,
      path: "runtime.memory.backend",
    },
  ];
}
