/**
 * Built-in node type: `map`
 *
 * Fan-out is expanded at compile time into a dispatcher (LangGraph `Send` per
 * item), a worker, and a join that restores `collect.to` order. This module
 * still registers the type and runs a single inner item for the worker.
 */

import { z } from "zod";
import { MapWithSchema } from "@flowgraph/spec";
import { evalGuard, guardExpression, renderDeep } from "@flowgraph/expr";
import type { OutputMapping } from "@flowgraph/spec";
import { registry, defineNode, type CompiledNode, type BuildContext, type NodeResult } from "../registry.js";
import type { NodeRunContext } from "../context.js";
import { assertNodeSpecAllowed, assertNodeTypeAllowed, isReservedChannel, nodePolicyOf, withoutReservedKeys } from "../node-policy.js";
import type { MapMemo } from "../runtime/map-memo.js";
import { lastErrorOf, type RunIssue } from "../runtime/run-issues.js";
import { ISSUES_CHANNEL } from "../runtime/state-annotation.js";
import { ROUTING_CHANNEL } from "../runtime/routing-policy.js";
import { applyOutput } from "./output.js";

const configSchema = MapWithSchema;
type Config = z.infer<typeof configSchema>;

export const mapNode = defineNode<Config>({
  type: "map",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: configSchema as any,
  capabilities: { interruptible: true, hostAccess: false },

  build(): CompiledNode {
    return {
      contract: {},
      capabilities: { interruptible: true, hostAccess: false },
      async run(): Promise<NodeResult> {
        throw new Error("map node was not expanded at compile time (internal error).");
      },
    };
  },
});

export interface MapTask {
  /** Absent on checkpoints from versions before per-invocation collection bags. */
  round?: string;
  memoGeneration?: number;
  mapId: string;
  index: number;
  item: unknown;
  as: string;
  count: number;
  /**
   * A `dependsOn` map item's finished dependencies' results, keyed by item id
   * (`with.id`) or, without ids, by index. Bound as `{{ deps }}`.
   */
  deps?: Record<string, unknown>;
}

export function mapSyntheticIds(mapId: string): { workerId: string; joinId: string; waveId: string } {
  const safe = mapId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return { workerId: `mapw_${safe}`, joinId: `mapj_${safe}`, waveId: `mapd_${safe}` };
}

/**
 * The dependency plan a `dependsOn` map keeps in its collection bag, so later
 * waves send the items and memo generation the map started with even if state
 * changed in between.
 */
export interface MapPlan {
  over: unknown[];
  deps: number[][];
  /** Each item's key in `{{ deps }}`: its `with.id`, or its index as a string. Absent on older checkpoints. */
  keys?: string[];
  memoGeneration?: number;
}

const planError = (code: string, message: string) => Object.assign(new Error(message), { code, retryable: false });

/**
 * Resolve each item's `dependsOn` to item indexes and reject a plan that could
 * never finish, before any item starts. Numbers are indexes; strings are ids
 * rendered by `with.id`.
 */
