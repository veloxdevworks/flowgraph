/**
 * Replay scratchpad for agent nodes after LangGraph interrupt().
 *
 * `permission: ask` (and other HITL inside an agent loop) suspends via
 * interrupt(), which replays the whole node on resume. Without a cache the
 * provider re-invokes the model (re-billed, non-deterministic) and re-executes
 * tools that already ran.
 *
 * Entries are isolated by thread, checkpoint task, namespace and nested node
 * path. Built-in durable savers persist completed steps before execution can
 * advance. Private interrupt attachments keep older checkpoints compatible.
 * Memory savers retain steps for the lifetime of the saver instance.
 */

import type { UsageLedger } from "../usage/ledger.js";
import { createHash } from "node:crypto";
import { AIMessage } from "@langchain/core/messages";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

/** JSON-safe snapshot of a replay value (revives LangChain AIMessage on load). */
export function serializeReplayValue(value: unknown): unknown {
  if (value instanceof AIMessage) {
    return {
      __fg: "AIMessage",
      content: value.content,
      tool_calls: value.tool_calls ?? [],
      id: value.id,
      name: value.name,
      additional_kwargs: value.additional_kwargs,
      usage_metadata: value.usage_metadata,
    };
  }
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return String(value);
  }
}

export function deserializeReplayValue(value: unknown): unknown {
  if (isPlainObject(value) && value["__fg"] === "AIMessage") {
    const rawContent = value["content"];
    const content = typeof rawContent === "string" || Array.isArray(rawContent) ? rawContent : JSON.stringify(rawContent ?? "");
    return new AIMessage({
      content,
      tool_calls: Array.isArray(value["tool_calls"]) ? (value["tool_calls"] as AIMessage["tool_calls"]) : [],
      additional_kwargs: isPlainObject(value["additional_kwargs"]) ? value["additional_kwargs"] : {},
      ...(isPlainObject(value["usage_metadata"]) ? { usage_metadata: value["usage_metadata"] } : {}),
      ...(typeof value["id"] === "string" ? { id: value["id"] } : {}),
      ...(typeof value["name"] === "string" ? { name: value["name"] } : {}),
    } as ConstructorParameters<typeof AIMessage>[0]);
  }
  return value;
}

export function serializeReplayDump(entries: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entries)) {
    out[k] = serializeReplayValue(v);
  }
  return out;
}

export function deserializeReplayDump(entries: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entries)) {
    out[k] = deserializeReplayValue(v);
  }
  return out;
}


/** Replay entries of one graph execution, keyed by node path (see {@link replayNodeKey}). */
export class ReplayStore {
  private redact: (value: unknown) => unknown = value => value;
  setRedactor(redact: (value: unknown) => unknown): void { this.redact = redact; }
  private readonly nodes = new Map<string, Map<string, unknown>>();
  private readonly durable = new Map<string, {task:string; write:(entries:Record<string,unknown>,index:string,expected:unknown)=>void|Promise<void>; pending:Promise<void>}>();
  async bind(key:string, task:string, read:()=>Record<string,unknown>|undefined|Promise<Record<string,unknown>|undefined>, write:(entries:Record<string,unknown>,index:string,expected:unknown)=>void|Promise<void>, initialize?:(entries:Record<string,unknown>)=>void|Promise<void>):Promise<void> {
    const prior=this.durable.get(key);
    if(prior?.task===task){await prior.pending;return;}
    if(prior)await prior.pending;
    let stored=await read();
    if(stored===undefined&&initialize){
      if(prior)this.nodes.delete(key);
      await initialize(this.snapshot(key));
      stored=await read();
      if(stored===undefined)throw Object.assign(new Error("Replay initialization was not persisted"),{code:"REPLAY_WRITE_FAILED",retryable:false});
    }
    if(stored!==undefined){this.nodes.delete(key);this.load(key,stored);}
    else if(prior)this.nodes.delete(key);
    this.durable.set(key,{task,write,pending:Promise.resolve()});
  }
  async flush(key:string):Promise<void>{await this.durable.get(key)?.pending;}
  async flushAll():Promise<void>{await Promise.all([...this.durable.values()].map(binding=>binding.pending));}
  private persist(key:string,index:string,expected:unknown):void {
    const binding=this.durable.get(key);if(!binding)return;
    const entries=this.snapshot(key);
    binding.pending=binding.pending.then(()=>binding.write(entries,index,expected===undefined?undefined:this.redact(serializeReplayValue(expected))));
    // flush surfaces failures before callers proceed; avoid an unhandled rejection.
    void binding.pending.catch(()=>undefined);
  }

