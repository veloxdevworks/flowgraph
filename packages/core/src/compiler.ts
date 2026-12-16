import { errorInfo } from "./runtime/error-info.js";
import { applyErrorPolicy } from "./runtime/error-policy.js";
/**
 * Stage 2: build a LangGraph StateGraph from a validated GraphSpec,
 * plus run/resume/inspect with durability, HITL, and retry/timeout.
 */

import { START, END, StateGraph, Command, Send, type BaseCheckpointSaver, type BaseStore, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { interrupt as lgInterrupt } from "@langchain/langgraph";
import { resumeValidationInfo } from "./runtime/resume-validation.js";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { createExecutionLimit, type ExecutionLimit } from "./runtime/concurrency.js";
import type { Diagnostic, GraphSpec, NodeSpec, OutputMapping } from "@flowgraph/spec";
import { applyOutput } from "./runtime/apply-output.js";
import {mkdir, realpath} from "node:fs/promises";
import { walkNodes } from "./discover-skills.js";
import { MapWithSchema, declaredSecretNames } from "@flowgraph/spec";
import { evalGuard, guardExpression, renderDeep } from "@flowgraph/expr";
import { registry, type NodeFactory, type NodeRegistry } from "./registry.js";
import { InputValidationError, resolveGraphInput } from "./inputs.js";
import { createEventBus, currentInvocationId, newInvocationId, withEventThread, type EventBus, type EventSink, type FlowgraphEvent } from "./events.js";
import { SecretRedaction, SECRET_REDACTION, compileRedactPatterns, observeSecret, redactSecrets, withSecretRedaction } from "./runtime/secret-redaction.js";
import { expandedConfigEnvValues, unexpandedEnvDiagnostics } from "./runtime/config-env.js";
import { DECLARED_SECRETS } from "./runtime/secret-scope.js";
import { secretReferenceDiagnostics } from "./runtime/secret-declarations.js";
import { createEnvSecretProvider, DEFAULT_REDACT_PATTERNS } from "./secrets.js";
import {
  createLogger,
  type RunContext,
  type NodeRunContext,
  type RunConfig,
  type RunMeta,
} from "./context.js";
import type { NodeResult } from "./registry.js";
import { createMapMemo, mapMemoGeneration, clearMapMemo } from "./runtime/map-memo.js";
import { buildStateAnnotation, channelReducerAndDefault, reduceMapCollect, REPLAY_WORKSPACE_CHANNEL, WORKSPACE_CHANNEL, WORKSPACE_NODES_CHANNEL, ONCE_CHANNEL, MAP_COLLECT_CHANNEL, MAP_TASK_CHANNEL, SERVICES_CHANNEL, WORKTREES_CHANNEL, ISSUES_CHANNEL, GATE_HISTORY_CHANNEL, RESERVED_STATE_CHANNELS, RUN_MEMORY_CHANNEL } from "./runtime/state-annotation.js";
import { createRunMemory, nodeMemory, RUN_MEMORY, type RunMemoryOp, type RunMemoryState } from "./memory/run-memory.js";
import { canonicalWorkspace, savedWorkspace, workspaceDeclarations, assertWorkspaceDeclarations, inlinedSubgraphPaths, workspaceError } from "./runtime/thread-workspace.js";
import { FlowgraphMemorySaver } from "./checkpoint/memory-saver.js";
import {
  checkpointPrunedError,
  THREAD_MOVED_ON,
  THREAD_WAIT_NOT_RECORDED,
  threadWaitError,
  isRetentionSaver,
  resolveCheckpointRetention,
  retentionStatusForRun,
  type CheckpointRetentionInput,
  type CheckpointThreadStatus,
} from "./checkpoint/retention.js";
import {
  appendRunIssue,
  dedupeIssues,
  issueDedupeKey,
  lastErrorOf,
  readRunIssues,
  reportsFailure,
  runFailureIssue,
  summarizeIssues,
  runIssuesKey,
  stampIssue,
  ISSUE_CODE,
  type IssueInput,
  type RunIssue,
} from "./runtime/run-issues.js";
import { inspectThreadLastRun } from "./runtime/thread-outcome.js";
import { interruptNodeId, resumedGates, type ResumedGate } from "./runtime/gate-history.js";
import { OUTPUTS_CHANNEL } from "./runtime/apply-output.js";
import {
  collectNodeWriteChannels,
  ensureDeclaredOutputChannels,
  graphShapeDiagnostics,
  graphStructureDiagnostics,
  redactPatternDiagnostics,
} from "./runtime/validate-graph.js";
import { warnFanInLastWrite } from "./runtime/fan-in-warning.js";
import { sharedHistoryChannels } from "./context/shared.js";
import { loadGraphImports } from "./runtime/load-imports.js";
import { graphFile } from "./runtime/graph-files.js";
import { barrierEdgeDiagnostics, nodeRouteTargets, subgraphEntryProblem, nodeToolTargets, nodesById, topologyDiagnostics } from "./runtime/validate-graph.js";
import { runWithPolicy, type RetryConfig as RetryConfigInput } from "./runtime/retry.js";

/**
 * How long a node that stops on timeout gets to do so before the run moves on. A capture gives
 * a recorder 15 seconds to finish, and a device a few more to clean up.
 */
const TIMED_OUT_ATTEMPT_STOP_MS = 20_000;
import {
  ensureWebhookServer,
  registerWebhookRoute,
  unregisterWebhookRoute,
  buildWebhookUrl,
  getWebhookRoute,
  type WebhookServerConfig,
} from "./runtime/webhook-server.js";
import { createPluginProvider, providerConfigDiagnostics, type ProviderAdapter, type ProviderPlugin } from "./providers/index.js";
import { hostSupportDiagnostics } from "./runtime/host-support.js";
import { GRAPH_PROVIDERS, type GraphProviders } from "./providers/registry.js";
import { dryRunFrom, type DryRun, type DryRunOptions } from "./providers/dry-run.js";
import { dryRunMcpHub } from "./mcp/dry-run-hub.js";
import { isSameProvider } from "./providers/identity.js";
import { ReplayStore, RUN_SCOPE_KEY, replayNodeKey, replayStoreFromInterrupts, runScopeOf, runSignalOf, type RunScope } from "./providers/replay-cache.js";
import { collectMapResults, mapItemDeps, mapSyntheticIds, planMapDependencies, readyMapItems, runMapItem, type MapPlan, type MapTask } from "./nodes/map.js";
import type { ToolWiring } from "./providers/tools.js";
import { UsageLedger, usageLedgerOf, withUsageLedger, type RunUsage } from "./usage/ledger.js";
import type { McpHub } from "./mcp/types.js";
import { createHookBus, type HookBus } from "./hooks/bus.js";
import type { Hook } from "./hooks/types.js";
import { hooksFromSpec, defaultGuardrailHooks } from "./hooks/builtin.js";
import "./nodes/index.js";
import { planPlacements, type CompilePlacementOptions, type PlacementPlan } from "./placement/plan.js";
import type { PlacementInfo, RemoteNodeExecutor } from "./placement/remote.js";
import { wrapperSpecForNode } from "./placement/remote.js";
import { hitlRoutesOnAnswer, hitlRouteTargets } from "./nodes/hitl-routes.js";
import { acquireThreadRun, adoptThreadRunClaim, defaultThreadRunOwner, threadAdmissionError, type ThreadRunClaim } from "./checkpoint/execution-claim.js";
import { flowFailure } from "./runtime/failure.js";
import type { ResumeProvenance } from "./context.js";
import { captureSubgraphHostContext, SUBGRAPH_HOST_CONTEXT } from "./runtime/subgraph-host-context.js";
import { exclusiveRouting, isEdgeGuardError, routedTarget, type MapItemRoute, isNoMatchError, isRouterGuardError, isRoutingFailure, normalTargets, recoveryTargets, ROUTING_CHANNEL, selectBranchTarget, type GuardScope } from "./runtime/routing-policy.js";

import { isGateTimeout } from "./runtime/gate-deadline.js";
import { GRAPH_SANDBOXES, NODE_SANDBOX, assertSandboxSupported, nodeSandboxStack, sandboxesOf, type ResolvedSandbox } from "./sandbox/profile.js";
import { finishInterruptDeadline, preserveInterruptDeadline, seedInterruptDeadlines, interruptFingerprint } from "./runtime/interrupt-lifecycle.js";
import { MemoryRuntime, MEMORY_RUNTIME, createEphemeralMemoryRuntime, LOCAL_MEMORY_IDENTITY, type RuntimeMemoryConfig } from "./memory/runtime.js";
import { MemoryError, type MemoryBackend, type MemoryIdentity } from "./memory/types.js";
import type { ScopedMemory } from "./memory/handle.js";
import type { MemoryReviewHooks } from "./memory/review.js";
import {
  NODE_POLICY,
  assertGraphRuntimeAllowed,
  assertGraphToolsAllowed,
  assertHostProbeAllowed,
  assertNoReservedChannels,
  assertImportsAllowed,
  isReservedChannel,
  withoutReservedKeys,
  assertNoReservedInput,
  assertNodeSpecAllowed,
  assertNodeTypeAllowed,
  type NodePolicy,
} from "./node-policy.js";

export type InterruptPolicy = "prompt" | "fail" | "approve" | "webhook";

export interface CompileOptions {
  cwd?: string;
  /** Explicit execution workspace; graph references still resolve against graphPath/source. */
  workspace?: string;
  /** Graph file path — `imports` specifiers resolve relative to this file's directory. */
  graphPath?: string;
  sinks?: EventSink[];
  /**
   * Embedded children only: the `runtime.worktrees.cleanupOnEnd` in effect for the enclosing graph, used
   * when this graph declares no `runtime.worktrees` of its own (see the subgraph node).
   */
  worktreeCleanupDefault?: boolean;
  /** Only host vars/defaults overrides propagate into in-process subgraphs; other fields stay graph-local. */
  runConfig?: RunConfig;
  checkpointer?: "memory" | "none" | BaseCheckpointSaver;
  /**
   * Retention for the in-memory checkpointer this compile creates. Host
   * fields override `runtime.checkpoint.retention`. Ignored when `checkpointer`
   * is an instance — that saver already has its own policy. `false` keeps
   * every checkpoint.
   */
  checkpointRetention?: boolean | CheckpointRetentionInput | null;
  /**
   * Legacy `ctx.store`. A BaseStore instance is used as-is and is NOT scoped
   * (every graph sharing it sees every key). "none" disables ctx.store; the
   * default is a graph-scoped adapter over the memory backend.
   */
  store?: "memory" | "none" | BaseStore;
  /**
   * Scoped memory backend. Hosts with a durable checkpointer pass
   * `{ backend, identity }` (the CLI does this for sqlite). "ephemeral" allows
   * an in-process backend for runtime.memory (tests). Subgraphs receive the
   * parent's MemoryRuntime.
   */
  memory?: MemoryHostOptions | MemoryBackend | MemoryRuntime | "ephemeral";
  /**
   * Backend for the graph-scoped `ctx.store` of graphs that do not declare
   * runtime.memory. Long-lived hosts (the server) pass one shared backend so
   * `ctx.store` survives recompiles between a run and its resume while each
   * graph still sees only its own keys. Does not enable `ctx.memory`.
   */
  legacyStoreBackend?: MemoryBackend;
  /**
   * Identity for memory runtimes this compile builds without a host identity:
   * the `legacyStoreBackend` runtime and in-process ones. A multi-user host
   * passes the caller's org/project so graphs with the same name in different
   * orgs never share `ctx.store` keys. Default: { org: "local", project: "local" }.
   */
  memoryIdentity?: MemoryIdentity;
  /**
   * Limits on what this graph may run (blocked node types, file subgraphs,
   * host secrets). Checked as nodes are built, including map inners, agent
   * skill tools and embedded subgraphs at run time. Unset: no limits.
   */
  nodePolicy?: NodePolicy;
  /**
   * How to get durable memory on this host, shown in the
   * MEMORY_BACKEND_UNAVAILABLE error instead of the CLI/library advice when a
   * graph needs memory and no backend was passed (the server points at its
   * FLOWGRAPH_MEMORY_BACKEND setting).
   */
  memoryUnavailableHint?: string;
  /**
   * Node placement (ADR-0020). Without `topology` and `transport`, a placed top-level node must be
   * satisfiable by this host (or set `fallback: local`), else compile throws `PlacementUnsatisfiedError`.
   * With them, nodes the local host cannot run are dispatched to a matching worker.
   */
  placement?: CompilePlacementOptions;
  extraFactories?: NodeFactory[];
  /** Base node/reducer registry to fork for this compile (defaults to the global base registry). */
  registry?: NodeRegistry;
  providers?: ProviderAdapter[];
  /**
   * Dry run: one stand-in provider answers for every provider name (`providers`,
   * imported and plugin providers are not used), `with.thinking` is ignored,
   * schemas are stubbed at every level, and an optional fixture scripts node
   * outputs and gate answers. Subgraphs inherit it. See `DryRun`.
   */
  dryRun?: boolean | DryRunOptions | DryRun;
  /** Provider plugins available to `providers.<name>: { kind: plugin }` entries in this compile. */
  providerPlugins?: ProviderPlugin[];
  /** Optional import provenance for inherited provider plugins (internal; propagated to subgraphs). */
  providerPluginSources?: Record<string, string>;
  /** Optional import provenance for inherited providers (internal; propagated to subgraphs). */
  providerSources?: Record<string, string>;
  /**
   * Optional media providers passed through to `@flowgraph/media` when registered.
   */
  mediaProviders?: unknown[];
  /**
   * Symbol-keyed extension contexts copied onto the run context (used by subgraphs and plugins).
   */
  extraContext?: Record<symbol, unknown>;
  interruptBefore?: string[];
  interruptAfter?: string[];
  /**
   * Programmatic hooks registered in addition to YAML-bound + default hooks.
   * Node/agent/skill/router/state/checkpoint hooks also apply to in-process
   * subgraphs; run/interrupt lifecycle hooks remain at the root invocation.
   */
  hooks?: Hook[];
  /**
   * When true, this host starts runs from `triggers` and compiled.run() will
   * not warn that it ignores them. Default: false (CLI, server, programmatic).
   */
  interpretsTriggers?: boolean;
  /** Name of the host in host-support run issues (default "compiled.run()"), e.g. "flowgraph CLI". */
  hostName?: string;
  /** MCP hub for mcp nodes and intelligent MCP tools (built from mcpServers by CLI). */
  mcp?: McpHub;
  /**
   * Called with the result of a background resume fired by a `wait` timeout
   * (onInterrupt "fail"/"webhook" runs). Errors are also emitted as `run.error`.
   */
  onWaitTimeout?: (result: RunResult) => void;
  /** Clock used for wait-deadline timers. Tests inject this so a deadline can fire without waiting. */
  now?: () => number;
  /** Timer scheduler for wait deadlines. Tests inject this instead of mocking global setTimeout. */
  scheduleTimeout?: (fn: () => void, delayMs: number) => unknown;
}

export interface InterruptInfo {
  id: string;
  reason?: string;
  payload?: unknown;
  /** How the interrupt should be answered (approval, free-text question, choice list). */
  kind?: import("./context.js").InterruptKind;
  choices?: string[];
  /** ISO timestamp when the gate's timeout elapses (`wait`, and `hitl` / `workshop` with `timeout`). */
  deadlineAt?: string;
  /** ISO timestamps of a `hitl` / `workshop` gate's reminders (`with.remind`), earliest first. */
  remindAt?: string[];
  /** Set when this is a re-prompt after a rejected answer (hitl / workshop). */
  validationError?: string;
  /** Rejected answers so far (with `validationError`). */
  attempt?: number;
  maxAttempts?: number;
  /** Re-prompt budget spent; the run reported an error but the interrupt is still resumable. */
  exhausted?: boolean;
}

/** Run error when a hitl/workshop node rejected `maxResumeAttempts` answers. */
export class ResumeAttemptsExhaustedError extends Error {
  readonly code = "RESUME_ATTEMPTS_EXHAUSTED";
  constructor(message: string) {
    super(message);
    this.name = "ResumeAttemptsExhaustedError";
  }
}

function describeExhausted(it: InterruptInfo): string {
  const nodeId = (it.payload as { data?: { __nodeId?: string } } | undefined)?.data?.__nodeId ?? it.id;
  return (
    `node "${nodeId}" rejected ${it.attempt ?? "?"} of ${it.maxAttempts ?? "?"} allowed resume answers ` +
    `(last error: ${it.validationError ?? "unknown"}). The interrupt is still pending; ` +
    `resume the thread again with a valid answer.`
  );
}

export interface RunOptions {
  input?: Record<string, unknown>;
  threadId?: string;
  signal?: AbortSignal;
  /**
   * Graceful pause: stop before the next node of the top-level graph starts
   * and return `status: "paused"` so the thread can later be resumed via
   * `continueRun`. Nodes already running finish first, with everything they
   * run: the nodes of an embedded subgraph, the items of a map, and nodes
   * or subgraphs an agent calls as tools. Distinct from `signal`, which
   * hard-cancels (not resumable).
   */
  pauseSignal?: AbortSignal;
  sinks?: EventSink[];
  onInterrupt?: InterruptPolicy;
  /** Resolver used when onInterrupt is "prompt"/"approve". Returns the resume value. */
  resolveInterrupt?: (interrupts: InterruptInfo[]) => Promise<unknown> | unknown;
  /** Who answers gates in this run (recorded with each answer; not verified). */
  actor?: string;
}

export interface ResumeOptions {
  threadId: string;
  resume: unknown;
  signal?: AbortSignal;
  pauseSignal?: AbortSignal;
  sinks?: EventSink[];
  onInterrupt?: InterruptPolicy;
  resolveInterrupt?: (interrupts: InterruptInfo[]) => Promise<unknown> | unknown;
  /** Separate workspace required for historical replay of side-effecting nodes. */
  replayWorkspace?: string;
  /** Time-travel: start this resume from a historical checkpoint id. */
  checkpointId?: string;
  /**
   * Who is answering. Recorded, unverified, with the time, in the thread's gate
   * history (`__gateHistory`) and on the `interrupt.resumed` event.
   */
  actor?: string;
  /**
   * The host found the graph differs from the one this thread last ran on. The run records it as a
   * `GRAPH_CHANGED_SINCE_START` warning issue and emits `custom.graph.changed`, both inside this
   * invocation right after `run.start`, so they carry its run id, invocation id and sequence.
   */
  graphChanged?: GraphChangedNotice;
}

export interface GraphChangedNotice {
  /** When the graph was last recorded for the thread (the previous segment). */
  recordedAt: string;
  /** Hash of the graph the previous segment ran on, which the current graph differs from. */
  startedHash: string;
  currentHash: string;
  /** Hash of the graph the thread first started on, when the host recorded segments. */
  originalHash?: string | undefined;
  graphPath?: string | undefined;
  message?: string | undefined;
}

/** Continue a paused (or checkpointed) thread from its next nodes — not HITL resume. */
export interface ContinueOptions {
  threadId: string;
  signal?: AbortSignal;
  pauseSignal?: AbortSignal;
  sinks?: EventSink[];
  onInterrupt?: InterruptPolicy;
  resolveInterrupt?: (interrupts: InterruptInfo[]) => Promise<unknown> | unknown;
}

export interface RunResult {
  /** Cumulative known usage, with unknown/unpriced/pending call counts. */
  usage?: RunUsage | undefined;
  status: "completed" | "interrupted" | "paused" | "error" | "aborted";
  state: Record<string, unknown>;
  runId: string;
  /** This call's `inv-<uuid>`, the same as on its events. A resume or continue of the thread has its own. */
  invocationId?: string | undefined;
  threadId?: string | undefined;
  interrupts?: InterruptInfo[] | undefined;
  error?: Error | undefined;
  durationMs: number;
  /** Non-fatal degradations recorded during the run (from the issues log). */
  issues?: RunIssue[] | undefined;
}

export interface SweepGatesOptions {
  /** The host's current time in ms (default: the compile-time clock). */
  now?: number;
  /** Reminders at or before this time (ms) were already delivered. Default: none were. */
  since?: number;
  /** Event sinks for this sweep's notices and any timeout continuation. */
  sinks?: EventSink[];
  signal?: AbortSignal;
}

export interface GateNotice {
  /** Stable id: `<interruptId>:remind:<remindAt>` or `<interruptId>:expired`. */
  noticeId: string;
  interruptId: string;
  nodeId?: string;
  /** When the reminder or the deadline was due (ISO). */
  at: string;
  deadlineAt?: string;
}

export interface GateSweep {
  /** The `now` this sweep used. Pass it as the next `since`. */
  checkedAt: number;
  reminders: GateNotice[];
  /** Gates answered with the timeout result by this sweep. */
  expired: GateNotice[];
  /** The continuation after the expired gates, when any were resumed. */
  result?: RunResult;
  /** Set when another run held the thread; the expiry is retried on the next sweep. */
  deferred?: boolean;
}

export interface StateSnapshot {
  values: Record<string, unknown>;
  /** The thread's run memory (`scope: run`) at this checkpoint, when it holds any. */
  runMemory?: RunMemoryState | undefined;
  next: string[];
  checkpointId?: string | undefined;
  interrupts: InterruptInfo[];
  createdAt?: string | undefined;
}

export type PrepareInvocationOptions =
  | { mode: "start"; options: RunOptions }
  | { mode: "resume"; options: ResumeOptions }
  | { mode: "continue"; options: ContinueOptions };
export interface PreparedInvocation {
  runId: string;
  /** Only start mode accepts an input override. Thread and decision stay reserved. */
  execute(options?: Pick<RunOptions, "input" | "signal" | "pauseSignal" | "sinks">): Promise<RunResult>;
  release(): Promise<void>;
}

export interface CompiledGraph {
  /** Validate under an owned claim before a host changes its session/status. */
  prepare(request: PrepareInvocationOptions, claim?: ThreadRunClaim): Promise<PreparedInvocation>;
  spec: GraphSpec;
  runId: string;
  events: EventBus;
  run(opts?: RunOptions): Promise<RunResult>;
  resume(opts: ResumeOptions): Promise<RunResult>;
  /** Resume a paused/checkpointed thread from `next` (not HITL). */
  continueRun(opts: ContinueOptions): Promise<RunResult>;
  getState(threadId: string, opts?: { applyWaitTimeouts?: boolean }): Promise<StateSnapshot | null>;
  /**
   * The host's clock for gate deadlines and reminders. Emits `interrupt.remind` for
   * each reminder due in `(since, now]`, and resumes only the gates whose deadline has
   * passed with the timeout result (emitting `interrupt.expired`). The engine keeps no
   * timer for `hitl` / `workshop` gates: a host calls this on its own schedule, and
   * persists `checkedAt` to pass as the next `since` so a restart does not repeat
   * reminders. Each notice has a stable `noticeId` for idempotent delivery.
   */
  sweepGates(threadId: string, opts?: SweepGatesOptions): Promise<GateSweep>;
  getStateHistory(threadId: string): Promise<StateSnapshot[]>;
  /** Continue from a historical checkpoint id (thin wrapper on getStateHistory). */
  resumeFrom(opts: ResumeOptions & { checkpointId: string }): Promise<RunResult>;
  /**
   * Run exactly one superstep of a paused/checkpointed thread, then stop with
   * `status: "paused"` (or `completed` / `interrupted` if that step finished
   * the graph or raised a HITL interrupt). Requires a checkpointer.
   */
  step(opts: ContinueOptions): Promise<RunResult>;
  stream(opts?: RunOptions): AsyncIterable<FlowgraphEvent>;
  /** Where each `runsOn` node was placed at compile time (ADR-0020). Empty when the graph has none. */
  placements: import("./placement/resolve.js").PlacementDecision[];
  /**
   * Warnings found while compiling (for example provider options the
   * provider cannot honor, or a model it does not list). Each run result
   * also carries them in `issues`.
   */
  diagnostics: Diagnostic[];
}

type ExecuteMode = "start" | "resume" | "continue";

/** Per-invocation execution options (never written back to the shared spec). */
interface InvokeOverrides {
  threadClaim?: ThreadRunClaim;
  prepared?: boolean;
  backgroundWaitTimeout?: boolean;
  /** Stop after one superstep (LangGraph invoke-time `interruptAfter: "*"`). */
  singleStep?: boolean;
  /** An HTTP callback targets one interrupt; leave sibling route registrations intact. */
  preserveWebhookRoutes?: boolean;
  /** Run id for this invocation; defaults to the compile-time id (caller-supplied thread). */
  runId?: string;
}

/** How a subgraph node embeds its child. */
export interface EmbeddingOptions {
  /**
   * Start at this node instead of the child's `START` edges (a subgraph's `with.entry`; the caller
   * has checked it against the child's `entries`). The spec is validated as written; only the
   * compiled `START` edges change. A resumed child continues from its checkpoint and never takes
   * its `START` edges again.
   */
  entry?: string;
}

/** Raw LangGraph compiled graph for embedding inside a parent subgraph node. */
export interface EmbeddedCompiledGraph {
  compiledLg: ReturnType<StateGraph<unknown>["compile"]>;
}

function newRunId(): string {
  return `run-${randomUUID()}`;
}

const GENERATED_THREAD = /^thread-(run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/**
 * Run id carried by a thread the engine generated for a start without a thread id
 * (`thread-<runId>`), so resume and continue report the id the run started with, in
 * this process or another. Any other thread id names no run id.
 */
function runIdOfGeneratedThread(threadId: string | undefined): string | undefined {
  return threadId ? GENERATED_THREAD.exec(threadId)?.[1] : undefined;
}

export async function compileGraphForEmbedding(
  spec: GraphSpec,
  opts: CompileOptions = {},
  embedding: EmbeddingOptions = {},
): Promise<EmbeddedCompiledGraph> {
  const { compiledLg } = await assembleCompiledLangGraph(spec, {
    ...opts,
    checkpointer: "none",
    // Preserve caller sinks (e.g. parent-bus forwarding from the subgraph node).
    // Do not force sinks: [] — nested events would otherwise be invisible.
  }, undefined, true, embedding.entry);
  return { compiledLg };
}

interface AssembledGraph {
  spec: GraphSpec;
  runId: string;
  events: EventBus;
  compiledLg: ReturnType<StateGraph<unknown>["compile"]>;
  checkpointer: BaseCheckpointSaver | undefined;
  hooks: HookBus;
  baseCtx: Partial<RunContext>;
  graphDir: string;
  interruptBefore: string[];
  interruptAfter: string[];
  defaultPolicy: InterruptPolicy;
  warnings: Diagnostic[];
  stateChannelKeys: string[];
  compileRegistry: NodeRegistry;
  /** Set when compiled with `dryRun`. */
  dryRun?: DryRun;
}

/**
 * A subgraph node's `with.entry` must be one of the child's declared entries.
 * Inline children are checked with the rest of the spec; a `uses` file is
 * loaded here so compileGraph rejects a bad entry before any run, as lint does.
 * A file that does not load is left to the run, which reports it.
 */
async function assertSubgraphFileEntries(spec: GraphSpec, graphDir: string, aliases: Record<string, string>): Promise<void> {
  const sites: Array<{ uses: string; entry: string; path: string; id: string }> = [];
  for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
    if (!node) continue;
    const candidates: Array<{ body: Record<string, unknown>; path: string }> = [{ body: node as unknown as Record<string, unknown>, path: `nodes.${node.id}` }];
    const inner = node.type === "map" ? (node.with as { node?: unknown } | undefined)?.node : undefined;
    if (inner && typeof inner === "object") candidates.push({ body: inner as Record<string, unknown>, path: `nodes.${node.id}.with.node` });
    for (const { body, path: at } of candidates) {
      if (body["type"] !== "subgraph" || typeof body["uses"] !== "string" || !body["uses"] || body["spec"] !== undefined) continue;
      const entry = (body["with"] as { entry?: unknown } | undefined)?.entry;
      if (typeof entry === "string" && entry.trim()) sites.push({ uses: body["uses"], entry: entry.trim(), path: `${at}.with.entry`, id: node.id });
    }
  }
  if (sites.length === 0) return;
  const { loadGraph } = await import("./loader.js");
  const problems: string[] = [];
  for (const site of sites) {
    const loaded = await loadGraph(aliases[site.uses] ?? site.uses, { cwd: graphDir }).catch(() => undefined);
    if (!loaded?.spec) continue;
    const problem = subgraphEntryProblem(site.entry, loaded.spec);
    if (problem) problems.push(`SUBGRAPH_ENTRY_INVALID at ${site.path}: Node "${site.id}": ${problem}`);
  }
  if (problems.length) throw Object.assign(new Error(`Invalid graph: ${problems.join("; ")}`), { code: "SUBGRAPH_ENTRY_INVALID", retryable: false });
}

/**
 * Whether a node's own `on.error` catches a `fail` raised inside it. Only a
 * `subgraph` node with an explicit `on.error: route:<node>` does: the parent
 * names where the child's failure goes. `continue`, hooks and retries never
 * turn an intentional failure into success, and a `fail` reached any other way
 * (the node itself, a node called as a tool) still ends the run.
 */
export function catchesChildFailure(node: { type: string; on?: { error?: string | undefined } | undefined }): boolean {
  const policy = node.on?.error;
  return node.type === "subgraph" && typeof policy === "string" && policy.startsWith("route:");
}

/** `interrupt.resumed` data for the gates an answer resolved: the fields of one gate flat, and every gate in `answers`. */
function resumedGateFields(gates: ResumedGate[]): Record<string, unknown> {
  if (gates.length === 0) return {};
  return { ...(gates.length === 1 ? gates[0] : {}), answers: gates };
}

/**
 * Where a run's `issues.jsonl` lives: the run's own workspace, whichever node or subgraph records the issue.
 * A node's `workspace:` or an embedded subgraph's own workspace must not move the log, because the run result
 * and `thread inspect` read it from the run's.
 */
function issueLogRoot(runScope: { replayWorkspace?: string | undefined; workspace?: string | undefined } | undefined, fallback: string): string {
  return runScope?.replayWorkspace ?? runScope?.workspace ?? fallback;
}

/** A compile warning as a run issue, so run results report it with the run's own issues. */
function compileWarningIssue(diag: Diagnostic, raisedAt: string): RunIssue {
  const nodeId = /^nodes\.([^.]+)/.exec(diag.path ?? "")?.[1];
  return {
    code: diag.code,
    severity: "warning",
    message: diag.message,
    ...(nodeId ? { nodeId } : {}),
    ...(diag.path ? { detail: { path: diag.path } } : {}),
    raisedAt,
  };
}

export async function compileGraph(spec: GraphSpec, opts: CompileOptions = {}): Promise<CompiledGraph> {
  throwIfInvalid(graphShapeDiagnostics(spec));
  // An invalid redaction pattern fails the compile: dropping it would leave its values unredacted.
  // Inline subgraphs' patterns are checked with the rest of their structure, during assembly.
  throwIfInvalid(redactPatternDiagnostics(spec));
  const plan = await planPlacements(spec, opts.placement);
  const assembled = await assembleCompiledLangGraph(spec, opts, plan);
  const {
    spec: graphSpec,
    runId,
    events,
    compiledLg,
    checkpointer,
    hooks,
    baseCtx,
    interruptBefore,
    interruptAfter,
    defaultPolicy,
  } = assembled;
  const compiledAt = new Date().toISOString();
  const compileIssues = assembled.warnings.map((d) => compileWarningIssue(d, compiledAt));
  const declaredInputKeys = new Set([
    ...assembled.stateChannelKeys,
    ...(Array.isArray(graphSpec.inputs) ? graphSpec.inputs : []).flatMap((field) => (field && typeof field.key === "string" ? [field.key] : [])),
  ]);

  const authoredMapNames = new Map<string, string>();
  for (const node of graphSpec.nodes) {
    if (node.type !== "map") continue;
    const { workerId, joinId, waveId } = mapSyntheticIds(node.id);
    authoredMapNames.set(workerId, node.id);
    authoredMapNames.set(joinId, node.id);
    // The wave node exists only for a dependsOn map; a user node may otherwise use that id.
    if ((node.with as { dependsOn?: unknown } | undefined)?.dependsOn !== undefined) authoredMapNames.set(waveId, node.id);
  }
  const publicNodeId = (id: string): string => authoredMapNames.get(id) ?? id;
  const declarations = await workspaceDeclarations(graphSpec, assembled.graphDir, !opts.nodePolicy?.blockSubgraphFiles);
  const inlinedSubgraphs = inlinedSubgraphPaths(graphSpec);
  const explicitWorkspace = opts.workspace !== undefined
    ? path.resolve(opts.cwd ?? process.cwd(), opts.workspace)
    : graphSpec.runtime?.workspace?.trim() ? resolveGraphWorkspace(graphSpec, assembled.graphDir) : undefined;
  // Resolve filesystem aliases during compilation; starting an invocation needs no new host I/O.
  const initialWorkspace = checkpointer
    ? await canonicalWorkspace((baseCtx as RunContext).workspace)
    : path.resolve((baseCtx as RunContext).workspace);
  const explicitRoot = explicitWorkspace === undefined ? undefined : await canonicalWorkspace(explicitWorkspace);
  const executionWorkspace = async (config: LangGraphRunnableConfig) => {
    const tuple = await checkpointer?.getTuple(config);
    const values = tuple?.checkpoint.channel_values ?? {};
    const pinned = savedWorkspace(values, WORKSPACE_CHANNEL);
    const replay = savedWorkspace(values, REPLAY_WORKSPACE_CHANNEL);
    const explicit = explicitRoot;
    if (pinned && explicit !== undefined && explicit !== pinned && explicit !== replay) {
      throw workspaceError("THREAD_WORKSPACE_MISMATCH", `This thread is pinned to ${pinned}; the requested workspace is ${explicit}. Restore the original workspace or start a new thread.`);
    }
    if (tuple && !pinned && !replay && explicit === undefined) {
      throw workspaceError("THREAD_WORKSPACE_REQUIRED", "This older checkpoint has no saved execution workspace. Recompile with workspace set to the known original folder (or restore its explicit runtime.workspace) before continuing; the current working directory is not safe evidence.");
    }
    assertWorkspaceDeclarations(values, declarations, inlinedSubgraphs);
    return {
      root: pinned ?? explicit ?? replay ?? initialWorkspace,
      replay,
      needsBinding: !pinned || values[WORKSPACE_NODES_CHANNEL] == null,
    };
  };

  // Per compiled graph: two graphs that reuse a thread id must not cancel each other's timers.
  const waitTimers: WaitTimerMap = new Map();
  const clock = () => (opts.now ?? Date.now)();
  const scheduleTimeout = opts.scheduleTimeout ?? ((fn: () => void, delayMs: number) => setTimeout(fn, delayMs));

  const getCheckpointState = async (config: LangGraphRunnableConfig) => {
    const snap = await compiledLg.getState(config);
    if (!checkpointer || snap.tasks.length === 0 || (authoredMapNames.size === 0 && !snap.tasks.some(task => task.interrupts.length > 0))) return snap;
    const saved = await checkpointer.getTuple(snap.config);
    // Completed map workers are durable pending writes until their whole
    // superstep joins. Expose those results while a sibling is parked or
    // denied, without writing collect channels early (append reducers would
    // otherwise collect the same values again when the join finally runs).
    let bags = (snap.values[MAP_COLLECT_CHANNEL] ?? {}) as Record<string, unknown>;
    for (const [, channel, value] of saved?.pendingWrites ?? []) {
      if (channel === MAP_COLLECT_CHANNEL) bags = reduceMapCollect(bags, value as Record<string, unknown>);
    }
    const values = { ...snap.values, [MAP_COLLECT_CHANNEL]: bags };
    for (const node of graphSpec.nodes) {
      if (node.type !== "map") continue;
      const { workerId } = mapSyntheticIds(node.id);
      if (!snap.next.includes(workerId) && !snap.tasks.some(task => task.name === workerId && task.interrupts.length > 0)) continue;
      const raw = bags[node.id];
      const items = Array.isArray(raw) ? raw : (raw as { items?: Array<{ i: number; v: unknown }> } | undefined)?.items;
      if (!items?.length) continue;
      const parsed = MapWithSchema.safeParse(node.with);
      if (!parsed.success) continue;
      const update = collectMapResults(parsed.data, items, node.id, { state: values, config: baseCtx.config ?? {}, run: baseCtx.meta ?? {} });
      for (const [channel, value] of Object.entries(update)) {
        const definition = graphSpec.state?.channels[channel];
        values[channel] = definition
          ? channelReducerAndDefault(channel, definition, undefined, assembled.compileRegistry).reducer(values[channel], value)
          : value;
      }
    }
    // LangGraph can retain old interrupt writes after a task finishes in a
    // partially answered superstep. Real channel/result writes mark it done;
    // resume writes alone do not (a re-prompt can still be pending).
    const completed = new Set((saved?.pendingWrites ?? []).filter(([, channel]) =>
      Object.prototype.hasOwnProperty.call(snap.values, channel) ||
      channel === "__no_writes__" || channel === "__return__" || channel.startsWith("branch:to:"),
    ).map(([taskId]) => taskId));
    return { ...snap, values, tasks: snap.tasks.map((task) => completed.has(task.id) ? { ...task, interrupts: [] } : task) };
  };

  const invokeOwned = async (
    payload: Record<string, unknown> | Command | null,
    runOpts: RunOptions | ResumeOptions | ContinueOptions,
    mode: ExecuteMode,
    overrides: InvokeOverrides = {},
  ): Promise<RunResult> => {
    const startMs = Date.now();
    const runId = overrides.runId ?? runIdOfGeneratedThread(runOpts.threadId) ?? assembled.runId;
    const threadId = runOpts.threadId ?? `thread-${runId}`;
    const cfg = buildInvokeConfig(threadId, graphSpec, (runOpts as ResumeOptions).checkpointId);
    if (overrides.singleStep) cfg["interruptAfter"] = "*";
    let workspace = initialWorkspace;
    const graphRetention = graphSpec.runtime?.checkpoint?.retention;
    if (
      checkpointer &&
      isRetentionSaver(checkpointer) &&
      (graphRetention !== undefined || opts.checkpointRetention !== undefined)
    ) {
      checkpointer.noteThreadPolicy?.(
        threadId,
        resolveCheckpointRetention(graphRetention, opts.checkpointRetention),
      );
    }
    clearWaitTimeoutTimer(waitTimers, threadId);
    const startedAt = new Date().toISOString();
    const accounting = usageLedgerOf()!;
    const runMeta: RunMeta = { runId, id: runId, graph: graphSpec.metadata.name, startedAt, threadId, get usage() { return accounting.snapshot(); } };

    (baseCtx as RunContext).meta = runMeta;
    (baseCtx as RunContext).logger = createLogger(events, graphSpec.metadata.name);
    if (runOpts.signal !== undefined) (baseCtx as RunContext).signal = runOpts.signal;
    // Per-run pause flag checked at the start of each node (see node handler below).
    const pauseable = baseCtx as RunContext & { pauseSignal?: AbortSignal };
    if (runOpts.pauseSignal !== undefined) pauseable.pauseSignal = runOpts.pauseSignal;
    else delete pauseable.pauseSignal;

    const unsubs = (runOpts.sinks ?? []).map((s) => events.subscribe(s));
    const policy = runOpts.onInterrupt ?? defaultPolicy;
    const retention = checkpointer && isRetentionSaver(checkpointer) ? checkpointer : undefined;
    let retentionOpen = false;
    let runToken = 0;
    let answeredResumeIds: string[] = [];
    const resumedRun = () => mode === "resume" || mode === "continue";
    let replay = new ReplayStore();
    // Every issue of the thread so far (the log accumulates across resumes), as counts.
    const runIssueSummary = () => {
      try { return summarizeIssues(dedupeIssues([...compileIssues, ...readRunIssues(workspace, runIssuesKey({ threadId, runId }))])); }
      catch { return summarizeIssues(compileIssues); }
    };
    // The node whose unrecovered failure ended the run, for the failure issue.
    let failedNodeId: string | undefined;
    unsubs.push(events.subscribe((ev) => {
      if (ev.type !== "node.error" || (ev.threadId !== undefined && ev.threadId !== threadId) || ev.scope.subgraph) return;
      const d = ev.data as { nodeId?: unknown; routed?: unknown; swallowed?: unknown } | undefined;
      if (d && typeof d.nodeId === "string" && d.routed === undefined && !d.swallowed) failedNodeId = d.nodeId;
    }));
    // A failed run carries its error as an error-severity issue (log, `run.issue`, issue counts), once:
    // not again when a node already raised an issue for the same failure. Returns the counts for `run.error`.
    const recordRunFailure = (info: { code: string; message: string }, nodeId?: string) => {
      const nid = nodeId ?? failedNodeId;
      const nodeType = nid ? graphSpec.nodes.find((n) => n.id === nid)?.type : undefined;
      const issue = runFailureIssue(info, { nodeId: nid, nodeType });
      const key = runIssuesKey({ threadId, runId });
      try {
        if (!reportsFailure([...compileIssues, ...readRunIssues(workspace, key)], issue)) {
          try { appendRunIssue(workspace, key, issue); } catch { /* the event still reports it */ }
          events.emit("run.issue", issue, nid ? { nodeId: nid, ...(nodeType ? { nodeType } : {}) } : {});
        }
      } catch { /* reporting the failure must not replace it */ }
      return runIssueSummary();
    };
    const finish = async (r: RunResult, bookkeeping = true, resumed?: boolean): Promise<RunResult> => {
      const invocationId = currentInvocationId();
      if (invocationId !== undefined) r.invocationId = invocationId;
      if (bookkeeping && enteredRun && r.status !== "completed" && checkpointer && authoredMapNames.size > 0) {
        try { r.state = stripReserved((await getCheckpointState(cfg)).values); } catch { /* preserve the execution error */ }
      }
      try { await accounting.flush(); } catch (error) {
        if (!r.error) { r.status = "error"; r.error = error instanceof Error ? error : new Error(String(error)); }
      }
      try {
        const issues = dedupeIssues([...compileIssues, ...readRunIssues(workspace, runIssuesKey({ threadId, runId }))]);
        if (issues.length > 0) r.issues = issues;
      } catch {
        /* ignore unreadable issue logs */
      }
      // A run that ends in a node error the checkpoint recorded (`thread inspect` says `failed`) leaves a failed thread.
      let failedRun = false;
      if (bookkeeping && retention && r.status === "error" && checkpointer) {
        try { failedRun = (await inspectThreadLastRun(checkpointer, threadId)) !== undefined; } catch { /* the thread stays paused */ }
      }
      if (retentionOpen) {
        retentionOpen = false;
        try {
          if (bookkeeping) {
            retention?.endThreadRun?.(threadId, retentionStatusForRun(r.status, failedRun), runToken, resumed ?? resumedRun());
          } else {
            // This run never started. Drop its token and do not park it.
            retention?.endThreadRun?.(threadId, "active", runToken, false, true);
          }
        } catch {
          /* bookkeeping must not hide the run result */
        }
      }
      if (retention && bookkeeping) {
        try {
          await retention.noteThreadStatus(threadId, retentionStatusForRun(r.status, failedRun));
        } catch (err) {
          // Retention bookkeeping must not fail a run that already finished.
          if ((r.error as { code?: unknown } | undefined)?.code === THREAD_WAIT_NOT_RECORDED) Object.assign(r.error!, { parkError: err });
        }
      }
      await replay.flushAll();
      r.usage = accounting.snapshot();
      return r;
    };

    // Hold the thread and mark it active before any read, so a sweep in the
    // window before the first checkpoint write cannot delete it. If the run
    // stops before it starts, put the saved status back and drop the token.
    let enteredRun = false;
    let priorRead = false;
    let priorStatus: { status: CheckpointThreadStatus; updatedAt: number } | undefined;
    let activeMark: string | undefined;
    let markedAt: number | undefined;
    // While this run waits in-process for an answer it writes nothing, so its
    // row would look abandoned to a sweep on another host. Store it as paused
    // for the wait and set it back to active under the same mark afterwards.
    // If either write fails, or the row is no longer this run's, stop the run
    // instead of waiting unprotected or applying the answer to a thread that
    // moved on.
    const awaitAnswer = async <T>(wait: () => Promise<T> | T): Promise<T> => {
      const mark = activeMark;
      if (!mark || !retention?.noteThreadWaiting) return await wait();
      let waiting: boolean;
      try {
        waiting = await retention.noteThreadWaiting(threadId, mark);
      } catch (err) {
        throw threadWaitError(THREAD_WAIT_NOT_RECORDED, threadId, "before", err);
      }
      if (!waiting) throw threadWaitError(THREAD_MOVED_ON, threadId, "before");
      let answer: T;
      try {
        answer = await wait();
      } catch (err) {
        try {
          await retention.noteThreadAnswered?.(threadId, mark);
        } catch {
          // The row stays paused; the answer's own error is the one to report.
        }
        throw err;
      }
      let answered = true;
      try {
        answered = (await retention.noteThreadAnswered?.(threadId, mark)) ?? true;
      } catch (err) {
        throw threadWaitError(THREAD_WAIT_NOT_RECORDED, threadId, "after", err);
      }
      if (!answered) throw threadWaitError(THREAD_MOVED_ON, threadId, "after");
      return answer;
    };
    try {
      // Reserved channels are the engine's own bookkeeping; callers never set them.
      if (mode === "start" && payload != null && !(payload instanceof Command)) {
        assertNoReservedInput(payload, `graph "${graphSpec.metadata.name}" run`);
      }
      runToken = retention?.beginThreadRun?.(threadId) ?? 0;
      retentionOpen = !!retention;
      try {
        const marked = await retention?.markThreadActive?.(threadId);
        if (marked && typeof marked.mark === "string") {
          activeMark = marked.mark;
          markedAt = marked.markedAt;
          priorStatus = marked.prior;
          // An already-active row belongs to another run. Leave it alone.
          priorRead = marked.prior?.status !== "active";
        }
      } catch {
        // A missed active mark must not fail the run. The in-process hold still applies.
      }
    // Keep checkpoint reads inside the retention hold and subscriber cleanup guard.
    const binding = await executionWorkspace(cfg);
    if (mode === "start" && binding.replay) {
      throw workspaceError("THREAD_REPLAY_BRANCH", "This thread is an existing historical replay branch. Resume/continue it, or start a new thread; run() cannot restart it in the source workspace.");
    }
    workspace = binding.root;

    // Agent replay entries belong to this execution only. A fresh start begins
    // empty; resume/continue load the snapshots the engine attached to this
    // thread's pending interrupts. Nodes (and embedded subgraphs) reach the
    // store through the invoke config, never through a process-wide cache.
    replay = new ReplayStore();
    let pendingResumeInterrupts: Array<{ id?: string; value?: unknown }> = [];
    let replayWorkspace = (runOpts as ResumeOptions).replayWorkspace;
    if (mode !== "start" && checkpointer) {
      const snap = await getCheckpointState(cfg);
      const savedWorkspace = snap.values?.[REPLAY_WORKSPACE_CHANNEL];
      if (replayWorkspace === undefined && savedWorkspace != null && (typeof savedWorkspace !== "string" || !path.isAbsolute(savedWorkspace))) throw Object.assign(new Error("The saved replay workspace is invalid; supply a valid replayWorkspace explicitly."), { code: "REPLAY_WORKSPACE_INVALID", retryable: false });
      replayWorkspace ??= savedWorkspace as string | undefined;
      pendingResumeInterrupts = (snap.tasks ?? []).flatMap((task) => task.interrupts ?? []);
      // `threadId` lets interrupts saved by earlier releases (keyed
      // `<threadId>:<nodeId>`) resume without re-running approved tools.
      const pending = pendingInterrupts(snap);
      replay = replayStoreFromInterrupts(pending.values, { threadId, taskRoots: pending.taskRoots });
      seedInterruptDeadlines(replay, pending.values, pending.taskRoots);
      await hydrateDurableRuntime(snap, threadId, graphSpec, {
        executeInvoke,
        nodePolicy: opts.nodePolicy,
        registry: assembled.compileRegistry,
        rehydrateWebhooks: mode !== "resume",
        ...(runOpts.signal ? { signal: runOpts.signal } : {}),
        ...(runOpts.sinks ? { sinks: runOpts.sinks } : {}),
      });
      const expired = timeoutResumeCommand(snap, clock());
      if (expired) {
        // Keep the caller's answers for gates that are not overdue; only the
        // overdue interrupt(s) are replaced with the timeout command.
        payload = mergeTimeoutResume(payload, expired);
        mode = "resume";
      }
    }
    if (mode === "resume") {
      answeredResumeIds = resumeAnswerIds(payload, pendingResumeInterrupts);
      if (!overrides.preserveWebhookRoutes) {
        for (const id of answeredResumeIds) unregisterWebhookRoute(threadId, undefined, id);
      }
    }

    if (replayWorkspace) {
      await mkdir(path.resolve(replayWorkspace), { recursive: true });
      replayWorkspace = await realpath(path.resolve(replayWorkspace));
      workspace = replayWorkspace;
      // Command updates apply before pending work and are checkpointed before a
      // later human gate. Only the engine can write this reserved channel.
      payload = new Command({
        ...(payload instanceof Command ? { resume: payload.resume, ...(payload.goto !== undefined ? { goto: payload.goto } : {}), update: { ...(payload.update as Record<string, unknown> ?? {}), [REPLAY_WORKSPACE_CHANNEL]: replayWorkspace } } : { update: { ...(payload ?? {}), [REPLAY_WORKSPACE_CHANNEL]: replayWorkspace } }),
      });
    }
    replay.setRedactor(value => events.redact?.(value) ?? value);
    const runScope: RunScope = { replay, workspace: binding.root, checkpointer: checkpointer ?? compiledLg, ...(replayWorkspace ? { replayWorkspace } : {}), path: [], meta: runMeta, signal: runOpts.signal, pauseSignal: runOpts.pauseSignal, accounting, resume: {} };
    (cfg["configurable"] as Record<string, unknown>)[RUN_SCOPE_KEY] = runScope;
    const actor = (runOpts as { actor?: string }).actor?.trim() || undefined;
    // The gate answers applied by this invocation, stamped when they arrive.
    const noteAnswers = (answered: Array<{ id?: string; value?: unknown }>, ids?: readonly string[]): ResumeProvenance => {
      const wanted = ids ? new Set(ids) : undefined;
      const info: ResumeProvenance = {
        ...(actor ? { actor } : {}),
        resumedAt: new Date().toISOString(),
        answered: answered.filter((it) => typeof it.id === "string" && (!wanted || wanted.has(it.id))).map((it) => {
          const data = (it.value as { data?: { __nodeId?: unknown } } | undefined)?.data;
          return { id: it.id!, ...(typeof data?.__nodeId === "string" ? { nodeId: data.__nodeId } : {}) };
        }),
      };
      runScope.resume!.current = info;
      return info;
    };
    if (mode === "resume") noteAnswers(pendingResumeInterrupts, answeredResumeIds);
    const raised = new Set(pendingResumeInterrupts.map(it => interruptFingerprint(toInterruptInfo(it))));
    const emitStopInterrupts = (interrupts: InterruptInfo[]) => {
      const newInterruptIds: string[] = [];
      for (const info of interrupts) {
        const fingerprint = interruptFingerprint(info);
        if (raised.has(fingerprint)) continue;
        raised.add(fingerprint);
        if (info.id) newInterruptIds.push(info.id);
      }
      // A stop is a transport boundary even when every remaining gate was
      // announced earlier. Notification clients can use newInterruptIds.
      const gateNodes = [...new Set(interrupts.map((it) => interruptNodeId(it.payload)).filter((id): id is string => id !== undefined))];
      events.emit("interrupt.raised", { interrupts, newInterruptIds }, gateNodes.length === 1 ? { nodeId: gateNodes[0]! } : {});
    };

    const startEvent =
      mode === "resume" ? "interrupt.resumed" : mode === "continue" ? "run.continued" : "run.start";
    if (mode !== "start") events.emit("run.start", {graphName:graphSpec.metadata.name,mode,...(currentInvocationId() ? { invocationId: currentInvocationId() } : {}),checkpointId:(runOpts as ResumeOptions).checkpointId});
    const answeredGates = mode === "resume"
      ? resumedGates(pendingResumeInterrupts.filter((it) => it.id !== undefined && answeredResumeIds.includes(it.id)), payload instanceof Command ? payload.resume : undefined)
      : [];
    events.emit(startEvent, {
      graphName: graphSpec.metadata.name,
      ...(currentInvocationId() ? { invocationId: currentInvocationId() } : {}),
      ...(mode === "resume" && runScope.resume?.current ? { resumedAt: runScope.resume.current.resumedAt, ...(actor ? { actor } : {}) } : {}),
      ...resumedGateFields(answeredGates),
    }, answeredGates.length === 1 && answeredGates[0]!.nodeId ? { nodeId: answeredGates[0]!.nodeId } : {});
    const changed = (runOpts as ResumeOptions).graphChanged;
    if (changed && mode === "resume") {
      const message = changed.message ?? `GRAPH_CHANGED_SINCE_START: the graph or a file it uses changed since thread "${threadId}" was recorded (${changed.recordedAt}). Resuming on the current graph; a node it no longer has cannot continue.`;
      const issue = stampIssue(
        {
          code: ISSUE_CODE.GRAPH_CHANGED_SINCE_START,
          severity: "warning",
          message,
          impact: "The thread resumes on a different graph than it last ran on; a node it no longer has cannot continue.",
          remediation: "Restore the graph, or resume with --require-same-graph to refuse a changed graph.",
          detail: { recordedAt: changed.recordedAt, startedHash: changed.startedHash, currentHash: changed.currentHash, ...(changed.originalHash ? { originalHash: changed.originalHash } : {}) },
        },
        {},
      );
      events.emit("custom.graph.changed", { threadId, code: ISSUE_CODE.GRAPH_CHANGED_SINCE_START, recordedAt: changed.recordedAt, startedHash: changed.startedHash, currentHash: changed.currentHash, ...(changed.originalHash ? { originalHash: changed.originalHash } : {}), ...(changed.graphPath ? { graphPath: changed.graphPath } : {}) });
      try { appendRunIssue(workspace, runIssuesKey({ threadId, runId }), issue); } catch { /* the event still reports it */ }
      events.emit("run.issue", issue);
    }
    // Emitted once per expiry: the timeout answer consumes the gate under this run's claim.
    if (mode === "resume") {
      for (const gate of expiredGates(payload, pendingResumeInterrupts)) {
        const nodeId = (gate.payload as { data?: { __nodeId?: unknown } } | undefined)?.data?.__nodeId;
        events.emit(
          "interrupt.expired",
          { interruptId: gate.id, noticeId: `${gate.id}:expired`, deadlineAt: gate.deadlineAt, ...(gate.reason ? { reason: gate.reason } : {}), ...(gate.kind ? { kind: gate.kind } : {}) },
          typeof nodeId === "string" ? { nodeId } : {},
        );
      }
    }

    if (mode === "start") {
      // Recorded like any other run issue, so RunResult.issues, the server's issue list and
      // --fail-on-issues see it, not only event subscribers.
      for (const d of hostSupportDiagnostics(graphSpec, {
        hostName: opts.hostName ?? "compiled.run()",
        ...(opts.interpretsTriggers ? { interpretsTriggers: true } : {}),
      })) {
        const issue = stampIssue(
          {
            code: d.code,
            severity: d.severity === "error" ? "error" : "warning",
            message: d.message,
            impact: "Runs are started only by this call; the graph's triggers do nothing on this host.",
            remediation: "Run the graph on a host that interprets triggers, or remove them.",
            ...(d.path ? { detail: { path: d.path } } : {}),
          },
          {},
        );
        try { appendRunIssue(workspace, runIssuesKey({ threadId, runId }), issue); } catch { /* the event still reports it */ }
        events.emit("run.issue", issue);
      }
    }

    const requestedCheckpoint = (runOpts as ResumeOptions).checkpointId;
    if (requestedCheckpoint && checkpointer) {
      const found = await checkpointer.getTuple({
        configurable: { thread_id: threadId, checkpoint_ns: "", checkpoint_id: requestedCheckpoint },
      });
      if (!found) {
        const retentionOn =
          !!retention &&
          "retention" in retention &&
          (retention as { retention?: { enabled?: boolean } }).retention?.enabled !== false;
        const error = checkpointPrunedError(threadId, requestedCheckpoint, { retention: retentionOn });
        events.emit("run.error", { ...errorInfo(error), issues: recordRunFailure(errorInfo(error)), durationMs: Date.now() - startMs });
        // Do not record this as a pause. The outer exit restores the saved status.
        return finish({ status: "error", state: {}, runId, threadId, error, durationMs: Date.now() - startMs }, false, false);
      }
    }

    enteredRun = true;
    try {
      let current: Record<string, unknown> | Command | null = payload;

      if (mode === "start" && current != null && !(current instanceof Command) && hooks.has("run:before")) {
        const r = await hooks.run("run:before", {
          state: current,
          run: runMeta,
          payload: { input: current as Record<string, unknown> },
        });
        if (r.payload.input) current = r.payload.input as Record<string, unknown>;
        // A run:before hook's replacement input is run input too.
        assertNoReservedInput(current, `graph "${graphSpec.metadata.name}" run (after run:before hooks)`);
      }

      if (mode === "start" && current && !(current instanceof Command)) {
        const unknown = Object.keys(current).filter(key => !declaredInputKeys.has(key));
        if (unknown.length) {
          throw new InputValidationError(
            unknown.map((key) => `unknown input ${JSON.stringify(key)}: declare it in inputs or state.channels`),
            Object.fromEntries(unknown.map((key) => [key, "unknown input"])),
          );
        }
      }
      if (checkpointer && (mode === "start" || binding.needsBinding)) {
        const update = { [WORKSPACE_CHANNEL]: binding.root, [WORKSPACE_NODES_CHANNEL]: declarations };
        current = current instanceof Command
          ? new Command({ resume: current.resume, ...(current.goto !== undefined ? { goto: current.goto } : {}), update: { ...(current.update as Record<string, unknown> ?? {}), ...update } })
          : mode === "start" ? { ...(current ?? {}), ...update } : new Command({ update: { ...(current ?? {}), ...update } });
      }

      // Bind this thread's memory scope (subject rendered from input/run at start;
      // stored binding reused on resume/continue so a resume can't switch scope).
      const memoryRuntime = (baseCtx as Record<symbol, unknown>)[MEMORY_RUNTIME] as MemoryRuntime | undefined;
      if (memoryRuntime?.exposeMemory) {
        const inputForSubject = mode === "start" && current != null && !(current instanceof Command) ? current : {};
        const binding = await memoryRuntime.beginRun(threadId, mode, { input: inputForSubject, run: runMeta });
        if (binding) {
          runMeta.memoryScope = Object.freeze({
            org: binding.org,
            project: binding.project,
            graph: binding.graph,
            ...(binding.user ? { user: binding.user } : {}),
            ...(binding.subject ? { subject: { ...binding.subject } } : {}),
          });
        }
      }

      if (current instanceof Command && hooks.has("interrupt:beforeResume")) {
        const resumeVal = (runOpts as ResumeOptions).resume;
        await hooks.run("interrupt:beforeResume", {
          state: {},
          run: runMeta,
          payload: { interruptPayload: resumeVal },
        });
      }

      // eslint-disable-next-line no-constant-condition
      while (true) {
        let result = ((await compiledLg.invoke(
          current as Parameters<typeof compiledLg.invoke>[0],
          { ...cfg, signal: runOpts.signal, ...(checkpointer ? { durability: "sync" as const } : {}) } as Parameters<typeof compiledLg.invoke>[1],
        )) ?? {}) as Record<string, unknown>;
        // Time-travel checkpoint_id applies only to the first superstep.
        if (cfg.configurable && typeof cfg.configurable === "object") {
          delete (cfg.configurable as Record<string, unknown>)["checkpoint_id"];
        }

        const interrupts = extractInterrupts(result);
        if (interrupts.length > 0 && checkpointer && authoredMapNames.size > 0) result = { ...result, ...(await getCheckpointState(cfg)).values };

        if (hooks.has("interrupt:beforeRaise") && interrupts.length > 0) {
          await hooks.run("interrupt:beforeRaise", {
            state: result,
            run: runMeta,
            payload: {
              ...(interrupts[0]?.reason ? { reason: interrupts[0].reason } : {}),
              interruptPayload: interrupts[0]?.payload,
            },
          });
        }

        if (isPauseInterrupt(interrupts)) {
          const clean = stripReserved(result);
          events.emit("run.paused", { state: clean, durationMs: Date.now() - startMs });
          return finish({
            status: "paused",
            state: clean,
            runId,
            threadId,
            durationMs: Date.now() - startMs,
          });
        }

        if (interrupts.length === 0 && overrides.singleStep && checkpointer) {
          const snap = await compiledLg.getState(cfg);
          if (snap && Array.isArray(snap.next) && snap.next.length > 0) {
            const clean = stripReserved(result);
            events.emit("run.paused", { state: clean, next: [...new Set(snap.next.map(publicNodeId))], step: true, durationMs: Date.now() - startMs });
            return finish({ status: "paused", state: clean, runId, threadId, durationMs: Date.now() - startMs });
          }
        }

        if (interrupts.length === 0) {
          if (checkpointer && (interruptBefore.length || interruptAfter.length)) {
            const snap = await compiledLg.getState(cfg);
            if (snap && Array.isArray(snap.next) && snap.next.length > 0) {
              const clean = stripReserved(result);
              const next = [...new Set(snap.next.map(publicNodeId))];
              const bp: InterruptInfo[] = [{ id: `breakpoint:${next.join(",")}`, reason: `Paused before: ${next.join(", ")}` }];
              events.emit("interrupt.raised", { interrupts: bp });
              if (policy === "fail" || policy === "webhook" || !runOpts.resolveInterrupt) {
                return finish({ status: "interrupted", state: clean, runId, threadId, interrupts: bp, durationMs: Date.now() - startMs });
              }
              const resolveBreakpoint = runOpts.resolveInterrupt;
              await awaitAnswer(() => resolveBreakpoint(bp));
              // Continue past a static breakpoint with no input; an empty Command is rejected.
              current = null;
              continue;
            }
          }
          const clean = stripReserved(result);
          if (hooks.has("run:after")) {
            await hooks.run("run:after", { state: clean, run: runMeta, payload: { update: clean } });
          }
          events.emit("run.end", { state: clean, durationMs: Date.now() - startMs, issues: runIssueSummary() });
          await maybeTerminateServices(graphSpec, threadId, result, opts.nodePolicy, assembled.compileRegistry);
          return finish({ status: "completed", state: clean, runId, threadId, durationMs: Date.now() - startMs });
        }

        const exhausted = interrupts.filter((i) => i.exhausted);
        if (exhausted.length > 0) {
          // Re-prompt budget spent: fail this run, but leave the interrupt
          // pending in the checkpoint so the thread stays inspectable and a
          // later valid resume can still complete the node.
          const clean = stripReserved(result);
          const message = exhausted.map(describeExhausted).join("; ");
          const error = new ResumeAttemptsExhaustedError(message);
          for (const it of exhausted) {
            const nodeId = (it.payload as { data?: { __nodeId?: string } } | undefined)?.data?.__nodeId;
            events.emit(
              "node.error",
              { nodeId, error: message, code:"RESUME_ATTEMPTS_EXHAUSTED", resumeAttemptsExhausted: true, interruptId: it.id },
              nodeId ? { nodeId } : {},
            );
          }
          events.emit("run.error", { message, error: message, code:"RESUME_ATTEMPTS_EXHAUSTED", issues: recordRunFailure({ message, code: "RESUME_ATTEMPTS_EXHAUSTED" }), durationMs: Date.now() - startMs });
          return finish({
            status: "error",
            state: clean,
            runId,
            threadId,
            interrupts,
            error,
            durationMs: Date.now() - startMs,
          });
        }

        // Dry run: a fixture's gate answers resume their gates without stopping.
        // A gate the fixture does not answer, or one re-asking after the fixture's
        // answer was rejected, stops the run as usual.
        const scripted = assembled.dryRun ? dryRunGateAnswers(assembled.dryRun, interrupts) : undefined;
        if (scripted) {
          // Not raised: nobody is asked. The resumed event names the gates it answered.
          noteAnswers(interrupts.filter((it) => it.id && Object.hasOwn(scripted, it.id)).map((it) => ({ id: it.id, value: it.payload })));
          events.emit("interrupt.resumed", { resume: scripted, dryRun: true, interrupts: interrupts.filter((it) => it.id && Object.hasOwn(scripted, it.id)) });
          const pendingAnswers = checkpointer
            ? (await getCheckpointState(cfg)).tasks.flatMap(task => task.interrupts ?? [])
            : (result["__interrupt__"] as Array<{ id?: string; value?: unknown }> | undefined) ?? interrupts;
          current = resumeCommand(scripted, pendingAnswers, threadId);
          continue;
        }

        await attachWebhookUrls(interrupts, {
          threadId,
          graphSpec,
          executeInvoke,
          nodePolicy: opts.nodePolicy,
          ...(runOpts.signal ? { signal: runOpts.signal } : {}),
          ...(runOpts.sinks ? { sinks: runOpts.sinks } : {}),
        });

        emitStopInterrupts(interrupts);

        if (policy === "fail" || policy === "webhook") {
          // Only `wait` deadlines arm this in-process timer. Human-gate deadlines
          // (hitl / workshop) are driven by the host's clock through sweepGates().
          const waitInterrupts = interrupts.filter(isWaitInterrupt);
          const onWaitDeadline = () => {
            const at = clock();
            const overdue = waitInterrupts.filter((it) => it.deadlineAt !== undefined && Date.parse(it.deadlineAt) <= at);
            if (overdue.length === 0) {
              // An early fire (clock skew, a short delay) should re-arm, not drop the timer.
              scheduleWaitTimeoutTimer(waitTimers, threadId, waitInterrupts, onWaitDeadline, clock, scheduleTimeout);
              return;
            }
            executeInvoke(
              new Command({ resume: Object.fromEntries(overdue.map((it) => [it.id, { timedOut: true }])) }),
              { threadId, resume: { timedOut: true }, onInterrupt: "fail" },
              "resume",
              { preserveWebhookRoutes: true, backgroundWaitTimeout: true },
            ).then(
              (timedOutResult) => {
                for (const it of overdue) unregisterWebhookRoute(threadId, undefined, it.id);
                try {
                  opts.onWaitTimeout?.(timedOutResult);
                } catch (cbErr) {
                  const m = cbErr instanceof Error ? cbErr.message : String(cbErr);
                  events.emit("run.error", { message: `onWaitTimeout callback failed: ${m}`, error: m, threadId });
                }
              },
              (err: unknown) => {
                // Admission never owned this invocation. Surface a non-terminal
                // issue, without marking another owner failed or closing SSE.
                const code = (err as { code?: string } | undefined)?.code;
                const message = err instanceof Error ? err.message : String(err);
                if (code === "THREAD_NOT_WAITING" || code === "THREAD_NOT_FOUND") {
                  // Publish the thread's real outcome before releasing the webhook
                  // routes: a host awaiting that route treats its cancellation as
                  // "no news" and would otherwise report the stale interrupt.
                  const release = () => {
                    for (const info of overdue) unregisterWebhookRoute(threadId, undefined, info.id);
                  };
                  void getCheckpointState({ configurable: { thread_id: threadId } }).then(snap => {
                    const pending = (snap.tasks ?? []).flatMap(task => task.interrupts ?? []).map(toInterruptInfo);
                    const completed = code === "THREAD_NOT_WAITING" && snap.next.length === 0 && pending.length === 0;
                    opts.onWaitTimeout?.({ status: completed ? "completed" : "error", state: stripReserved(snap.values ?? {}), runId, threadId, durationMs: 0, ...(completed ? {} : { error: err instanceof Error ? err : new Error(message) }), ...(pending.length ? { interrupts: pending } : {}) });
                  }).catch(() => opts.onWaitTimeout?.({ status: "error", state: {}, runId, threadId, durationMs: 0, error: err instanceof Error ? err : new Error(message) })).finally(release);
                } else {
                  opts.onWaitTimeout?.({ status: "error", state: {}, runId, threadId, durationMs: 0, error: err instanceof Error ? err : new Error(message) });
                }
                const timeoutIssue = {
                  code: code === "THREAD_BUSY" ? "WAIT_TIMEOUT_DEFERRED" : "WAIT_TIMEOUT_ADMISSION_FAILED",
                  severity: "warning" as const, message: `Wait-timeout continuation was not admitted: ${message}`,
                  remediation: "Inspect the active owner and pending deadline; retry the continuation once ownership is available.",
                  threadId,
                };
                events.emit("run.issue", timeoutIssue);
                try { appendRunIssue(workspace, runIssuesKey({ threadId, runId }), stampIssue(timeoutIssue, {})); } catch { /* the event still reports it */ }

              },
            );
          };
          scheduleWaitTimeoutTimer(waitTimers, threadId, waitInterrupts, onWaitDeadline, clock, scheduleTimeout);
          const clean = stripReserved(result);
          return finish({
            status: "interrupted",
            state: clean,
            runId,
            threadId,
            interrupts,
            durationMs: Date.now() - startMs,
          });
        }

        // Resolving via prompt/approve — drop the HTTP listener for this thread.
        unregisterWebhookRoute(threadId);

        let resumeValue: unknown;
        if (runOpts.resolveInterrupt) {
          const resolve = runOpts.resolveInterrupt;
          resumeValue = await awaitAnswer(() => resolve(interrupts));
        } else if (policy === "approve") {
          const unsupported = interrupts.find(it => {
            if (["question", "choice", "form"].includes(it.kind ?? "")) return true;
            const data = (it.payload as { data?: { select?: string; artifactRefs?: unknown[]; schema?: unknown; decision?: string[] } } | undefined)?.data;
            return data?.select != null && data.select !== "none" && (data.artifactRefs?.length ?? 0) > 0 && !(data.select === "one" && data.artifactRefs?.length === 1)
              || it.kind === "review" && (data?.schema != null || data?.decision != null && !data.decision.includes("approve"));
          });
          if (unsupported) throw Object.assign(new Error(`Auto-approve cannot answer ${unsupported.kind} interrupt requiring an explicit answer, selection or custom validation: "${unsupported.id}"; supply an explicit resume value or use prompt mode.`), { code: "AUTO_APPROVE_UNSUPPORTED", retryable: false });
          resumeValue = Object.fromEntries(interrupts.map((it) => [it.id, it.kind === "review" ? { decision: "approve" } : true]));
        } else {
          const clean = stripReserved(result);
          return finish({
            status: "interrupted",
            state: clean,
            runId,
            threadId,
            interrupts,
            durationMs: Date.now() - startMs,
          });
        }

        const answeredNow = noteAnswers(interrupts.map((it) => ({ id: it.id, value: it.payload })));
        const answeredGates = resumedGates(interrupts.map((it) => ({ id: it.id, value: it.payload })), resumeValue);
        events.emit(
          "interrupt.resumed",
          { resume: resumeValue, resumedAt: answeredNow.resumedAt, ...(actor ? { actor } : {}), ...resumedGateFields(answeredGates) },
          answeredGates.length === 1 && answeredGates[0]!.nodeId ? { nodeId: answeredGates[0]!.nodeId } : {},
        );
        const pendingAnswers = checkpointer
          ? (await getCheckpointState(cfg)).tasks.flatMap(task => task.interrupts ?? [])
          : (result["__interrupt__"] as Array<{ id?: string; value?: unknown }> | undefined) ?? interrupts;
        current = resumeCommand(resumeValue, pendingAnswers, threadId);
      }
    } catch (err) {
      let error = flowFailure(err) ?? (err instanceof Error ? err : new Error(String(err)));
      const budgetDenials = (value: unknown, depth = 0): boolean => {
        if (!value || typeof value !== "object" || depth > 8) return false;
        if ((value as { code?: string }).code === "BUDGET_DENIED") return true;
        const errors = (value as { errors?: unknown }).errors;
        return Array.isArray(errors) && errors.length > 0 && errors.every(child => budgetDenials(child, depth + 1));
      };
      if (budgetDenials(error) && (error as { code?: string }).code !== "BUDGET_DENIED") {
        error = Object.assign(new Error("Budget continuation was denied; no further paid call was admitted", { cause: error }), { code: "BUDGET_DENIED", retryable: false });
      }
      if (error.name === "GraphRecursionError") {
        let pending = spec.nodes.map(n => n.id).slice(0, 10);
        try { pending = [...(await compiledLg.getState(cfg)).next]; } catch { /* no checkpointer */ }
        error = Object.assign(new Error(`Graph "${graphSpec.metadata.name}" reached runtime.recursionLimit (${graphSpec.runtime?.recursionLimit ?? 1000}) in this invocation; pending/graph nodes: ${pending.join(", ")}. Add a terminating route or increase runtime.recursionLimit. The counter restarts on resume.`, { cause: error }), { code: "RECURSION_LIMIT", retryable: false });
      }
      if (isAbortFailure(err, runOpts.signal)) {
        events.emit("run.aborted", { message: error.message, error: error.message, durationMs: Date.now() - startMs });
        await maybeTerminateServices(graphSpec, threadId, undefined, opts.nodePolicy, assembled.compileRegistry);
        return finish({ status: "aborted", state: {}, runId, threadId, error, durationMs: Date.now() - startMs });
      }
      if (hooks.has("run:error")) {
        try { await hooks.run("run:error", { state: {}, run: runMeta, payload: { error } }); } catch { /* ignore */ }
      }
      const terminal = flowFailure(error);
      const failure = { ...errorInfo(error), ...(terminal ? { code: terminal.code } : {}) };
      events.emit("run.error", { ...failure, ...(terminal ? { reason: terminal.reason } : {}), issues: recordRunFailure(failure), durationMs: Date.now() - startMs });
      await maybeTerminateServices(graphSpec, threadId, undefined, opts.nodePolicy, assembled.compileRegistry);
      // A thread that moved on belongs to someone else now: release this run
      // without writing its status over theirs.
      const movedOn = (err as { code?: unknown } | null)?.code === THREAD_MOVED_ON;
      return finish({ status: "error", state: {}, runId, threadId, error, durationMs: Date.now() - startMs }, !movedOn);
    } finally {
      delete (baseCtx as RunContext & { pauseSignal?: AbortSignal }).pauseSignal;
      for (const u of unsubs) u();
    }
    } finally {
      if (!enteredRun) {
        if (retentionOpen) {
          retentionOpen = false;
          try {
            retention?.endThreadRun?.(threadId, "active", runToken, false, true);
          } catch {
            /* releasing the guard must not hide the original error */
          }
        }
        if (priorRead && activeMark) {
          try {
            await retention?.restoreThreadStatus?.(threadId, priorStatus, activeMark, markedAt);
          } catch {
            /* restoring status must not hide the original error */
          }
        }
      }
      delete (baseCtx as RunContext & { pauseSignal?: AbortSignal }).pauseSignal;
      for (const u of unsubs) u();
    }
  };

  const validateAdmission = async (
    payload: Record<string, unknown> | Command | null,
    runOpts: RunOptions | ResumeOptions | ContinueOptions,
    mode: ExecuteMode,
  ) => {
    const threadId = runOpts.threadId ?? `thread-${runId}`;
    const requestedWorkspace = (runOpts as ResumeOptions).replayWorkspace;
    if (requestedWorkspace !== undefined && (typeof requestedWorkspace !== "string" || !requestedWorkspace.trim())) throw Object.assign(new Error("replayWorkspace must name a nonempty output directory."), { code: "REPLAY_WORKSPACE_INVALID", retryable: false });
    const checkpointId = (runOpts as ResumeOptions).checkpointId;
    const config = { configurable: { thread_id: threadId, ...(checkpointId ? { checkpoint_id: checkpointId } : {}) } };
    if (mode !== "start" && !checkpointer) throw threadAdmissionError("THREAD_NOT_FOUND", threadId, "does not exist.");
    if (mode !== "start" && checkpointer) {
      const tuple = await checkpointer.getTuple(config);
      if (!tuple && !checkpointId) throw threadAdmissionError("THREAD_NOT_FOUND", threadId, "does not exist.");
      if (tuple) {
        const binding = await executionWorkspace(config);
        if (checkpointId && checkpointId !== (await checkpointer.getTuple({ configurable: { thread_id: threadId } }))?.checkpoint.id && tuple.pendingWrites?.some(([, channel]) => channel === "__resume__")) {
          throw threadAdmissionError("HISTORICAL_DECISION_REPLAY", threadId, "already has an answer at this checkpoint; fork before the gate for a new decision.");
        }
        const head=await checkpointer.getTuple({configurable:{thread_id:threadId}});
        if(checkpointId&&checkpointId!==head?.checkpoint.id){
          const sideEffects=graphSpec.nodes.some(node=>assembled.compileRegistry.get(node.type)?.capabilities?.sideEffecting||node.type==="map"||node.type==="subgraph");
          if(sideEffects){
            const target=(runOpts as ResumeOptions).replayWorkspace;
            if (target) await mkdir(path.resolve(target), { recursive: true });
            const targetWorkspace = target ? await canonicalWorkspace(target) : undefined;
            const headValues = head?.checkpoint.channel_values ?? {};
            const protectedWorkspaces = [binding.root, binding.replay, savedWorkspace(headValues, WORKSPACE_CHANNEL), savedWorkspace(headValues, REPLAY_WORKSPACE_CHANNEL)];
            if(!targetWorkspace||protectedWorkspaces.includes(targetWorkspace))throw Object.assign(new Error("Historical replay may repeat side effects. Set replayWorkspace / --replay-workspace to a separate output directory; source artifacts must not be overwritten."),{code:"HISTORICAL_REPLAY_WORKSPACE_REQUIRED",retryable:false});
          }
        }
        const snap = await getCheckpointState(config);
        const pending = (snap.tasks ?? []).flatMap(task => task.interrupts ?? []);
        if (pending.length) {
          if (mode === "continue") {
            if (!isPauseInterrupt(pending.map(toInterruptInfo))) throw resumeValueRequiredError(threadId);
            payload = pauseContinueCommand(pending);
          } else {
            const answer = payload instanceof Command ? payload.resume : (runOpts as ResumeOptions).resume;
            // A pause has no answer: whatever was passed, send the value only a pause consumes.
            if (isPauseInterrupt(pending.map(toInterruptInfo))) payload = pauseContinueCommand(pending);
            else if (answer === undefined) throw resumeValueRequiredError(threadId);
            else payload = resumeCommand(answer, pending, threadId);
          }
        } else if (snap.next.length > 0) payload = null;
        else throw threadAdmissionError("THREAD_NOT_WAITING", threadId, "has no pending work or decision; no checkpoint was changed.");
      }
    }
    return payload;
  };

  const executeInvoke = async (
    payload: Record<string, unknown> | Command | null,
    runOpts: RunOptions | ResumeOptions | ContinueOptions,
    mode: ExecuteMode,
    overrides: InvokeOverrides = {},
  ): Promise<RunResult> => {
    const runId = overrides.runId ?? runIdOfGeneratedThread(runOpts.threadId) ?? assembled.runId;
    const threadId = runOpts.threadId ?? `thread-${runId}`;
    const invocationId = newInvocationId();
    return withEventThread(threadId, async () => {
      let claim = overrides.threadClaim;
      if (!claim) {
        const until = performance.now() + (overrides.backgroundWaitTimeout ? 5000 : 0);
        for (;;) {
          try { claim = await acquireThreadRun(checkpointer ?? compiledLg, threadId, defaultThreadRunOwner({ runId, graph: graphSpec.metadata.name })); break; }
          catch (err) {
            if ((err as { code?: unknown }).code !== "THREAD_BUSY" || performance.now() >= until) throw err;
            await new Promise<void>(resolve => { const timer = setTimeout(resolve, 25); timer.unref(); });
          }
        }
      }
      if (!overrides.prepared) adoptThreadRunClaim(checkpointer ?? compiledLg, threadId, claim);
      try {
        payload = await validateAdmission(payload, runOpts, mode);
        const accounting = await UsageLedger.open(checkpointer ?? compiledLg, threadId, graphSpec.runtime?.budget, {
          providerModels: Object.fromEntries(Object.entries(graphSpec.providers ?? {}).map(([name, cfg]) => [name, (cfg as { model?: string }).model])),
        });
        return await withSecretRedaction((baseCtx as Record<symbol, unknown>)[SECRET_REDACTION] as SecretRedaction, () => withUsageLedger(accounting, () => invokeOwned(payload, runOpts, mode, overrides)));
      } finally { await claim.release(); }
    }, { from: assembled.runId, to: runId }, invocationId);
  };

  /**
   * A start without a thread id is a new run on a new thread: fresh run and
   * thread ids per call, never the compile-time pair (which would make
   * unrelated calls share checkpointed state and budget). The input is
   * resolved against the graph's `input:` and `inputs:` like the CLI and server.
   */
  const startInvocation = (runOpts: RunOptions): { options: RunOptions & { threadId: string }; input: Record<string, unknown>; runId: string } => {
    const input = resolveGraphInput(graphSpec, runOpts.input);
    // An empty or whitespace-only thread id names no thread: treat it like an omitted one.
    const supplied = runOpts.threadId?.trim() ? runOpts.threadId : undefined;
    // A generated-pattern thread id (`thread-run-<uuid>`) carries its run id, as resume and continue read it.
    const runId = supplied === undefined ? newRunId() : runIdOfGeneratedThread(supplied) ?? assembled.runId;
    return { options: { ...runOpts, input, threadId: supplied ?? `thread-${runId}` }, input, runId };
  };

  const prepare = async (request: PrepareInvocationOptions, supplied?: ThreadRunClaim): Promise<PreparedInvocation> => {
    const started = request.mode === "start" ? startInvocation(request.options) : undefined;
    const runOpts = started ? started.options : { ...request.options };
    const runId = started?.runId ?? runIdOfGeneratedThread(runOpts.threadId) ?? assembled.runId;
    const threadId = runOpts.threadId ?? `thread-${runId}`;
    const claim = supplied ?? await acquireThreadRun(checkpointer ?? compiledLg, threadId, defaultThreadRunOwner({ runId, graph: graphSpec.metadata.name }));
    adoptThreadRunClaim(checkpointer ?? compiledLg, threadId, claim);
    let payload: Record<string, unknown> | Command | null = started ? started.input : request.mode === "resume" ? new Command({ resume: (runOpts as ResumeOptions).resume }) : null;
    try { payload = await validateAdmission(payload, runOpts, request.mode); }
    catch (err) { await claim.release(); throw err; }
    let state: "ready" | "running" | "released" = "ready";
    return {
      runId,
      async execute(execution = {}) {
        if (state !== "ready") throw threadAdmissionError("THREAD_CLAIM_INVALID", threadId, "has already consumed this prepared invocation.");
        state = "running";
        const { signal, pauseSignal, sinks } = execution;
        const options = { ...runOpts, ...(signal ? { signal } : {}), ...(pauseSignal ? { pauseSignal } : {}), ...(sinks ? { sinks } : {}) };
        let input = payload;
        if (request.mode === "start" && execution.input !== undefined) {
          try { input = resolveGraphInput(graphSpec, execution.input); }
          catch (err) { state = "ready"; throw err; }
        }
        try { return await executeInvoke(input, options, request.mode, { threadClaim: claim, prepared: true, runId }); }
        finally { state = "released"; }
      },
      async release() {
        if (state === "running") throw threadAdmissionError("THREAD_CLAIM_IN_USE", threadId, "is executing; cancel it before releasing its claim.");
        if (state === "released") return;
        state = "released"; await claim.release();
      },
    };
  };

  const toSnapshot = (
    snap: { values: Record<string, unknown>; next: readonly string[]; config?: { configurable?: { checkpoint_id?: string } }; createdAt?: string; tasks?: ReadonlyArray<{ name?: string; interrupts?: ReadonlyArray<{ id?: string; value?: unknown }> }> },
    threadId?: string,
  ): StateSnapshot => {
    const interrupts: InterruptInfo[] = [];
    const next = [...new Set(snap.next.map(publicNodeId))];
    for (const task of snap.tasks ?? []) {
      for (const it of task.interrupts ?? []) {
        interrupts.push(toInterruptInfo(it));
      }
      // LangGraph drops a task from `next` once it has pending writes (e.g. the
      // persisted resume values of a re-prompted hitl node), even though it is
      // still waiting on an interrupt. Report it as pending.
      if ((task.interrupts?.length ?? 0) > 0 && task.name && !next.includes(publicNodeId(task.name))) {
        next.push(publicNodeId(task.name));
      }
    }
    if (threadId) enrichInterruptsWithWebhookUrls(interrupts, threadId);
    if (
      interrupts.length === 0 &&
      snap.next.length > 0 &&
      (interruptBefore.length || interruptAfter.length)
    ) {
      interrupts.push({
        id: `breakpoint:${next.join(",")}`,
        reason: `Paused before: ${next.join(", ")}`,
      });
    }
    const runMemory = (snap.values as Record<string, unknown> | undefined)?.[RUN_MEMORY_CHANNEL] as RunMemoryState | undefined;
    return {
      values: stripReserved(snap.values),
      ...(runMemory && Object.keys(runMemory).length > 0 ? { runMemory } : {}),
      next,
      checkpointId: snap.config?.configurable?.checkpoint_id,
      createdAt: snap.createdAt,
      interrupts: coalesceBudgetInterrupts(interrupts),
    };
  };

  const continueRun = async (
    continueOpts: ContinueOptions,
    overrides: InvokeOverrides = {},
  ): Promise<RunResult> => {
    let payload: Record<string, unknown> | Command | null = null;
    if (checkpointer) {
      const snap = await getCheckpointState({ configurable: { thread_id: continueOpts.threadId } });
      const hasInterrupt = (snap?.tasks ?? []).some(
        (t) => Array.isArray(t.interrupts) && t.interrupts.length > 0,
      );
      if (hasInterrupt) {
        // LangGraph rejects Command({ resume: null }) as empty input.
        // Key the continue over every pending id so a truthy unkeyed
        // value is not refused when several interrupts are waiting.
        const pending = (snap?.tasks ?? []).flatMap((t) => t.interrupts ?? []);
        if (!isPauseInterrupt(pending.map(toInterruptInfo))) throw resumeValueRequiredError(continueOpts.threadId);
        payload = pauseContinueCommand(pending);
      }
    }
    return executeInvoke(payload, continueOpts, "continue", overrides);
  };

  const resume = async (resumeOpts: ResumeOptions): Promise<RunResult> => {
    let payload: Record<string, unknown> | Command | null = new Command({
      resume: resumeOpts.resume,
    });
    if (checkpointer) {
      const config = { configurable: { thread_id: resumeOpts.threadId, ...(resumeOpts.checkpointId ? { checkpoint_id: resumeOpts.checkpointId } : {}) } };
      if (resumeOpts.checkpointId) {
        const tuple = await checkpointer.getTuple(config);
        const latest = await checkpointer.getTuple({ configurable: { thread_id: resumeOpts.threadId } });
        if (resumeOpts.checkpointId !== latest?.checkpoint.id && tuple?.pendingWrites?.some(([, channel]) => channel === "__resume__")) {
          throw Object.assign(new Error(`Historical checkpoint "${resumeOpts.checkpointId}" already contains a decision; fork before the gate to make a new decision.`), { code: "HISTORICAL_DECISION_REPLAY", retryable: false });
        }
      }
      const snap = await getCheckpointState(config);
      const hasInterrupt = (snap?.tasks ?? []).some(
        (t) => Array.isArray(t.interrupts) && t.interrupts.length > 0,
      );
      if (hasInterrupt) {
        // A missing answer is not a denial: fail before anything runs and leave the interrupt pending.
        const pending = (snap?.tasks ?? []).flatMap((t) => t.interrupts ?? []);
        const expired = timeoutResumeCommand(snap, clock());
        // A pause has no answer: whatever was passed, send the value only a pause consumes.
        if (isPauseInterrupt(pending.map(toInterruptInfo))) payload = pauseContinueCommand(pending);
        else if (resumeOpts.resume === undefined && !expired) throw resumeValueRequiredError(resumeOpts.threadId);
        else payload = resumeOpts.resume === undefined ? expired! : resumeCommand(resumeOpts.resume, pending, resumeOpts.threadId);
      }
      // Static breakpoints pause with empty task.interrupts and a non-empty
      // `next`. LangGraph continues those with null input, not Command({ resume }).
      if (!hasInterrupt && Array.isArray(snap?.next) && snap.next.length > 0) {
        payload = null;
      }
    }
    return executeInvoke(payload, resumeOpts, "resume");
  };

  return {
    spec: graphSpec,
    runId,
    events,
    placements: plan?.decisions ?? [],
    diagnostics: assembled.warnings,
    prepare,
    run: async (runOpts: RunOptions = {}) => {
      const started = startInvocation(runOpts);
      return executeInvoke(started.input, started.options, "start", { runId: started.runId });
    },
    resume,
    continueRun: (opts: ContinueOptions) => continueRun(opts),
    getState: async (threadId: string, stateOpts?: { applyWaitTimeouts?: boolean }) => {
      if (!checkpointer) return null;
      let snap = await getCheckpointState({ configurable: { thread_id: threadId } });
      if (stateOpts?.applyWaitTimeouts === false) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return toSnapshot(snap as any, threadId);
      }
      await hydrateDurableRuntime(snap, threadId, graphSpec, { executeInvoke, nodePolicy: opts.nodePolicy, registry: assembled.compileRegistry, rehydrateWebhooks: true });
      const expired = timeoutResumeCommand(snap, clock());
      if (expired) {
        try {
          await executeInvoke(expired, { threadId, resume: { timedOut: true }, onInterrupt: "fail" }, "resume", { preserveWebhookRoutes: true });
        } catch (err) {
          if ((err as { code?: string }).code === "THREAD_BUSY") return toSnapshot(snap as any, threadId);
          if ((err as { code?: string }).code !== "THREAD_NOT_WAITING") throw err;
        }
        for (const id of Object.keys(expired.resume as Record<string, unknown>)) {
          unregisterWebhookRoute(threadId, undefined, id);
        }
        snap = await getCheckpointState({ configurable: { thread_id: threadId } });
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return toSnapshot(snap as any, threadId);
    },
    sweepGates: async (threadId: string, sweepOpts: SweepGatesOptions = {}): Promise<GateSweep> => {
      const now = sweepOpts.now ?? clock();
      const since = sweepOpts.since ?? Number.NEGATIVE_INFINITY;
      const sweep: GateSweep = { checkedAt: now, reminders: [], expired: [] };
      if (!checkpointer) return sweep;
      const snap = await getCheckpointState({ configurable: { thread_id: threadId } });
      const overdue = new Set(overdueInterruptIds(snap, now));
      const pending = (snap.tasks ?? []).flatMap((task) => task.interrupts ?? []).map(toInterruptInfo);
      const nodeOf = (info: InterruptInfo) => {
        const id = (info.payload as { data?: { __nodeId?: unknown } } | undefined)?.data?.__nodeId;
        return typeof id === "string" ? { nodeId: id } : {};
      };
      for (const info of pending) {
        // An expired gate gets its expiry, not a late reminder.
        if (!info.id || overdue.has(info.id)) continue;
        for (const at of info.remindAt ?? []) {
          const t = Date.parse(at);
          if (Number.isNaN(t) || t <= since || t > now) continue;
          sweep.reminders.push({ noticeId: `${info.id}:remind:${at}`, interruptId: info.id, ...nodeOf(info), at, ...(info.deadlineAt ? { deadlineAt: info.deadlineAt } : {}) });
        }
      }
      if (sweep.reminders.length > 0) {
        const unsubs = (sweepOpts.sinks ?? []).map((sink) => events.subscribe(sink));
        try {
          withEventThread(threadId, () => {
            for (const notice of sweep.reminders) {
              const info = pending.find((it) => it.id === notice.interruptId)!;
              events.emit(
                "interrupt.remind",
                { interruptId: notice.interruptId, noticeId: notice.noticeId, remindAt: notice.at, ...(notice.deadlineAt ? { deadlineAt: notice.deadlineAt } : {}), ...(info.reason ? { reason: info.reason } : {}), ...(info.kind ? { kind: info.kind } : {}) },
                notice.nodeId ? { nodeId: notice.nodeId } : {},
              );
            }
          });
        } finally {
          for (const unsub of unsubs) unsub();
        }
      }
      if (overdue.size === 0) return sweep;
      const command = new Command({ resume: Object.fromEntries([...overdue].map((id) => [id, { timedOut: true }])) });
      try {
        sweep.result = await executeInvoke(
          command,
          { threadId, resume: { timedOut: true }, onInterrupt: "fail", ...(sweepOpts.sinks ? { sinks: sweepOpts.sinks } : {}), ...(sweepOpts.signal ? { signal: sweepOpts.signal } : {}) },
          "resume",
          { preserveWebhookRoutes: true },
        );
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "THREAD_BUSY") return { ...sweep, deferred: true };
        if (code === "THREAD_NOT_WAITING") return sweep;
        throw err;
      }
      for (const id of overdue) unregisterWebhookRoute(threadId, undefined, id);
      for (const info of pending) {
        if (!info.id || !overdue.has(info.id) || !info.deadlineAt) continue;
        sweep.expired.push({ noticeId: `${info.id}:expired`, interruptId: info.id, ...nodeOf(info), at: info.deadlineAt, deadlineAt: info.deadlineAt });
      }
      return sweep;
    },
    getStateHistory: async (threadId: string) => {
      if (!checkpointer) return [];
      const snapshots: StateSnapshot[] = [];
      for await (const snap of compiledLg.getStateHistory({ configurable: { thread_id: threadId } })) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        snapshots.push(toSnapshot(snap as any, threadId));
      }
      return snapshots;
    },
    resumeFrom: async (opts: ResumeOptions & { checkpointId: string }) => {
      return resume({ ...opts, checkpointId: opts.checkpointId });
    },
    step: async (opts: ContinueOptions) => {
      if (!checkpointer) {
        throw new Error("step() needs a checkpointer: stepping resumes a checkpointed thread one superstep at a time.");
      }
      // Per-invocation interruptAfter: "*" — the shared spec / compiled graph is
      // never mutated, so concurrent run()/step() calls don't affect each other.
      return continueRun(opts, { singleStep: true });
    },
    stream: async function* (runOpts: RunOptions = {}) {
      const started = startInvocation(runOpts);
      const threadId = started.options.threadId;
      const claim = await acquireThreadRun(checkpointer ?? compiledLg, threadId, defaultThreadRunOwner({ runId: started.runId, graph: graphSpec.metadata.name }));
      const stopped = new AbortController();
      const source = events.stream({ threadId, includeBuffered: false, signal: stopped.signal })[Symbol.asyncIterator]();
      let next = source.next(); // Subscribe before execution can emit its first event.
      const running = executeInvoke(started.input, started.options, "start", { threadClaim: claim, runId: started.runId });
      running.then(() => stopped.abort(), () => stopped.abort());
      try {
        for (;;) {
          const event = await next;
          if (event.done) break;
          yield event.value;
          next = source.next();
        }
        await running;
      } finally {
        stopped.abort();
        await source.return?.();
      }
    },
  };
}

