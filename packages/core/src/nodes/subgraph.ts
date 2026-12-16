/**
 * Built-in node type: `subgraph`
 *
 * Embeds another graph as a single node. `stateMap.in` projects parent state
 * into the child's channels (child ← parent). `stateMap.out` projects child
 * results back (parent ← child). With no `stateMap.out`, channels that share
 * a name merge, and the parent's reducer combines only the child's new values.
 *
 * Nested HITL: the child graph is invoked with the parent's LangGraph RunnableConfig
 * so interrupts propagate to the parent checkpoint (see LangGraph subgraph docs).
 *
 * Nested events: child node events are forwarded onto the parent EventBus with
 * `scope.parentSpanId` set to this subgraph node's id, so UIs can visualize
 * nested run scope.
 */

import { graphFile } from "../runtime/graph-files.js";
import * as path from "node:path";
import { z } from "zod";
import {
  compileChannelContract,
  ContractSchemaError,
  SubgraphWithSchema,
  type GraphSpec,
  type InputField,
  type OutputField,
} from "@flowgraph/spec";
import { renderDeep } from "@flowgraph/expr";
import { defineNode, registry, type CompiledNode, type BuildContext, type NodeResult } from "../registry.js";
import type { BaseStore } from "@langchain/langgraph";
import { graphProviderList } from "../providers/registry.js";
import { MEMORY_RUNTIME, type MemoryRuntime } from "../memory/runtime.js";
import type { NodeRunContext } from "../context.js";
import { assertSubgraphFileAllowed, isReservedChannel, nodePolicyOf, withoutReservedKeys } from "../node-policy.js";
import { childRunConfig } from "../providers/replay-cache.js";
import type { EventBus, FlowgraphEvent } from "../events.js";
import { issueDedupeKey, type RunIssue } from "../runtime/run-issues.js";
import { OWN_WORKTREE_SINK_KEY } from "../runtime/own-worktree-sink.js";
import { INHERITED_WORKTREES_CHANNEL, ISSUES_CHANNEL, ONCE_CHANNEL, RUN_MEMORY_CHANNEL, WORKTREES_CHANNEL, usableWorktreePaths } from "../runtime/state-annotation.js";
import { diffRunMemory, isRunMemoryState, runMemoryOf } from "../memory/run-memory.js";
import { ensureDeclaredOutputChannels, subgraphEntryProblem } from "../runtime/validate-graph.js";
import { InputValidationError, resolveAndValidateInput } from "../inputs.js";
import { subgraphHostOptions } from "../runtime/subgraph-host-context.js";
import { applyOutput, isOutputNone } from "./output.js";
import {
  projectExplicitOutput,
  projectMatchingOutput,
  projectSubgraphInput,
  type ChannelMergeDef,
} from "./subgraph-merge.js";

const configSchema = SubgraphWithSchema;
type Config = z.infer<typeof configSchema>;

type NodeCtx = NodeRunContext & {
  _input?: unknown;
  _issueUpdates?: RunIssue[];
  _lgConfig?: import("@langchain/langgraph").LangGraphRunnableConfig;
};

export interface ChildSpecInfo {
  spec: GraphSpec;
  /** Directory `uses:` refs inside the child resolve against. */
  cwd: string;
  /** Child channels after output targets are declared, used to seed matching inputs. */
  channels: string[];
  /** Reducer/type of each child channel, including auto-declared targets. */
  channelDefs: Record<string, ChannelMergeDef>;
  /** The child's declared run parameters: its call contract for what goes in. */
  inputs: InputField[];
  /** The child's declared results: its call contract for what comes back. Empty when it declares none. */
  outputs: OutputField[];
}

interface EmbeddedChild extends Omit<ChildSpecInfo, "spec" | "cwd"> {
  /** The child graph, for the policy it declares (`runtime.worktrees`). */
  spec: GraphSpec;
  /**
   * `track.worktrees` follows the child's own `__worktrees` as the run progresses, so a failed or
   * aborted invocation (which returns no state) still says what the child created.
   */
  invoke(
    input: Record<string, unknown>,
    lgConfig: import("@langchain/langgraph").LangGraphRunnableConfig,
    track?: { worktrees: unknown[] },
  ): Promise<Record<string, unknown>>;
}

function isInlineGraphSpec(value: unknown): value is GraphSpec {
  return (
    value != null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Array.isArray((value as { nodes?: unknown }).nodes)
  );
}