  get(key: string, index: string): unknown | undefined {
    return this.nodes.get(key)?.get(index);
  }

  set(key: string, index: string, value: unknown): void {
    let entries = this.nodes.get(key);
    if (!entries) {
      entries = new Map();
      this.nodes.set(key, entries);
    }
    const expected=entries.get(index);
    entries.set(index, value);
    this.persist(key,index,expected);
  }

  clear(key: string): void {
    this.nodes.delete(key);
  }

  delete(key: string, index: string): void {
    const entries = this.nodes.get(key);
    const expected=entries?.get(index);
    entries?.delete(index);
    if (entries?.size === 0) this.nodes.delete(key);
    this.persist(key,index,expected);
  }

  has(key: string): boolean {
    return this.nodes.has(key);
  }

  /** JSON-safe copy of one node's entries, for an interrupt payload. */
  snapshot(key: string): Record<string, unknown> {
    const entries = this.nodes.get(key);
    if (!entries) return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) out[k] = this.redact(serializeReplayValue(v));
    return out;
  }

  /**
   * JSON-safe copies of the entries of `key` and of every key below it (a
   * node called as a tool by that node, at any depth), for an interrupt
   * payload. Keys without entries are left out.
   */
  snapshotUnder(key: string): Array<{ node: string; entries: Record<string, unknown> }> {
    const prefix = key.endsWith("]") ? key.slice(0, -1) : key;
    const out: Array<{ node: string; entries: Record<string, unknown> }> = [];
    for (const node of this.nodes.keys()) {
      if (node !== key && !node.startsWith(`${prefix},`)) continue;
      const entries = this.snapshot(node);
      if (Object.keys(entries).length > 0) out.push({ node, entries });
    }
    return out;
  }

  /** Load a snapshot taken by {@link snapshot}; entries already present win. */
  load(key: string, serialized: Record<string, unknown>): void {
    const map = this.nodes.get(key) ?? new Map<string, unknown>();
    for (const [k, v] of Object.entries(deserializeReplayDump(serialized))) {
      if (!map.has(k)) map.set(k, v);
    }
    this.nodes.set(key, map);
  }
}

/**
 * Key of one node's replay entries inside a {@link ReplayStore}: the ids of
 * the subgraph nodes it runs under, then its own id (`["sg", "a"]` for agent
 * `a` inside subgraph node `sg`). A child agent therefore never shares entries
 * with a parent node of the same id.
 */
export function replayNodeKey(path: readonly string[], nodeId: string): string {
  if (!nodeId) throw new Error("replay: a node id is required to build a replay key.");
  return JSON.stringify([...path, nodeId]);
}

/**
 * `config.configurable` key carrying the {@link RunScope} of the current
 * execution. LangGraph keeps `__` keys and non-primitive values out of
 * checkpoint metadata, and graph specs cannot set configurable values.
 */
export const RUN_SCOPE_KEY = "__flowgraphRunScope";