function throwIfInvalid(diagnostics: Diagnostic[]): void {
  const invalid = diagnostics.filter((d) => d.severity === "error");
  if (!invalid.length) return;
  throw Object.assign(new Error(`Invalid graph: ${invalid.map((d) => `${d.code}${d.path ? ` at ${d.path}` : ""}: ${d.message}`).join("; ")}`), {
    code: invalid[0]!.code,
    diagnostics: invalid,
    retryable: false,
  });
}

async function assembleCompiledLangGraph(
  spec: GraphSpec,
  opts: CompileOptions,
  plan?: PlacementPlan,
  embedded = false,
  entry?: string,
): Promise<AssembledGraph> {
  // Before any other walk, so a cyclic or heavily shared programmatic spec fails here, not with a
  // RangeError or after exponential work.
  throwIfInvalid(graphShapeDiagnostics(spec));
  // Here too for an embedded child, which reaches assembly without compileGraph.
  throwIfInvalid(redactPatternDiagnostics(spec));
  const sourceFile = graphFile(spec);
  const unexpandedEnv = unexpandedEnvDiagnostics(spec);
  // Auto-declare channels targeted by output/collect/stateMap.out so LangGraph
  // does not silently drop node updates when authors omit state.channels entries.
  spec = ensureDeclaredOutputChannels(spec);
  // Reject a short list, END, a self-target, and a recovery source here, before
  // LangGraph sees the edge. A one-id list, END as a start, or a barrier aimed
  // at itself would otherwise fail inside addEdge.
  const barrierErrors = barrierEdgeDiagnostics(spec, opts.hooks).filter((d) => d.severity === "error");
  if (barrierErrors.length) {
    throw Object.assign(new Error(barrierErrors.map((d) => d.message).join("; ")), {
      code: barrierErrors[0]!.code,
      retryable: false,
    });
  }

  const cwd = opts.cwd ?? process.cwd();
  const graphDir =
    opts.graphPath != null
      ? path.dirname(path.resolve(cwd, opts.graphPath))
      : sourceFile ? path.dirname(sourceFile) : cwd;
  const graphWorkspace = opts.workspace !== undefined
    ? path.resolve(cwd, opts.workspace)
    : opts.cwd !== undefined && !spec.runtime?.workspace ? path.resolve(cwd) : resolveGraphWorkspace(spec, graphDir);
  const runId = newRunId();
  const redaction = new SecretRedaction([...DEFAULT_REDACT_PATTERNS, ...compileRedactPatterns(spec.runtime?.secrets?.redact?.patterns)], spec.runtime?.secrets?.redact?.headers);
  for (const value of expandedConfigEnvValues(spec)) {
    redaction.observe(value);
    observeSecret(value);
  }
  const events = createEventBus({ runId, graph: spec.metadata.name, redact: value => redactSecrets(value, redaction) });
  for (const sink of opts.sinks ?? []) events.subscribe(sink);

  // Fork a per-compile registry so extra factories and imported plugins/reducers
  // never leak across compiles or mutate the global base registry.
  const compileRegistry = (opts.registry ?? registry).fork();
  for (const extra of opts.extraFactories ?? []) {
    compileRegistry.register(extra);
  }

  // Refused before anything is loaded when a node policy forbids module imports.
  assertImportsAllowed(opts.nodePolicy, spec, `graph "${spec.metadata?.name ?? "graph"}"`);
  const imported = await loadGraphImports(spec, { cwd: graphDir, registry: compileRegistry });
  const policyNodes = (Array.isArray(spec.nodes) ? spec.nodes : []).filter((node) => node != null);
  const policyEdges = policyNodes.flatMap((node) => recoveryTargets(spec, node, opts.hooks).map((to) => ({ from: node.id, to })));
  const invalidTopology = topologyDiagnostics(
    { ...spec, edges: [...spec.edges, ...policyEdges] },
    compileRegistry,
  ).filter((d) => d.severity === "error");
  if (invalidTopology.length) throw new Error(`Invalid graph: ${invalidTopology.map((d) => `${d.code}: ${d.message}`).join("; ")}`);
  const skillAliases: Record<string, string> = { ...(opts.runConfig?.skills ?? {}), ...imported.skillAliases };
  const agentAliases: Record<string, string> = { ...(opts.runConfig?.agents ?? {}), ...imported.agentAliases };
  const subgraphAliases: Record<string, string> = { ...(opts.runConfig?.subgraphs ?? {}), ...imported.subgraphAliases };
  if (!opts.nodePolicy?.blockSubgraphFiles) await assertSubgraphFileEntries(spec, graphDir, subgraphAliases);

  const compileProviderPlugins = new Map<string, ProviderPlugin>();
  const compileProviderPluginSources = new Map<string, string>(
    Object.entries(opts.providerPluginSources ?? {}),
  );
  for (const plugin of opts.providerPlugins ?? []) compileProviderPlugins.set(plugin.name, plugin);
  for (const [name, plugin] of imported.providerPlugins) {
    const existing = compileProviderPlugins.get(name);
    if (existing !== undefined) {
      if (existing === plugin) continue;
      const existingSource = compileProviderPluginSources.get(name);
      const target = existingSource
        ? `provider plugin imported from "${existingSource}"`
        : "built-in or host provider plugin";
      throw Object.assign(
        new Error(`Provider plugin "${name}" collides with an already-registered ${target}.`),
        { code: "PLUGIN_PROVIDER_COLLISION", retryable: false },
      );
    }
    compileProviderPlugins.set(name, plugin);
    const source = imported.providerPluginSources.get(name);
    if (source) compileProviderPluginSources.set(name, source);
  }

  const dryRun = dryRunFrom(opts.dryRun);
  const pluginProviders: ProviderAdapter[] = [];
  const pluginWarnings: Array<{ severity: "warning"; code: string; message: string; path: string }> = [];
  for (const [name, cfg] of Object.entries(spec.providers ?? {})) {
    if (cfg?.kind !== "plugin" || dryRun) continue;
    const { adapter, warnings } = await createPluginProvider(name, cfg, {
      plugins: compileProviderPlugins,
      allowGlobal: !opts.nodePolicy,
    });
    pluginProviders.push(adapter);
    for (const msg of warnings) {
      pluginWarnings.push({
        severity: "warning",
        code: "PROVIDER_CONFIG_UNSUPPORTED",
        message: `Provider "${name}": ${msg}`,
        path: `providers.${name}.options`,
      });
    }
  }

  const allCompileProviders = new Map<string, ProviderAdapter>();
  const compileProviderSources = new Map<string, string>(
    Object.entries(opts.providerSources ?? {}),
  );
  for (const p of dryRun ? [] : opts.providers ?? []) allCompileProviders.set(p.name, p);
  for (const p of dryRun ? [] : imported.providers) {
    const existing = allCompileProviders.get(p.name);
    // A host may register a wrapper (call recording, metrics) of the provider the graph imports:
    // that is the same provider, so keep the host's wrapper instead of refusing the graph.
    if (existing !== undefined && existing !== p && isSameProvider(existing, p)) continue;
    if (existing !== undefined && existing !== p) {
      const existingSource = compileProviderSources.get(p.name);
      const target = existingSource
        ? `provider imported from "${existingSource}"`
        : "built-in or host provider";
      throw Object.assign(
        new Error(`Provider "${p.name}" collides with an already-registered ${target}.`),
        { code: "PLUGIN_PROVIDER_COLLISION", retryable: false },
      );
    }
    allCompileProviders.set(p.name, p);
    const source = imported.providerSources.get(p.name);
    if (source) compileProviderSources.set(p.name, source);
  }
  for (const p of pluginProviders) allCompileProviders.set(p.name, p);

  const StateAnnotation = buildStateAnnotation(
    spec,
    (msg, data) => {
      events.emit("log", { level: "warn", msg, ...data }, {});
    },
    compileRegistry,
  );
  const graph = new StateGraph(StateAnnotation);
  const executionLimit = createExecutionLimit(spec.runtime?.concurrency);


  assertGraphToolsAllowed(opts.nodePolicy, spec, `graph "${spec.metadata?.name ?? "graph"}"`);
  assertGraphRuntimeAllowed(opts.nodePolicy, spec, `graph "${spec.metadata?.name ?? "graph"}"`);
  {
    // Every node, map inner and inline subgraph (and its declared channels) at any depth.
    const channels = [...Object.keys(spec.state?.channels ?? {})];
    walkNodes(spec, (n) => {
      channels.push(...collectNodeWriteChannels(n as NodeSpec));
      const inline = (n as { spec?: GraphSpec }).spec;
      if (inline && typeof inline === "object") channels.push(...Object.keys(inline.state?.channels ?? {}));
      assertReplaySafeNodeId((n as { id?: unknown }).id);
      assertNodeSpecAllowed(opts.nodePolicy, n as { type?: unknown; with?: unknown }, `node "${String((n as { id?: unknown }).id ?? "?")}"`);
    });
    assertNoReservedChannels(opts.nodePolicy, channels, `graph "${spec.metadata?.name ?? "graph"}"`);
  }
  // The structural errors validateSpec reports for the graph, its map bodies and inline
  // subgraphs; lints such as inputs, triggers and hitl routes stay validate-time at every level.
  // After imports and extra factories, so plugin types resolve.
  throwIfInvalid(graphStructureDiagnostics(spec, { registry: compileRegistry }));
  const pluginCompileError = compileRegistry.runCompileValidators(spec).find((d) => d.severity === "error");
  if (pluginCompileError) throw new Error(`${pluginCompileError.path ?? "graph"}: ${pluginCompileError.message}`);
  // A policy that refuses MCP also withholds the host's hub, so nothing in the run can reach it.
  // A dry run never reaches MCP either: its hub lists the tool names the graph gives and calls nothing.
  const mcpHub = opts.nodePolicy?.blockMcp ? undefined : dryRun ? dryRunMcpHub(spec) : opts.mcp;
  const toolWiring: ToolWiring = { mcp: mcpHub };
  const compiledNodes = new Map<string, ReturnType<NodeFactory["build"]>>();
  const sharedHistory = sharedHistoryChannels(spec.nodes as unknown as Array<Record<string, unknown>>);

  const hooks: HookBus = createHookBus(events);
  for (const h of defaultGuardrailHooks(spec)) hooks.register(h);
  for (const h of hooksFromSpec(spec)) hooks.register(h);
  for (const h of opts.hooks ?? []) hooks.register(h);

  const { runtime: memoryRuntime, store } = resolveMemory(spec, opts);

  const baseCtx: Partial<RunContext> = {
    config: {
      ...(opts.runConfig ?? {}),
      graphDir,
      defaults: { ...(spec.config?.defaults ?? {}), ...(opts.runConfig?.defaults ?? {}) },
      vars: { ...(spec.config?.vars ?? {}), ...(opts.runConfig?.vars ?? {}) },
      skills: skillAliases,
      agents: agentAliases,
      subgraphs: subgraphAliases,
      // Parent channel reducers for subgraph merge-back. Set after
      // ensureDeclaredOutputChannels so auto-declared targets are included.
      channels: spec.state?.channels ?? {},
      // Effective cleanupOnEnd for subgraphs: this graph's own when it declares `runtime.worktrees`.
      worktreeCleanup: spec.runtime?.worktrees ? spec.runtime.worktrees.cleanupOnEnd === true : opts.worktreeCleanupDefault === true,
    },
    secrets: createEnvSecretProvider(),
    events,
    workspace: graphWorkspace,
    hooks,
    mcp: mcpHub,
    store,
  };
  (baseCtx as Record<symbol, unknown>)[SECRET_REDACTION] = redaction;
  (baseCtx as Record<symbol, unknown>)[DECLARED_SECRETS] = new Set(declaredSecretNames(spec.secrets));
  const { dryRun: _dryRunOption, ...hostOpts } = opts;
  void _dryRunOption;
  (baseCtx as Record<symbol, unknown>)[SUBGRAPH_HOST_CONTEXT] = captureSubgraphHostContext({
    ...hostOpts,
    registry: compileRegistry,
    providerPlugins: [...compileProviderPlugins.values()],
    providerPluginSources: Object.fromEntries(compileProviderPluginSources),
    providerSources: Object.fromEntries(compileProviderSources),
    ...(dryRun ? { dryRun } : {}),
  });
  if (memoryRuntime) (baseCtx as Record<symbol, unknown>)[MEMORY_RUNTIME] = memoryRuntime;
  if (opts.nodePolicy) (baseCtx as Record<symbol, unknown>)[NODE_POLICY] = opts.nodePolicy;
  (baseCtx as Record<symbol, unknown>)[GRAPH_SANDBOXES] = {
    named: (spec as { sandboxes?: GraphSandboxes["named"] }).sandboxes,
    isHostFree: (type: string) => compileRegistry.isUntrustedSafe(type),
  } satisfies GraphSandboxes;
  if (allCompileProviders.size > 0 || opts.nodePolicy || dryRun) {
    const graphProviders: GraphProviders = {
      byName: allCompileProviders,
      // Under a policy, nothing outside what the graph was compiled with.
      exclusive: !!opts.nodePolicy,
      ...(dryRun ? { standIn: dryRun.provider } : {}),
    };
    (baseCtx as Record<symbol, unknown>)[GRAPH_PROVIDERS] = graphProviders;
  }
  if (opts.extraContext) {
    for (const sym of Object.getOwnPropertySymbols(opts.extraContext)) {
      (baseCtx as Record<symbol, unknown>)[sym] = opts.extraContext[sym];
    }
  }
  compileRegistry.applyCompileContexts({
    spec,
    opts: opts as Record<string, unknown>,
    contextBag: baseCtx as Record<symbol, unknown>,
  });

  const providerDiags = [
    ...pluginWarnings,
    ...providerConfigDiagnostics(spec, [...allCompileProviders.values()], { checkPluginOptions: false, permission: opts.runConfig?.permission, hooks: opts.hooks }),
  ];
  const providerErrors = providerDiags.filter((d) => d.severity === "error");
  if (providerErrors.length > 0) {
    throw new Error(providerErrors.map((d) => `${d.path ?? "providers"}: ${d.message}`).join("\n"));
  }
  const secretErrors = [...unexpandedEnv, ...secretReferenceDiagnostics(spec)];
  if (secretErrors.length > 0) {
    throw new Error(secretErrors.map((d) => `${d.path}: ${d.message}`).join("\n"));
  }
  const compileWarnings = providerDiags.filter((d) => d.severity === "warning");

  const defaultRetry = spec.runtime?.retry;
  const defaultTimeout = spec.runtime?.timeoutDefault;

  const mapJoinById = new Map<string, string>();
  const routeNodes = nodesById(spec);

  for (const nodeSpec of spec.nodes) {
    assertNodeTypeAllowed(opts.nodePolicy, nodeSpec.type, `node "${nodeSpec.id}"`, compileRegistry);
    assertHostProbeAllowed(opts.nodePolicy, (nodeSpec.with as { requires?: unknown[] } | undefined)?.requires, `node "${nodeSpec.id}"`);
    assertNodeSpecAllowed(opts.nodePolicy, nodeSpec, `node "${nodeSpec.id}"`);
    if (nodeSpec.type === "map") {
      const inner = (nodeSpec.with as { node?: { type?: unknown; with?: { requires?: unknown[] } } } | undefined)?.node;
      if (typeof inner?.type === "string") assertNodeTypeAllowed(opts.nodePolicy, inner.type, `map node "${nodeSpec.id}" inner node`, compileRegistry);
      assertHostProbeAllowed(opts.nodePolicy, inner?.with?.requires, `map node "${nodeSpec.id}" inner node`);
      if (inner) assertNodeSpecAllowed(opts.nodePolicy, inner, `map node "${nodeSpec.id}" inner node`);
    }
    const factory = compileRegistry.get(nodeSpec.type);
    if (!factory) throw new Error(`Node type "${nodeSpec.type}" is not registered.`);

    const configResult = factory.configSchema.safeParse(nodeSpec.with ?? {});
    if (!configResult.success) {
      throw new Error(
        `Node "${nodeSpec.id}" config error: ` +
          configResult.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "),
      );
    }

    if (nodeSpec.type === "map") {
      addCheckpointedMap(
        graph,
        spec,
        nodeSpec,
        configResult.data,
        {
          runId,
          events,
          baseCtx,
          graphWorkspace,
          embedded,
          hooks,
          toolWiring,
          defaultRetry,
          defaultTimeout,
          executionLimit,
          externalHooks: opts.hooks,
          compileRegistry,
        },
        mapJoinById,
      );
      continue;
    }

    const remoteExec = plan?.remote.get(nodeSpec.id);
    const built = factory.build(
      {
        graphName: spec.metadata.name,
        registry: compileRegistry,
        toolWiring,
        ...(remoteExec ? { remote: remoteExec } : {}),
        ...(spec.runtime?.worktrees?.root ? { worktreeRoot: spec.runtime.worktrees.root } : {}),
        ...(spec.runtime?.context ? { contextDefaults: spec.runtime.context } : {}),
        sharedHistoryChannels: sharedHistory,
      } as Parameters<typeof factory.build>[0],
      nodeSpec as unknown as Record<string, unknown>,
      configResult.data,
    );
    const compiled = remoteExec ? placeRemotely(built, nodeSpec, configResult.data, remoteExec) : built;
    compiledNodes.set(nodeSpec.id, compiled);

    const nodeRetry = nodeSpec.retry ?? defaultRetry;
    const nodeTimeout = nodeSpec.timeout ?? defaultTimeout;
    const scope = { nodeId: nodeSpec.id, nodeType: nodeSpec.type };
    const nsRecord = nodeSpec as unknown as Record<string, unknown>;

    type NodeRun = { res: NodeResult; ctx: NodeRunContext & { _onceUpdates: Record<string, unknown>; _issueUpdates: RunIssue[]; _runMemoryUpdates: RunMemoryOp[] } };
    const stopsOnTimeout = compiled.capabilities?.stopsOnTimeout === true;
    const receivesTimeoutSignal = stopsOnTimeout || compiled.capabilities?.receivesTimeoutSignal === true;
    const runOnce = (
      state: Record<string, unknown>,
      inputOverride?: unknown,
      lgConfig?: LangGraphRunnableConfig,
      attemptBase = 0,
    ): Promise<NodeRun> =>
      runWithPolicy<NodeRun>(
        (attempt, signal) => {
          const ctx = buildNodeCtx(nsRecord, state, baseCtx, events, graphWorkspace, attemptBase + attempt, inputOverride, lgConfig, !embedded, nodeTimeout);
          if (signal && receivesTimeoutSignal) ctx.signal = signal;
          return compiled.run(state, ctx).then((res) => {
            finishInterruptDeadline(runScopeOf(lgConfig), nodeSpec.id);
            return { res, ctx };
          }, err => { throw events.redact?.(err) ?? err; });
        },
        {
          retry: nodeRetry as RetryConfigInput,
          timeout: nodeTimeout,
          signal: runSignalOf(lgConfig, baseCtx.signal),
          stopGraceMs: stopsOnTimeout ? TIMED_OUT_ATTEMPT_STOP_MS : 0,
          onRetry: (info) => events.emit("node.retry", { nodeId: nodeSpec.id, ...info }, scope),
          onTimeout: (info) => events.emit("node.timeout", { nodeId: nodeSpec.id, ...info }, scope),
        },
      );

    // A node's update loses reserved channels its type does not own; engine
    // bookkeeping (`__once`, `__issues`) is added afterwards. Also applied to
    // what node:after / state:beforeUpdate hooks hand back.
    const sealUpdate = (update: Record<string, unknown>, run: NodeRun): Record<string, unknown> => {
      const sealed = { ...dropUnownedReserved(update, nodeSpec.type, opts.nodePolicy) };
      if (Object.keys(run.ctx._onceUpdates).length > 0) sealed[ONCE_CHANNEL] = run.ctx._onceUpdates;
      if (run.ctx._issueUpdates.length > 0) sealed[ISSUES_CHANNEL] = run.ctx._issueUpdates;
      if (run.ctx._runMemoryUpdates.length > 0) sealed[RUN_MEMORY_CHANNEL] = run.ctx._runMemoryUpdates;
      return (events.redact?.(sealed) ?? sealed) as Record<string, unknown>;
    };
    const finalizeUpdate = (run: NodeRun): Record<string, unknown> => sealUpdate(resultToUpdate(run.res), run);

    // Routers (and any routing-capable node) declare Command.goto destinations via
    // `ends` so LangGraph accepts goto without requiring a duplicate branch edge.
    const recovery = recoveryTargets(spec, nodeSpec, opts.hooks);
    const routeEnds = [...new Set([...collectRouteEnds(nodeSpec), ...nodeRouteTargets(spec, nodeSpec.id, routeNodes), ...nodeToolTargets(spec, nodeSpec.id), ...recovery].map(target => target === "END" ? END : target))];
    const addNodeOpts = routeEnds.length > 0 ? { ends: routeEnds } : undefined;

    const executeNode = async (state: Record<string, unknown>, lgConfig?: LangGraphRunnableConfig) => {
      const runMeta = (runScopeOf(lgConfig)?.meta ?? baseCtx.meta ?? { runId, id: runId, graph: spec.metadata.name, startedAt: "" }) as RunMeta;

      // Graceful pause: park before this node so continueRun can resume it.
      consumePauseContinue(lgConfig);
      const pauseSignal = runScopeOf(lgConfig)?.pauseSignal;
      if (pauseSignal?.aborted) {
        const data = withReplayData(undefined, runScopeOf(lgConfig), nodeSpec.id);
        lgInterrupt({ reason: "paused", __flowgraphPause: true, ...(data !== undefined ? { data } : {}) });
      }

      const lastError = lastErrorOf(state[ISSUES_CHANNEL] as RunIssue[] | undefined, state[ROUTING_CHANNEL]);
      const renderedInput = nsRecord["input"] !== undefined
        ? renderDeep(nsRecord["input"], { state, config: baseCtx.config, run: runMeta, lastError })
        : {};
      // `when` guard — same scope and brace rule as branch edges and router rules
      if (nodeSpec.when) {
        const guardScope = { state, input: renderedInput, config: baseCtx.config ?? {}, run: runMeta, lastError };
        if (!evalGuard(guardExpression(nodeSpec.when), guardScope)) {
          events.emit("node.skipped", { nodeId: nodeSpec.id }, scope);
          return {};
        }
      }

      // node:before — mutate input / veto / route / interrupt
      let inputOverride: unknown;
      if (hooks.has("node:before")) {
        const r = await hooks.run("node:before", { state, run: runMeta, payload: { nodeId: nodeSpec.id, nodeType: nodeSpec.type, input: renderedInput } });
        const c = r.control;
        if (c?.kind === "veto") {
          events.emit("node.skipped", { nodeId: nodeSpec.id, reason: c.reason }, scope);
          return {};
        }
        if (c?.kind === "route") return new Command({ goto: c.to }) as unknown as Record<string, unknown>;
        if (c?.kind === "interrupt") {
          // Interrupt data carries the engine's `__nodeId` / `__agentReplay`; a hook supplies none.
          const data = c.payload && typeof c.payload === "object" && !Array.isArray(c.payload)
            ? withoutReservedKeys(c.payload as Record<string, unknown>)
            : c.payload;
          lgInterrupt({ reason: c.reason, data: withReplayData(data, runScopeOf(lgConfig), nodeSpec.id) });
        }
        inputOverride = r.payload.input;
      }

      // A placed node's events say where it ran (ADR-0020): the planned child before it starts,
      // the actual one (after retries and re-resolution) once it ends.
      const placedScope = (ranCtx?: unknown): typeof scope => {
        if (!remoteExec) return scope;
        const actual = (ranCtx as { _placement?: PlacementInfo } | undefined)?._placement;
        const childThreadId = actual?.childThreadId ?? remoteExec.plannedChildThreadId(runMeta.threadId);
        if (!childThreadId) return scope;
        return { ...scope, placement: { target: actual?.target ?? remoteExec.initialTarget, childThreadId } } as typeof scope;
      };
      events.emit("node.start", { nodeId: nodeSpec.id, type: nodeSpec.type }, placedScope());

      try {
        const run = await runOnce(state, inputOverride, lgConfig);
        // Capture goto before resultToUpdate strips it — routers (and any node
        // returning Command{ goto }) rely on this to drive exclusive routing.
        const nodeGoto =
          "command" in run.res && run.res.command.goto != null
            ? run.res.command.goto
            : undefined;
        let update = finalizeUpdate(run);

        // node:after — mutate output / route
        if (hooks.has("node:after")) {
          const r = await hooks.run("node:after", { state, run: runMeta, payload: { nodeId: nodeSpec.id, nodeType: nodeSpec.type, update } });
          const c = r.control;
          if (c?.kind === "route") {
            events.emit("node.end", { nodeId: nodeSpec.id, update, routed: c.to }, placedScope(run.ctx));
            return new Command({ goto: c.to, update }) as unknown as Record<string, unknown>;
          }
          update = sealUpdate((r.payload.update as Record<string, unknown> | undefined) ?? update, run);
        }

        // state:beforeUpdate — redact / transform the delta before commit
        if (hooks.has("state:beforeUpdate")) {
          const r = await hooks.run("state:beforeUpdate", { state, run: runMeta, payload: { nodeId: nodeSpec.id, nodeType: nodeSpec.type, update } });
          update = sealUpdate((r.payload.update as Record<string, unknown> | undefined) ?? update, run);
        }

        if (nodeGoto != null) {
          events.emit("node.end", { nodeId: nodeSpec.id, update, routed: nodeGoto }, placedScope(run.ctx));
          return new Command({ goto: nodeGoto, update }) as unknown as Record<string, unknown>;
        }

        events.emit("node.end", { nodeId: nodeSpec.id, update }, placedScope(run.ctx));
        return update;
      } catch (err) {
        // Errors no policy may recover: thrown as they are (also for a failed hook retry).
        const screen = (e: unknown): void => {
          if (isInterruptLike(e)) throw e; // let LangGraph handle the suspend
          const failure = flowFailure(e);
          // A `fail` ends the run, except that a subgraph node with `on.error: route:`
          // sends its child's `fail` to that route.
          if (failure && !catchesChildFailure(nodeSpec)) {
            events.emit("node.error", { nodeId: nodeSpec.id, error: failure.reason, code: failure.code }, scope);
            throw failure;
          }
          if (isRoutingFailure(e)) {
            recordGuardError(e, lgConfig);
            throw e;
          }
        };
        screen(err);
        const terminal = flowFailure(err);

        // node:error hooks (fail, continue, route, or retry), then on.error
        const outcome = await applyErrorPolicy(err, {
          nodeId: nodeSpec.id,
          nodeType: nodeSpec.type,
          policy: nodeSpec.on?.error,
          hooks: terminal ? undefined : { bus: hooks, state, run: runMeta, payload: { nodeId: nodeSpec.id, nodeType: nodeSpec.type } },
          retry: async () => {
            // A placed node names its child run by attempt. A hook retry continues the numbering after the
            // attempts the policy used, so it gets a new child id; the numbering is a pure function of the
            // sequence, so a crash re-entry replays the same ids and re-attaches.
            const hookBase = remoteExec ? Math.max(1, nodeRetry?.maxAttempts ?? 1) : 0;
            const retried = await runOnce(state, inputOverride, lgConfig, hookBase);
            const update = finalizeUpdate(retried);
            events.emit("node.end", { nodeId: nodeSpec.id, update }, placedScope(retried.ctx));
            return update;
          },
          screen,
          errorEvent: (decision, info) => ({
            nodeId: nodeSpec.id,
            ...info,
            ...(decision.action === "continue" ? { swallowed: true, ...(decision.source === "policy" ? { policy: "continue" } : {}) } : {}),
            ...(decision.action === "route" ? { routed: decision.to } : {}),
          }),
          swallowed: (decision, info, error) => decision.source === "hook"
            ? { message: `node "${nodeSpec.id}" error was swallowed: ${error.message}`, impact: "The node did not produce its expected result; downstream steps may be incomplete." }
            : { message: `node "${nodeSpec.id}" continued after an error: ${info.message}`, impact: "The node produced no result; subsequent nodes and sibling branches continue." },
          emit: (type, payload) => events.emit(type, payload, scope),
          record: (issue) => appendRunIssue(issueLogRoot(runScopeOf(lgConfig), graphWorkspace), runIssuesKey(runMeta), issue),
        });
        if (outcome.kind === "retried") return outcome.value;
        if (outcome.kind === "continue") return { [ISSUES_CHANNEL]: [outcome.issue] };
        if (outcome.kind === "route") {
          const goto = outcome.source === "policy" && outcome.to === "END" ? END : outcome.to;
          return new Command({ goto, update: { [ISSUES_CHANNEL]: [outcome.issue] } }) as unknown as Record<string, unknown>;
        }
        throw outcome.error;
      }
    };
    const routedNode = exclusiveRouting(nodeSpec.id, recovery.length > 0, executeNode);
    graph.addNode(nodeSpec.id,
      (state: Record<string, unknown>, lgConfig?: LangGraphRunnableConfig) =>
        executionLimit(() => routedNode(state, lgConfig), lgConfig, lgConfig?.signal ?? runSignalOf(lgConfig, baseCtx.signal)),
      addNodeOpts as Parameters<typeof graph.addNode>[2]);
  }

  // Node-as-tool: run a sibling node's logic with the agent-supplied args as
  // its input against the calling agent's state snapshot. Returns the node's
  // raw result (the outputs slug) so the LLM sees clean data, not the update envelope.
  toolWiring.invokeNode = async (id, args, ctx, state = {}) => {
    if (spec.nodes.find((n) => n.id === id)?.type === "map") {
      throw Object.assign(new Error(`node-as-tool: map node "${id}" cannot be called as a tool; put it in a subgraph and call that instead.`), { code: "NODE_TOOL_UNSUPPORTED", retryable: false });
    }
    // Reached only by a tool list the compiler can't see, such as a reusable agent definition.
    const toolInvokeRefusal = compileRegistry.checkToolInvoke(spec.nodes.find((n) => n.id === id) as Record<string, unknown> | undefined);
    if (toolInvokeRefusal) throw new Error(toolInvokeRefusal);
    const target = compiledNodes.get(id);
    if (!target) throw new Error(`node-as-tool: no node "${id}" in this graph.`);
    // Model-chosen arguments become the node's input (and a subgraph's input state).
    const toolArgs = withoutReservedKeys(args ?? {});
    const childCtx = {
      ...ctx,
      nodeId: id,
      _input: toolArgs,
      render(template: string, extra: Record<string, unknown> = {}) {
        const issues = (state[ISSUES_CHANNEL] as RunIssue[] | undefined) ?? [];
        return renderDeep(template, { state, input: toolArgs, config: ctx.config, run: ctx.meta, issues, lastError: lastErrorOf(issues, state[ROUTING_CHANNEL]), ...extra });
      },
      issue(input: IssueInput) {
        const targetType = spec.nodes.find((n) => n.id === id)?.type;
        return ctx.issue({
          ...input,
          nodeId: input.nodeId ?? id,
          ...(targetType && !input.nodeType ? { nodeType: targetType } : {}),
        });
      },
    } as typeof ctx & { _input: Record<string, unknown> };
    // The tool node runs under the calling agent's profiles and its own.
    const targetSpec = spec.nodes.find((n) => n.id === id) as Record<string, unknown> | undefined;
    if (targetSpec) attachNodeSandbox(childCtx, ctx, targetSpec, ctx.workspace);
    const res = await target.run(state, childCtx);
    const update = resultToUpdate(res);
    const outputs = update[OUTPUTS_CHANNEL];
    if (
      outputs != null &&
      typeof outputs === "object" &&
      !Array.isArray(outputs) &&
      id in (outputs as Record<string, unknown>)
    ) {
      return (outputs as Record<string, unknown>)[id];
    }
    return update;
  };

  toolWiring.resolveToolMeta = (id) => {
    const ns = spec.nodes.find((n) => n.id === id);
    if (!ns) return undefined;
    const out: { description?: string; schema?: Record<string, unknown> } = {};
    if (ns.description) out.description = ns.description;
    if (ns.toolInput) out.schema = ns.toolInput as Record<string, unknown>;
    return Object.keys(out).length ? out : undefined;
  };

  // A branch guard that throws fails the run. Record why first, so the run's
  // issues name the edge and the expression next to the error status.
  const recordGuardError = (err: unknown, lgConfig?: LangGraphRunnableConfig): unknown => {
    const runMeta = (runScopeOf(lgConfig)?.meta ?? baseCtx.meta) as RunMeta | undefined;
    const from = isEdgeGuardError(err) ? err.from : isNoMatchError(err) ? err.from : isRouterGuardError(err) ? err.from : undefined;
    if (!isEdgeGuardError(err) && !isNoMatchError(err) && !isRouterGuardError(err)) return err;
    const issue = stampIssue(
      isEdgeGuardError(err)
        ? {
            code: ISSUE_CODE.EDGE_GUARD_ERROR,
            severity: "error",
            message: err.message,
            impact: "The run stopped at this edge instead of taking the default branch or ending.",
            remediation: "Fix the `when` expression, or guard missing values (for example `state.a != null && state.a.b`).",
            detail: { from: err.from, to: err.to, when: err.when },
          }
        : isRouterGuardError(err)
          ? {
              code: ISSUE_CODE.ROUTER_GUARD_ERROR,
              severity: "error",
              message: err.message,
              impact: "The run stopped because a router rule could not be evaluated.",
              remediation: "Fix the `when` expression, or guard missing values (for example `state.a != null && state.a.b`).",
              detail: { when: err.when },
            }
          : {
              code: ISSUE_CODE.NO_MATCH,
              severity: "error",
              message: err.message,
              impact: "The run stopped because no route matched and there is no default.",
            },
      from ? { nodeId: from } : {},
    );
    events.emit("run.issue", issue, from ? { nodeId: from } : {});
    if (runMeta) {
      try { appendRunIssue(issueLogRoot(runScopeOf(lgConfig), graphWorkspace), runIssuesKey(runMeta), issue); } catch { /* the error still fails the run */ }
    }
    return err;
  };

  const edgeScope = (state: Record<string, unknown>, lgConfig?: LangGraphRunnableConfig): GuardScope => ({
    state,
    input: {},
    config: (baseCtx.config ?? {}) as Record<string, unknown>,
    run: (runScopeOf(lgConfig)?.meta ?? baseCtx.meta ?? {}) as Record<string, unknown>,
  });

  // Edges. Router nodes drive exclusive routing via Command{ goto } + `ends`
  // declared from with.routes — skip their static/branch edges so a UI fan-out
  // (`to: [a, b]`) cannot race with the router's decision and run both branches.
  const routerIds = new Set(spec.nodes.filter(declaresRoutes).map((n) => n.id));
  for (const node of spec.nodes) {
    if (recoveryTargets(spec, node, opts.hooks).length === 0) continue;
    routerIds.add(node.id);
    graph.addConditionalEdges((mapJoinById.get(node.id) ?? node.id) as typeof START, (state: Record<string, unknown>, lgConfig?: LangGraphRunnableConfig) => {
      const selected = routedTarget((state[ROUTING_CHANNEL] as Record<string, unknown> | undefined)?.[node.id]);
      let targets: string[];
      try { targets = selected == null ? normalTargets(spec, node.id, edgeScope(state, lgConfig)) : Array.isArray(selected) ? selected : [selected]; }
      catch (err) { throw recordGuardError(err, lgConfig); }
      return targets.map(to => to === "END" ? END : to);
    }, Object.fromEntries([...spec.nodes.map(n => n.id), END].map(id => [id, id])) as Record<string, typeof END>);
  }
  // A subgraph `with.entry`: the child's own START edges are replaced by a jump to the entry. The
  // jump declares those START targets as possible destinations too, so LangGraph still treats the
  // nodes behind them as reachable; it only ever takes the entry.
  if (entry !== undefined) {
    const destinations = new Set<string>([entry]);
    for (const edge of spec.edges) {
      if (Array.isArray(edge.from) || edge.from !== "START") continue;
      const tos = "to" in edge ? (Array.isArray(edge.to) ? edge.to : [edge.to]) : edge.branch.map((b) => b.to);
      for (const to of tos) if (to !== "END") destinations.add(to);
    }
    graph.addConditionalEdges(START, () => entry, Object.fromEntries([...destinations].map((id) => [id, id])) as Record<string, typeof END>);
  }
  for (const edge of spec.edges) {
    const sources = Array.isArray(edge.from) ? edge.from : [edge.from];
    const barrier = Array.isArray(edge.from) && sources.length > 1;
    if (entry !== undefined && !barrier && sources[0] === "START") continue;
    if (!barrier && routerIds.has(sources[0] ?? "")) continue;
    if ("to" in edge) {
      const tos = Array.isArray(edge.to) ? edge.to : [edge.to];
      if (barrier) {
        // Wait on a map's join node so the barrier sees the map finish, not its dispatch.
        const starts = sources.map((id) => mapJoinById.get(id) ?? id);
        // The cast is type-only. `starts` stays an array, which LangGraph compiles as a barrier.
        for (const t of tos) graph.addEdge(starts as unknown as typeof START, (t === "END" ? END : t) as typeof END);
      } else {
        const source = sources[0] ?? "";
        let from: string | typeof START = source === "START" ? START : source;
        if (typeof from === "string" && mapJoinById.has(from)) from = mapJoinById.get(from)!;
        for (const t of tos) graph.addEdge(from as typeof START, (t === "END" ? END : t) as typeof END);
      }
    } else if ("branch" in edge) {
      const source = sources[0] ?? "";
      let from: string | typeof START = source === "START" ? START : source;
      if (typeof from === "string" && mapJoinById.has(from)) from = mapJoinById.get(from)!;
      const branches = edge.branch;
      graph.addConditionalEdges(from as typeof START, (state: Record<string, unknown>, lgConfig?: LangGraphRunnableConfig) => {
        try {
          return selectBranchTarget(source, branches, edgeScope(state, lgConfig));
        } catch (err) {
          throw recordGuardError(err, lgConfig);
        }
      });
    }
  }

  // Warn when parallel fan-out branches target the same lastWrite channel.
  const compileLogger = createLogger(events, spec.metadata.name);
  warnFanInLastWrite(spec, compileLogger);
  for (const d of compileWarnings) compileLogger.warn(`${d.path ?? "providers"}: ${d.message}`, { code: d.code });

  // Checkpointer + store
  const checkpointer = resolveCheckpointer(spec, opts);

  const compileOpts: Record<string, unknown> = {};
  if (checkpointer) compileOpts["checkpointer"] = checkpointer;
  if (store) compileOpts["store"] = store;
  const interruptBefore = [...(spec.runtime?.hitl?.breakpoints?.before ?? []), ...(opts.interruptBefore ?? [])];
  const interruptAfter = [...(spec.runtime?.hitl?.breakpoints?.after ?? []), ...(opts.interruptAfter ?? [])];
  if (interruptBefore.length) compileOpts["interruptBefore"] = interruptBefore;
  if (interruptAfter.length) compileOpts["interruptAfter"] = interruptAfter;
  const compiledLg = graph.compile(compileOpts as Parameters<typeof graph.compile>[0]);

  const defaultPolicy: InterruptPolicy = "fail";

  return {
    spec,
    runId,
    events,
    compiledLg,
    checkpointer,
    hooks,
    baseCtx,
    graphDir,
    interruptBefore,
    interruptAfter,
    defaultPolicy,
    warnings: compileWarnings,
    stateChannelKeys: Object.keys(StateAnnotation.spec),
    compileRegistry,
    ...(dryRun ? { dryRun } : {}),
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The resume value continue sends for a graceful pause. LangGraph hands resume
 * values to a node's interrupts by position, so when the node a pause parked
 * runs again, a gate in it would read a plain `true` as its own answer and pass
 * unasked. The node takes this value first (`consumePauseContinue`), leaving
 * the gate to ask.
 */
const PAUSE_CONTINUE = Object.freeze({ __flowgraphPauseContinue: true });

/** Continue every pending pause, keyed by interrupt id so each lands in its own node's resume list. */
function pauseContinueCommand(pending: ReadonlyArray<{ id?: string }>): Command {
  return new Command({ resume: Object.fromEntries(interruptIds(pending).map((id) => [id, PAUSE_CONTINUE])) });
}

function isPauseContinue(value: unknown): boolean {
  return !!value && typeof value === "object" && (value as { __flowgraphPauseContinue?: unknown }).__flowgraphPauseContinue === true;
}

/** If this task's next resume value is a pause's continue, take it before the node runs. */
function consumePauseContinue(lgConfig: LangGraphRunnableConfig | undefined): void {
  const pad = (lgConfig?.configurable as Record<string, unknown> | undefined)?.["__pregel_scratchpad"] as
    | { interruptCounter?: number; resume?: unknown[] }
    | undefined;
  if (!pad || !Array.isArray(pad.resume) || typeof pad.interruptCounter !== "number") return;
  if (isPauseContinue(pad.resume[pad.interruptCounter + 1])) lgInterrupt({ reason: "paused", __flowgraphPause: true });
}

function isPauseInterrupt(interrupts: InterruptInfo[]): boolean {
  if (interrupts.length === 0) return false;
  return interrupts.every((i) => {
    const value = i.payload as { reason?: string; __flowgraphPause?: boolean } | undefined;
    return (
      value?.__flowgraphPause === true ||
      value?.reason === "paused" ||
      i.reason === "paused"
    );
  });
}

function earliestDeadlineMs(interrupts: InterruptInfo[]): number | undefined {
  let earliest: number | undefined;
  for (const info of interrupts) {
    if (!info.deadlineAt) continue;
    const t = Date.parse(info.deadlineAt);
    if (Number.isNaN(t)) continue;
    if (earliest === undefined || t < earliest) earliest = t;
  }
  return earliest;
}

type WaitTimerMap = Map<string, ReturnType<typeof setTimeout>>;

function clearWaitTimeoutTimer(waitTimeoutTimers: WaitTimerMap, threadId: string): void {
  const timer = waitTimeoutTimers.get(threadId);
  if (timer) {
    clearTimeout(timer);
    waitTimeoutTimers.delete(threadId);
  }
}

function scheduleWaitTimeoutTimer(
  waitTimeoutTimers: WaitTimerMap,
  threadId: string,
  interrupts: InterruptInfo[],
  onFire: () => void,
  now: () => number = Date.now,
  schedule: (fn: () => void, delayMs: number) => unknown = (fn, delayMs) => setTimeout(fn, delayMs),
): void {
  clearWaitTimeoutTimer(waitTimeoutTimers, threadId);
  const deadline = earliestDeadlineMs(interrupts);
  if (deadline === undefined) return;
  const delay = Math.min(2 ** 31 - 1, Math.max(0, deadline - now()));
  const timer = schedule(() => {
    waitTimeoutTimers.delete(threadId);
    onFire();
  }, delay);
  (timer as { unref?: () => void } | undefined)?.unref?.();
  waitTimeoutTimers.set(threadId, timer as ReturnType<typeof setTimeout>);
}

function namespacedRunnableConfig(
  lgConfig: LangGraphRunnableConfig | undefined,
  itemId: string,
): LangGraphRunnableConfig | undefined {
  if (!lgConfig) return undefined;
  const prev = (lgConfig.configurable ?? {}) as Record<string, unknown>;
  const prevNs = typeof prev["checkpoint_ns"] === "string" ? prev["checkpoint_ns"] : "";
  return {
    ...lgConfig,
    configurable: {
      ...prev,
      checkpoint_ns: prevNs ? `${prevNs}|${itemId}` : itemId,
    },
  };
}

function buildInvokeConfig(
  threadId: string,
  spec: GraphSpec,
  checkpointId?: string,
): Record<string, unknown> {
  const recursionLimit = spec.runtime?.recursionLimit ?? 1000;
  return {
    configurable: {
      thread_id: threadId,
      ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
    },
    ...(recursionLimit ? { recursionLimit } : {}),
  };
}

function memoryCheckpointer(spec: GraphSpec, opts: CompileOptions): BaseCheckpointSaver {
  return new FlowgraphMemorySaver(
    resolveCheckpointRetention(spec.runtime?.checkpoint?.retention, opts.checkpointRetention),
  );
}

function resolveCheckpointer(spec: GraphSpec, opts: CompileOptions): BaseCheckpointSaver | undefined {
  // Explicit object instance wins
  if (opts.checkpointer && typeof opts.checkpointer === "object") {
    return opts.checkpointer;
  }
  const enabled = spec.runtime?.checkpoint?.enabled !== false;
  if (!enabled) return undefined;
  if (opts.checkpointer === "none") return undefined;
  // An explicit caller choice of "memory" (tests, ephemeral runs) is not a silent fallback.
  if (opts.checkpointer === "memory") return memoryCheckpointer(spec, opts);

  const backend = spec.runtime?.checkpoint?.backend ?? "memory";
  if (backend === "memory") return memoryCheckpointer(spec, opts);
  if (backend === "postgres" || backend === "sqlite") {
    throw new Error(
      `runtime.checkpoint.backend "${backend}" requires passing a checkpointer instance to compileGraph ` +
        `(the CLI wires sqlite/postgres from runtime.checkpoint.path / DATABASE_URL). ` +
        `Silent in-memory fallback is not allowed.`,
    );
  }
  throw new Error(`Unknown checkpoint backend "${String(backend)}".`);
}

/** Host-provided memory for `CompileOptions.memory`. */
export interface MemoryHostOptions {
  backend: MemoryBackend;
  /** Org/project/user for scope tuples. Default org "local", project "local", no user. */
  identity?: MemoryIdentity | undefined;
  /**
   * Undo journal and org proposal store. With a journal every `memory.write`
   * event carries an `undoId`; with a proposal store the builtin agent tools
   * queue org-scope writes for review instead of applying them.
   */
  review?: MemoryReviewHooks | undefined;
}

function memoryUnavailable(what: string, checkpoint: string | undefined, hostHint?: string): MemoryError {
  const tail =
    `Silent in-memory fallback is not allowed — use runtime.memory.backend: memory for an ephemeral store in tests.`;
  if (hostHint) {
    return new MemoryError("MEMORY_BACKEND_UNAVAILABLE", `${what} needs a durable memory backend, and this host has none configured. ${hostHint} ${tail}`);
  }
  if (checkpoint === "sqlite" || checkpoint === "postgres") {
    // The graph already has a durable checkpointer; what's missing is a host-provided memory backend.
    const hint =
      checkpoint === "postgres"
        ? `Run it with the flowgraph CLI (memory then lives in the checkpoint database), or pass CompileOptions.memory ` +
          `(e.g. openPostgresBackend(url).memory from @flowgraph/checkpoint-postgres). `
        : `Run it with the flowgraph CLI (memory then lives in the checkpoint database), or pass CompileOptions.memory ` +
          `(e.g. openSqliteBackend(path).memory from @flowgraph/checkpoint-sqlite). `;
    return new MemoryError(
      "MEMORY_BACKEND_UNAVAILABLE",
      `${what} needs a memory backend for its ${checkpoint} checkpointer, and this host provided none. ${hint}${tail}`,
    );
  }
  return new MemoryError(
    "MEMORY_BACKEND_UNAVAILABLE",
    `${what} needs a durable checkpointer; set runtime.checkpoint.backend: sqlite ` +
      `(the CLI then stores memory in the checkpoint database), or pass CompileOptions.memory. ${tail}`,
  );
}

/**
 * Resolve the memory runtime and the legacy `ctx.store` for a compile.
 *
 * ctx.store: an injected BaseStore instance wins (documented as unscoped);
 * otherwise a graph-scoped adapter over the memory runtime's backend.
 * ctx.memory: only when runtime.memory is declared.
 */
function resolveMemory(
  spec: GraphSpec,
  opts: CompileOptions,
): { runtime: MemoryRuntime | undefined; store: BaseStore | undefined } {
  const memCfg = spec.runtime?.memory as RuntimeMemoryConfig | undefined;
  const exposeMemory = !!memCfg;
  const injectedStore = opts.store && typeof opts.store === "object" ? opts.store : undefined;

  let runtime: MemoryRuntime | undefined;
  const m = opts.memory;
  if (m instanceof MemoryRuntime) {
    // Embedded subgraph: share the root graph's runtime (scopes, bindings, backend).
    runtime = m;
  } else {
    const ephemeralOk = m === "ephemeral" || opts.store === "memory";
    const host: MemoryHostOptions | undefined =
      m && typeof m === "object" ? ("backend" in m ? (m as MemoryHostOptions) : { backend: m as MemoryBackend }) : undefined;
    const graph = spec.metadata.name;
    const wantsDurable = !!memCfg && (memCfg.backend ?? "checkpoint") === "checkpoint";
    const fallbackIdentity = opts.memoryIdentity ?? LOCAL_MEMORY_IDENTITY;
    const ephemeral = () =>
      createEphemeralMemoryRuntime(graph, { config: memCfg, exposeMemory, identity: host?.identity ?? fallbackIdentity, review: host?.review });
    if (memCfg?.backend === "memory") {
      runtime = ephemeral();
    } else if (host && exposeMemory) {
      // Only graphs that opt into durable memory (runtime.memory) land in the
      // host backend; a plain graph keeps its process-local ctx.store as before.
      runtime = new MemoryRuntime({
        backend: host.backend,
        identity: host.identity ?? fallbackIdentity,
        graph,
        config: memCfg,
        exposeMemory,
        review: host.review,
      });
    } else if (wantsDurable && !ephemeralOk) {
      const ck = spec.runtime?.checkpoint;
      const ckBackend = ck && ck.enabled !== false ? (ck.backend ?? "memory") : undefined;
      throw memoryUnavailable("runtime.memory", ckBackend, opts.memoryUnavailableHint);
    } else if (opts.legacyStoreBackend && !exposeMemory) {
      runtime = new MemoryRuntime({
        backend: opts.legacyStoreBackend,
        identity: host?.identity ?? fallbackIdentity,
        graph,
        config: memCfg,
        exposeMemory: false,
      });
    } else {
      runtime = ephemeral();
    }
  }

  let store: BaseStore | undefined;
  if (injectedStore) store = injectedStore;
  else if (opts.store === "none") store = undefined;
  else store = runtime?.legacyStore();
  return { runtime, store };
}

/** Reserved channels each node type writes itself; every other node's write to them is dropped. */
const OWNED_RESERVED: Readonly<Record<string, readonly string[]>> = {
  service: [SERVICES_CHANNEL],
  worktree: [WORKTREES_CHANNEL],
  hitl: [GATE_HISTORY_CHANNEL],
};
const ENGINE_CHANNELS: ReadonlySet<string> = new Set([...RESERVED_STATE_CHANNELS, "__interrupt__"]);

/**
 * Drop reserved channels from a node's update unless its type owns them
 * (service → `__services`, worktree → `__worktrees`).
 * Engine channels are always dropped otherwise, so a function, router,
 * subgraph merge or output mapping can never plant service commands,
 * worktree paths or replayed tool results. Under a policy, every other `__`
 * name is dropped too.
 */
function dropUnownedReserved(
  update: Record<string, unknown>,
  nodeType: string,
  policy: NodePolicy | undefined,
): Record<string, unknown> {
  const owned = OWNED_RESERVED[nodeType] ?? [];
  let out: Record<string, unknown> | undefined;
  for (const k of Object.keys(update)) {
    if (!isReservedChannel(k) || owned.includes(k)) continue;
    if (!ENGINE_CHANNELS.has(k) && !policy) continue;
    out ??= { ...update };
    delete out[k];
  }
  return out ?? update;
}

/**
 * A node decided `remote` (ADR-0020). A `subgraph` keeps its own run(): it reads `BuildContext.remote`
 * and swaps only the child invocation, so input seeding and merge-back are the in-process ones.
 * Any other node runs as a one-node child graph; its `outputs.<id>` is taken as the node's result
 * and its own `output` mapping (auto-save, `to`, `map`) is applied here, as the node would in-process.
 */
function placeRemotely(
  built: ReturnType<NodeFactory["build"]>,
  nodeSpec: NodeSpec,
  config: unknown,
  remote: RemoteNodeExecutor,
): ReturnType<NodeFactory["build"]> {
  // A timeout aborts the attempt's signal; the executor then cancels the child.
  const capabilities = { ...built.capabilities, stopsOnTimeout: true };
  if (nodeSpec.type === "subgraph") return { ...built, capabilities };
  return {
    ...built,
    capabilities,
    async run(state, ctx) {
      const input = (ctx as NodeRunContext & { _input?: Record<string, unknown> })._input ?? {};
      // `execute` stages the artifacts in `input` to the worker; the node's output is fetched back
      // (ADR-0020 section 10), and only that: other files the child wrote stay on the worker.
      const final = await remote.execute({ ctx, spec: wrapperSpecForNode(nodeSpec, input), input, wrapper: true });
      const outputs = final["outputs"];
      const returned = outputs != null && typeof outputs === "object" ? (outputs as Record<string, unknown>)[nodeSpec.id] : undefined;
      const raw = await remote.stageOut(ctx, returned);
      const scope = { state, input, config: ctx.config, run: ctx.meta };
      return { update: applyOutput((config as { output?: OutputMapping } | undefined)?.output, raw, { nodeId: nodeSpec.id, scope }) };
    },
  };
}

function resultToUpdate(result: NodeResult): Record<string, unknown> {
  if ("update" in result) return result.update;
  if ("command" in result) return result.command.update ?? {};
  if ("interrupt" in result) throw new Error(`HITL interrupt: ${result.interrupt.reason}`);
  return {};
}

/** Collect Command.goto destinations declared on a router node's `with.routes`. */
/** A router, or a `hitl` that routes on the human's answer (`with.routes`). */
function declaresRoutes(nodeSpec: { type: string; with?: unknown }): boolean {
  if (nodeSpec.type === "router") return true;
  if (nodeSpec.type !== "hitl") return false;
  return hitlRoutesOnAnswer((nodeSpec.with ?? {}) as Record<string, unknown>);
}

function collectRouteEnds(nodeSpec: { type: string; with?: unknown }): string[] {
  if (nodeSpec.type === "hitl") {
    return hitlRouteTargets((nodeSpec.with ?? {}) as Record<string, unknown>).map((to) =>
      to === "END" ? END : to,
    );
  }
  if (nodeSpec.type !== "router") return [];
  const withBlock = (nodeSpec.with ?? {}) as Record<string, unknown>;
  const routes = withBlock["routes"];
  if (!Array.isArray(routes)) return [];
  const ends = new Set<string>();
  for (const raw of routes) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const to = (raw as Record<string, unknown>)["to"];
    if (typeof to === "string" && to.trim()) {
      ends.add(to === "END" ? END : to);
    }
  }
  return [...ends];
}

function isInterruptLike(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false;
  const name = (err as { name?: string }).name ?? "";
  return name === "GraphInterrupt" || name === "NodeInterrupt" || "lg_interrupt" in err;
}

function isAbortFailure(err: unknown, signal?: AbortSignal): boolean {
  if (isInterruptLike(err)) return false;
  if (signal?.aborted) return true;
  if (err != null && typeof err === "object") {
    const name = (err as { name?: string }).name ?? "";
    if (name === "AbortError") return true;
  }
  return false;
}

const INTERRUPT_ID = /^[0-9a-f]{32}$/;

function interruptIds(pending: ReadonlyArray<{ id?: string }>): string[] {
  return pending.map((it) => it.id ?? "").filter((id) => INTERRUPT_ID.test(id));
}

/** True when every key is a pending 32-hex interrupt id. */
function isKeyedResumeMap(value: unknown, pending: ReadonlyArray<{ id?: string }>): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value as object);
  if (keys.length === 0) return false;
  const ids = new Set(interruptIds(pending));
  return keys.every((key) => ids.has(key));
}