export function planMapDependencies(
  mapId: string,
  config: Config,
  over: unknown[],
  scope: Record<string, unknown>,
): { deps: number[][]; keys: string[] } {
  const at = (index: number) => ({ ...scope, [config.as]: over[index], index });
  const ids = new Map<string, number>();
  if (config.id !== undefined) {
    over.forEach((_, index) => {
      const id = renderDeep(config.id, at(index));
      if (typeof id !== "string" || !id) {
        throw planError("MAP_ITEM_ID_INVALID", `map "${mapId}": item ${index} id rendered ${JSON.stringify(id) ?? "undefined"}; with.id must render a non-empty string.`);
      }
      const prior = ids.get(id);
      if (prior !== undefined) {
        throw planError("MAP_ITEM_ID_DUPLICATE", `map "${mapId}": items ${prior} and ${index} both have id "${id}"; dependsOn needs unique ids.`);
      }
      ids.set(id, index);
    });
  }
  const label = (index: number) => {
    const id = [...ids].find(([, i]) => i === index)?.[0];
    return id === undefined ? `item ${index}` : `item ${index} ("${id}")`;
  };
  const deps = over.map((_, index) => {
    const raw = renderDeep(config.dependsOn, at(index));
    const values = raw == null || raw === "" ? [] : Array.isArray(raw) ? raw : [raw];
    const out = new Set<number>();
    for (const value of values) {
      let dep: number | undefined;
      if (typeof value === "number" && Number.isInteger(value)) {
        if (value < 0 || value >= over.length) {
          throw planError("MAP_DEPENDENCY_UNKNOWN", `map "${mapId}": ${label(index)} depends on index ${value}, but "over" has ${over.length} items.`);
        }
        dep = value;
      } else if (typeof value === "string" && value) {
        dep = ids.get(value);
        if (dep === undefined) {
          throw planError("MAP_DEPENDENCY_UNKNOWN", config.id === undefined
            ? `map "${mapId}": ${label(index)} depends on "${value}", but ids need with.id; without it dependsOn takes item indexes.`
            : `map "${mapId}": ${label(index)} depends on "${value}", which is not the id of any item.`);
        }
      } else {
        throw planError("MAP_DEPENDENCY_UNKNOWN", `map "${mapId}": ${label(index)} dependsOn rendered ${JSON.stringify(value) ?? "undefined"}; use an item id (string) or index (integer).`);
      }
      if (dep === index) throw planError("MAP_DEPENDENCY_CYCLE", `map "${mapId}": ${label(index)} depends on itself.`);
      out.add(dep);
    }
    return [...out].sort((a, b) => a - b);
  });
  // Kahn: whatever never becomes ready sits on or behind a cycle.
  const remaining = new Map(deps.map((d, i) => [i, d.length]));
  const ready = deps.flatMap((d, i) => (d.length ? [] : [i]));
  const dependents = over.map(() => [] as number[]);
  deps.forEach((d, i) => d.forEach((dep) => dependents[dep]!.push(i)));
  while (ready.length) {
    const done = ready.pop()!;
    remaining.delete(done);
    for (const next of dependents[done]!) {
      const left = remaining.get(next)! - 1;
      remaining.set(next, left);
      if (left === 0) ready.push(next);
    }
  }
  if (remaining.size) {
    // Walk unfinished dependencies from a blocked item until one repeats: that is a cycle.
    const path: number[] = [];
    let current = remaining.keys().next().value!;
    while (!path.includes(current)) {
      path.push(current);
      current = deps[current]!.find((dep) => remaining.has(dep))!;
    }
    const cycle = [...path.slice(path.indexOf(current)), current].map(label);
    throw planError("MAP_DEPENDENCY_CYCLE", `map "${mapId}": dependency cycle ${cycle.join(" -> ")} (each waits on the next).`);
  }
  const keys = over.map((_, index) => String(index));
  for (const [id, index] of ids) keys[index] = id;
  return { deps, keys };
}

/**
 * `{{ deps }}` for one item: each dependency's collected result, keyed by the
 * dependency's id (or index). Only finished dependencies are listed; an item
 * starts only when all of them finished.
 */
export function mapItemDeps(plan: MapPlan, index: number, results: ReadonlyMap<number, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const dep of plan.deps[index] ?? []) {
    if (results.has(dep)) out[plan.keys?.[dep] ?? String(dep)] = results.get(dep);
  }
  return out;
}

/** Items not yet sent whose dependencies all finished; items behind a failed one never become ready. */
export function readyMapItems(deps: number[][], sent: ReadonlySet<number>, finished: ReadonlySet<number>): number[] {
  return deps.flatMap((d, i) => (!sent.has(i) && d.every((dep) => finished.has(dep)) ? [i] : []));
}

