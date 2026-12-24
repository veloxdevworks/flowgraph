import { usageLedgerOf } from "./usage/ledger.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

interface EventAttribution {
  threadId: string;
  /** Per-invocation run id, applied only to the bus whose own run id is `from`. */
  run?: { from: string; to: string } | undefined;
  /** Identifies this one run/resume/continue call. Shared by subgraph buses started inside it. */
  invocationId: string;
}

const eventThread = new AsyncLocalStorage<EventAttribution>();

/** A fresh `inv-<uuid>` for one process invocation of a run (start, resume or continue). */
export function newInvocationId(): string {
  return `inv-${randomUUID()}`;
}

/** @internal The invocation id of the call running in this async context, if any. */
export function currentInvocationId(): string | undefined {
  return eventThread.getStore()?.invocationId;
}

/**
 * @internal Keep event attribution local to an invocation, including concurrent threads.
 * `run` re-labels events of the bus created with run id `run.from` as `run.to`, so each
 * invocation of one compiled graph reports its own run id. Other buses (embedded
 * subgraphs, child graphs) keep their own.
 */
export function withEventThread<T>(threadId: string, run: () => T, runId?: { from: string; to: string }, invocationId: string = newInvocationId()): T {
  return eventThread.run({ threadId, invocationId, ...(runId && runId.from !== runId.to ? { run: runId } : {}) }, run);
}

/**
 * The event bus and event types for flowgraph.
 * Events are read-only observations; they never block execution.
 */

export type EventType =
  | "run.start"
  | "run.end"
  | "run.error"
  | "run.aborted"
  | "run.paused"
  | "run.continued"
  | "run.issue"
  | "node.start"
  | "node.end"
  | "node.error"
  | "node.skipped"
  | "node.retry"
  | "node.timeout"
  | "node.output"
  | "state.update"
  | "edge.taken"
  | "router.decision"
  | "agent.step"
  | "agent.tool.call"
  | "agent.tool.result"
  | "agent.token"
  | "agent.usage"
  | "memory.recall"
  | "memory.write"
  | "memory.proposal"
  | "memory.notes"
  | "agent.context"
  | "skill.preflight"
  | "skill.start"
  | "skill.end"
  | "skill.error"
  | "mcp.tool.call"
  | "mcp.tool.result"
  | "mcp.resource.read"
  | "checkpoint.write"
  | "checkpoint.load"
  | "interrupt.raised"
  | "interrupt.resumed"
  | "interrupt.remind"
  | "interrupt.expired"
  | "hook.invoked"
  | "hook.error"
  | "log"
  | `custom.${string}`;

export interface EventScope {
  nodeId?: string;
  nodeType?: string;
  parentSpanId?: string;
  attempt?: number;
  /** Set when the node ran on another machine (ADR-0020): where, and the child run's thread id. */
  placement?: { target: string; childThreadId: string };
  /** Set on events forwarded from a background child run (`spawn` / `await`): the child's thread id. */
  childThreadId?: string;
  /** Set on events from inside a `subgraph` node: the subgraph node that hosts the event, as `parentSpanId`. */
  parentNodeId?: string;
  /** Set on events from inside a `subgraph` node: the chain of subgraph node ids, outermost first, joined with `/`. */
  subgraph?: string;
}

let _seq = 0;

export interface FlowgraphEvent<T = unknown> {
  id: string;
  type: EventType;
  ts: string;
  runId: string;
  /**
   * One run/resume/continue call (`inv-<uuid>`). `runId` is stable per thread and `seq` restarts per process,
   * so `(runId, invocationId, seq)` is unique. Subgraph events carry the parent's.
   */
  invocationId?: string | undefined;
  threadId?: string | undefined;
  graph: string;
  scope: EventScope;
  data: T;
  seq: number;
}

export type EventSink = (event: FlowgraphEvent) => void | Promise<void>;