function resumeValueRequiredError(threadId: string): Error & { code: "RESUME_VALUE_REQUIRED" } {
  const err = new Error(
    `resume() on thread "${threadId}" needs a value for its pending interrupt; pass resume: false or null to deny.`,
  ) as Error & { code: "RESUME_VALUE_REQUIRED" };
  err.code = "RESUME_VALUE_REQUIRED";
  return err;
}

function resumeMapRequiredError(threadId: string, count: number): Error & { code: "RESUME_MAP_REQUIRED" } {
  const err = new Error(
    `resume() on thread "${threadId}" has ${count} pending interrupts; pass a map keyed by interrupt id, for example { "<id>": value }.`,
  ) as Error & { code: "RESUME_MAP_REQUIRED" };
  err.code = "RESUME_MAP_REQUIRED";
  return err;
}

function resumeUnknownKeysError(threadId: string, keys: string[]): Error & { code: "RESUME_MAP_REQUIRED" } {
  const listed = keys.map((key) => JSON.stringify(key)).join(", ");
  const err = new Error(
    `resume() on thread "${threadId}" has unknown or extra interrupt id(s): ${listed}.`,
  ) as Error & { code: "RESUME_MAP_REQUIRED" };
  err.code = "RESUME_MAP_REQUIRED";
  return err;
}

