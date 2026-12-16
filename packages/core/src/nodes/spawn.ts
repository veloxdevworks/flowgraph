/**
 * Built-in node types: `spawn` and `await` (background child runs).
 *
 * `spawn` starts another graph as a separate run on its own thread and returns at once with a
 * handle. The parent keeps going: its own gates and later nodes do not wait for the child, and
 * gates inside the child pause only the child's thread. A later `await` node attaches to that
 * child and maps its final state into the parent, the same way a `subgraph` result is mapped.
 *
 * Identity and ownership. The child's thread id is `{parentThreadId}/{spawnId}/1`, the scheme
 * placed nodes use for their child runs (ADR-0020). The child checkpoints into the parent's own
 * checkpointer under that thread id and takes its own thread admission claim. The spawn records
 * `{ childThreadId, uses, startedAt }` with `ctx.once`; the record is the handle `await` reads.
 *
 * No double start. Before starting, `spawn` looks for a live invocation of the child in this
 * process, then for the child's checkpoint. Either one means the child already exists, so a
 * spawn that runs again (after a crash before its own checkpoint was written, or a replay)
 * attaches instead of starting a second child. A child that exists but is neither finished nor
 * waiting on a human (its process died) is continued from its checkpoint.
 */

import { z } from "zod";
import { AwaitWithSchema, SpawnWithSchema, type Diagnostic, type GraphSpec } from "@flowgraph/spec";
import type { BaseCheckpointSaver, LangGraphRunnableConfig } from "@langchain/langgraph";
import {
  defineNode,
  registry,
  type BuildContext,
  type CompiledNode,
  type NodeResult,
} from "../registry.js";
import type { NodeRunContext } from "../context.js";
import type { CompiledGraph, RunResult } from "../compiler.js";
import type { FlowgraphEvent } from "../events.js";
import { runScopeOf } from "../providers/replay-cache.js";
import { graphProviderList } from "../providers/registry.js";
import { nodePolicyOf, withoutReservedKeys } from "../node-policy.js";
import { ONCE_CHANNEL } from "../runtime/state-annotation.js";
import { subgraphHostOptions } from "../runtime/subgraph-host-context.js";
import {
  backgroundRun,
  trackBackgroundRun,
  type BackgroundRun,
} from "../runtime/background-runs.js";
import { childThreadIdFor, MAX_CHILD_THREAD_ID_LENGTH } from "../placement/remote.js";
import { isTimeoutError } from "../runtime/retry.js";
import { applyOutput } from "./output.js";
import { projectSubgraphInput } from "./subgraph-merge.js";
import {
  checkChildInput,
  childStore,
  exposedChildState,
  loadChildSpec,
  parentMemoryRuntime,
  resolveRef,
  stripSubgraphState,
  type ChildSpecInfo,
} from "./subgraph.js";

type SpawnConfig = z.infer<typeof SpawnWithSchema>;
type AwaitConfig = z.infer<typeof AwaitWithSchema>;

type NodeCtx = NodeRunContext & { _input?: unknown; _lgConfig?: LangGraphRunnableConfig };

/** What `spawn` records with `ctx.once` (under `<spawnId>:spawn` in `__once`). */
export interface SpawnRecord {
  childThreadId: string;
  /** The child graph reference, as written in `uses`. */
  uses: string;
  startedAt: string;
}

/** The handle a spawn node writes through its `output`. */
export interface SpawnHandle extends SpawnRecord {
  spawn: string;
  /** `started` for a new child; `attached` when the child already existed. */
  status: "started" | "attached";
}

/** Child events not forwarded to the parent: the child's own run lifecycle and gates. */
const NOT_FORWARDED = new Set<string>([
  "run.start",
  "run.end",
  "run.error",
  "run.aborted",
  "run.paused",
  "run.continued",
  "interrupt.raised",
  "interrupt.resumed",
]);

function spawnError(code: string, message: string, retryable = false): Error {
  return Object.assign(new Error(`${code}: ${message}`), {
    code,
    ...(retryable ? {} : { retryable: false as const }),
  });
}