/** Run the inner node for one mapped item. */
export async function runMapItem(
  buildCtx: BuildContext,
  mapId: string,
  config: Config,
  state: Record<string, unknown>,
  ctx: NodeRunContext,
  task: MapTask,
  memo?: MapMemo,
): Promise<unknown> {
  const parentInput = (ctx as NodeRunContext & { _input?: Record<string, unknown> })._input ?? {};
  const baseScope = { state, input: parentInput, config: ctx.config, run: ctx.meta, lastError: lastErrorOf(state[ISSUES_CHANNEL] as RunIssue[] | undefined, state[ROUTING_CHANNEL]) };
  const as = config.as;
  // The item is bound directly as `{{ <as> }}`; `{{ index }}` is its position in `over`.
  // A dependsOn item also sees its dependencies' results as `{{ deps }}`; an item named `deps` wins.
  const itemScope = { ...baseScope, ...(task.deps !== undefined ? { deps: task.deps } : {}), [as]: task.item, index: task.index };
  const innerSpec = config.node as Record<string, unknown>;
  const innerType = String(innerSpec["type"] ?? "");
  const effectiveRegistry = buildCtx.registry ?? registry;
  assertNodeTypeAllowed(nodePolicyOf(ctx), innerType, `map node "${mapId}" inner node`, effectiveRegistry);
  assertNodeSpecAllowed(nodePolicyOf(ctx), innerSpec, `map node "${mapId}" inner node`);
  const factory = effectiveRegistry.get(innerType);
  if (!factory) {
    throw new Error(`map node "${mapId}": inner node type "${innerType}" is not registered.`);
  }

  const originalWith = (innerSpec["with"] as Record<string, unknown> | undefined) ?? {};
  const parsed = factory.configSchema.safeParse(originalWith);
  if (!parsed.success) {
    throw new Error(
      `map node inner config error: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ")}`,
    );
  }
  // Output expressions need the completed result as well as the item. Build
  // the inner node with its default raw output, then apply that projection once.
  const { output: rawOutput, ...requestWith } = originalWith;
  const { output: _parsedOutput, ...parsedWith } = parsed.data as Record<string, unknown>;
  const renderedWith = renderDeep(requestWith, itemScope) as Record<string, unknown>;
  const renderedInput = withoutReservedKeys(
    innerSpec["input"] !== undefined ? renderDeep(innerSpec["input"], itemScope) : {},
  ) as Record<string, unknown>;
  // An item whose body `when` is false is skipped: it contributes nothing to the collected results.
  if (typeof innerSpec["when"] === "string" && innerSpec["when"].trim()) {
    if (!evalGuard(guardExpression(innerSpec["when"]), { ...itemScope, input: renderedInput })) {
      ctx.emit("node.skipped", { nodeId: `${mapId}[${task.index}]`, mapId, index: task.index });
      return undefined;
    }
  }
  const renderedSpec = { ...innerSpec, id: ctx.nodeId, with: { ...parsedWith, ...renderedWith } };
  assertNodeSpecAllowed(nodePolicyOf(ctx), renderedSpec, `map node "${mapId}" rendered inner node`);
  const mergedConfig = { ...parsedWith, ...(inertTemplates(renderedWith) as Record<string, unknown>) };
  const innerNodeSpec = { ...innerSpec, id: ctx.nodeId, with: mergedConfig };
  const compiledInner = factory.build(buildCtx, innerNodeSpec, mergedConfig);

  // The item's `with.id`, so a dry-run fixture can key it by id instead of position.
  const itemKey = config.id !== undefined ? renderDeep(config.id, itemScope) : undefined;
  const childCtx: NodeRunContext & { _input: Record<string, unknown>; mapItem: { mapId: string; index: number; key?: string } } = {
    ...ctx,
    // A numeric id (`{{ t.n }}`) keys the item as its string form, as a fixture names it.
    mapItem: { mapId, index: task.index, ...((typeof itemKey === "string" && itemKey) || typeof itemKey === "number" ? { key: String(itemKey) } : {}) },
    nodeId: `${mapId}[${task.index}]`,
    nodeType: innerType,
    _input: renderedInput,
    render: (tpl: string, extra: Record<string, unknown> = {}) =>
      renderDeep(tpl, { ...itemScope, ...extra }),
  };

  const invoke = async () => unwrapUpdate(await compiledInner.run(state, childCtx));
  const value = memo
    ? await memo.run({ spec: { ...innerSpec, with: requestWith }, config: mergedConfig, input: renderedInput }, invoke, itemScope, childCtx)
    : await invoke();
  if (rawOutput === undefined) return value;
  const output = typeof rawOutput === "object" && rawOutput !== null
    ? { ...rawOutput, ...("to" in rawOutput ? { to: renderDeep(rawOutput.to, itemScope) } : {}) }
    : rawOutput;
  const projected = applyOutput(output as OutputMapping, value, { nodeId: ctx.nodeId, scope: itemScope });
  if (output && typeof output === "object" && "map" in output && output.map && typeof output.map === "object") {
    // The declared map is the collected record, even when it has one key.
    return Object.fromEntries(Object.keys(output.map).filter(key => key.trim() && !isReservedChannel(key)).map(key => [key, projected[key]]));
  }
  return unwrapUpdate({ update: projected });
}