/** Keys of a resume map that are not pending interrupt ids, when the value looks keyed. */
function unknownResumeKeys(value: unknown, pending: ReadonlyArray<{ id?: string }>): string[] | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const keys = Object.keys(value as object);
  if (!keys.some((key) => INTERRUPT_ID.test(key))) return undefined;
  const ids = new Set(interruptIds(pending));
  return keys.filter((key) => !ids.has(key));
}

/**
 * Throw when `value` cannot resume the pending interrupts (a missing value,
 * a truthy unkeyed answer with several gates, or unknown / extra keys).
 */
export function assertResumeValue(
  value: unknown,
  pending: ReadonlyArray<{ id?: string; value?: unknown; payload?: unknown }>,
  threadId: string,
): void {
  if (value === undefined && interruptIds(pending).length > 0) throw resumeValueRequiredError(threadId);
  resumeCommand(value, pending, threadId);
}

/** Overdue interrupts take the timeout; the caller's answers for the rest are kept. */
function mergeTimeoutResume(
  payload: Record<string, unknown> | Command | null,
  expired: Command,
): Command {
  const overdue = (expired.resume && typeof expired.resume === "object" && !Array.isArray(expired.resume)
    ? (expired.resume as Record<string, unknown>)
    : {}) as Record<string, unknown>;
  const caller =
    payload instanceof Command && payload.resume && typeof payload.resume === "object" && !Array.isArray(payload.resume)
      ? (payload.resume as Record<string, unknown>)
      : {};
  return new Command({ resume: { ...caller, ...overdue } });
}

