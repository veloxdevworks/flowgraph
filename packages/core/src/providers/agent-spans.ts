/**
 * Normalized agent spans: what happens inside one provider call (turns, model
 * calls, tool calls, thinking, subagents) as a small tree of spans.
 *
 * Adapters emit them through `ctx.emit("span.start" | "span.end", data)`; the
 * agent node re-emits them as `agent.span.start` / `agent.span.end` with the
 * node's scope, so they land in the run's event log next to the other agent
 * events, and the OTel sink turns them into child spans of the node span.
 *
 * Names and attributes follow the OTel GenAI conventions where they exist
 * (`gen_ai.operation.name` = invoke_agent, chat or execute_tool, plus
 * `gen_ai.usage.*`), with `flowgraph.*` for the rest.
 */

import { createHash, randomBytes } from "node:crypto";
import type { ProviderRunContext } from "./types.js";

export type AgentSpanKind =
  /** One provider call (the operation the run view already shows). */
  | "invoke_agent"
  /** One loop turn: a Cursor `send()` or a Claude assistant message cycle. */
  | "turn"
  /** One model request (Claude, from the CLI's own spans). */
  | "llm"
  | "tool"
  | "thinking"
  | "subagent"
  | "compaction"
  /** A point-in-time event: a task, a status change, an unknown message type. */
  | "marker";

/** `incomplete`: the span was still open when the call or run ended. */
export type AgentSpanStatus = "ok" | "error" | "incomplete";

export interface AgentSpanUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  costUSD?: number;
}

/** What a span carried, capped per field. Dropped when the graph turns content off. */
export interface AgentSpanContent {
  args?: unknown;
  result?: unknown;
  text?: string;
  /** On the `invoke_agent` span: the prompt and system prompt the call was sent. */
  prompt?: string;
  system?: string;
  /** Fields that were cut to the cap, or that the SDK itself had truncated. */
  truncated?: string[];
}

/** `span.start` data. */
export interface AgentSpanStart {
  spanId: string;
  parentSpanId?: string;
  /** The provider call this span belongs to (set by hosts that record calls). */
  callId?: string;
  kind: AgentSpanKind;
  name: string;
  attrs?: Record<string, unknown>;
  /** ISO time when the span really started, if not when the event was emitted. */
  startTime?: string;
}

/** `span.end` data: everything in the start, plus the outcome. */
export interface AgentSpanEnd extends AgentSpanStart {
  status: AgentSpanStatus;
  error?: string;
  usage?: AgentSpanUsage;
  content?: AgentSpanContent;
  /** ISO time when the span really ended, if not when the event was emitted. */
  endTime?: string;
  durationMs?: number;
}

/** Per-field cap for stored span content, like the event log's token batches. */
export const AGENT_SPAN_CONTENT_MAX = 16 * 1024;

/** A W3C-shaped span id: 16 lowercase hex characters. */
export function newSpanId(): string {
  return randomBytes(8).toString("hex");
}

/** A W3C trace id for a run: stable per run id, so every agent call in a run shares one trace. */
export function traceIdForRun(runId: string | undefined): string {
  if (!runId) return randomBytes(16).toString("hex");
  return createHash("sha256").update(`flowgraph-run:${runId}`).digest("hex").slice(0, 32);
}

function capString(text: string, max: number): { value: string; cut: boolean } {
  if (text.length <= max) return { value: text, cut: false };
  return { value: `${text.slice(0, max)}… [${text.length - max} more characters]`, cut: true };
}

function capValue(value: unknown, max: number): { value: unknown; cut: boolean } {
  if (value === undefined) return { value, cut: false };
  if (typeof value === "string") return capString(value, max);
  let json: string;
  try {
    json = JSON.stringify(value) ?? "";
  } catch {
    return { value: String(value).slice(0, max), cut: false };
  }
  if (json.length <= max) return { value, cut: false };
  return capString(json, max);
}