export interface EventBus {
  redact?: (value: unknown) => unknown;
  /**
   * `seq` is only for a forwarder re-emitting an event another bus already numbered (embedded subgraphs,
   * background child runs): it keeps that number, so one event uses one sequence number and the stream has no gaps.
   */
  emit(type: EventType, data: unknown, scope?: EventScope, seq?: number): void;
  subscribe(sink: EventSink): () => void;
  /** For streaming: get an async iterable of events */
  stream(opts?: { threadId?: string; includeBuffered?: boolean; signal?: AbortSignal }): AsyncIterable<FlowgraphEvent>;
}

export interface EventBusOptions {
  redact?: (value: unknown) => unknown;
  runId: string;
  threadId?: string;
  graph: string;
}

export function createEventBus(opts: EventBusOptions): EventBus {
  const sinks = new Set<EventSink>();
  const buffer: FlowgraphEvent[] = [];
  const streamListeners = new Set<(ev: FlowgraphEvent) => void>();

  function emit(type: EventType, data: unknown, scope: EventScope = {}, forwardedSeq?: number): void {
    const accounting = usageLedgerOf();
    if (accounting && ["run.end", "run.error", "run.aborted", "run.paused"].includes(type)) {
      data = { ...(data as Record<string, unknown>), usage: accounting.snapshot() };
    }
    if (opts.redact) data = opts.redact(data);
    const attribution = eventThread.getStore();
    const event: FlowgraphEvent = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      type,
      ts: new Date().toISOString(),
      runId: attribution?.run && attribution.run.from === opts.runId ? attribution.run.to : opts.runId,
      graph: opts.graph,
      scope,
      data,
      seq: forwardedSeq ?? _seq++,
    };
    if (attribution?.invocationId !== undefined) event.invocationId = attribution.invocationId;
    const threadId = opts.threadId ?? attribution?.threadId;
    if (threadId !== undefined) event.threadId = threadId;

    buffer.push(event);

    // Notify stream listeners synchronously
    for (const listener of streamListeners) {
      listener(event);
    }

    // Fire sinks (fire-and-forget; errors are isolated)
    for (const sink of sinks) {
      try {
        const result = sink(event);
        if (result instanceof Promise) {
          result.catch((err: unknown) => {
            // Sink errors must never crash the run
            console.error("[flowgraph] event sink error:", err);
          });
        }
      } catch (err) {
        console.error("[flowgraph] event sink error:", err);
      }
    }
  }

  function subscribe(sink: EventSink): () => void {
    sinks.add(sink);
    return () => sinks.delete(sink);
  }

  async function* stream(options: { threadId?: string; includeBuffered?: boolean; signal?: AbortSignal } = {}): AsyncIterable<FlowgraphEvent> {
    const matches = (ev: FlowgraphEvent) => options.threadId === undefined || ev.threadId === options.threadId;
    const history = options.includeBuffered === false ? [] : buffer.filter(matches);
    const queue: FlowgraphEvent[] = [];
    let resolve: (() => void) | undefined;
    let done = options.signal?.aborted ?? false;
    const wake = () => { resolve?.(); resolve = undefined; };
    const listener = (ev: FlowgraphEvent) => { if (matches(ev)) { queue.push(ev); wake(); } };
    const abort = () => { done = true; wake(); };
    streamListeners.add(listener);
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      for (const ev of history) yield ev;
      while (!done || queue.length > 0) {
        const ev = queue.shift();
        if (!ev) { await new Promise<void>(r => { resolve = r; }); continue; }
        yield ev;
        if (["run.end", "run.error", "run.aborted", "run.paused"].includes(ev.type)) done = true;
      }
    } finally {
      streamListeners.delete(listener);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  return { emit, subscribe, stream, ...(opts.redact ? { redact: opts.redact } : {}) };
}

// ---------------------------------------------------------------------------
// Built-in sinks
// ---------------------------------------------------------------------------