/**
 * The interrupt ids a resume Command will answer: the keys of a keyed map, or
 * every pending id when the value is a single unkeyed answer.
 */
/**
 * The pending gates this resume answers with the timeout result (`{ timedOut: true }`)
 * that have a deadline: the engine's own expiry, or a host that expired them itself.
 */
function expiredGates(
  payload: Record<string, unknown> | Command | null,
  pending: ReadonlyArray<{ id?: string; value?: unknown }>,
): InterruptInfo[] {
  if (!(payload instanceof Command)) return [];
  const value = payload.resume;
  const keyed = isKeyedResumeMap(value, pending);
  return pending
    .map(toInterruptInfo)
    .filter((info) => info.deadlineAt !== undefined && info.id)
    .filter((info) => isGateTimeout(keyed ? (value as Record<string, unknown>)[info.id] : pending.length === 1 ? value : undefined, true));
}

function resumeAnswerIds(
  payload: Record<string, unknown> | Command | null,
  pending: ReadonlyArray<{ id?: string }>,
): string[] {
  if (!(payload instanceof Command)) return [];
  const value = payload.resume;
  if (isKeyedResumeMap(value, pending)) return Object.keys(value);
  return interruptIds(pending);
}

/**
 * Resume the pending interrupts with one answer. LangGraph drops a falsy
 * `resume` (`false`, `0`, `""`, `null`, `undefined`) as empty input, so a
 * falsy answer is sent per interrupt id instead, which it applies as given.
 * A truthy unkeyed value with several interrupts pending is refused so it
 * cannot be applied to every gate.
 */