function onceRecords(state: Record<string, unknown>): Record<string, unknown> {
  const once = state[ONCE_CHANNEL];
  return once && typeof once === "object" && !Array.isArray(once)
    ? (once as Record<string, unknown>)
    : {};
}

function spawnRecordOf(state: Record<string, unknown>, spawnId: string): SpawnRecord | undefined {
  const value = onceRecords(state)[`${spawnId}:spawn`];
  if (!value || typeof value !== "object") return undefined;
  const r = value as Partial<SpawnRecord>;
  return typeof r.childThreadId === "string" && typeof r.uses === "string"
    ? { childThreadId: r.childThreadId, uses: r.uses, startedAt: String(r.startedAt ?? "") }
    : undefined;
}

/** True when any await node in this graph cancelled `childThreadId` with `cancel: true`. */
function cancelledInState(state: Record<string, unknown>, childThreadId: string): boolean {
  const suffix = `:cancelled:${childThreadId}`;
  return Object.keys(onceRecords(state)).some((k) => k.endsWith(suffix));
}

/** The parent's checkpointer: the child checkpoints there, under its own thread id. */
function saverOf(ctx: NodeCtx, label: string): object {
  const saver = runScopeOf(ctx._lgConfig)?.checkpointer as
    { getTuple?: unknown; put?: unknown } | undefined;
  if (!saver || typeof saver.getTuple !== "function" || typeof saver.put !== "function") {
    throw spawnError(
      "SPAWN_NEEDS_CHECKPOINTER",
      `${label}: a background child run checkpoints into the parent's checkpointer, and this run has none. Enable runtime.checkpoint or pass a checkpointer.`,
    );
  }
  return saver;
}

function abortReason(signal: AbortSignal | undefined): Error {
  const r = signal?.reason;
  if (r instanceof Error) return r;
  if (isTimeoutError(r)) return r as Error;
  return Object.assign(new Error("Aborted"), { name: "AbortError" });
}

/** Compile the child as a top-level graph on the parent's checkpointer, with the parent's host options. */
async function compileChild(
  info: ChildSpecInfo,
  ctx: NodeRunContext,
  saver: object,
  childThreadId: string,
): Promise<CompiledGraph> {
  const { compileGraph, resolveGraphWorkspace } = await import("../compiler.js");
  const parentEvents = ctx.events;
  const nodeId = ctx.nodeId;
  const forward = (event: FlowgraphEvent) => {
    if (NOT_FORWARDED.has(event.type)) return;
    parentEvents.emit(event.type, event.data, {
      ...event.scope,
      parentSpanId: nodeId,
      childThreadId,
    }, event.seq);
  };
  const hostOpts = subgraphHostOptions(ctx);
  const extraContext: Record<symbol, unknown> = {};
  const ctxSymbols = ctx as unknown as Record<symbol, unknown>;
  for (const sym of (hostOpts.registry ?? registry).subgraphContextSymbols()) {
    if (sym in ctxSymbols) extraContext[sym] = ctxSymbols[sym];
  }
  const policy = nodePolicyOf(ctx);
  const memory = parentMemoryRuntime(ctx);
  return compileGraph(info.spec, {
    ...hostOpts,
    cwd: info.cwd,
    workspace: resolveGraphWorkspace(info.spec, ctx.workspace),
    sinks: [forward],
    store: childStore(info.spec, ctx),
    ...(policy ? { nodePolicy: policy } : {}),
    providers: graphProviderList(ctx),
    extraContext,
    memory: memory ?? "ephemeral",
    checkpointer: saver as BaseCheckpointSaver,
  });
}

type ChildStatus =
  | { kind: "missing" }
  | { kind: "completed"; values: Record<string, unknown> }
  | {
      kind: "interrupted";
      interrupts: Array<{ id: string; reason?: string | undefined; kind?: string | undefined }>;
    }
  | { kind: "unfinished" };

