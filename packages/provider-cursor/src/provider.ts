/**
 * Cursor SDK provider adapter for flowgraph.
 */

import type {
  ProviderAdapter,
  AgentRequest,
  AgentThinking,
  AgentResult,
  ProviderRunContext,
  AgentStep,
  TokenUsage,
  ToolSpec,
} from "@flowgraph/core";
import type { AgentSpanRecorder, AgentSpanUsage } from "@flowgraph/core";
import { agentOutputProblem, agentSpans, DEFAULT_IMAGE_TOKENS, effectiveModel, loadImageAttachments } from "@flowgraph/core";

export type CursorRuntime = "local" | "cloud";

/** The SDK's `SDKUserMessage`: text plus inline images. */
export interface CursorUserMessage {
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
}

export interface CursorAgentHandle {
  send(prompt: string | CursorUserMessage, options?: Record<string, unknown>): Promise<CursorRunHandle>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Per-turn token counts as the SDK reports them (`TokenUsage` in @cursor/sdk). */
export interface CursorTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  reasoningTokens?: number;
}

/** The parts of the SDK's `RunResult` the adapter reads. */
export interface CursorRunResult {
  status: string;
  result?: string;
  id?: string;
  /** Cumulative usage for the run (SDK 1.5+); absent when nothing reported usage. */
  usage?: CursorTokenUsage;
  durationMs?: number;
}

export interface CursorRunHandle {
  stream(): AsyncIterable<unknown>;
  wait(): Promise<CursorRunResult>;
  /** Stop the run (SDK `Run.cancel`); called when the node is aborted. */
  cancel?(): Promise<void>;
}

export type CursorAgentFactory = (options: Record<string, unknown>) => Promise<CursorAgentHandle>;

export interface CursorProviderOptions {
  name?: string;
  model?: string;
  runtime?: CursorRuntime;
  apiKey?: string;
  /** Environment variable that holds the API key when `apiKey` is not given (default CURSOR_API_KEY). */
  apiKeyEnv?: string;
  cwd?: string;
  models?: string[];
  agentFactory?: CursorAgentFactory;
  /** Default reasoning control; a node's `with.thinking.modelParams` override it key by key. */
  thinking?: Pick<AgentThinking, "modelParams">;
  /**
   * The models and parameters this account may use, as `Cursor.models.list()`
   * returns them. With a catalog, `validate()` rejects unknown parameter ids and
   * values. Without one, the adapter lists models once before the first run that
   * sets `modelParams` and checks them there, before any billed call.
   */
  modelCatalog?: CursorModelInfo[];
  /** Override how the catalog is fetched (tests, hosts with their own cache). */
  listModels?: () => Promise<CursorModelInfo[]>;
  /**
   * Follow-up turns allowed when `with.schema` output does not validate
   * (0–2, default 2). Each repair is another billed Cursor run.
   */
  outputRepairs?: number;
}

/** The parts of an SDK `ModelListItem` the adapter checks parameters against. */
export interface CursorModelInfo {
  id: string;
  aliases?: string[] | undefined;
  parameters?: Array<{ id: string; values: Array<{ value: string }> }> | undefined;
  /** Preset parameter combinations; their ids and values are accepted too. */
  variants?: Array<{ params: Array<{ id: string; value: string }> }> | undefined;
}

/**
 * Why `params` are not valid for `model` in `catalog`, or `undefined`. Only ids
 * and values the catalog lists are accepted; nothing is guessed or dropped.
 */
export function modelParamsProblem(
  model: string,
  params: Record<string, string>,
  catalog: readonly CursorModelInfo[],
): string | undefined {
  const entry = catalog.find((m) => m.id === model || (m.aliases ?? []).includes(model));
  if (!entry) return `model "${model}" is not in this account's Cursor model list`;
  // Allowed values per parameter id, from the definitions and the variants.
  const allowed = new Map<string, string[]>();
  const allow = (id: string, value: string) => {
    const values = allowed.get(id) ?? [];
    if (!values.includes(value)) values.push(value);
    allowed.set(id, values);
  };
  for (const def of entry.parameters ?? []) for (const v of def.values) allow(def.id, v.value);
  for (const variant of entry.variants ?? []) for (const p of variant.params) allow(p.id, p.value);
  for (const [id, value] of Object.entries(params)) {
    const values = allowed.get(id);
    if (!values) {
      const known = [...allowed.keys()];
      return `model "${model}" has no parameter "${id}"${known.length ? ` (known: ${known.join(", ")})` : " (it takes no parameters)"}`;
    }
    if (!values.includes(value)) {
      return `model "${model}" parameter "${id}" does not accept "${value}" (allowed: ${values.join(", ")})`;
    }
  }
  return undefined;
}