export const subgraphNode = defineNode<Config>({
  type: "subgraph",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: configSchema as any,
  capabilities: { interruptible: true, hostAccess: false },

  build(buildCtx: BuildContext, nodeSpec: Record<string, unknown>, config: Config): CompiledNode {
    const uses = String(nodeSpec["uses"] ?? "");
    const inlineSpec = isInlineGraphSpec(nodeSpec["spec"]) ? nodeSpec["spec"] : undefined;
    const parentNodeId = String(nodeSpec["id"] ?? (uses || "subgraph"));
    const remote = buildCtx.remote;
    const entry = config.entry?.trim() || undefined;
    let childPromise: Promise<EmbeddedChild> | undefined;
    let remoteChildPromise: Promise<ChildSpecInfo> | undefined;

    return {
      contract: {},
      capabilities: { interruptible: true, hostAccess: false },

      async run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult> {
        const nodeCtx = ctx as NodeCtx;
        const lgConfig = nodeCtx._lgConfig;
        const label = uses || parentNodeId;
        if (!lgConfig) {
          throw new Error(`subgraph "${label}": missing LangGraph runtime config (internal error).`);
        }

        // Placed on a worker (ADR-0020): the child is not compiled here. Only its spec and channel
        // definitions are needed; seeding and merge-back below are the in-process ones.
        let child: Pick<ChildSpecInfo, "channels" | "channelDefs" | "inputs" | "outputs">;
        let embedded: EmbeddedChild | undefined;
        let remoteSpec: GraphSpec | undefined;
        if (remote) {
          remoteChildPromise ??= loadRemoteChild(uses, inlineSpec, parentNodeId, ctx, entry);
          const info = await remoteChildPromise;
          child = info;
          remoteSpec = info.spec;
        } else {
          childPromise ??= loadChild(uses, inlineSpec, parentNodeId, ctx.events, ctx, entry);
          embedded = await childPromise;
          child = embedded;
        }

        const nodeInput = nodeCtx._input ?? {};
        if (typeof nodeInput !== "object" || Array.isArray(nodeInput)) {
          throw subgraphError(
            "SUBGRAPH_INPUT_INVALID",
            `subgraph "${label}": input must be an object whose keys are the child's inputs (got ${Array.isArray(nodeInput) ? "an array" : typeof nodeInput})`,
          );
        }
        const parentChannels = (ctx.config.channels ?? {}) as Record<string, ChannelMergeDef>;
        const projected = projectSubgraphInput({
          stateMapIn: config.stateMap?.in,
          parentState: state,
          nodeInput: nodeInput as Record<string, unknown>,
          childChannels: child.channels,
          resolve: (ref) => resolveRef(ref, state, nodeInput as Record<string, unknown>, ctx),
        });
        const { seeds } = projected;
        const childInput = checkChildInput(label, child, projected.input, [
          ...Object.keys(config.stateMap?.in ?? {}),
          ...Object.keys(nodeInput),
        ]);

        ctx.emit("node.output", { subgraph: label, input: Object.keys(childInput) });

        // The child starts from its own engine channels (none of the parent's,
        // none from `input`), and its run scope sits under this node.
        // Placed: `remote.execute` stages the artifacts in `childInput` to the worker, and what flows
        // back into the parent is staged out below (ADR-0020 section 10).
        // Run memory is the thread's: an embedded child starts from the
        // parent's and its changes come back as this node's writes. A placed
        // child runs elsewhere and does not see run memory.
        // Opt-in (`inheritWorktrees`): the child may use, not remove, the worktrees its parent can use.
        // A placed child runs on another machine, where these paths mean nothing.
        if (config.inheritWorktrees && remote) {
          throw subgraphError("SUBGRAPH_INHERIT_WORKTREES_PLACED", `subgraph "${label}": inheritWorktrees is not supported on a placed subgraph (runsOn): the worktrees are on this host.`);
        }
        const inherited = config.inheritWorktrees
          ? [...new Set(usableWorktreePaths(state))].map((p) => ({ path: p }))
          : [];
        const runMemory = remote ? undefined : runMemoryOf(ctx);
        const runSeed = runMemory?.snapshot();
        const track = { worktrees: [] as unknown[] };
        const sink: unknown[] = [];
        let childState: Record<string, unknown>;
        try {
          childState = remote
            ? await remote.execute({ ctx, spec: remoteSpec!, input: withoutReservedKeys(childInput) })
            : await embedded!.invoke(
                {
                  ...withoutReservedKeys(childInput),
                  ...(runSeed && Object.keys(runSeed).length > 0 ? { [RUN_MEMORY_CHANNEL]: [{ kind: "replace", state: runSeed }] } : {}),
                  ...(inherited.length > 0 ? { [INHERITED_WORKTREES_CHANNEL]: inherited } : {}),
                },
                withOwnWorktreeSink(childRunConfig(lgConfig, ctx.nodeId), sink),
                track,
              );
        } catch (err) {
          // A pause for a human keeps the child's worktrees: the child resumes in them. Anything else
          // (failure, cancel, abort) ends this invocation.
          if (embedded && !isInterruptLike(err)) await releaseChildWorktrees(ctx, embedded.spec, [...track.worktrees, ...sink], inherited, "error");
          throw err;
        }
        const paused = Array.isArray(childState["__interrupt__"]) && (childState["__interrupt__"] as unknown[]).length > 0;
        if (embedded && !paused) await releaseChildWorktrees(ctx, embedded.spec, [...track.worktrees, ...sink], inherited, "completed");
        if (runMemory && isRunMemoryState(childState[RUN_MEMORY_CHANNEL])) {
          runMemory.merge(diffRunMemory(runSeed, childState[RUN_MEMORY_CHANNEL]));
        }
        // The child already emitted, logged and recorded its issues; they join this graph's `__issues` so
        // every sink of the run agrees (stripSubgraphState drops the child's engine channels).
        const childIssues = childState[ISSUES_CHANNEL];
        if (Array.isArray(childIssues) && nodeCtx._issueUpdates) {
          const known = new Set([...((state[ISSUES_CHANNEL] as RunIssue[] | undefined) ?? []), ...nodeCtx._issueUpdates].map((i) => issueDedupeKey(i)));
          for (const issue of childIssues as RunIssue[]) {
            if (!issue || typeof issue !== "object" || typeof issue.code !== "string" || known.has(issueDedupeKey(issue))) continue;
            known.add(issueDedupeKey(issue));
            nodeCtx._issueUpdates.push(issue);
          }
        }
        const clean = exposedChildState(label, child.outputs, stripSubgraphState(childState));
        // Only what flows back into the parent is fetched from the worker (artifact records in it).
        const flowBack = async (update: Record<string, unknown>): Promise<Record<string, unknown>> =>
          remote ? remote.stageOut(ctx, update) : update;

        // Explicit parent ← child mapping. The parent's reducer sees a delta
        // only when this parent channel is the one that seeded the child value.
        if (config.stateMap?.out) {
          return {
            update: await flowBack(
              projectExplicitOutput({
                out: config.stateMap.out,
                childState: clean,
                seeds,
                parentChannels,
                childChannelDefs: child.channelDefs,
                resolve: (ref) => resolveRef(ref, clean, {}, ctx),
              }),
            ),
          };
        }

        // Opt out of writing anything into the parent.
        if (isOutputNone(config.output)) {
          return { update: {} };
        }

        // Explicit to/map: slug + projections (not a full child-state merge).
        if (
          config.output != null &&
          typeof config.output === "object" &&
          (config.output.to != null || config.output.map != null)
        ) {
          return {
            update: await flowBack(
              applyOutput(config.output, clean, {
                nodeId: parentNodeId,
                scope: { result: clean, ...clean },
              }),
            ),
          };
        }

        // No explicit mapping: merge channels that share a name. Changed child-only
        // channels stay on the update so `map` can unwrap them; the parent graph
        // drops any key it did not declare.
        return {
          update: await flowBack(
            projectMatchingOutput({
              childState: clean,
              seeds,
              parentChannels,
              childChannelDefs: child.channelDefs,
            }),
          ),
        };
      },
    };
  },
});