/** Keyed resume answers a dry-run fixture gives for these interrupts, or undefined when it answers none. */
function dryRunGateAnswers(dryRun: DryRun, interrupts: readonly InterruptInfo[]): Record<string, unknown> | undefined {
  const answers: Record<string, unknown> = {};
  for (const info of interrupts) {
    const data = (info.payload as { data?: { __nodeId?: unknown; validationError?: unknown } } | undefined)?.data;
    const nodeId = data?.__nodeId;
    if (!info.id || typeof nodeId !== "string" || data?.validationError !== undefined) continue;
    const answer = dryRun.nextAnswer(nodeId);
    if (answer) answers[info.id] = answer.value;
  }
  return Object.keys(answers).length > 0 ? answers : undefined;
}

function resumeCommand(value: unknown, pending: ReadonlyArray<{ id?: string; value?: unknown; payload?: unknown }>, threadId: string): Command {
  const unknown = unknownResumeKeys(value, pending);
  if (unknown && unknown.length > 0) throw resumeUnknownKeysError(threadId, unknown);
  const budget = pending.filter(isBudgetInterrupt);
  const denied = (answer: unknown) => answer !== true && !(answer && typeof answer === "object" && (answer as { approved?: unknown }).approved === true);
  if (isKeyedResumeMap(value, pending)) {
    const denial = budget.find(it => it.id && Object.hasOwn(value, it.id) && denied(value[it.id]));
    // The UI presents all budget waits as one run-level decision. Denying it
    // rejects every queued paid call; other human gates keep their own answers.
    return new Command({ resume: denial ? { ...value, ...Object.fromEntries(budget.map(it => [it.id!, value[denial.id!]])) } : value });
  }
  const ids = interruptIds(pending);
  if (budget.length === pending.length && budget.length > 0 && value !== undefined) {
    // Approving the displayed gate admits one call, never the whole fan-out.
    const selected = denied(value) ? budget : budget.slice(0, 1);
    return new Command({ resume: Object.fromEntries(selected.map(it => [it.id!, value])) });
  }
  if (ids.length > 1 && value) throw resumeMapRequiredError(threadId, ids.length);
  if (value) return new Command({ resume: value });
  if (ids.length > 0) {
    return new Command({ resume: Object.fromEntries(ids.map((id) => [id, value])) });
  }
  return new Command({ resume: value });
}

