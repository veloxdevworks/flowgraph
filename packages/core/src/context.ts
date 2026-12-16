/**
 * RunContext — threaded through compilation and execution.
 */

import type { RunUsage, UsageLedger } from "./usage/ledger.js";
import type { GraphSpec } from "@flowgraph/spec";
import type { EventBus, EventScope, EventType } from "./events.js";
import type { HookBus } from "./hooks/bus.js";
import type { McpHub } from "./mcp/types.js";
import type { SecretProvider } from "./secrets.js";
import type { BaseStore } from "@langchain/langgraph";
import type { MemoryScopeInfo, ScopedMemory } from "./memory/handle.js";
import type { IssueInput, RunIssue } from "./runtime/run-issues.js";

export type { SecretProvider };

/** How a HITL interrupt should be presented and answered. */
export type InterruptKind =
  | "approval"
  | "question"
  | "choice"
  | "form"
  | "review"
  | "workshop"
  | "custom";

export interface RunMeta {
  /** Cumulative usage of this thread, available to output mappings as run.usage. */
  readonly usage?: RunUsage | undefined;
  runId: string;
  /** Same value as `runId`: the name the docs give templates (`{{ run.id }}`). */
  id?: string | undefined;
  threadId?: string | undefined;
  startedAt: string;
  graph: string;
  labels?: Record<string, string> | undefined;
  /** Scope tuple this run's `ctx.memory` is bound to (when runtime.memory is in use). Read-only. */
  memoryScope?: Readonly<MemoryScopeInfo> | undefined;
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
  /** A logger whose `log` events carry `scope` (the node that logs). Absent on hand-made loggers. */
  scoped?(scope: EventScope): Logger;
}

export interface RunConfig {
  /** Directory of the declaring graph file, independent of the execution workspace. */
  graphDir?: string | undefined;
  vars?: Record<string, unknown> | undefined;
  defaults?: {
    provider?: string | undefined;
    model?: string | undefined;
    timeout?: string | undefined;
  } | undefined;
  onInterrupt?: "prompt" | "fail" | "approve" | "webhook" | undefined;
  /**
   * Host default for agent tool calls when a node sets no `with.permission`
   * (default "auto"). Hosts running graphs they do not fully trust set "ask" or "deny".
   */
  permission?: "auto" | "ask" | "deny" | undefined;
  maxRetries?: number | undefined;
  cwd?: string | undefined;
  /** Skill alias map: alias → path/package */
  skills?: Record<string, string> | undefined;
  /** Agent-definition alias map: alias → path/package */
  agents?: Record<string, string> | undefined;
  /** Subgraph alias map: alias → child graph path/package */
  subgraphs?: Record<string, string> | undefined;
  /**
   * Channel definitions for this graph. The compiler sets this so a subgraph
   * node can apply the parent's reducer when merging child state back.
   */
  channels?: NonNullable<GraphSpec["state"]>["channels"] | undefined;
  /**
   * `runtime.worktrees.cleanupOnEnd` in effect for this graph (a subgraph that declares no
   * `runtime.worktrees` takes its parent's). The subgraph node uses it for the child's own worktrees.
   */
  worktreeCleanup?: boolean | undefined;
}

export interface BudgetState {
  maxUSD?: number | undefined;
  maxTokens?: number | undefined;
  onExceed: "interrupt" | "fail" | "warn";
  usedTokens: number;
  usedUSD: number;
}

export interface RunContext {
  meta: RunMeta;
  config: RunConfig;
  secrets: SecretProvider;
  events: EventBus;
  logger: Logger;
  signal?: AbortSignal | undefined;
  workspace: string;
  /** Run-level token/cost budget tracker, shared across agent nodes. */
  budget?: BudgetState | undefined;
  /** Durable paid-call accounting for this invocation. */
  accounting?: UsageLedger | undefined;
  /** Hook bus for lifecycle interception (mutate/veto/route/retry/interrupt). */
  hooks?: HookBus | undefined;
  /** MCP hub for deterministic mcp nodes and agent MCP tools. */
  mcp?: McpHub | undefined;
  /**
   * Legacy cross-thread store (LangGraph BaseStore API). Confined to this
   * graph's scope unless the host injected a raw BaseStore instance.
   */
  store?: BaseStore | undefined;
  /**
   * Scoped durable memory (org/project/graph/user/subject), pre-bound to this
   * run. Present when `runtime.memory` is declared.
   */
  memory?: ScopedMemory | undefined;
}

export function createLogger(events: EventBus, graphName: string, scope: EventScope = {}): Logger {
  const log = (level: string, msg: string, data?: Record<string, unknown>) => {
    const ranks: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3, silent: 4 };
    const minimum = ranks[process.env["FLOWGRAPH_LOG_LEVEL"] ?? "info"] ?? ranks.info!;
    const safe = events.redact?.({ msg, data }) as { msg: string; data?: Record<string, unknown> } | undefined;
    const message = safe?.msg ?? msg, fields = safe?.data ?? data;
    events.emit("log", { level, msg: message, ...fields }, { ...scope });
    if ((ranks[level] ?? 1) < minimum) return;
    const out = `[${graphName}] ${level.toUpperCase()} ${message}`;
    if (level === "warn") console.warn(out, fields ?? "");
    else console.error(out, fields ?? "");
  };
  return {
    debug: (msg, data) => log("debug", msg, data),
    info: (msg, data) => log("info", msg, data),
    warn: (msg, data) => log("warn", msg, data),
    error: (msg, data) => log("error", msg, data),
    scoped: (extra) => createLogger(events, graphName, { ...scope, ...extra }),
  };
}

/** Context available inside a node's run() call */
/** Who answered the gates of the current resume, and when. */
export interface ResumeProvenance {
  /** `--actor` / `ResumeOptions.actor`; the engine does not verify it. */
  actor?: string | undefined;
  resumedAt: string;
  /** The interrupts this resume answered, with the node that raised each. */
  answered: Array<{ id: string; nodeId?: string | undefined }>;
}

export interface NodeRunContext extends RunContext {
  /** Set while a resume's answers are being applied; absent on a first run. */
  readonly resumeInfo?: ResumeProvenance | undefined;
  nodeId: string;
  nodeType: string;
  attempt: number;
  /** Node `timeout`, or `runtime.timeoutDefault`, when either is set. */
  timeout?: string | undefined;
  /**
   * The run's own workspace: the top graph's, where run-scoped output such as artifacts is written
   * and what artifact paths are relative to. Differs from `workspace` inside a subgraph or a node
   * with its own `workspace`, whose root may be a worktree that is removed later. Absent when the
   * node was not built by the engine; use `artifactRoot ?? workspace`.
   */
  artifactRoot?: string | undefined;
  render(template: string, extra?: Record<string, unknown>): unknown;
  emit(type: EventType, data: unknown): void;
  /**
   * Raise a human-in-the-loop interrupt. Suspends execution and checkpoints
   * state. On resume, returns the value supplied to `Command({ resume })`.
   */
  interrupt<T = unknown>(payload: {
    reason: string;
    data?: unknown;
    kind?: InterruptKind;
  }): T;
  /**
   * Run `fn` at most once per `key` per thread. The result is recorded in
   * graph state so side effects don't re-fire when a node replays on resume.
   */
  once<T>(key: string, fn: () => Promise<T> | T): Promise<T>;
  /**
   * Record a non-fatal issue that may affect the trustworthiness of results.
   * Emits `run.issue`, appends to the run issues log, and merges into `__issues`.
   */
  issue(issue: IssueInput): RunIssue;
}