/** Console sink — pretty-prints events */
export function consoleSink(opts: { format?: "pretty" | "json" } = {}): EventSink {
  return (event) => {
    if (opts.format === "json") {
      console.log(JSON.stringify(event));
      return;
    }
    const prefix = `[${event.type}]`.padEnd(24);
    const node = event.scope.nodeId ? ` node=${event.scope.nodeId}` : "";
    console.log(`${prefix}${node}`, event.data);
  };
}

/** JSONL sink — appends newline-delimited JSON to a writable stream */
export function jsonlSink(opts: { write: (line: string) => void }): EventSink {
  return (event) => {
    opts.write(JSON.stringify(event) + "\n");
  };
}

// ---------------------------------------------------------------------------
// Payload size policy
// ---------------------------------------------------------------------------

/** Default cap on one field of an event written to a machine-readable stream (`--json-max-field`). */
export const DEFAULT_EVENT_MAX_FIELD_BYTES = 8192;

/** The events whose data can carry whole state updates or diffs. */
const SIZE_LIMITED_EVENTS: ReadonlySet<string> = new Set(["node.end", "node.output", "interrupt.raised", "run.end"]);

/** How many items of an oversized array an event keeps. */
const KEPT_ARRAY_ITEMS = 3;

/** What replaces a value that was cut: `__truncated`, its size, and what is kept of it. */
export interface TruncatedField {
  __truncated: true;
  originalBytes: number;
  /** The start of a cut string. */
  preview?: string;
  /** On the last element of a cut array: the array's length. */
  length?: number;
  /** On the last element of a cut array: how many leading items were kept. */
  kept?: number;
}

function byteSize(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return 0;
  }
}

/**
 * Cut the large fields of an event payload to `maxFieldBytes`. A string longer than the cap becomes
 * `{ __truncated: true, originalBytes, preview }` (the preview is its first `maxFieldBytes` characters); an array
 * whose JSON is larger keeps its first three items (each limited the same way) and, when it had more, ends with
 * the element `{ __truncated: true, originalBytes, length, kept }`, so it is still an array. Objects are walked, so one big field does not hide the others. `0` (or less) leaves
 * the value as it is. Returns a copy; the input, and any checkpointed state it came from, is not changed.
 */
export function limitFieldSize(value: unknown, maxFieldBytes: number, depth = 0): unknown {
  if (!(maxFieldBytes > 0) || value === null || typeof value !== "object" && typeof value !== "string" || depth > 64) return value;
  if (typeof value === "string") {
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes <= maxFieldBytes) return value;
    const cut: TruncatedField = { __truncated: true, originalBytes: bytes, preview: value.slice(0, maxFieldBytes) };
    return cut;
  }
  if (Array.isArray(value)) {
    const bytes = byteSize(value);
    if (bytes <= maxFieldBytes) return value;
    const kept = value.slice(0, KEPT_ARRAY_ITEMS).map((item) => limitFieldSize(item, maxFieldBytes, depth + 1));
    if (value.length <= KEPT_ARRAY_ITEMS) return kept;
    // Still an array, so a reader that walks it keeps working; the last element says what was left out.
    const note: TruncatedField = { __truncated: true, originalBytes: bytes, length: value.length, kept: KEPT_ARRAY_ITEMS };
    return [...kept, note];
  }
  if (byteSize(value) <= maxFieldBytes) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = limitFieldSize(item, maxFieldBytes, depth + 1);
  return out;
}

/** The event with its payload limited by `limitFieldSize`, for the event types that can be large; others are returned as they are. */
export function limitEventSize(event: FlowgraphEvent, maxFieldBytes: number): FlowgraphEvent {
  if (!(maxFieldBytes > 0) || !SIZE_LIMITED_EVENTS.has(event.type)) return event;
  return { ...event, data: limitFieldSize(event.data, maxFieldBytes) };
}

/** A sink that passes events to `sink` with `limitEventSize` applied. Only what the sink sees is cut; the bus and checkpoints are not. */
export function sizeLimitedSink(sink: EventSink, maxFieldBytes: number): EventSink {
  return (event) => sink(limitEventSize(event, maxFieldBytes));
}