function withOwnWorktreeSink<C extends { configurable?: Record<string, unknown> }>(config: C, sink: unknown[]): C {
  return { ...config, configurable: { ...(config.configurable ?? {}), [OWN_WORKTREE_SINK_KEY]: sink } };
}

function isInterruptLike(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false;
  const name = (err as { name?: string }).name ?? "";
  return name === "GraphInterrupt" || name === "NodeInterrupt" || "lg_interrupt" in err;
}

/**
 * The end of one subgraph invocation: remove the worktrees the child created itself, by the
 * policy a top-level run uses (`runtime.worktrees.cleanupOnEnd`, via the same lifecycle hook).
 * The child's own `runtime.worktrees` decides when it declares one (so `cleanupOnEnd: false` keeps
 * them); otherwise the enclosing graph's setting carries down. Inherited worktrees are never
 * passed on, and a failing removal never fails or masks the run.
 */
async function releaseChildWorktrees(
  ctx: NodeRunContext,
  childSpec: GraphSpec,
  own: unknown[],
  inherited: ReadonlyArray<{ path: string }>,
  outcome: "completed" | "error",
): Promise<void> {
  const skip = new Set(inherited.map((e) => path.resolve(e.path)));
  const entries = own.filter((e) => {
    const p = (e as { path?: unknown } | null)?.path;
    if (typeof p !== "string" || skip.has(path.resolve(p))) return false;
    const key = `${path.resolve(p)}\0${String((e as { repo?: unknown }).repo ?? "")}`;
    if (skip.has(key)) return false; // already listed (the channel and the sink both report it)
    skip.add(key);
    return true;
  });
  if (entries.length === 0) return;
  const cleanupOnEnd = childSpec.runtime?.worktrees ? childSpec.runtime.worktrees.cleanupOnEnd === true : ctx.config.worktreeCleanup === true;
  if (!cleanupOnEnd) return;
  const spec = {
    ...childSpec,
    runtime: { ...childSpec.runtime, worktrees: { ...childSpec.runtime?.worktrees, cleanupOnEnd: true } },
  } as GraphSpec;
  try {
    await (subgraphHostOptions(ctx).registry ?? registry).subgraphEndHooks({
      spec,
      threadId: ctx.meta.threadId ?? "",
      state: { [WORKTREES_CHANNEL]: entries },
      outcome,
      policy: nodePolicyOf(ctx),
    });
  } catch {
    /* best effort: the worktrees stay, the run's own result stands */
  }
}