/** Cap each content field at `max` characters; a capped object becomes its cut JSON text. */
export function capSpanContent(content: AgentSpanContent, max = AGENT_SPAN_CONTENT_MAX): AgentSpanContent {
  const out: AgentSpanContent = {};
  const truncated = new Set(content.truncated ?? []);
  for (const key of ["args", "result", "text", "prompt", "system"] as const) {
    if (content[key] === undefined) continue;
    const capped = capValue(content[key], max);
    (out as Record<string, unknown>)[key] = capped.value;
    if (capped.cut) truncated.add(key);
  }
  if (truncated.size) out.truncated = [...truncated];
  return out;
}

/**
 * Hosts with an OTel tracer (the `@flowgraph/observability-otel` sink) register
 * the W3C traceparent of each agent span they open here, keyed by span id, so
 * an adapter can hand its child process the real parent context. Kept on
 * `globalThis` under a registered symbol so the sink needs no value import
 * from core.
 */
const TRACEPARENTS = Symbol.for("flowgraph.agentSpan.traceparents");

function traceparentRegistry(): Map<string, string> {
  const g = globalThis as unknown as Record<symbol, Map<string, string> | undefined>;
  return (g[TRACEPARENTS] ??= new Map());
}

/** The traceparent a tracer registered for this agent span, if any. */
export function registeredTraceparent(spanId: string): string | undefined {
  return traceparentRegistry().get(spanId);
}

export interface AgentSpanOptions {
  attrs?: Record<string, unknown>;
  startTime?: string;
}

export interface AgentSpanEndOptions {
  status?: AgentSpanStatus;
  error?: string;
  usage?: AgentSpanUsage;
  content?: AgentSpanContent;
  attrs?: Record<string, unknown>;
  endTime?: string;
  durationMs?: number;
}

/** Builds one provider call's span tree and emits it through the provider context. */
export interface AgentSpanRecorder {
  /** The `invoke_agent` span for this call. */
  readonly rootId: string;
  /** Open a span; `parent` defaults to the root. Returns its id. */
  start(kind: AgentSpanKind, name: string, parent?: string, opts?: AgentSpanOptions): string;
  /** Close an open span. Closing an unknown or closed span does nothing. */
  end(spanId: string, opts?: AgentSpanEndOptions): void;
  /** A span that starts and ends at once: a marker, or thinking reported with its duration. */
  point(kind: AgentSpanKind, name: string, parent?: string, opts?: AgentSpanOptions & AgentSpanEndOptions): string;
  /** Add attributes to an open span; they are sent with its end. */
  annotate(spanId: string, attrs: Record<string, unknown>): void;
  isOpen(spanId: string): boolean;
  /**
   * Close the root and everything still open under it. Open children end
   * `incomplete` (or `error` when the call failed); the root gets `opts`.
   */
  finish(opts?: AgentSpanEndOptions): void;
  /** W3C traceparent for a span: the tracer's when one registered it, else one derived from the run. */
  traceparent(spanId?: string): string;
}

interface OpenSpan {
  start: AgentSpanStart;
  startedAt: number;
  attrs: Record<string, unknown>;
}

const OPERATION: Partial<Record<AgentSpanKind, string>> = {
  invoke_agent: "invoke_agent",
  llm: "chat",
  tool: "execute_tool",
};

/**
 * Start the `invoke_agent` span for one provider call and return a recorder
 * for its children. Emitting never throws: telemetry must not break a call.
 */