/** What the child's checkpoint says, with no invocation of it running here. */
async function childStatus(
  compiled: CompiledGraph,
  saver: object,
  childThreadId: string,
): Promise<ChildStatus> {
  const tuple = await (saver as BaseCheckpointSaver).getTuple({
    configurable: { thread_id: childThreadId },
  });
  if (!tuple) return { kind: "missing" };
  const snap = await compiled.getState(childThreadId, { applyWaitTimeouts: false });
  if (!snap) return { kind: "missing" };
  if (snap.interrupts.length > 0) {
    return {
      kind: "interrupted",
      interrupts: snap.interrupts.map((it) => ({
        id: it.id,
        ...(it.reason ? { reason: it.reason } : {}),
        ...(it.kind ? { kind: it.kind } : {}),
      })),
    };
  }
  if (snap.next.length === 0) return { kind: "completed", values: snap.values };
  return { kind: "unfinished" };
}

/** A parent abort (cancel) while the child runs here stops the child too. */
function cancelWithParent(run: BackgroundRun, signal: AbortSignal | undefined): void {
  if (!signal) return;
  if (signal.aborted) {
    run.cancel("Parent run aborted");
    return;
  }
  const onAbort = () => run.cancel("Parent run aborted");
  signal.addEventListener("abort", onAbort, { once: true });
  void run.settled.then(() => signal.removeEventListener("abort", onAbort));
}

/** Continue a child whose invocation died (process exit, abort) from its last checkpoint. */
function continueChild(
  compiled: CompiledGraph,
  saver: object,
  childThreadId: string,
): BackgroundRun {
  return trackBackgroundRun(saver, childThreadId, (signal) =>
    compiled.continueRun({ threadId: childThreadId, signal, onInterrupt: "fail" }),
  );
}

function childLabel(uses: string, nodeId: string): string {
  return uses || nodeId;
}

export const spawnNode = defineNode<SpawnConfig>({
  type: "spawn",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: SpawnWithSchema as any,
  capabilities: { sideEffecting: true, hostAccess: false },
  ui: {
    label: "Spawn",
    description: "Start a graph on its own thread and continue without waiting",
    icon: "git-fork",
  },

  build(
    _buildCtx: BuildContext,
    nodeSpec: Record<string, unknown>,
    config: SpawnConfig,
  ): CompiledNode {
    const uses = typeof nodeSpec["uses"] === "string" ? nodeSpec["uses"].trim() : "";
    const nodeId = String(nodeSpec["id"] ?? "spawn");
    let childPromise: Promise<ChildSpecInfo> | undefined;

    return {
      contract: {},
      capabilities: { sideEffecting: true, hostAccess: false },

      async run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult> {
        const nodeCtx = ctx as NodeCtx;
        const label = `spawn "${nodeId}"`;
        if (!uses)
          throw spawnError(
            "SPAWN_REF_MISSING",
            `${label} needs uses: the child graph's path or alias`,
          );
        const saver = saverOf(nodeCtx, label);
        const parentThreadId = ctx.meta.threadId;
        if (!parentThreadId)
          throw spawnError(
            "SPAWN_NO_THREAD",
            `${label}: the run has no thread id, so the child run cannot be named`,
          );

        const runScope = runScopeOf(nodeCtx._lgConfig);
        const recorded = spawnRecordOf(state, ctx.nodeId);
        // Inside an embedded subgraph the node id is qualified by the subgraph node ids above it.
        const scopedId = [...(runScope?.path ?? []), ctx.nodeId].join(".");
        const childThreadId =
          recorded?.childThreadId ?? childThreadIdFor(parentThreadId, scopedId, 1);
        if (childThreadId.length > MAX_CHILD_THREAD_ID_LENGTH) {
          throw spawnError(
            "SPAWN_THREAD_ID_TOO_LONG",
            `${label}: child thread id is ${childThreadId.length} characters (limit ${MAX_CHILD_THREAD_ID_LENGTH}); use a shorter thread id or node id`,
          );
        }

        childPromise ??= loadChildSpec(uses, undefined, nodeId, ctx);
        const info = await childPromise;

        let status: SpawnHandle["status"] = "attached";
        let run = backgroundRun(saver, childThreadId);
        if (!run) {
          const compiled = await compileChild(info, ctx, saver, childThreadId);
          const existing = await childStatus(compiled, saver, childThreadId);
          if (existing.kind === "missing") {
            const nodeInput = nodeCtx._input ?? {};
            if (typeof nodeInput !== "object" || Array.isArray(nodeInput)) {
              throw spawnError(
                "SPAWN_INPUT_INVALID",
                `${label}: input must be an object whose keys are the child's inputs`,
              );
            }
            const projected = projectSubgraphInput({
              stateMapIn: config.stateMap?.in,
              parentState: state,
              nodeInput: nodeInput as Record<string, unknown>,
              childChannels: info.channels,
              resolve: (ref) => resolveRef(ref, state, nodeInput as Record<string, unknown>, ctx),
            });
            const childInput = withoutReservedKeys(
              checkChildInput(childLabel(uses, nodeId), info, projected.input, [
                ...Object.keys(config.stateMap?.in ?? {}),
                ...Object.keys(nodeInput),
              ]),
            );
            // Return only once the child has written its first checkpoint (its first node has
            // started), so the record below always names a child that a restart can find.
            let markStarted!: () => void;
            const firstStep = new Promise<void>((resolve) => (markStarted = resolve));
            const off = compiled.events.subscribe((ev) => {
              if (ev.type === "node.start") markStarted();
            });
            run = trackBackgroundRun(saver, childThreadId, (signal) =>
              compiled.run({
                threadId: childThreadId,
                input: childInput,
                signal,
                onInterrupt: "fail",
              }),
            );
            let early: RunResult | undefined;
            void run.settled.then((r) => (early = r));
            await Promise.race([firstStep, run.settled]);
            off();
            if (
              early &&
              early.status === "error" &&
              (await childStatus(compiled, saver, childThreadId)).kind === "missing"
            ) {
              throw spawnError(
                "SPAWN_START_FAILED",
                `${label}: the child run could not start: ${early.error?.message ?? "unknown error"}`,
              );
            }
            status = "started";
          } else if (existing.kind === "unfinished" && !cancelledInState(state, childThreadId)) {
            run = continueChild(compiled, saver, childThreadId);
          }
        }
        if (run) cancelWithParent(run, ctx.signal);

        const record = await ctx.once<SpawnRecord>("spawn", () => ({
          childThreadId,
          uses,
          startedAt: new Date().toISOString(),
        }));
        const handle: SpawnHandle = { ...record, spawn: nodeId, status };
        ctx.emit("node.output", { childThreadId: record.childThreadId, status });
        return {
          update: applyOutput(config.output, handle, {
            nodeId,
            scope: { state, input: nodeCtx._input ?? {}, config: ctx.config, run: ctx.meta },
          }),
        };
      },
    };
  },
});