/** Per-execution values nodes read from their LangGraph config. */
export interface RunScope {
  readonly accounting?: UsageLedger | undefined;
  /** Replay entries of this execution. */
  readonly replay: ReplayStore;
  readonly checkpointer?: object;
  readonly replayWorkspace?: string;
  /** Original root restored from this thread's checkpoint, independent of host cwd. */
  readonly workspace?: string;
  /** Ids of the subgraph nodes between the top graph and the current graph. */
  readonly path: readonly string[];
  /**
   * Replay key of the top-level node this scope runs below (the LangGraph
   * task that is executing), set by {@link childRunConfig} when a scope
   * first moves below a top-level node. An interrupt raised at any depth
   * below it (a subgraph child, a map item, a node an agent called as a
   * tool, in any nesting) saves every entry under this key, because a resume
   * re-runs that whole task. Unset for top-level nodes themselves.
   */
  readonly root?: string | undefined;
  /** Run metadata of the top graph; embedded subgraphs report the same run and thread. */
  readonly meta?: { runId: string; threadId?: string | undefined; startedAt: string; graph: string } | undefined;
  /** Caller cancellation, excluding LangGraph's internal task-abort signal. */
  readonly signal?: AbortSignal | undefined;
  /** Graceful pause belongs to this invocation, not the compiled graph. */
  readonly pauseSignal?: AbortSignal | undefined;
}

/** The run scope in a LangGraph config, if the node runs inside a compiled graph execution. */
export function runScopeOf(config: unknown): RunScope | undefined {
  const conf = isPlainObject(config) ? config["configurable"] : undefined;
  const scope = isPlainObject(conf) ? conf[RUN_SCOPE_KEY] : undefined;
  return scope && typeof scope === "object" && (scope as RunScope).replay instanceof ReplayStore
    ? (scope as RunScope)
    : undefined;
}

export function runSignalOf(config: unknown, fallback?: AbortSignal): AbortSignal | undefined {
  const scope = runScopeOf(config);
  return scope ? scope.signal : fallback;
}

/** A copy of `config` whose run scope sits one subgraph level deeper, under node `nodeId`. */
export function childRunConfig<C extends { configurable?: Record<string, unknown> }>(config: C, nodeId: string): C {
  const scope = runScopeOf(config);
  if (!scope) return config;
  const child: RunScope = { ...scope, path: [...scope.path, nodeId], root: scope.root ?? replayNodeKey(scope.path, nodeId) };
  return { ...config, configurable: { ...(config.configurable ?? {}), [RUN_SCOPE_KEY]: child } };
}

/**
 * A node an agent calls as a tool runs one path level below the agent, under
 * the agent's tool call index (`tool:<n>`): its replay key is
 * `[...agentPath, agentId, "tool:<n>", nodeId]`, so two calls to the same
 * node, in one turn or across turns, never share entries.
 */
const TOOL_SEGMENT = /^tool:[0-9]+$/;
/** A node id, or a map item (`<mapId>[<index>]`). */
// eslint-disable-next-line no-control-regex
const ID_SEGMENT = /^[^[\]\u0000-\u001f]+(?:\[[0-9]+\])?$/;
const MAX_PATH_DEPTH = 64;
const MAX_SEGMENT_LENGTH = 256;

function parseNodeKey(key: unknown): string[] | undefined {
  if (typeof key !== "string") return undefined;
  let path: unknown;
  try {
    path = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(path) || path.length === 0 || !path.every((p) => typeof p === "string" && p)) return undefined;
  return path as string[];
}

/**
 * Whether `path` has the shape of a key the engine builds: node ids (a
 * top-level or subgraph child node, or a map item `id[n]`), where each
 * `tool:<n>` segment sits between the agent that made the call and the node
 * it called. A tool segment never starts or ends a path or follows another.
 */
function isEnginePath(path: readonly string[]): boolean {
  if (path.length === 0 || path.length > MAX_PATH_DEPTH) return false;
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!;
    if (seg.length > MAX_SEGMENT_LENGTH) return false;
    if (TOOL_SEGMENT.test(seg)) {
      if (i === 0 || i === path.length - 1 || TOOL_SEGMENT.test(path[i - 1]!)) return false;
    } else if (!ID_SEGMENT.test(seg) || seg.startsWith("tool:")) {
      return false;
    }
  }
  return true;
}