/** Load the child graph and its channel definitions without compiling it. */
export async function loadChildSpec(
  uses: string,
  inlineSpec: GraphSpec | undefined,
  parentNodeId: string,
  ctx: NodeRunContext,
  entry?: string,
): Promise<ChildSpecInfo> {
  let spec: GraphSpec;
  let cwd = ctx.config.graphDir ?? ctx.workspace;
  if (inlineSpec) {
    spec = inlineSpec;
  } else {
    assertSubgraphFileAllowed(nodePolicyOf(ctx), uses, `subgraph node "${parentNodeId}"`);
    const { loadGraph } = await import("../loader.js");
    const aliases =
      (ctx.config as { subgraphs?: Record<string, string> }).subgraphs ?? {};
    const ref = aliases[uses] ?? uses;

    const loaded = await loadGraph(ref, { cwd });
    if (!loaded.spec) {
      throw new Error(
        `subgraph: could not load "${uses}" (${ref}): ${loaded.diagnostics.map((d) => d.message).join("; ")}`,
      );
    }
    spec = loaded.spec;
    // A flow reference (`../research@4`) loads a file somewhere else: use its folder.
    cwd = path.dirname(graphFile(loaded.spec) ?? path.resolve(cwd, ref));
  }
  if (entry !== undefined) {
    const problem = subgraphEntryProblem(entry, spec);
    if (problem) throw subgraphError("SUBGRAPH_ENTRY_INVALID", `subgraph "${uses || parentNodeId}": ${problem}`);
  }

  const declared = ensureDeclaredOutputChannels(spec);
  const channelDefs: Record<string, ChannelMergeDef> = {};
  for (const [name, def] of Object.entries(declared.state?.channels ?? {})) {
    channelDefs[name] = {
      ...(def.type ? { type: def.type } : {}),
      ...(def.reducer ? { reducer: def.reducer } : {}),
    };
  }
  return {
    spec,
    cwd,
    channels: Object.keys(channelDefs),
    channelDefs,
    inputs: Array.isArray(spec.inputs) ? spec.inputs : [],
    outputs: Array.isArray(spec.outputs) ? spec.outputs : [],
  };
}