async function defaultListModels(apiKey: string | undefined): Promise<CursorModelInfo[]> {
  const { Cursor } = await import("@cursor/sdk");
  return Cursor.models.list(apiKey ? { apiKey } : undefined);
}

/** Most follow-up turns spent repairing schema output. */
export const MAX_OUTPUT_REPAIRS = 2;

function repairBudget(value: number | undefined): number {
  if (value === undefined) return MAX_OUTPUT_REPAIRS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_OUTPUT_REPAIRS) {
    throw Object.assign(
      new Error(`Cursor provider outputRepairs must be an integer from 0 to ${MAX_OUTPUT_REPAIRS}; got ${String(value)}`),
      { code: "PROVIDER_CONFIG_INVALID", retryable: false },
    );
  }
  return value;
}

/** The follow-up turn that shows the model why its last reply was rejected. */
export function repairPrompt(errors: string, schema: Record<string, unknown>): string {
  return [
    "Your last reply did not match the required JSON schema.",
    `Validation errors: ${errors}`,
    "Reply again with only the corrected JSON value, no prose and no code fence. The schema is:",
    JSON.stringify(schema),
  ].join("\n");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function buildCustomTools(
  tools: ToolSpec[],
  ctx: ProviderRunContext,
): Record<string, {
  description?: string;
  inputSchema?: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}> {
  const customTools: Record<string, {
    description?: string;
    inputSchema?: Record<string, unknown>;
    execute: (args: Record<string, unknown>) => Promise<unknown>;
  }> = {};

  for (const spec of tools) {
    if (spec.kind === "builtin") continue;
    customTools[spec.name] = {
      description: spec.description ?? `flowgraph tool: ${spec.name}`,
      inputSchema: spec.schema ?? { type: "object", additionalProperties: true },
      execute: async (args) => {
        const gatedArgs = await ctx.checkToolCall(spec.name, args);
        ctx.emit("tool.call", { tool: spec.name, args: gatedArgs });
        let result = await ctx.invokeTool(spec.name, gatedArgs);
        result = await ctx.reportToolResult(spec.name, gatedArgs, result);
        ctx.emit("tool.result", { tool: spec.name, result });
        return result;
      },
    };
  }

  return customTools;
}

/** What one Cursor run's stream has told the adapter so far. */
interface CursorStreamState {
  text: string;
  /** Tool calls already reported as `tool.call`, by `call_id` / `tool_use` id. */
  called: Set<string>;
  /** Tool calls already reported as `tool.result`. */
  finished: Set<string>;
  /** Sum of this run's `usage` messages, if any arrived. */
  usage: CursorTokenUsage | undefined;
  /** Agent spans for this call, and the turn span this run's messages hang under. */
  spans?: AgentSpanRecorder | undefined;
  turnSpan?: string | undefined;
  /** Open tool spans by call id, and the args each call was first seen with. */
  toolSpans: Map<string, string>;
  toolArgs: Map<string, unknown>;
  /** Cursor's agent and run ids, from the messages. */
  agentId?: string | undefined;
  runId?: string | undefined;
}

function newStreamState(spans?: AgentSpanRecorder, turnSpan?: string): CursorStreamState {
  return { text: "", called: new Set(), finished: new Set(), usage: undefined, spans, turnSpan, toolSpans: new Map(), toolArgs: new Map() };
}

/** Span usage from the SDK's token counts. */
export function cursorSpanUsage(u: CursorTokenUsage | undefined): AgentSpanUsage | undefined {
  if (!u) return undefined;
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    totalTokens: u.totalTokens,
    ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
    ...(u.cacheWriteTokens !== undefined ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
    ...(u.reasoningTokens !== undefined ? { reasoningTokens: u.reasoningTokens } : {}),
  };
}

/** Open a tool span for a call the first time the stream mentions it. */
function openToolSpan(state: CursorStreamState, id: string | undefined, name: string, args: unknown, custom: boolean): void {
  if (!state.spans || !id || state.toolSpans.has(id)) return;
  const spanId = state.spans.start("tool", `tool ${name}`, state.turnSpan, {
    attrs: {
      "gen_ai.tool.name": name,
      "gen_ai.tool.call.id": id,
      ...(custom ? { "flowgraph.tool.custom": true } : {}),
    },
  });
  state.toolSpans.set(id, spanId);
  if (args !== undefined) state.toolArgs.set(id, args);
}

function validUsage(u: unknown): CursorTokenUsage | undefined {
  if (!isRecord(u)) return undefined;
  const n = (k: string) => (typeof u[k] === "number" && Number.isFinite(u[k]) ? (u[k] as number) : undefined);
  const input = n("inputTokens");
  const output = n("outputTokens");
  if (input === undefined || output === undefined) return undefined;
  const cacheRead = n("cacheReadTokens");
  const cacheWrite = n("cacheWriteTokens");
  const reasoning = n("reasoningTokens");
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: n("totalTokens") ?? input + output,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

function addTokenUsage(a: CursorTokenUsage | undefined, b: CursorTokenUsage): CursorTokenUsage {
  if (!a) return { ...b };
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const out: CursorTokenUsage = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
  const cacheRead = sum(a.cacheReadTokens, b.cacheReadTokens);
  const cacheWrite = sum(a.cacheWriteTokens, b.cacheWriteTokens);
  const reasoning = sum(a.reasoningTokens, b.reasoningTokens);
  if (cacheRead !== undefined) out.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) out.cacheWriteTokens = cacheWrite;
  if (reasoning !== undefined) out.reasoningTokens = reasoning;
  return out;
}

/** True when a streamed tool name is one of flowgraph's own tools (they report themselves). */
function isCustomTool(name: string, custom: ReadonlySet<string>): boolean {
  if (custom.has(name)) return true;
  for (const c of custom) if (name.endsWith(`__${c}`) || name.endsWith(`-${c}`)) return true;
  return false;
}

/**
 * Handle one message of `run.stream()` (`SDKMessage` in @cursor/sdk 1.5).
 * Text goes to tokens; Cursor's own tool calls become `tool.call` /
 * `tool.result`; thinking, task, summary and status become `step` events; and
 * a type this adapter does not know is passed on as a step, never dropped.
 */
export function handleCursorMessage(
  event: unknown,
  state: CursorStreamState,
  io: { ctx: Pick<ProviderRunContext, "emit">; steps: AgentStep[]; customNames: ReadonlySet<string> },
): void {
  if (!isRecord(event)) return;
  const { ctx, steps, customNames } = io;
  const type = event["type"];
  if (typeof event["agent_id"] === "string") state.agentId = event["agent_id"];
  if (typeof event["run_id"] === "string") state.runId = event["run_id"];
  const spans = state.spans;
  switch (type) {
    case "assistant": {
      ctx.emit("step", event);
      const msg = event["message"];
      if (!isRecord(msg) || !Array.isArray(msg["content"])) return;
      for (const block of msg["content"]) {
        if (!isRecord(block)) continue;
        if (block["type"] === "text" && typeof block["text"] === "string") {
          state.text += block["text"];
          ctx.emit("token", { text: block["text"] });
        } else if (block["type"] === "tool_use") {
          const id = typeof block["id"] === "string" ? block["id"] : undefined;
          const name = typeof block["name"] === "string" ? block["name"] : "tool";
          if (id && state.called.has(id)) continue;
          if (id) state.called.add(id);
          openToolSpan(state, id, name, block["input"], isCustomTool(name, customNames));
          if (isCustomTool(name, customNames)) continue;
          steps.push({ type: "tool_call", tool: name, args: block["input"] });
          ctx.emit("tool.call", { tool: name, args: block["input"], callId: id });
        }
      }
      return;
    }
    case "tool_call": {
      const id = typeof event["call_id"] === "string" ? event["call_id"] : undefined;
      const name = typeof event["name"] === "string" ? event["name"] : "tool";
      const status = event["status"];
      const truncated = isRecord(event["truncated"]) ? event["truncated"] : undefined;
      const custom = isCustomTool(name, customNames);
      openToolSpan(state, id, name, event["args"], custom);
      if (id === undefined || !state.called.has(id)) {
        if (id) state.called.add(id);
        if (!custom) {
          steps.push({ type: "tool_call", tool: name, args: event["args"] });
          ctx.emit("tool.call", {
            tool: name,
            args: event["args"],
            callId: id,
            ...(truncated?.["args"] ? { truncated: { args: true } } : {}),
          });
        }
      }
      if (status === "completed" || status === "error") {
        if (id && state.finished.has(id)) return;
        if (id) state.finished.add(id);
        const isError = status === "error";
        const toolSpan = id ? state.toolSpans.get(id) : undefined;
        if (spans && toolSpan) {
          const sdkCut = [
            ...(truncated?.["args"] ? ["args"] : []),
            ...(truncated?.["result"] ? ["result"] : []),
          ];
          const args = event["args"] !== undefined ? event["args"] : state.toolArgs.get(id!);
          spans.end(toolSpan, {
            status: isError ? "error" : "ok",
            ...(isError ? { error: typeof event["result"] === "string" ? event["result"] : "tool error" } : {}),
            content: {
              ...(args !== undefined ? { args } : {}),
              ...(event["result"] !== undefined ? { result: event["result"] } : {}),
              ...(sdkCut.length ? { truncated: sdkCut } : {}),
            },
          });
          state.toolSpans.delete(id!);
        }
        if (custom) return;
        steps.push({ type: "tool_result", tool: name, result: event["result"] });
        ctx.emit("tool.result", {
          tool: name,
          result: event["result"],
          callId: id,
          ...(isError ? { isError: true } : {}),
          ...(truncated?.["result"] ? { truncated: { result: true } } : {}),
        });
      }
      return;
    }
    case "thinking": {
      const text = typeof event["text"] === "string" ? event["text"] : "";
      const durationMs = typeof event["thinking_duration_ms"] === "number" ? event["thinking_duration_ms"] : undefined;
      steps.push({ type: "thought", text });
      ctx.emit("step", { type: "thinking", text, ...(durationMs !== undefined ? { durationMs } : {}) });
      if (spans) {
        // The message arrives when thinking ends; its duration places the start.
        const now = Date.now();
        spans.point("thinking", "thinking", state.turnSpan, {
          ...(durationMs !== undefined
            ? { startTime: new Date(now - durationMs).toISOString(), endTime: new Date(now).toISOString(), durationMs }
            : {}),
          content: { text },
        });
      }
      return;
    }
    case "usage": {
      const u = validUsage(event["usage"]);
      if (u) state.usage = addTokenUsage(state.usage, u);
      return;
    }
    case "status":
    case "task":
    case "summary": {
      const { agent_id: _a, run_id: _r, ...rest } = event;
      void _a; void _r;
      ctx.emit("step", rest);
      if (spans) {
        const status = typeof event["status"] === "string" ? event["status"] : undefined;
        if (type === "status") {
          if (status) spans.annotate(spans.rootId, { "cursor.status": status });
        } else if (type === "summary") {
          // Context compaction. Only its end is worth a marker.
          if (status !== "running") {
            spans.point("compaction", "compaction", state.turnSpan, {
              status: status === "error" ? "error" : "ok",
              attrs: { ...(event["fallback"] === true ? { "cursor.summary.fallback": true } : {}) },
            });
          }
        } else {
          const text = typeof event["text"] === "string" ? event["text"] : undefined;
          spans.point("marker", `task${status ? ` ${status}` : ""}`, state.turnSpan, {
            attrs: { "flowgraph.marker": "task", ...(status ? { "cursor.task.status": status } : {}) },
            ...(text ? { content: { text } } : {}),
          });
        }
      }
      return;
    }
    case "system":
    case "user":
    case "request":
      // Run metadata, the echoed prompt and the request id: nothing to report.
      return;
    default: {
      // A message type newer than this adapter: keep it as a marker.
      const label = typeof type === "string" ? type : "unknown";
      ctx.emit("step", { type: label, cursor: event });
      spans?.point("marker", label, state.turnSpan, { attrs: { "flowgraph.marker": label } });
    }
  }
}

async function defaultAgentFactory(options: Record<string, unknown>): Promise<CursorAgentHandle> {
  const { Agent } = await import("@cursor/sdk");
  const agent = await Agent.create(options as Parameters<typeof Agent.create>[0]);
  return {
    send: (prompt, sendOpts) => agent.send(prompt, sendOpts as never),
    [Symbol.asyncDispose]: async () => {
      await agent[Symbol.asyncDispose]();
    },
  };
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = (fenced?.[1] ?? trimmed).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        /* fall through */
      }
    }
    return undefined;
  }
}

