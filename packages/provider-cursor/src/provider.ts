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
import { agentOutputProblem, DEFAULT_IMAGE_TOKENS, effectiveModel, loadImageAttachments } from "@flowgraph/core";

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

export interface CursorRunHandle {
  stream(): AsyncIterable<unknown>;
  wait(): Promise<{ status: string; result?: string; id?: string }>;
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
  for (const [id, value] of Object.entries(params)) {
    const def = (entry.parameters ?? []).find((p) => p.id === id);
    if (!def) {
      const known = (entry.parameters ?? []).map((p) => p.id);
      return `model "${model}" has no parameter "${id}"${known.length ? ` (known: ${known.join(", ")})` : " (it takes no parameters)"}`;
    }
    if (!def.values.some((v) => v.value === value)) {
      return `model "${model}" parameter "${id}" does not accept "${value}" (allowed: ${def.values.map((v) => v.value).join(", ")})`;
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
    throw new Error(`Cursor provider outputRepairs must be an integer from 0 to ${MAX_OUTPUT_REPAIRS}; got ${String(value)}`);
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
    catalog ??= (options.listModels ?? (() => defaultListModels(options.apiKey ?? process.env[options.apiKeyEnv ?? "CURSOR_API_KEY"])))();
    // A failed listing is not cached, so a later run can retry it.
    catalog.catch(() => { catalog = undefined; });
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

    validate(config: unknown, node?: { id: string; model?: string | undefined }) {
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

      /** One Cursor run on this agent: stream its events, return the final text. */
      const runTurn = async (agent: CursorAgentHandle, message: string | CursorUserMessage): Promise<string> => {
        let text = "";
        const run = await agent.send(message, send);
        for await (const event of run.stream()) {
          if (!isRecord(event)) continue;
          const type = event["type"];
          if (type === "assistant") {
            ctx.emit("step", event);
            const msg = event["message"];
            if (isRecord(msg) && Array.isArray(msg["content"])) {
              for (const block of msg["content"]) {
                if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
                  text += block["text"];
                  ctx.emit("token", { text: block["text"] });
                }
                if (isRecord(block) && block["type"] === "tool_call") {
                  const toolName = typeof block["name"] === "string" ? block["name"] : "tool";
                  steps.push({ type: "tool_call", tool: toolName, args: block["input"] });
                  ctx.emit("tool.call", { tool: toolName, args: block["input"] });
                }
              }
            }
          } else if (type === "tool_result") {
            const toolName = typeof event["name"] === "string" ? event["name"] : "tool";
            steps.push({ type: "tool_result", tool: toolName, result: event["result"] });
            ctx.emit("tool.result", { tool: toolName, result: event["result"] });
          }
        }
        const result = await run.wait();
        if (result.status === "error") {
          stopReason = "error";
          throw new Error(`Cursor agent run failed (${result.id ?? "unknown"})`);
        }
        return result.result ? result.result : text;
      };

      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      const addUsage = (sent: string, received: string, imageTokens = 0) => {
        // The Cursor SDK reports no token counts; estimate from characters,
        // plus each image's token estimate.
        const input = Math.ceil(sent.length / 4) + imageTokens;
        const out = Math.ceil(received.length / 4);
        usage.inputTokens! += input;
        usage.outputTokens! += out;
        usage.totalTokens! += input + out;
      };

      let output: unknown;
      {
        await using agent = await agentFactory(agentOptions);
        // Images go inline as base64 (never a URL the Cursor backend would
        // fetch), read from the checksummed snapshots only at this call.
        const images = req.images?.length ? await loadImageAttachments(req.images, ctx.node) : [];
        const first: string | CursorUserMessage = images.length
          ? { text: req.prompt, images: images.map(({ data, mimeType }) => ({ data, mimeType })) }
          : req.prompt;
        let finalText = await runTurn(agent, first);
        const imageTokens = (req.images ?? []).reduce(
          (sum, image) => sum + (typeof image.meta?.["imageTokens"] === "number" ? image.meta["imageTokens"] : DEFAULT_IMAGE_TOKENS),
          0,
        );
        addUsage(req.prompt, finalText, imageTokens);

        if (req.schema) {
          // Cursor has no native structured output. Parse the reply, check it
          // with the engine's validator, and spend a bounded number of
          // follow-up turns showing the model what was wrong. An invalid
          // schema throws AGENT_SCHEMA_INVALID here and is never repaired.
          const repairs = repairBudget(options.outputRepairs);
          output = tryParseJson(finalText) ?? { text: finalText };
          let problem = agentOutputProblem(output, req.schema, `agent node "${ctx.node.nodeId}" schema`);
          for (let attempt = 1; problem && attempt <= repairs; attempt++) {
            ctx.emit("step", { type: "output.repair", attempt, maxAttempts: repairs, errors: problem });
            const message = repairPrompt(problem, req.schema);
            finalText = await runTurn(agent, message);
            addUsage(message, finalText);
            output = tryParseJson(finalText) ?? { text: finalText };
            problem = agentOutputProblem(output, req.schema, `agent node "${ctx.node.nodeId}" schema`);
          }
          // Still invalid: return it; the agent node fails with AGENT_OUTPUT_INVALID.
        } else {
          output = { text: finalText };
        }
      }
      ctx.emit("usage", usage);

      const agentResult = { output, steps, usage, stopReason };
      await ctx.replay?.set("provider:result", agentResult);
      return agentResult;
    },
  };
}