/** The child as a worker receives it: `uses:` children (and theirs) inlined as `spec:`. */
async function loadRemoteChild(
  uses: string,
  inlineSpec: GraphSpec | undefined,
  parentNodeId: string,
  ctx: NodeRunContext,
  entry?: string,
): Promise<ChildSpecInfo> {
  if (entry !== undefined) {
    // The worker compiles the spec it is sent and has no way to start it elsewhere; validate reports this too.
    throw subgraphError("SUBGRAPH_ENTRY_PLACED", `subgraph "${uses || parentNodeId}": entry is not supported on a placed subgraph (runsOn). Remove runsOn, or start the child at START.`);
  }
  const info = await loadChildSpec(uses, inlineSpec, parentNodeId, ctx);
  const { bundleGraphForRemote } = await import("../runtime/bundle-graph.js");
  // Blockers (shell, skills, imports) describe what a generic server cannot run; the worker chosen
  // for this node was preflighted for exactly this spec, so they are not refused here.
  const bundled = await bundleGraphForRemote(info.spec, { cwd: info.cwd });
  return { ...info, spec: bundled.spec };
}

async function loadChild(
  uses: string,
  inlineSpec: GraphSpec | undefined,
  parentNodeId: string,
  parentEvents: EventBus,
  ctx: NodeRunContext,
  entry?: string,
): Promise<EmbeddedChild> {
  const { compileGraphForEmbedding, resolveGraphWorkspace } = await import("../compiler.js");
  const { spec, cwd, channels, channelDefs, inputs, outputs } = await loadChildSpec(uses, inlineSpec, parentNodeId, ctx, entry);

  const forwardSink = (event: FlowgraphEvent) => {
    // The child numbered the event already; keeping its seq leaves no gap in the parent's stream.
    parentEvents.emit(event.type, event.data, {
      ...event.scope,
      parentSpanId: parentNodeId,
      parentNodeId,
      subgraph: event.scope.subgraph ? `${parentNodeId}/${event.scope.subgraph}` : parentNodeId,
    }, event.seq);
  };

  const hostOpts = subgraphHostOptions(ctx);
  const extraContext: Record<symbol, unknown> = {};
  const ctxSymbols = ctx as unknown as Record<symbol, unknown>;
  for (const sym of (hostOpts.registry ?? registry).subgraphContextSymbols()) {
    if (sym in ctxSymbols) extraContext[sym] = ctxSymbols[sym];
  }

  const { compiledLg } = await compileGraphForEmbedding(spec, {
    ...hostOpts,
    cwd,
    workspace: resolveGraphWorkspace(spec, ctx.workspace),
    sinks: [forwardSink],
    store: childStore(spec, ctx),
    worktreeCleanupDefault: ctx.config.worktreeCleanup === true,
    ...(nodePolicyOf(ctx) ? { nodePolicy: nodePolicyOf(ctx)! } : {}),
    // The parent's own providers, so the child answers with the same ones.
    providers: graphProviderList(ctx),
    extraContext,
    ...(parentMemoryRuntime(ctx) ? { memory: parentMemoryRuntime(ctx)! } : { memory: "ephemeral" as const }),
  }, entry !== undefined ? { entry } : {});

  return {
    spec,
    async invoke(input, lgConfig, track) {
      // Same result as `compiledLg.invoke` (the last "values" chunk, interrupts attached), but watching
      // the child's own worktrees as it goes, because a throw returns no state.
      const stream = await compiledLg.stream(
        input as Parameters<typeof compiledLg.stream>[0],
        { ...(lgConfig as Parameters<typeof compiledLg.stream>[1]), streamMode: "values" },
      );
      const interrupts: unknown[] = [];
      let latest: Record<string, unknown> | undefined;
      for await (const chunk of stream as AsyncIterable<Record<string, unknown>>) {
        if (chunk && typeof chunk === "object" && Array.isArray(chunk["__interrupt__"])) {
          interrupts.push(...(chunk["__interrupt__"] as unknown[]));
          continue;
        }
        latest = chunk;
        if (track && chunk && Array.isArray(chunk[WORKTREES_CHANNEL])) track.worktrees = chunk[WORKTREES_CHANNEL] as unknown[];
      }
      const result = { ...(latest ?? {}), ...(interrupts.length > 0 ? { __interrupt__: interrupts } : {}) };
      return result;
    },
    channels,
    channelDefs,
    inputs,
    outputs,
  };
}

/**
 * The child shares the parent's long-term store (one store per run tree), so memory
 * written by a subgraph is visible to the parent and vice versa.
 */
export function childStore(_spec: GraphSpec, ctx: NodeRunContext): BaseStore | "none" {
  return ctx.store ?? "none";
}

/**
 * Subgraphs share the root graph's memory runtime: the same backend, identity,
 * graph name (scopes are keyed by the root graph) and per-thread bindings.
 */