export function createCursorProvider(options: CursorProviderOptions = {}): ProviderAdapter {
  const name = options.name ?? "cursor";
  const agentFactory = options.agentFactory ?? defaultAgentFactory;
  const defaultModel = options.model ?? "composer-2.5";
  let catalog: Promise<CursorModelInfo[]> | undefined = options.modelCatalog
    ? Promise.resolve(options.modelCatalog)
    : undefined;
  const modelCatalog = () => {
    catalog ??= (options.listModels ?? (() => defaultListModels(options.apiKey ?? process.env[options.apiKeyEnv ?? "CURSOR_API_KEY"])))()
      .catch((cause: unknown) => {
        // A failed listing is not cached, so a later attempt lists again.
        catalog = undefined;
        throw Object.assign(
          new Error(`Cursor provider "${name}": could not list models to check with.thinking.modelParams: ${cause instanceof Error ? cause.message : String(cause)}`, { cause }),
          { code: "PROVIDER_MODEL_LIST_FAILED", retryable: true },
        );
      });
    return catalog;
  };
  const mergedParams = (req: Pick<AgentRequest, "thinking">): Record<string, string> | undefined => {
    const merged = { ...options.thinking?.modelParams, ...req.thinking?.modelParams };
    return Object.keys(merged).length ? merged : undefined;
  };

  return {
    name,
    capabilities: {
      toolCalling: true,
      imageInput: true,
      structuredOutput: false,
      streaming: true,
      mcp: true,
      thinking: ["modelParams"],
      ...(options.models ? { models: options.models } : {}),
    },

    validate(config: unknown, node?: { id: string; model?: string | undefined; sandbox?: boolean | undefined }) {
      const diags: Array<{ severity: "error" | "warning"; message: string }> = [];
      const cfg = config as {
        tools?: Array<Record<string, unknown>>;
        permission?: string;
        hooks?: Array<{ on?: string }>;
      } | undefined;
      const tools = cfg?.tools ?? [];
      const hasBuiltin = tools.some((t) => "builtin" in t);
      const permissionAsk = cfg?.permission === "ask";
      const hasBeforeToolHook = (cfg?.hooks ?? []).some((h) => h.on === "agent:beforeToolCall");

      if (hasBuiltin && (permissionAsk || hasBeforeToolHook)) {
        diags.push({
          severity: "warning",
          message:
            "Cursor provider cannot gate native builtin tools per-call (no canUseTool callback). " +
            "Use function tools (@flowgraph/tools-fs) or switch to provider: claude for per-call HITL on Read/Edit/Bash.",
        });
      }

      if (node?.sandbox) {
        diags.push({
          severity: "error",
          message:
            `Node "${node.id}" has a sandbox profile, but Cursor's native tools (shell, file edits, search) cannot be checked against it: ` +
            "the pinned Cursor SDK can only switch its own sandbox on or off. The node is refused at run time; use provider: claude or langchain.",
        });
      }

      const params = mergedParams(config as { thinking?: AgentThinking } | undefined ?? {});
      if (params && options.modelCatalog) {
        const problem = modelParamsProblem(node?.model ?? defaultModel, params, options.modelCatalog);
        if (problem) diags.push({ severity: "error", message: `with.thinking.modelParams: ${problem}.` });
      }

      // A key passed in directly needs no environment variable; otherwise check the configured name.
      const apiKeyEnv = options.apiKeyEnv ?? "CURSOR_API_KEY";
      if (!options.apiKey?.trim() && !process.env[apiKeyEnv]?.trim()) {
        diags.push({
          severity: "warning",
          message: `Missing ${apiKeyEnv}. Set it before running Cursor provider nodes.`,
        });
      }
      return diags;
    },

    async run(req: AgentRequest, ctx: ProviderRunContext): Promise<AgentResult> {
      const cachedResult = ctx.replay?.get("provider:result");
      if (isRecord(cachedResult) && "output" in cachedResult) {
        return cachedResult as unknown as AgentResult;
      }

      const runtime = options.runtime ?? "local";
      const model = effectiveModel(req, options.model) ?? "composer-2.5";
      const apiKey = options.apiKey ?? process.env[options.apiKeyEnv ?? "CURSOR_API_KEY"];

      // Refuse what no reply can fix before the first billed turn.
      const label = `agent node "${ctx.node.nodeId}" schema`;
      const repairs = req.schema ? repairBudget(options.outputRepairs) : 0;
      if (req.schema) agentOutputProblem(null, req.schema, label); // throws AGENT_SCHEMA_INVALID

      // Model params are passed only when the account's model list names them.
      const params = mergedParams(req);
      if (params) {
        const problem = modelParamsProblem(model, params, await modelCatalog());
        if (problem) {
          throw Object.assign(new Error(`Cursor provider "${name}": with.thinking.modelParams: ${problem}`), {
            code: "PROVIDER_MODEL_PARAM_UNKNOWN",
            retryable: false,
          });
        }
      }

      const agentOptions: Record<string, unknown> = {
        apiKey,
        model: {
          id: model,
          ...(params ? { params: Object.entries(params).map(([id, value]) => ({ id, value })) } : {}),
        },
      };

      const customTools = buildCustomTools(req.tools, ctx);
      const sendOptions: Record<string, unknown> = {};

      if (runtime === "cloud") {
        agentOptions["cloud"] = { repos: [] };
      } else {
        agentOptions["local"] = {
          cwd: ctx.node.workspace ?? options.cwd,
          customTools,
          settingSources: [],
          // Headless embedder: no TTY for Cursor's workspace-trust prompt.
          trust: true,
          ...(req.permission === "ask" ? { autoReview: true } : {}),
        };
      }

      if (Object.keys(customTools).length > 0 && runtime === "local") {
        sendOptions["local"] = { customTools };
      }

      if (req.schema) {
        agentOptions["instructions"] =
          `Respond with JSON matching this schema:\n${JSON.stringify(req.schema)}`;
      }
      if (req.system) {
        agentOptions["instructions"] = [req.system, agentOptions["instructions"]].filter(Boolean).join("\n\n");
      }

      const steps: AgentStep[] = [];
      let stopReason: AgentResult["stopReason"] = "done";
      const send = Object.keys(sendOptions).length ? sendOptions : undefined;

      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      const customNames = new Set(Object.keys(customTools));
      const spans = agentSpans(ctx, { provider: name, model, attrs: { "flowgraph.runtime": runtime }, prompt: req.prompt, system: req.system });
      let turnIndex = 0;
      let cursorIds: { agentId?: string | undefined; runId?: string | undefined } = {};

      /** One Cursor run on this agent: stream its messages, return the final text and the turn's usage. */
      const runTurn = async (
        agent: CursorAgentHandle,
        message: string | CursorUserMessage,
      ): Promise<{ text: string; usage: CursorTokenUsage | undefined }> => {
        ctx.signal?.throwIfAborted();
        const index = turnIndex++;
        const turnSpan = spans.start("turn", `turn ${index + 1}`, undefined, {
          attrs: { "flowgraph.turn.index": index, ...(index > 0 ? { "flowgraph.turn.purpose": "output.repair" } : {}) },
        });
        const state = newStreamState(spans, turnSpan);
        let turnUsage: CursorTokenUsage | undefined;
        let turnError: string | undefined;
        let run: CursorRunHandle;
        try {
          run = await agent.send(message, send);
        } catch (err) {
          spans.end(turnSpan, { status: "error", error: err instanceof Error ? err.message : String(err) });
          throw err;
        }
        const cancel = () => { void run.cancel?.(); };
        ctx.signal?.addEventListener("abort", cancel, { once: true });
        try {
          for await (const event of run.stream()) {
            handleCursorMessage(event, state, { ctx, steps, customNames });
          }
          const result = await run.wait();
          ctx.signal?.throwIfAborted();
          // The run's cumulative usage wins; the per-turn stream messages are the fallback.
          turnUsage = validUsage(result.usage) ?? state.usage;
          if (result.status === "error") {
            stopReason = "error";
            turnError = `Cursor agent run failed (${result.id ?? "unknown"})`;
            throw new Error(turnError);
          }
          if (typeof result.durationMs === "number") spans.annotate(turnSpan, { "cursor.run.duration_ms": result.durationMs });
          return { text: result.result ? result.result : state.text, usage: turnUsage };
        } catch (err) {
          turnError ??= err instanceof Error ? err.message : String(err);
          throw err;
        } finally {
          ctx.signal?.removeEventListener("abort", cancel);
          cursorIds = { agentId: state.agentId ?? cursorIds.agentId, runId: state.runId ?? cursorIds.runId };
          // Tools still running when the turn ended were cut off.
          for (const toolSpan of state.toolSpans.values()) spans.end(toolSpan, { status: "incomplete" });
          const spanUsage = cursorSpanUsage(turnUsage);
          spans.end(turnSpan, {
            status: turnError ? "error" : "ok",
            ...(turnError ? { error: turnError } : {}),
            ...(spanUsage ? { usage: spanUsage } : {}),
            attrs: {
              ...(state.runId ? { "cursor.run_id": state.runId } : {}),
              ...(turnUsage ? {} : { "flowgraph.usage.estimated": true }),
            },
          });
        }
      };

      const addUsage = (sent: string, received: string, reported: CursorTokenUsage | undefined, imageTokens = 0) => {
        let input: number;
        let out: number;
        let total: number;
        if (reported) {
          input = reported.inputTokens;
          out = reported.outputTokens;
          total = reported.totalTokens || input + out;
        } else {
          // No usage reported (older SDK or runtime): estimate from characters,
          // plus each image's token estimate.
          input = Math.ceil(sent.length / 4) + imageTokens;
          out = Math.ceil(received.length / 4);
          total = input + out;
        }
        usage.inputTokens! += input;
        usage.outputTokens! += out;
        usage.totalTokens! += total;
        // Report each billed turn as it ends, so a later failing turn does
        // not lose it; the node sums these events.
        ctx.emit("usage", { inputTokens: input, outputTokens: out, totalTokens: total });
      };

      let output: unknown;
      let callError: string | undefined;
      try {
        await using agent = await agentFactory(agentOptions);
        // Images go inline as base64 (never a URL the Cursor backend would
        // fetch), read from the checksummed snapshots only at this call.
        const images = req.images?.length ? await loadImageAttachments(req.images, ctx.node) : [];
        const first: string | CursorUserMessage = images.length
          ? { text: req.prompt, images: images.map(({ data, mimeType }) => ({ data, mimeType })) }
          : req.prompt;
        let turn = await runTurn(agent, first);
        let finalText = turn.text;
        const imageTokens = (req.images ?? []).reduce(
          (sum, image) => sum + (typeof image.meta?.["imageTokens"] === "number" ? image.meta["imageTokens"] : DEFAULT_IMAGE_TOKENS),
          0,
        );
        addUsage(req.prompt, finalText, turn.usage, imageTokens);

        if (req.schema) {
          // Cursor has no native structured output. Parse the reply, check it
          // with the engine's validator, and spend a bounded number of
          // follow-up turns showing the model what was wrong. An invalid
          // schema was refused above, before any turn.
          output = tryParseJson(finalText) ?? { text: finalText };
          let problem = agentOutputProblem(output, req.schema, label);
          for (let attempt = 1; problem && attempt <= repairs; attempt++) {
            ctx.emit("step", { type: "output.repair", attempt, maxAttempts: repairs, errors: problem });
            const message = repairPrompt(problem, req.schema);
            turn = await runTurn(agent, message);
            finalText = turn.text;
            addUsage(message, finalText, turn.usage);
            output = tryParseJson(finalText) ?? { text: finalText };
            problem = agentOutputProblem(output, req.schema, label);
          }
          // Still invalid: return it; the agent node fails with AGENT_OUTPUT_INVALID.
        } else {
          output = { text: finalText };
        }
      } catch (err) {
        callError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        spans.finish({
          status: callError ? "error" : "ok",
          ...(callError ? { error: callError } : {}),
          usage: { inputTokens: usage.inputTokens!, outputTokens: usage.outputTokens!, totalTokens: usage.totalTokens! },
          attrs: {
            "gen_ai.usage.input_tokens": usage.inputTokens!,
            "gen_ai.usage.output_tokens": usage.outputTokens!,
            "flowgraph.turns": turnIndex,
            ...(cursorIds.agentId ? { "cursor.agent_id": cursorIds.agentId } : {}),
            ...(cursorIds.runId ? { "cursor.run_id": cursorIds.runId } : {}),
          },
        });
      }

      const agentResult = { output, steps, usage, stopReason };
      await ctx.replay?.set("provider:result", agentResult);
      return agentResult;
    },
  };
}