export function agentSpans(
  ctx: Pick<ProviderRunContext, "emit" | "callId" | "node">,
  root: {
    provider: string;
    model?: string | undefined;
    attrs?: Record<string, unknown>;
    /** What the call was sent, kept as the `invoke_agent` span's content (capped, redacted, droppable). */
    prompt?: string | undefined;
    system?: string | undefined;
  },
): AgentSpanRecorder {
  const open = new Map<string, OpenSpan>();
  const order: string[] = [];
  const callId = ctx.callId;
  const traceId = traceIdForRun(ctx.node?.meta?.runId);

  const emit = (type: "span.start" | "span.end", data: AgentSpanStart | AgentSpanEnd) => {
    try {
      ctx.emit(type, data);
    } catch {
      // never break the call
    }
  };

  const start = (kind: AgentSpanKind, name: string, parent: string | undefined, opts: AgentSpanOptions = {}): string => {
    const spanId = newSpanId();
    const op = OPERATION[kind];
    const attrs = { ...(op ? { "gen_ai.operation.name": op } : {}), ...opts.attrs };
    const data: AgentSpanStart = {
      spanId,
      ...(parent ? { parentSpanId: parent } : {}),
      ...(callId ? { callId } : {}),
      kind,
      name,
      attrs,
      ...(opts.startTime ? { startTime: opts.startTime } : {}),
    };
    open.set(spanId, { start: data, startedAt: opts.startTime ? Date.parse(opts.startTime) : Date.now(), attrs: { ...attrs } });
    order.push(spanId);
    emit("span.start", data);
    return spanId;
  };

  const end = (spanId: string, opts: AgentSpanEndOptions = {}) => {
    const span = open.get(spanId);
    if (!span) return;
    open.delete(spanId);
    const endedAt = opts.endTime ? Date.parse(opts.endTime) : Date.now();
    const data: AgentSpanEnd = {
      ...span.start,
      attrs: { ...span.attrs, ...opts.attrs },
      status: opts.status ?? "ok",
      ...(opts.error ? { error: opts.error } : {}),
      ...(opts.usage ? { usage: opts.usage } : {}),
      ...(opts.content ? { content: capSpanContent(opts.content) } : {}),
      ...(opts.endTime ? { endTime: opts.endTime } : {}),
      durationMs: opts.durationMs ?? Math.max(0, endedAt - span.startedAt),
    };
    emit("span.end", data);
  };

  const rootId = start("invoke_agent", `invoke_agent ${root.provider}`, undefined, {
    attrs: {
      "gen_ai.system": root.provider,
      "flowgraph.provider": root.provider,
      ...(root.model ? { "gen_ai.request.model": root.model } : {}),
      ...root.attrs,
    },
  });

  return {
    rootId,
    start: (kind, name, parent, opts) => start(kind, name, parent ?? rootId, opts),
    end,
    point(kind, name, parent, opts = {}) {
      const id = start(kind, name, parent ?? rootId, opts);
      end(id, opts);
      return id;
    },
    annotate(spanId, attrs) {
      const span = open.get(spanId);
      if (span) Object.assign(span.attrs, attrs);
    },
    isOpen: (spanId) => open.has(spanId),
    finish(opts = {}) {
      const childStatus: AgentSpanStatus = opts.status === "error" ? "error" : "incomplete";
      for (const id of [...order].reverse()) {
        if (id !== rootId && open.has(id)) end(id, { status: childStatus });
      }
      const sent: AgentSpanContent = {
        ...(root.prompt ? { prompt: root.prompt } : {}),
        ...(root.system ? { system: root.system } : {}),
      };
      end(rootId, sent.prompt !== undefined || sent.system !== undefined ? { ...opts, content: { ...sent, ...opts.content } } : opts);
    },
    traceparent(spanId = rootId) {
      return registeredTraceparent(spanId) ?? `00-${traceId}-${spanId}-01`;
    },
  };
}

/** Field-wise sum of span usages; undefined when neither has any. */
export function sumSpanUsage(a: AgentSpanUsage | undefined, b: AgentSpanUsage | undefined): AgentSpanUsage | undefined {
  if (!a) return b ? { ...b } : undefined;
  if (!b) return { ...a };
  const out: AgentSpanUsage = {};
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens", "costUSD"] as const) {
    if (a[key] !== undefined || b[key] !== undefined) out[key] = (a[key] ?? 0) + (b[key] ?? 0);
  }
  return out;
}