export function parentMemoryRuntime(ctx: NodeRunContext): MemoryRuntime | undefined {
  return (ctx as unknown as Record<symbol, unknown>)[MEMORY_RUNTIME] as MemoryRuntime | undefined;
}

/**
 * The child's state without reserved channels (every `__` name: `__once`,
 * `__agentReplay`, `__services`, `__worktrees`, `__interrupt__`, ...). Those
 * are the child's own bookkeeping; letting them flow into the parent would
 * let a child write the parent's engine channels.
 */
export function stripSubgraphState(state: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(state)) {
    if (k === ONCE_CHANNEL || isReservedChannel(k)) continue;
    out[k] = v;
  }
  return out;
}

function subgraphError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code, retryable: false });
}

/**
 * The call boundary, inbound: what the parent hands the child is checked against the child's
 * declared `inputs` (defaults applied, required and type checks) and against its channels, so a
 * key the child does not declare is an error instead of being dropped. A same-name parent channel
 * that is copied in implicitly and holds `null` means "no value yet" and is not checked.
 */
/** For a value of the wrong primitive type, how to convert it in the call; nothing is coerced at run time. */
function conversionHint(issue: string, child: Pick<ChildSpecInfo, "inputs">, values: Record<string, unknown>): string {
  for (const field of child.inputs ?? []) {
    const value = values[field.key];
    const wanted = field.type ?? "string";
    if (!issue.includes(`(${field.key}): expected a`) || typeof value === wanted) continue;
    const given = typeof value;
    if (given !== "string" && given !== "number" && given !== "boolean") continue;
    const fn = wanted === "string" || wanted === "number" ? wanted : undefined;
    return ` (got a ${given}; nothing is converted${fn ? `: pass "{{ ${fn}(<expression>) }}"` : ""})`;
  }
  return "";
}

export function checkChildInput(
  label: string,
  child: Pick<ChildSpecInfo, "channels" | "inputs">,
  input: Record<string, unknown>,
  explicitKeys: readonly string[],
): Record<string, unknown> {
  const explicit = new Set(explicitKeys);
  const checked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value == null && !explicit.has(key)) continue;
    checked[key] = value;
  }
  try {
    return { ...input, ...resolveAndValidateInput(child.inputs, withoutReservedKeys(checked), new Set(child.channels)) };
  } catch (err) {
    if (!(err instanceof InputValidationError)) throw err;
    throw new InputValidationError(
      err.issues.map((issue) => `subgraph "${label}": ${issue}${conversionHint(issue, child, checked)}`),
      err.errors,
    );
  }
}

/**
 * The call boundary, outbound: each declared output must be present (unless `required: false`)
 * and match its contract, and only declared outputs go back to the parent. A child that declares
 * none returns its whole state.
 */
export function exposedChildState(
  label: string,
  outputs: readonly OutputField[],
  state: Record<string, unknown>,
): Record<string, unknown> {
  if (outputs.length === 0) return state;
  const exposed: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const field of outputs) {
    const value = state[field.key];
    if (value === undefined || value === null) {
      if (field.required !== false) problems.push(`output "${field.key}" was not produced`);
      if (value !== undefined) exposed[field.key] = value;
      continue;
    }
    let check;
    try {
      check = compileChannelContract({ type: field.type, schema: field.schema });
    } catch (err) {
      if (err instanceof ContractSchemaError) {
        throw subgraphError("SUBGRAPH_OUTPUT_INVALID", `subgraph "${label}": output "${field.key}": invalid schema: ${err.message}`);
      }
      throw err;
    }
    const problem = check?.(value);
    if (problem) problems.push(`output "${field.key}" does not match its contract: ${problem}`);
    exposed[field.key] = value;
  }
  if (problems.length > 0) {
    throw subgraphError("SUBGRAPH_OUTPUT_INVALID", `subgraph "${label}": ${problems.join("; ")}`);
  }
  return exposed;
}

export function resolveRef(
  ref: unknown,
  primary: Record<string, unknown>,
  input: Record<string, unknown>,
  ctx: NodeRunContext,
): unknown {
  if (typeof ref !== "string") return ref;
  // stateMap refs never read reserved channels, on either side.
  if (ref.includes("{{")) {
    const visible = stripSubgraphState(primary);
    return renderDeep(ref, { state: visible, result: visible, input, config: ctx.config, run: ctx.meta });
  }
  if (isReservedChannel(ref.trim())) return undefined;
  return primary[ref];
}