/** `path` equals `root` or extends it. */
function isAtOrBelow(path: readonly string[], root: readonly string[]): boolean {
  if (path.length < root.length) return false;
  for (let i = 0; i < root.length; i++) if (path[i] !== root[i]) return false;
  return true;
}

export interface ReplayLoadOptions {
  /**
   * The thread being resumed. When set, interrupts saved by releases before
   * per-execution replay stores (`{ key: "<threadId>:<nodeId>", entries }`)
   * are loaded for that top-level node, but only when the key names this
   * thread and the interrupt's own `__nodeId`.
   */
  threadId?: string | undefined;
  /**
   * Per interrupt (same order as the values), whether a node id is the
   * top-level node of the LangGraph task that holds the interrupt. When
   * given, a snapshot is loaded only if its root passes.
   */
  taskRoots?: ReadonlyArray<((nodeId: string) => boolean) | undefined> | undefined;
}

/**
 * Build the replay store for an execution that continues a thread's
 * checkpoint from the snapshot the engine attached to each of its pending
 * interrupts (pass only the interrupts of the snapshot read for that
 * thread). A snapshot names its root (the top-level node whose task raised
 * it, which must match the task) and the node that raised it (`at`, at or
 * below the root and ending with the engine-set `__nodeId`); it restores the
 * entries of keys at or below the root whose shape the engine could have
 * built. Anything else in the payload is ignored.
 */
export function replayStoreFromInterrupts(interruptValues: Iterable<unknown>, opts: ReplayLoadOptions = {}): ReplayStore {
  const store = new ReplayStore();
  let index = -1;
  for (const value of interruptValues) {
    index++;
    if (!isPlainObject(value)) continue;
    const data = value["data"];
    if (!isPlainObject(data)) continue;
    const blob = data["__agentReplay"];
    const nodeId = data["__nodeId"];
    if (!isPlainObject(blob) || typeof nodeId !== "string" || !nodeId) continue;
    const taskRoot = opts.taskRoots?.[index];
    if (opts.taskRoots && !taskRoot) continue;
    const key = blob["node"];
    const entries = blob["entries"];
    const root = parseNodeKey(key);
    if (root && isEnginePath(root) && (!taskRoot || taskRoot(root[0]!))) {
      const at = blob["at"] === undefined ? root : parseNodeKey(blob["at"]);
      if (!at || !isEnginePath(at) || !isAtOrBelow(at, root) || at[at.length - 1] !== nodeId) continue;
      if (isPlainObject(entries)) store.load(key as string, entries);
      const nested = blob["nested"];
      if (Array.isArray(nested)) {
        for (const item of nested) {
          if (!isPlainObject(item) || !isPlainObject(item["entries"])) continue;
          const path = parseNodeKey(item["node"]);
          if (path && path.length > root.length && isEnginePath(path) && isAtOrBelow(path, root)) {
            store.load(item["node"] as string, item["entries"]);
          }
        }
      }
      continue;
    }
    // Saved by an earlier release: read-only, top-level node, this thread only.
    const legacyKey = blob["key"];
    if (
      opts.threadId &&
      key === undefined &&
      legacyKey === `${opts.threadId}:${nodeId}` &&
      isPlainObject(entries) &&
      (!taskRoot || taskRoot(nodeId))
    ) {
      store.load(replayNodeKey([], nodeId), entries);
    }
  }
  return store;
}

/** JSON with object keys sorted, so equal arguments give equal text. */
function stableJson(value: unknown, depth = 0): string {
  if (depth > 64) return '"…"';
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v, depth + 1)).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k], depth + 1)}`).join(",")}}`;
  }
  const text = JSON.stringify(value);
  return text === undefined ? "null" : text;
}

/** Hash of a tool call's arguments, stored with its cached result. */
export function toolArgsHash(args: unknown): string {
  return createHash("sha256").update(stableJson(args)).digest("hex").slice(0, 32);
}

/** Marker key of a cached tool result recorded with the call it answers. */
const TOOL_CALL_MARK = "__fgToolCall";