export const awaitNode = defineNode<AwaitConfig>({
  type: "await",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: AwaitWithSchema as any,
  capabilities: { interruptible: true, hostAccess: false },
  ui: {
    label: "Await",
    description: "Wait for a spawned child run and take its result",
    icon: "git-merge",
  },

  build(
    _buildCtx: BuildContext,
    nodeSpec: Record<string, unknown>,
    config: AwaitConfig,
  ): CompiledNode {
    const nodeId = String(nodeSpec["id"] ?? "await");
    const spawnId = config.spawn;

    return {
      contract: {},
      capabilities: { interruptible: true, hostAccess: false },

      async run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult> {
        const nodeCtx = ctx as NodeCtx;
        const label = `await "${nodeId}"`;
        const scope = { state, input: nodeCtx._input ?? {}, config: ctx.config, run: ctx.meta };
        const record = spawnRecordOf(state, spawnId);
        if (!record) {
          throw spawnError(
            "AWAIT_NOT_SPAWNED",
            `${label}: spawn node "${spawnId}" has not started a child run on this thread`,
          );
        }
        const { childThreadId } = record;

        // Exactly once: a join that already applied the child's result writes nothing again,
        // even when the graph loops back to it.
        if (`${ctx.nodeId}:joined:${childThreadId}` in onceRecords(state)) {
          ctx.emit("node.output", { childThreadId, status: "already-joined" });
          return { update: {} };
        }

        const saver = saverOf(nodeCtx, label);

        if (config.cancel) {
          const live = backgroundRun(saver, childThreadId);
          if (live) {
            live.cancel(`Cancelled by ${label}`);
            await live.settled;
          }
          await ctx.once(`cancelled:${childThreadId}`, () => ({ at: new Date().toISOString() }));
          await ctx.once(`joined:${childThreadId}`, () => ({
            at: new Date().toISOString(),
            cancelled: true,
          }));
          ctx.emit("node.output", { childThreadId, status: "cancelled" });
          return {
            update: applyOutput(
              config.output,
              { childThreadId, cancelled: true },
              { nodeId, scope },
            ),
          };
        }
        if (cancelledInState(state, childThreadId)) {
          throw spawnError(
            "SPAWN_CHILD_CANCELLED",
            `${label}: the child run "${childThreadId}" was cancelled`,
          );
        }

        const info = await loadChildSpec(record.uses, undefined, nodeId, ctx);
        let compiled: CompiledGraph | undefined;
        let continued = false;
        let values: Record<string, unknown> | undefined;
        while (values === undefined) {
          const live = backgroundRun(saver, childThreadId);
          if (live) {
            cancelWithParent(live, ctx.signal);
            const result = await waitFor(live, ctx.signal);
            if (ctx.signal?.aborted) throw abortReason(ctx.signal);
            if (result.status === "aborted") {
              throw spawnError(
                "SPAWN_CHILD_CANCELLED",
                `${label}: the child run "${childThreadId}" was cancelled`,
              );
            }
            if (result.status === "error") {
              const code = (result.error as { code?: string } | undefined)?.code;
              // A busy thread is an admission problem, not a child failure: retrying does not help.
              throw spawnError(
                code === "THREAD_BUSY" ? "THREAD_BUSY" : "SPAWN_CHILD_FAILED",
                `${label}: the child run "${childThreadId}" failed: ${result.error?.message ?? "unknown error"}`,
                code !== "THREAD_BUSY" && code !== "FLOW_FAILED",
              );
            }
            if (result.status !== "completed" && result.status !== "interrupted") {
              throw spawnError(
                "SPAWN_CHILD_FAILED",
                `${label}: the child run "${childThreadId}" stopped with status ${result.status}`,
                true,
              );
            }
          }
          compiled ??= await compileChild(info, ctx, saver, childThreadId);
          const status = await childStatus(compiled, saver, childThreadId);
          switch (status.kind) {
            case "missing":
              throw spawnError(
                "SPAWN_CHILD_MISSING",
                `${label}: no checkpoint exists for the child run "${childThreadId}"`,
              );
            case "completed":
              values = status.values;
              break;
            case "unfinished":
              // Its invocation died (process exit or abort): continue it from its checkpoint, once.
              if (continued) {
                throw spawnError(
                  "SPAWN_CHILD_FAILED",
                  `${label}: the child run "${childThreadId}" stopped before it finished`,
                  true,
                );
              }
              continued = true;
              continueChild(compiled, saver, childThreadId);
              break;
            case "interrupted":
              // The child waits on a human gate on its own thread. Pause the parent here; any
              // resume of the parent checks the child again.
              ctx.interrupt({
                reason: `Waiting for the background run of "${spawnId}": it is paused on a human gate in thread ${childThreadId}`,
                kind: "custom",
                data: { spawn: spawnId, childThreadId, interrupts: status.interrupts },
              });
              continued = false;
              break;
          }
        }

        const clean = exposedChildState(
          childLabel(record.uses, nodeId),
          info.outputs,
          stripSubgraphState(values),
        );
        await ctx.once(`joined:${childThreadId}`, () => ({ at: new Date().toISOString() }));
        ctx.emit("node.output", { childThreadId, status: "completed" });
        return {
          update: applyOutput(config.output, clean, { nodeId, scope: { ...scope, result: clean } }),
        };
      },
    };
  },
});