function extractInterrupts(result: Record<string, unknown>): InterruptInfo[] {
  const raw = result["__interrupt__"];
  if (!Array.isArray(raw)) return [];
  return coalesceBudgetInterrupts(raw.map((it) => toInterruptInfo(it as { id: string; value?: unknown })));
}

function isBudgetInterrupt(it: { value?: unknown; payload?: unknown }): boolean {
  const payload = (it.value ?? it.payload) as { data?: { budgetGate?: boolean } } | undefined;
  return payload?.data?.budgetGate === true;
}

function coalesceBudgetInterrupts(interrupts: InterruptInfo[]): InterruptInfo[] {
  let shown = false;
  return interrupts.filter(it => {
    if (!isBudgetInterrupt(it)) return true;
    if (shown) return false;
    shown = true;
    return true;
  });
}

function toInterruptInfo(it: { id?: string; value?: unknown }): InterruptInfo {
  const value = it.value as
    | {
        reason?: string;
        kind?: InterruptInfo["kind"];
        data?: { choices?: string[]; deadlineAt?: string };
        deadlineAt?: string;
      }
    | undefined;
  // Replay attachments stay in private checkpoints, never in public payloads.
  let payload = it.value;
  if (value && typeof value === "object" && value.data && typeof value.data === "object") {
    const { __agentReplay: _replay, ...data } = value.data as Record<string, unknown>;
    payload = { ...value, data };
  }
  const info: InterruptInfo = { id: it.id ?? "", payload, kind: "approval" };
  if (value && typeof value === "object") {
    if (typeof value.reason === "string") info.reason = value.reason;
    if (value.kind) info.kind = value.kind;
    const choices = value.data?.choices;
    if (Array.isArray(choices) && choices.length > 0) info.choices = choices;
    const deadline = value.data?.deadlineAt ?? value.deadlineAt;
    if (typeof deadline === "string") info.deadlineAt = deadline;
    const remindAt = (value.data as { remindAt?: unknown } | undefined)?.remindAt;
    if (Array.isArray(remindAt) && remindAt.every((r) => typeof r === "string")) info.remindAt = [...remindAt];
    const v = resumeValidationInfo(value);
    if (v) {
      info.validationError = v.validationError;
      info.attempt = v.attempt;
      info.maxAttempts = v.maxAttempts;
      if (v.exhausted) info.exhausted = true;
    }
  }
  return info;
}

/** An interrupt raised by a `wait` node (until / signal / webhook). */
function isWaitInterrupt(info: InterruptInfo): boolean {
  const mode = (info.payload as { data?: { mode?: unknown } } | undefined)?.data?.mode;
  return mode === "until" || mode === "signal" || mode === "webhook";
}

function isWebhookInterrupt(info: InterruptInfo): boolean {
  const payload = info.payload as { data?: { mode?: string } } | undefined;
  return payload?.data?.mode === "webhook";
}

function webhookNodeIdFromInterrupt(info: InterruptInfo): string | undefined {
  const payload = info.payload as { data?: { __nodeId?: string } } | undefined;
  const tagged = payload?.data?.__nodeId;
  if (typeof tagged === "string" && tagged) return tagged;
  // Fall back to interrupt id when it looks like a node id (LangGraph often uses the node id).
  if (info.id && !info.id.includes(":")) return info.id;
  return undefined;
}

function setWebhookUrlOnInterrupt(info: InterruptInfo, url: string): void {
  const payload = info.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const obj = payload as Record<string, unknown>;
  const existing = obj["data"];
  const data =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  data["webhookUrl"] = url;
  obj["data"] = data;
}

/** Reattach listening URLs from the in-process route registry (e.g. getState). */
function enrichInterruptsWithWebhookUrls(interrupts: InterruptInfo[], threadId: string): void {
  for (const info of interrupts) {
    if (!isWebhookInterrupt(info)) continue;
    const route = getWebhookRoute(threadId, webhookNodeIdFromInterrupt(info), info.id);
    if (route?.url) setWebhookUrlOnInterrupt(info, route.url);
  }
}