/**
 * A cached tool result, with the tool name and argument hash of its call.
 * `interrupts`: how many `interrupt()` answers the call consumed while it ran
 * (a question it asked, approvals inside a node called as a tool), so a
 * replay that skips the call can skip their indices too (see skipInterrupts).
 */
export function recordedToolResult(tool: string, args: unknown, result: unknown, interrupts = 0): Record<string, unknown> {
  return { [TOOL_CALL_MARK]: { tool, args: toolArgsHash(args), ...(interrupts > 0 ? { interrupts } : {}) }, result };
}

/** How many interrupt answers a cached tool call consumed (0 for entries saved by earlier releases). */
export function recordedInterrupts(cached: unknown): number {
  if (!isPlainObject(cached) || !isPlainObject(cached[TOOL_CALL_MARK])) return 0;
  const n = cached[TOOL_CALL_MARK]["interrupts"];
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}

/** LangGraph's per-task scratchpad (`CONFIG_KEY_SCRATCHPAD`) as flowgraph reads it. */
export interface TaskScratchpad {
  /** Index of the last `interrupt()` call of this task run (-1 before the first). */
  interruptCounter: number;
  /** Resume answers recorded for this task, by interrupt index. */
  resume: unknown[];
  /** A new resume answer not yet taken by an `interrupt()` call. */
  nullResume?: unknown;
}

/** The scratchpad of the LangGraph task a node runs in; undefined outside one. */
export function taskScratchpad(config: unknown): TaskScratchpad | undefined {
  const conf = isPlainObject(config) ? config["configurable"] : undefined;
  const pad = isPlainObject(conf) ? conf["__pregel_scratchpad"] : undefined;
  if (!pad || typeof pad !== "object") return undefined;
  const p = pad as Partial<TaskScratchpad>;
  return typeof p.interruptCounter === "number" && Array.isArray(p.resume) ? (pad as TaskScratchpad) : undefined;
}

/**
 * Advance the task's interrupt index past `n` answers a replayed tool call
 * consumed when it ran. LangGraph hands resume answers to `interrupt()` calls
 * by position; a cached call does not call `interrupt()` again, so without
 * this every later interrupt of the node would receive an earlier answer.
 * Only answers already recorded are skipped.
 */
export function skipInterrupts(pad: TaskScratchpad | undefined, n: number): void {
  if (!pad || n <= 0) return;
  pad.interruptCounter = Math.min(pad.interruptCounter + n, pad.resume.length - 1);
}

/** Raised when a replayed tool result was recorded for a different call. */
export class ReplayMismatchError extends Error {
  readonly code = "REPLAY_MISMATCH";
  constructor(message: string) {
    super(message);
    this.name = "ReplayMismatchError";
  }
}

/**
 * The result to reuse for tool call `tool(args)` from a cached entry. A
 * result recorded for another tool or other arguments is refused with
 * {@link ReplayMismatchError} rather than given to this call. Entries saved
 * by earlier releases (a bare result) are reused as they are.
 */
export function replayedToolResult(cached: unknown, tool: string, args: unknown, where: string): unknown {
  if (!isPlainObject(cached) || !isPlainObject(cached[TOOL_CALL_MARK])) return cached;
  const mark = cached[TOOL_CALL_MARK];
  const hash = toolArgsHash(args);
  if (mark["tool"] !== tool || mark["args"] !== hash) {
    throw new ReplayMismatchError(
      `${where}: the saved result of this tool call belongs to ${String(mark["tool"])} (args ${String(mark["args"]).slice(0, 12)}), ` +
        `but the call being resumed is ${tool} (args ${hash.slice(0, 12)}). Refusing to reuse it; the run cannot be resumed safely.`,
    );
  }
  return cached["result"];
}

export function isGraphInterrupt(err: unknown): boolean {
  if (err == null || typeof err !== "object") return false;
  const name = (err as { name?: string }).name ?? "";
  return (
    name === "GraphInterrupt" ||
    name === "NodeInterrupt" ||
    "lg_interrupt" in err ||
    "__interrupt" in err
  );
}