/** Wait for a live child; a parent abort stops waiting (and, via cancelWithParent, the child). */
function waitFor(run: BackgroundRun, signal: AbortSignal | undefined): Promise<RunResult> {
  if (!signal) return run.settled;
  if (signal.aborted) return run.settled;
  return new Promise<RunResult>((resolve) => {
    const onAbort = () => resolve(run.settled);
    signal.addEventListener("abort", onAbort, { once: true });
    void run.settled.then((r) => {
      signal.removeEventListener("abort", onAbort);
      resolve(r);
    });
  });
}

// ---------------------------------------------------------------------------
// Validation (registered as a compile validator)
// ---------------------------------------------------------------------------

/**
 * Cheap misuse checks: unknown spawn refs, missing uses, placement. Applied to the graph and to
 * every graph nested in it (inline subgraph `spec`, `map` body `with.node`), since compile runs
 * this validator on the top graph only.
 */
export function spawnAwaitDiagnostics(spec: GraphSpec): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  spawnAwaitLevel(spec, "", diagnostics, 0);
  return diagnostics;
}

type LintNode = GraphSpec["nodes"][number];

function lintNodesOf(spec: unknown): LintNode[] {
  const nodes = (spec as { nodes?: unknown } | undefined)?.nodes;
  return Array.isArray(nodes)
    ? (nodes.filter((n) => n && typeof n === "object" && typeof (n as { id?: unknown }).id === "string") as LintNode[])
    : [];
}