/**
 * The map renders the inner `with` once, with the item in scope and no
 * `secret`, so `{{ secret.X }}` in a map body renders as null. The inner node
 * then renders its config again with its own scope. Values the map rendered
 * may carry item data, so any string that still contains `{{` becomes a
 * quoted literal that renders to itself. A field the inner node does not
 * render would see the quoted form, so this only touches strings that
 * contain `{{`.
 */
function inertTemplates(value: unknown): unknown {
  if (typeof value === "string") {
    if (!value.includes("{{")) return value;
    const quoted = value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t");
    return `{{ "${quoted}" }}`;
  }
  if (Array.isArray(value)) return value.map(inertTemplates);
  if (value != null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inertTemplates(v)]));
  }
  return value;
}

/**
 * Reduce a NodeResult to a single collectable value.
 * Prefers an explicit `to`/`map` channel over the reserved `outputs` slug.
 */
export function unwrapUpdate(res: NodeResult): unknown {
  const raw = "update" in res ? res.update : "command" in res ? (res.command.update ?? {}) : {};
  // `__` bookkeeping channels are not results.
  const update = Object.fromEntries(Object.entries(raw).filter(([k]) => !isReservedChannel(k)));
  const keys = Object.keys(update);

  const nonOutputs = keys.filter((k) => k !== "outputs");
  if (nonOutputs.length === 1) return update[nonOutputs[0]!];
  if (nonOutputs.length > 1) return update;

  if (keys.length === 1 && keys[0] === "outputs") {
    const nested = update["outputs"];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const nestedKeys = Object.keys(nested as Record<string, unknown>);
      if (nestedKeys.length === 1) return (nested as Record<string, unknown>)[nestedKeys[0]!];
    }
    return nested;
  }

  if (keys.length === 1) return update[keys[0]!];
  return update;
}

/**
 * The join's state update. `collect.to` / `collect.map` are author-chosen
 * channel names, so `__` names are dropped here for every graph: the map
 * node owns no engine channel.
 */
export function collectMapResults(
  config: Config,
  bag: Array<{ i: number; v: unknown }>,
  nodeId: string,
  baseScope: Record<string, unknown>,
): Record<string, unknown> {
  return withoutReservedKeys(collectMapUpdate(config, bag, nodeId, baseScope));
}

function collectMapUpdate(
  config: Config,
  bag: Array<{ i: number; v: unknown }>,
  nodeId: string,
  baseScope: Record<string, unknown>,
): Record<string, unknown> {
  // `undefined` is a skipped item (its body `when` was false): nothing was collected for it.
  const ordered = [...bag].sort((a, b) => a.i - b.i).filter((x) => x.v !== undefined).map((x) => x.v);
  if (
    config.collect != null &&
    typeof config.collect === "object" &&
    config.collect.map != null
  ) {
    const update = applyOutput(
      { to: config.collect.to, ...(config.collect.raw !== undefined ? { raw: config.collect.raw } : {}) },
      ordered,
      { nodeId, scope: baseScope },
    );
    for (const [channel, expr] of Object.entries(config.collect.map)) {
      if (!channel.trim()) continue;
      update[channel] = ordered.map((r) => renderDeep(expr, { result: r, item: r }));
    }
    return update;
  }
  return applyOutput(config.collect, ordered, { nodeId, scope: baseScope });
}