async function attachWebhookUrls(
  interrupts: InterruptInfo[],
  opts: {
    threadId: string;
    graphSpec: GraphSpec;
    executeInvoke: (
      payload: Record<string, unknown> | Command | null,
      runOpts: RunOptions | ResumeOptions | ContinueOptions,
      mode: ExecuteMode,
      overrides?: InvokeOverrides,
    ) => Promise<RunResult>;
    signal?: AbortSignal;
    sinks?: EventSink[];
    nodePolicy?: NodePolicy | undefined;
  },
): Promise<void> {
  // Never listen on a host port for a graph whose policy refuses inbound webhooks.
  if (opts.nodePolicy?.blockInboundWebhooks) return;
  const webhookInterrupts = interrupts.filter(isWebhookInterrupt);
  if (webhookInterrupts.length === 0) return;

  const serverCfg = (opts.graphSpec.runtime as { webhookServer?: WebhookServerConfig } | undefined)
    ?.webhookServer;
  const info = await ensureWebhookServer(serverCfg);

  for (const interrupt of webhookInterrupts) {
    const nodeId = webhookNodeIdFromInterrupt(interrupt) ?? "unknown";
    const payload = interrupt.payload as { data?: { schema?: Record<string, unknown> } } | undefined;
    const schema = payload?.data?.schema;
    const existing = getWebhookRoute(opts.threadId, nodeId, interrupt.id);
    const url = existing?.url ?? buildWebhookUrl(info.host, info.port, opts.threadId, nodeId, interrupt.id);
    setWebhookUrlOnInterrupt(interrupt, url);
    if (existing) continue;

    const onAbort = () => unregisterWebhookRoute(opts.threadId);
    if (opts.signal) {
      if (opts.signal.aborted) {
        unregisterWebhookRoute(opts.threadId);
        continue;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    void registerWebhookRoute({
      threadId: opts.threadId,
      nodeId,
      interruptId: interrupt.id,
      url,
      ...(schema ? { schema } : {}),
      ...(serverCfg?.token ? { token: serverCfg.token } : {}),
      resume: async (body) => {
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        const result = await opts.executeInvoke(
          new Command({ resume: { [interrupt.id]: body } }),
          {
            threadId: opts.threadId,
            resume: body,
            onInterrupt: "fail",
            ...(opts.sinks ? { sinks: opts.sinks } : {}),
          },
          "resume",
          { preserveWebhookRoutes: true },
        );
        return {
          status: result.status,
          ...(result.error ? { error: result.error.message } : {}),
        };
      },
    });
  }
}

function stripReserved(state: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state)) {
    if (isReservedChannel(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Run registered run-end lifecycle hooks (e.g. service termination, worktree cleanup). */
/** @internal Exported for tests. */
export async function maybeTerminateServices(
  spec: GraphSpec,
  threadId: string,
  state?: Record<string, unknown>,
  policy?: NodePolicy,
  reg: NodeRegistry = registry,
): Promise<void> {
  await reg.runEndHooks({ spec, threadId, state, policy });
}

// A subgraph's (and a spawned child run's) nodes inherit the calling node's profiles.
registry.registerSubgraphContextSymbol(NODE_SANDBOX);

/** What a graph's base context carries for sandbox profiles (see sandbox/profile.ts). */
interface GraphSandboxes {
  named: Record<string, import("@flowgraph/spec").SandboxProfile> | undefined;
  isHostFree: (type: string) => boolean;
}

/**
 * Give a node context its sandbox stack: what it inherited (a subgraph's
 * profiles, or the calling agent's for a node run as a tool) plus the node's
 * own `sandbox`. Refuses a node type that cannot honor a profile.
 */
function attachNodeSandbox(
  ctx: object,
  inheritedFrom: object,
  nodeSpec: Record<string, unknown>,
  workspace: string,
): ResolvedSandbox[] {
  const graph = (inheritedFrom as Record<symbol, unknown>)[GRAPH_SANDBOXES] as GraphSandboxes | undefined;
  const nodeId = String(nodeSpec["id"]);
  const stack = nodeSandboxStack(sandboxesOf(inheritedFrom), nodeSpec["sandbox"], graph?.named, workspace, nodeId);
  assertSandboxSupported(stack, String(nodeSpec["type"]), nodeId, graph?.isHostFree ?? ((t) => registry.isUntrustedSafe(t)));
  if (stack.length > 0) (ctx as Record<symbol, unknown>)[NODE_SANDBOX] = stack;
  else delete (ctx as Record<symbol, unknown>)[NODE_SANDBOX];
  return stack;
}

function buildNodeCtx(
  nodeSpec: Record<string, unknown>,
  state: Record<string, unknown>,
  base: Partial<RunContext>,
  events: EventBus,
  workspace: string,
  attempt: number,
  inputOverride?: unknown,
  lgConfig?: LangGraphRunnableConfig,
  usePinnedWorkspace = true,
  timeout?: string,
) {
  // Embedded subgraphs have no run of their own: their nodes report the
  // top graph's run and thread (from the run scope in the invoke config).
  const runScope = runScopeOf(lgConfig);
  const meta = (runScope?.meta ?? base.meta) as RunMeta | undefined;
  const scope = { state, config: base.config ?? {}, run: meta ?? {}, lastError: lastErrorOf(state[ISSUES_CHANNEL] as RunIssue[] | undefined, state[ROUTING_CHANNEL]) };
  // Rendered `input` and node:before replacements alike lose `__` keys.
  const _input = withoutReservedKeys(
    inputOverride
      ?? (nodeSpec["input"] !== undefined ? renderDeep(nodeSpec["input"], scope) : {}),
  ) as Record<string, unknown>;

  const nodeId = String(nodeSpec["id"]);
  const nodeType = String(nodeSpec["type"]);
  const onceState = (state[ONCE_CHANNEL] as Record<string, unknown> | undefined) ?? {};
  const _onceUpdates: Record<string, unknown> = {};
  const existingIssues = (state[ISSUES_CHANNEL] as RunIssue[] | undefined) ?? [];
  const _issueUpdates: RunIssue[] = [];
  const _runMemoryUpdates: RunMemoryOp[] = [];
  const seenIssueKeys = new Set(existingIssues.map((i) => issueDedupeKey(i)));
  const parentSpanId = typeof nodeSpec["__parentSpanId"] === "string" ? nodeSpec["__parentSpanId"] : undefined;

  const executionWorkspace=runScope?.replayWorkspace??(usePinnedWorkspace ? runScope?.workspace : undefined)??workspace;
  let resolvedWorkspace = executionWorkspace;
  const wsTpl = nodeSpec["workspace"];
  if (typeof wsTpl === "string" && wsTpl.trim()) {
    const rendered = String(renderDeep(wsTpl, { ...scope, input: _input }));
    resolvedWorkspace = path.isAbsolute(rendered) ? rendered : path.resolve(executionWorkspace, rendered);
    if(runScope?.replayWorkspace){const relative=path.relative(executionWorkspace,resolvedWorkspace);if(relative.startsWith("..")||path.isAbsolute(relative))throw Object.assign(new Error(`Node "${nodeId}" workspace escapes the historical replay directory`),{code:"REPLAY_WORKSPACE_ESCAPE",retryable:false});}
  }

  const runLogger = (base as RunContext).logger ?? { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  const logger = runLogger.scoped?.({ nodeId, nodeType, ...(parentSpanId ? { parentSpanId } : {}) }) ?? runLogger;

  const ctx: NodeRunContext & {
    _input: Record<string, unknown>;
    _onceUpdates: Record<string, unknown>;
    _issueUpdates: RunIssue[];
    _runMemoryUpdates: RunMemoryOp[];
    _lgConfig?: LangGraphRunnableConfig;
  } = {
    ...(base as RunContext),
    accounting: runScope?.accounting,
    meta: (meta ?? { runId: "", graph: "", startedAt: "" }) as RunContext["meta"],
    secrets: base.secrets!,
    events,
    logger,
    workspace: resolvedWorkspace,
    artifactRoot: runScope?.replayWorkspace ?? runScope?.workspace ?? workspace,
    nodeId,
    nodeType,
    attempt,
    ...(timeout ? { timeout } : {}),
    _input,
    _onceUpdates,
    _issueUpdates,
    _runMemoryUpdates,
    render(template: string, extra: Record<string, unknown> = {}) {
      const issues = [...existingIssues, ..._issueUpdates];
      return renderDeep(template, {
        state,
        input: _input,
        config: base.config,
        run: meta,
        issues,
        lastError: lastErrorOf(existingIssues, state[ROUTING_CHANNEL]),
        ...extra,
      });
    },
    emit(type, data) { events.emit(type, data, { nodeId, nodeType, ...(parentSpanId ? { parentSpanId } : {}) }); },
    get resumeInfo() { return runScope?.resume?.current; },
    interrupt<T = unknown>(payload: { reason: string; data?: unknown; kind?: import("./context.js").InterruptKind }): T {
      // `__` keys in interrupt data are the engine's (`__nodeId`, `__agentReplay`);
      // drop any the node or graph author put there before adding ours.
      const data =
        payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)
          ? { ...withoutReservedKeys(payload.data as Record<string, unknown>), __nodeId: nodeId }
          : { ...(payload.data !== undefined ? { value: payload.data } : {}), __nodeId: nodeId };
      preserveInterruptDeadline(runScope, nodeId, data);
      const savedReplay = replayAttachment(runScope, nodeId);
      if (savedReplay) (data as Record<string, unknown>)["__agentReplay"] = savedReplay;
      const tagged = { ...payload, data };
      return lgInterrupt(events.redact?.(tagged) ?? tagged) as T;
    },
    async once<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
      const scopedKey = `${nodeId}:${key}`;
      if (scopedKey in onceState) return onceState[scopedKey] as T;
      const value = await fn();
      _onceUpdates[scopedKey] = value;
      return value;
    },
    issue(input: IssueInput): RunIssue {
      const stamped = stampIssue((events.redact?.(input) ?? input) as IssueInput, { nodeId, nodeType });
      const key = issueDedupeKey(stamped);
      if (seenIssueKeys.has(key)) return stamped;
      seenIssueKeys.add(key);
      _issueUpdates.push(stamped);
      events.emit("run.issue", stamped, { nodeId, nodeType });
      try {
        appendRunIssue(
          issueLogRoot(runScope, workspace),
          runIssuesKey({
            ...(meta?.threadId ? { threadId: meta.threadId } : {}),
            ...(meta?.runId ? { runId: meta.runId } : {}),
          }),
          stamped,
        );
      } catch (err) {
        logger.warn("failed to append run issue", { reason: err instanceof Error ? err.message : String(err) });
      }
      return stamped;
    },
  };
  attachNodeSandbox(ctx, base, nodeSpec, resolvedWorkspace);
  if (lgConfig !== undefined) ctx._lgConfig = lgConfig;
  const signal = runSignalOf(lgConfig, base.signal);
  if (signal !== undefined) ctx.signal = signal;
  else delete ctx.signal;
  // Run memory: the thread's checkpointed scratchpad. Writes land in this
  // attempt's overlay at once and reach the channel with the node's update.
  const runMemory = createRunMemory(
    state[RUN_MEMORY_CHANNEL] as RunMemoryState | undefined,
    (op) => _runMemoryUpdates.push((events.redact?.(op) ?? op) as RunMemoryOp),
    nodeId,
  );
  (ctx as unknown as Record<symbol, unknown>)[RUN_MEMORY] = runMemory;
  const memoryRuntime = (base as Record<symbol, unknown>)[MEMORY_RUNTIME] as MemoryRuntime | undefined;
  let durableMemory: ScopedMemory | undefined;
  if (memoryRuntime?.exposeMemory) {
    const conf = (lgConfig?.configurable ?? {}) as Record<string, unknown>;
    const threadId = typeof conf["thread_id"] === "string" ? conf["thread_id"] : meta?.threadId;
    durableMemory = memoryRuntime.memoryForConfig(lgConfig, nodeId, {
      runId: meta?.runId,
      threadId,
      onWrite: (w) => ctx.emit("memory.write", { nodeId, ...w }),
    });
  }
  // ctx.memory stays absent without runtime.memory (code checks for it to
  // detect long-term memory); memoryOf(ctx) reaches run memory either way.
  if (durableMemory) ctx.memory = nodeMemory(durableMemory, runMemory, ctx);
  return ctx;
}

export function resolveGraphWorkspace(spec: GraphSpec, graphDir: string): string {
  const raw = spec.runtime?.workspace;
  if (typeof raw !== "string" || !raw.trim()) return graphDir;
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(graphDir, raw);
}

function overdueInterruptIds(snap: {
  tasks?: ReadonlyArray<{ interrupts?: ReadonlyArray<{ id?: string; value?: unknown }> }>;
} | null | undefined, now = Date.now()): string[] {
  if (!snap) return [];
  return (snap.tasks ?? []).flatMap((task) => task.interrupts ?? [])
    .filter((it) => {
      const deadline = toInterruptInfo(it).deadlineAt;
      return deadline !== undefined && Date.parse(deadline) <= now;
    })
    .map((it) => it.id)
    .filter((id): id is string => typeof id === "string" && INTERRUPT_ID.test(id));
}

/** A Command that times out only the interrupts whose deadline has passed. */
function timeoutResumeCommand(snap: {
  tasks?: ReadonlyArray<{ interrupts?: ReadonlyArray<{ id?: string; value?: unknown }> }>;
} | null | undefined, now = Date.now()): Command | undefined {
  const overdue = overdueInterruptIds(snap, now);
  if (overdue.length === 0) return undefined;
  return new Command({ resume: Object.fromEntries(overdue.map((id) => [id, { timedOut: true }])) });
}

/** Values of the pending interrupts in a thread snapshot (engine-written payloads). */
/**
 * The replay entries to attach to an interrupt raised by node `nodeId` in
 * the current execution: everything under the top-level node whose task is
 * running (the scope's root, or the node itself at the top level), since a
 * resume re-runs that whole task. That covers the node, the nodes it called
 * as tools, and the agents above it when it runs inside a node tool (a
 * subgraph, map item or hitl node reached through tool calls, at any depth).
 */
function replayAttachment(runScope: RunScope | undefined, nodeId: string): Record<string, unknown> | undefined {
  if (!runScope) return undefined;
  const at = replayNodeKey(runScope.path, nodeId);
  const root = runScope.root ?? at;
  const saved = runScope.replay.snapshotUnder(root);
  if (saved.length === 0) return undefined;
  const own = saved.find((s) => s.node === root);
  const nested = saved.filter((s) => s.node !== root);
  return {
    node: root,
    ...(at !== root ? { at } : {}),
    entries: own?.entries ?? {},
    ...(nested.length > 0 ? { nested } : {}),
  };
}

/**
 * Interrupt data for an interrupt the engine raises around a node (pause,
 * `node:before` hook): `data` unchanged unless entries must be saved (the
 * node runs below a top-level node, e.g. inside a subgraph called as an
 * agent tool), in which case they are attached as for `ctx.interrupt`.
 */
function withReplayData(data: unknown, runScope: RunScope | undefined, nodeId: string): unknown {
  const replay = replayAttachment(runScope, nodeId);
  if (!replay) return data;
  const base = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : data === undefined ? {} : { value: data };
  return { ...base, __nodeId: nodeId, __agentReplay: replay };
}

/**
 * Refuse a node id the engine's own keys could not tell apart from another
 * node: an id shaped like a map item (`m[0]`), or one with a comma, colon or
 * control character (replay keys, checkpoint namespaces and the keys saved by
 * earlier releases are built from ids with these). Specs loaded from YAML
 * already allow only letters, digits, `_` and `-`; this covers graphs built
 * in code.
 */
function assertReplaySafeNodeId(id: unknown): void {
  if (id === undefined) return;
  if (typeof id !== "string" || id === "") throw new Error(`Node id ${JSON.stringify(id)} must be a non-empty string.`);
  // eslint-disable-next-line no-control-regex
  if (/[,:\u0000-\u001f\u007f-\u009f]/.test(id) || /\[[0-9]+\]$/.test(id)) {
    throw new Error(
      `Node id ${JSON.stringify(id)} cannot contain ",", ":" or control characters or end in "[<number>]" (the form of a map item); use letters, digits, "_" and "-".`,
    );
  }
}

/** The Send index of a task LangGraph runs for a `Send` (`path` `["__pregel_push", n]`), or undefined. */
function pushIndexOf(task: { path?: ReadonlyArray<unknown> }): number | undefined {
  const path = task.path;
  if (!Array.isArray(path) || path.length !== 2 || path[0] !== "__pregel_push") return undefined;
  const index = path[1];
  return typeof index === "number" && Number.isInteger(index) && index >= 0 ? index : undefined;
}

/**
 * Pending interrupt values of a thread snapshot, with, per value, a check
 * that a node id is the top-level node of the task holding it: the task's
 * own node, or, for a map worker task, that task's own item. A map sends
 * all its items from one node in item order, so they are consecutive
 * `Send`s and an item's index is its task's Send index less the smallest
 * Send index of the same worker (other nodes' Sends in the same step come
 * before or after them). The snapshot lists every task of the step,
 * finished ones too, so that smallest index is the map's item 0. A
 * `dependsOn` map sends only a wave of items; its collection bag records
 * that wave's indexes in Send order.
 *
 * @internal Exported for tests.
 */
export function pendingInterrupts(snap: {
  values?: Record<string, unknown>;
  tasks?: ReadonlyArray<{ name?: string; path?: ReadonlyArray<unknown>; interrupts?: ReadonlyArray<{ value?: unknown }> }>;
} | null | undefined): { values: unknown[]; taskRoots: Array<((nodeId: string) => boolean) | undefined> } {
  const values: unknown[] = [];
  const taskRoots: Array<((nodeId: string) => boolean) | undefined> = [];
  const waves = new Map<string, unknown[]>();
  for (const [mapId, bag] of Object.entries((snap?.values?.[MAP_COLLECT_CHANNEL] ?? {}) as Record<string, unknown>)) {
    const wave = (bag as { wave?: unknown } | null)?.wave;
    if (Array.isArray(wave)) waves.set(mapSyntheticIds(mapId).workerId, wave);
  }
  const firstSend = new Map<string, number>();
  for (const task of snap?.tasks ?? []) {
    const index = pushIndexOf(task);
    if (task.name && index !== undefined) firstSend.set(task.name, Math.min(firstSend.get(task.name) ?? index, index));
  }
  for (const task of snap?.tasks ?? []) {
    const name = task.name;
    const sendIndex = pushIndexOf(task);
    const offset = name && sendIndex !== undefined ? sendIndex - firstSend.get(name)! : undefined;
    const itemIndex = offset === undefined ? undefined : waves.has(name!) ? waves.get(name!)![offset] as number | undefined : offset;
    const isRoot = name
      ? (nodeId: string) => {
          if (nodeId === name) return true;
          const item = /^(.+)\[([0-9]+)\]$/.exec(nodeId);
          return item !== null && itemIndex !== undefined && item[2] === String(itemIndex) && mapSyntheticIds(item[1]!).workerId === name;
        }
      : undefined;
    for (const it of task.interrupts ?? []) {
      values.push(it.value);
      taskRoots.push(isRoot);
    }
  }
  return { values, taskRoots };
}

/** @internal Exported for tests. */
export async function hydrateDurableRuntime(
  snap: {
    values?: Record<string, unknown>;
    tasks?: ReadonlyArray<{ interrupts?: ReadonlyArray<{ id?: string; value?: unknown }> }>;
  } | null | undefined,
  threadId: string,
  graphSpec: GraphSpec,
  opts: {
    executeInvoke: (
      payload: Record<string, unknown> | Command | null,
      runOpts: RunOptions | ResumeOptions | ContinueOptions,
      mode: ExecuteMode,
      overrides?: InvokeOverrides,
    ) => Promise<RunResult>;
    signal?: AbortSignal;
    sinks?: EventSink[];
    rehydrateWebhooks?: boolean;
    nodePolicy?: NodePolicy | undefined;
    registry?: NodeRegistry | undefined;
  },
): Promise<void> {
  if (!snap) return;
  const interrupts: InterruptInfo[] = [];
  for (const task of snap.tasks ?? []) {
    for (const it of task.interrupts ?? []) interrupts.push(toInterruptInfo(it));
  }
  if (opts.rehydrateWebhooks !== false && interrupts.some(isWebhookInterrupt)) {
    await attachWebhookUrls(interrupts, {
      threadId,
      graphSpec,
      executeInvoke: opts.executeInvoke,
      nodePolicy: opts.nodePolicy,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.sinks ? { sinks: opts.sinks } : {}),
    });
  }

  await (opts.registry ?? registry).runHydrateHooks({
    spec: graphSpec,
    threadId,
    snapshotValues: snap.values,
    nodePolicy: opts.nodePolicy,
  });
}

function addCheckpointedMap(
  graph: StateGraph<unknown>,
  spec: GraphSpec,
  nodeSpec: NodeSpec,
  configUnknown: unknown,
  ctx: {
    runId: string;
    events: EventBus;
    baseCtx: Partial<RunContext>;
    graphWorkspace: string;
    embedded: boolean;
    hooks: HookBus;
    toolWiring: ToolWiring;
    defaultRetry: unknown;
    defaultTimeout: unknown;
    executionLimit: ExecutionLimit;
    externalHooks?: Hook[] | undefined;
    compileRegistry: NodeRegistry;
  },
  mapJoinById: Map<string, string>,
): void {
  const parsed = MapWithSchema.safeParse(configUnknown);
  if (!parsed.success) {
    throw new Error(
      `Node "${nodeSpec.id}" config error: ` +
        parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", "),
    );
  }
  const config = parsed.data;
  const mapId = nodeSpec.id;
  const { workerId, joinId, waveId } = mapSyntheticIds(mapId);
  mapJoinById.set(mapId, joinId);

  const innerType = String((config.node as Record<string, unknown>)["type"] ?? "");
  const innerStopsOnTimeout = ctx.compileRegistry.get(innerType)?.capabilities?.stopsOnTimeout === true;
  const innerReceivesTimeoutSignal = innerStopsOnTimeout || ctx.compileRegistry.get(innerType)?.capabilities?.receivesTimeoutSignal === true;
  const buildCtx = {
    graphName: spec.metadata.name,
    registry: ctx.compileRegistry,
    toolWiring: ctx.toolWiring,
    ...(spec.runtime?.worktrees?.root ? { worktreeRoot: spec.runtime.worktrees.root } : {}),
    ...(spec.runtime?.context ? { contextDefaults: spec.runtime.context } : {}),
  };
  const nodeRetry = ((config.node as Record<string, unknown>)["retry"] ?? nodeSpec.retry ?? ctx.defaultRetry) as RetryConfigInput;
  const nodeTimeout = ((config.node as Record<string, unknown>)["timeout"] ?? nodeSpec.timeout ?? ctx.defaultTimeout) as string | undefined;

  const mapLimit = createExecutionLimit(config.concurrency);

  // `retry` re-runs a failed item when a node:error hook asks; the map dispatch itself has none.
  const recover = async (err: unknown, state: Record<string, unknown>, index: number | undefined, lgConfig?: LangGraphRunnableConfig, retry?: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> => {
    const itemId = index === undefined ? mapId : `${mapId}[${index}]`;
    // Errors no policy may recover: thrown as they are (also for a failed hook retry).
    const screen = (e: unknown): void => {
      if (isInterruptLike(e) || ctx.baseCtx.signal?.aborted) throw e;
      const failure = flowFailure(e);
      // A `fail` inside an item's subgraph reaches an `on.error: route:` like any item error;
      // a `fail` node as the map body, or `continue`, still ends the run.
      if (failure && (itemId === mapId || !catchesChildFailure({ type: innerType, on: { error: (config.node as { on?: { error?: string } }).on?.error ?? nodeSpec.on?.error } }))) throw failure;
      if (isRoutingFailure(e)) throw e;
    };
    screen(err);
    const terminal = flowFailure(err);
    const error = err instanceof Error ? err : new Error(String(err));
    const meta = (runScopeOf(lgConfig)?.meta ?? ctx.baseCtx.meta) as RunMeta;
    const isItem = itemId !== mapId;
    const outcome = await applyErrorPolicy(error, {
      nodeId: itemId,
      nodeType: isItem ? innerType : "map",
      policy: (isItem ? (config.node as { on?: { error?: string } }).on?.error : undefined) ?? nodeSpec.on?.error,
      // Hooks cannot swallow a child's `fail`; only the declared route takes it.
      hooks: terminal ? undefined : { bus: ctx.hooks, state, run: meta, payload: { nodeId: mapId, nodeType: "map" } },
      retry,
      screen,
      errorEvent: (decision, info) => ({
        nodeId: itemId,
        ...info,
        ...(decision.action === "fail" ? {} : { swallowed: true, policy: decision.action === "route" ? `route:${decision.to}` : "continue" }),
      }),
      swallowed: (_decision, _info, failed) => ({ message: `map item/node "${itemId}" failed: ${failed.message}`, impact: "Failed items have no collected value; admitted siblings finish before recovery.", nodeType: innerType }),
      emit: (type, payload) => ctx.events.emit(type, payload, type === "run.issue" ? { nodeId: itemId, nodeType: innerType } : { nodeId: itemId, nodeType: isItem ? innerType : "map" }),
      record: (issue) => appendRunIssue(issueLogRoot(runScopeOf(lgConfig), ctx.graphWorkspace), runIssuesKey(meta), issue),
    });
    if (outcome.kind === "retried") return outcome.value;
    if (outcome.kind === "fail") throw outcome.error === error ? err : outcome.error;
    if (outcome.kind === "continue") return { [ISSUES_CHANNEL]: [outcome.issue] };
    // Items route by index so the lowest failing item's route wins (see reduceRouting).
    const route = index === undefined ? outcome.to : ({ mapRoute: outcome.to, index } satisfies MapItemRoute);
    return { [ISSUES_CHANNEL]: [outcome.issue], [ROUTING_CHANNEL]: { [mapId]: route } };
  };


  graph.addNode(
    mapId,
    async (state: Record<string, unknown>, lgConfig?: LangGraphRunnableConfig) => {
      try {
      const scope = { state, config: ctx.baseCtx.config ?? {}, run: ctx.baseCtx.meta ?? {} };
      const collection = renderDeep(config.over, scope);
      if (!Array.isArray(collection)) {
        throw new Error(`map node "${mapId}": "over" did not evaluate to an array.`);
      }
      // Rejects cycles and unknown ids before any item starts.
      const planned = config.dependsOn !== undefined ? planMapDependencies(mapId, config, collection, scope) : undefined;
      const deps = planned?.deps;
      ctx.events.emit("node.start", { nodeId: mapId, type: "map" }, { nodeId: mapId, nodeType: "map" });
      ctx.events.emit("node.output", { map: { over: config.over, count: collection.length, concurrency: config.concurrency } }, { nodeId: mapId, nodeType: "map" });
      const memoGeneration = config.memoize ? mapMemoGeneration(state, mapId) : undefined;
      const round = randomUUID();
      const wave = deps ? readyMapItems(deps, new Set(), new Set()) : undefined;
      const plan = planned ? { plan: { over: collection, deps: planned.deps, keys: planned.keys, ...(memoGeneration !== undefined ? { memoGeneration } : {}) } satisfies MapPlan, sent: wave, wave } : {};
      const reset = { ...(!config.memoize ? clearMapMemo(state, mapId) : {}), [MAP_COLLECT_CHANNEL]: { [mapId]: { round, items: [], reset: true, ...plan } } };
      if (collection.length === 0) {
        const update = collectMapResults(config, [], mapId, scope);
        ctx.events.emit("node.end", { nodeId: mapId, update }, { nodeId: mapId, nodeType: "map" });
        return new Command({ goto: joinId, update: { ...update, ...reset, [ROUTING_CHANNEL]: { [mapId]: null } } }) as unknown as Record<string, unknown>;
      }
      return new Command({
        update: { ...reset, [ROUTING_CHANNEL]: { [mapId]: null } },
        goto: (wave ?? collection.map((_, index) => index)).map(
          (index) =>
            new Send(workerId, {
              ...state,
              [MAP_TASK_CHANNEL]: { mapId, index, item: collection[index], as: config.as, count: collection.length, round, ...(memoGeneration !== undefined ? { memoGeneration } : {}), ...(planned ? { deps: {} } : {}) } satisfies MapTask,
            }),
        ),
      }) as unknown as Record<string, unknown>;
      } catch (err) {
        const update = await recover(err, state, undefined, lgConfig);
        return new Command({ goto: joinId, update: { [MAP_COLLECT_CHANNEL]: { [mapId]: [] }, [ROUTING_CHANNEL]: { [mapId]: null }, ...update } }) as unknown as Record<string, unknown>;
      }
    },
    { ends: [workerId, joinId] } as Parameters<typeof graph.addNode>[2],
  );

  graph.addNode(workerId, async (state: Record<string, unknown>, lgConfig?: LangGraphRunnableConfig) => {
    const task = state[MAP_TASK_CHANNEL] as MapTask | undefined;
    if (!task || task.mapId !== mapId) {
      throw new Error(`map worker "${workerId}": missing __mapTask payload.`);
    }
    const memo = createMapMemo(state, task, config.memoize);
    const itemId = `${mapId}[${task.index}]`;
    // Items run under the map node's own sandbox profile as well as what it inherited.
    const itemBase: Partial<RunContext> = { ...ctx.baseCtx };
    attachNodeSandbox(itemBase, ctx.baseCtx, nodeSpec as unknown as Record<string, unknown>, ctx.graphWorkspace);
    const itemScope = { nodeId: itemId, nodeType: innerType, parentSpanId: mapId };
    const itemLgConfig = namespacedRunnableConfig(lgConfig, itemId);

    // A hook retry runs the item again without a second node.start, as for a plain node.
    const runItem = async (hookRetry = false): Promise<Record<string, unknown>> => {
      const executeItem = () => runWithPolicy(
        (attempt, signal) => {
          const nodeCtx = buildNodeCtx(
            {
              ...(config.node as Record<string, unknown>),
              id: itemId,
              type: innerType,
              __parentSpanId: mapId,
            },
            state,
            itemBase,
            ctx.events,
            ctx.graphWorkspace,
            attempt,
            undefined,
            itemLgConfig,
            !ctx.embedded,
            nodeTimeout,
          );
          if (signal && innerReceivesTimeoutSignal) nodeCtx.signal = signal;
          return runMapItem(buildCtx, mapId, config, state, nodeCtx, task, memo).then((value) => {
            finishInterruptDeadline(runScopeOf(itemLgConfig), itemId);
            return { value, onceUpdates: nodeCtx._onceUpdates, issueUpdates: nodeCtx._issueUpdates, runMemoryUpdates: nodeCtx._runMemoryUpdates };
          });
        },
        {
          retry: nodeRetry,
          timeout: nodeTimeout,
          signal: runSignalOf(lgConfig, ctx.baseCtx.signal),
          stopGraceMs: innerStopsOnTimeout ? TIMED_OUT_ATTEMPT_STOP_MS : 0,
          onRetry: (info) => ctx.events.emit("node.retry", { nodeId: itemId, ...info }, itemScope),
          onTimeout: (info) => ctx.events.emit("node.timeout", { nodeId: itemId, ...info }, itemScope),
        },
      );
      // Internal task cancellation can stop queued admission, but only caller
      // cancellation reaches an admitted node (media jobs survive node timeouts).
      const signal = lgConfig?.signal ?? runSignalOf(lgConfig, ctx.baseCtx.signal);
      const run = await mapLimit(() => ctx.executionLimit(() => {
        const runScope = runScopeOf(lgConfig);
        consumePauseContinue(lgConfig);
        if (runScope?.pauseSignal?.aborted) {
          const data = withReplayData(undefined, runScope, itemId);
          lgInterrupt({ reason: "paused", __flowgraphPause: true, ...(data !== undefined ? { data } : {}) });
        }
        if (!hookRetry) ctx.events.emit("node.start", { nodeId: itemId, type: innerType, mapId, index: task.index }, itemScope);
        return executeItem();
      }, lgConfig, signal), lgConfig, signal);
      ctx.events.emit("node.end", { nodeId: itemId, mapId, index: task.index }, itemScope);
      const update: Record<string, unknown> = {
        ...memo?.delta,
        [MAP_COLLECT_CHANNEL]: { [mapId]: task.round ? { round: task.round, items: [{ i: task.index, v: run.value }] } : [{ i: task.index, v: run.value }] },
      };
      if (Object.keys(run.onceUpdates).length > 0) update[ONCE_CHANNEL] = run.onceUpdates;
      if (run.issueUpdates.length > 0) update[ISSUES_CHANNEL] = run.issueUpdates;
      if (run.runMemoryUpdates.length > 0) update[RUN_MEMORY_CHANNEL] = run.runMemoryUpdates;
      return (ctx.events.redact?.(update) ?? update) as Record<string, unknown>;
    };

    try {
      return await runItem();
    } catch (err) {
      // A node:error hook may ask for one more run of the item, as for a plain node.
      const retry = async () => {
        try {
          return await runItem(true);
        } catch (retryErr) {
          throw ctx.events.redact?.(retryErr) ?? retryErr;
        }
      };
      return recover(ctx.events.redact?.(err) ?? err, state, task.index, lgConfig, retry);
    }
  });

  graph.addNode(joinId, exclusiveRouting(mapId, recoveryTargets(spec, nodeSpec, ctx.externalHooks).length > 0, async (state: Record<string, unknown>) => {
    const bagRaw = (state[MAP_COLLECT_CHANNEL] as Record<string, unknown> | undefined)?.[mapId];
    const roundItems = (bagRaw as { items?: unknown } | undefined)?.items;
    const bag = (Array.isArray(bagRaw) ? bagRaw : Array.isArray(roundItems) ? roundItems : []) as Array<{ i: number; v: unknown }>;
    const scope = { state, config: ctx.baseCtx.config ?? {}, run: ctx.baseCtx.meta ?? {} };
    const update = collectMapResults(config, bag, mapId, scope);
    ctx.events.emit("node.end", { nodeId: mapId, update, joined: true }, { nodeId: mapId, nodeType: "map" });
    const to = routedTarget((state[ROUTING_CHANNEL] as Record<string, unknown> | undefined)?.[mapId]);
    if (to) return new Command({ goto: to, update }) as unknown as Record<string, unknown>;
    return update;
  }));

  if (config.dependsOn === undefined) {
    graph.addEdge(workerId as typeof START, joinId as typeof END);
    return;
  }

  // dependsOn: every wave of workers returns here. Send the items whose
  // dependencies all finished, or join once nothing more can start. A wave
  // runs as one superstep, so an interrupted item holds back the next wave
  // and resume re-runs only that item.
  graph.addNode(
    waveId,
    async (state: Record<string, unknown>) => {
      const bag = (state[MAP_COLLECT_CHANNEL] as Record<string, unknown> | undefined)?.[mapId] as
        | { round?: string; items?: Array<{ i: number; v?: unknown }>; plan?: MapPlan; sent?: number[] }
        | undefined;
      const plan = bag?.plan;
      if (!bag?.round || !plan) return new Command({ goto: joinId }) as unknown as Record<string, unknown>;
      const sent = new Set(bag.sent ?? []);
      // A swallowed item failure leaves no collected entry, so its dependents never become ready.
      const finished = new Set((bag.items ?? []).map((item) => item.i));
      const results = new Map((bag.items ?? []).map((item) => [item.i, item.v] as const));
      const recovering = (state[ROUTING_CHANNEL] as Record<string, unknown> | undefined)?.[mapId] != null;
      const ready = recovering ? [] : readyMapItems(plan.deps, sent, finished);
      if (ready.length === 0) {
        for (let index = 0; index < plan.over.length; index++) {
          if (sent.has(index)) continue;
          const itemId = `${mapId}[${index}]`;
          ctx.events.emit("node.skipped", { nodeId: itemId, mapId, index, reason: "dependency did not finish" }, { nodeId: itemId, nodeType: innerType, parentSpanId: mapId });
        }
        return new Command({ goto: joinId }) as unknown as Record<string, unknown>;
      }
      return new Command({
        update: { [MAP_COLLECT_CHANNEL]: { [mapId]: { round: bag.round, items: [], sent: [...sent, ...ready], wave: ready } } },
        goto: ready.map(
          (index) =>
            new Send(workerId, {
              ...state,
              [MAP_TASK_CHANNEL]: { mapId, index, item: plan.over[index], as: config.as, count: plan.over.length, round: bag.round!, ...(plan.memoGeneration !== undefined ? { memoGeneration: plan.memoGeneration } : {}), deps: mapItemDeps(plan, index, results) } satisfies MapTask,
            }),
        ),
      }) as unknown as Record<string, unknown>;
    },
    { ends: [workerId, joinId] } as Parameters<typeof graph.addNode>[2],
  );
  graph.addEdge(workerId as typeof START, waveId as typeof END);
}