function spawnAwaitLevel(spec: unknown, prefix: string, diagnostics: Diagnostic[], depth: number): void {
  if (depth > 32) return;
  const nodes = lintNodesOf(spec);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const awaited = new Set<string>();
  const check = (node: LintNode, path: string, scope: Map<string, LintNode>) => {
    if (node.type !== "spawn" && node.type !== "await") return;
    if (node.runsOn !== undefined) {
      diagnostics.push({
        severity: "error",
        code: "SPAWN_PLACEMENT_UNSUPPORTED",
        message: `Node "${node.id}" (type ${node.type}) cannot set runsOn: background child runs start in the coordinator`,
        path: `${path}.runsOn`,
      });
    }
    if (node.type === "spawn") {
      const hasUses = typeof node.uses === "string" && node.uses.trim().length > 0;
      if (!hasUses || node.spec !== undefined) {
        diagnostics.push({
          severity: "error",
          code: "SPAWN_REF_MISSING",
          message: `Node "${node.id}" (type spawn) needs "uses" (the child graph's path or alias); an inline "spec" is not supported`,
          path,
        });
      }
      return;
    }
    const target = (node.with as { spawn?: unknown } | undefined)?.spawn;
    if (typeof target !== "string") return; // the with schema reports it
    awaited.add(target);
    const ref = scope.get(target);
    if (!ref) {
      diagnostics.push({
        severity: "error",
        code: "AWAIT_UNKNOWN_SPAWN",
        message: `Node "${node.id}" awaits "${target}", which is not a node in this graph`,
        path: `${path}.with.spawn`,
      });
    } else if (ref.type !== "spawn") {
      diagnostics.push({
        severity: "error",
        code: "AWAIT_UNKNOWN_SPAWN",
        message: `Node "${node.id}" awaits "${target}", which is a ${ref.type} node, not a spawn node`,
        path: `${path}.with.spawn`,
      });
    }
  };
  for (const node of nodes) {
    const path = `${prefix}nodes.${node.id}`;
    check(node, path, byId);
    if (node.spec !== undefined && node.type !== "spawn") {
      spawnAwaitLevel(node.spec, `${path}.spec.`, diagnostics, depth + 1);
    }
    const body = (node.with as { node?: unknown } | undefined)?.node;
    if (node.type === "map" && body && typeof body === "object") {
      const inner = body as LintNode;
      const innerPath = `${path}.with.node`;
      // A map body is one node; an await there names a spawn of the enclosing graph.
      check({ ...inner, id: typeof inner.id === "string" ? inner.id : `${node.id}.body` }, innerPath, byId);
      if (inner.spec !== undefined && inner.type !== "spawn") {
        spawnAwaitLevel(inner.spec, `${innerPath}.spec.`, diagnostics, depth + 1);
      }
    }
  }
  for (const node of nodes) {
    if (node.type === "spawn" && !awaited.has(node.id)) {
      diagnostics.push({
        severity: "warning",
        code: "SPAWN_NOT_AWAITED",
        message: `Spawn node "${node.id}" has no await node; its child run's result never reaches this graph`,
        path: `${prefix}nodes.${node.id}`,
      });
    }
  }
}
