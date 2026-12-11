/**
 * Claude Agent SDK provider adapter for flowgraph.
 */

import { isAbsolute, relative } from "node:path";
import { z } from "zod";
import type {
  ProviderAdapter,
  AgentRequest,
  AgentThinking,
  AgentResult,
  ProviderRunContext,
  AgentStep,
  TokenUsage,
  ToolSpec,
  AgentSpanUsage,
} from "@flowgraph/core";
import { agentSpans, assertSandboxHost, assertSandboxPath, currentEnvironment, effectiveModel, loadImageAttachments, sandboxesOf, type ResolvedSandbox } from "@flowgraph/core";
import { ClaudeSpanTracker, claudeSpanUsage } from "./spans.js";

const DEFAULT_API_KEY_ENV = "ANTHROPIC_API_KEY";

/**
 * Credentials Claude Code ranks above ANTHROPIC_API_KEY or uses in its place.
 * When the adapter has an explicit key they are left out of the child's
 * environment, so the configured key is the one that is used.
 */
const OVERRIDING_AUTH_ENV = ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"] as const;

/**
 * The key this adapter should hand to Claude Code: `apiKey` if given, else the
 * value of a custom `apiKeyEnv`. Undefined means "leave Claude Code's own
 * credential lookup alone" (the default ANTHROPIC_API_KEY, or none).
 */
function resolveApiKey(options: Pick<ClaudeProviderOptions, "apiKey" | "apiKeyEnv">): string | undefined {
  const direct = options.apiKey?.trim();
  if (direct) return direct;
  const envName = options.apiKeyEnv;
  if (!envName || envName === DEFAULT_API_KEY_ENV) return undefined;
  const fromEnv = currentEnvironment()[envName]?.trim();
  return fromEnv || undefined;
}

/**
 * The SDK has no `apiKey` option: Claude Code reads ANTHROPIC_API_KEY from the
 * environment it is spawned with (`options.env`, default `process.env`). Pass
 * the key that way, on top of the environment the SDK would use anyway.
 */
function claudeChildEnv(apiKey: string, base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const name of OVERRIDING_AUTH_ENV) delete env[name];
  env[DEFAULT_API_KEY_ENV] = apiKey;
  return env;
}

export const CLAUDE_BUILTIN_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  "Glob",
  "Grep",
  "WebSearch",
  "WebFetch",
  "Skill",
] as const;

export type ClaudeBuiltinTool = (typeof CLAUDE_BUILTIN_TOOLS)[number];

export type ClaudePermissionMode =
  | "default"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan"
  | "dontAsk";

/** A user turn in the SDK's streaming-input form (used when a turn carries images). */
export interface ClaudeUserMessage {
  type: "user";
  session_id: string;
  parent_tool_use_id: null;
  message: {
    role: "user";
    content: Array<
      | { type: "text"; text: string }
      | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
    >;
  };
}

export interface ClaudeQueryRequest {
  /** A plain string, or one user turn with image blocks. */
  prompt: string | AsyncIterable<ClaudeUserMessage>;
  options: Record<string, unknown>;
}

export type ClaudeQueryFn = (req: ClaudeQueryRequest) => AsyncIterable<unknown>;

export interface ClaudeSdkDeps {
  query: ClaudeQueryFn;
  createSdkMcpServer: (opts: {
    name: string;
    version?: string;
    tools?: unknown[];
  }) => unknown;
  tool: (
    name: string,
    description: string,
    inputSchema: Record<string, z.ZodTypeAny>,
    handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: "text"; text: string }> }>,
  ) => unknown;
}

export interface ClaudeProviderOptions {
  name?: string;
  model?: string;
  cwd?: string;
  permissionMode?: ClaudePermissionMode;
  apiKey?: string;
  /** Environment variable that holds the API key when `apiKey` is not given (default ANTHROPIC_API_KEY). */
  apiKeyEnv?: string;
  models?: string[];
  /**
   * Default reasoning control; a node's `with.thinking` overrides it. A node
   * that sets `mode` or `budgetTokens` replaces both defaults; `effort` is
   * overridden on its own.
   */
  thinking?: ClaudeThinkingDefaults;
  /**
   * Extra environment for the Claude Code child process, on top of the
   * inherited one, read at every call. Hosts use it to turn on the CLI's own
   * OTel export (`CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_*`). It cannot change
   * the API key or `TRACEPARENT`, which the adapter sets.
   */
  env?: Record<string, string> | (() => Record<string, string> | undefined);
  /**
   * The Claude Code executable the SDK spawns. Default: the
   * `FLOWGRAPH_CLAUDE_CODE_EXECUTABLE` environment variable, else the SDK's own
   * per-platform package. Hosts set this when they ship the binary elsewhere.
   */
  pathToClaudeCodeExecutable?: string;
  deps?: ClaudeSdkDeps;
}

/** The env variable a host sets to point every Claude provider at its Claude Code binary. */
export const CLAUDE_CODE_EXECUTABLE_ENV = "FLOWGRAPH_CLAUDE_CODE_EXECUTABLE";

/** The Claude Code executable to pass to the SDK, if the host chose one. */
export function claudeCodeExecutable(
  options: Pick<ClaudeProviderOptions, "pathToClaudeCodeExecutable">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const explicit = options.pathToClaudeCodeExecutable?.trim();
  if (explicit) return explicit;
  const fromEnv = env[CLAUDE_CODE_EXECUTABLE_ENV]?.trim();
  return fromEnv || undefined;
}

export type ClaudeThinkingDefaults = Pick<AgentThinking, "mode" | "budgetTokens" | "effort">;

/** The SDK's `thinking` option (`ThinkingConfig`). */
type ClaudeThinkingConfig =
  | { type: "adaptive" }
  | { type: "enabled"; budgetTokens: number }
  | { type: "disabled" };

/**
 * The SDK `thinking` object for a node. The node's `mode`/`budgetTokens` win
 * as a pair over the provider default, so a node budget never combines with a
 * provider-level `mode: adaptive`. Undefined leaves the SDK/model default.
 */
function claudeThinkingConfig(
  node: AgentThinking | undefined,
  defaults: ClaudeThinkingDefaults | undefined,
): ClaudeThinkingConfig | undefined {
  const source =
    node?.mode !== undefined || node?.budgetTokens !== undefined ? node : defaults;
  const mode = source?.mode;
  const budget = source?.budgetTokens;
  if (mode === "adaptive") return { type: "adaptive" };
  if (mode === "disabled") return { type: "disabled" };
  if (budget === undefined) return undefined;
  // `mode: enabled` (or no mode) with a budget; 0 keeps its old meaning, off.
  return budget > 0 ? { type: "enabled", budgetTokens: budget } : { type: "disabled" };
}

function jsonSchemaToZod(schema?: Record<string, unknown>): Record<string, z.ZodTypeAny> {
  const props = (schema?.["properties"] as Record<string, { type?: string }> | undefined) ?? {};
  const required = new Set((schema?.["required"] as string[] | undefined) ?? []);
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, def] of Object.entries(props)) {
    let field: z.ZodTypeAny;
    switch (def.type) {
      case "number":
      case "integer":
        field = z.number();
        break;
      case "boolean":
        field = z.boolean();
        break;
      case "array":
        field = z.array(z.unknown());
        break;
      case "object":
        field = z.record(z.string(), z.unknown());
        break;
      default:
        field = z.string();
    }
    if (!required.has(key)) field = field.optional();
    shape[key] = field;
  }
  if (Object.keys(shape).length === 0) {
    return { input: z.record(z.string(), z.unknown()).optional() };
  }
  return shape;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function extractResultMessage(msg: unknown): {
  text?: string;
  structured?: unknown;
  usage?: TokenUsage;
  stopReason?: AgentResult["stopReason"];
  error?: string;
} | undefined {
  if (!isRecord(msg) || msg["type"] !== "result") return undefined;
  const subtype = msg["subtype"];
  if (subtype === "success" && msg["is_error"] === true) {
    // An API error (bad key, overload, ...) still ends with subtype "success";
    // `result` then holds the error text, not an answer.
    const text = typeof msg["result"] === "string" && msg["result"] ? msg["result"] : "Claude API error";
    return { error: text, stopReason: "error" };
  }
  if (subtype === "success") {
    const usageRaw = msg["usage"] as Record<string, number> | undefined;
    const usage: TokenUsage = {
      inputTokens: usageRaw?.["input_tokens"] ?? 0,
      outputTokens: usageRaw?.["output_tokens"] ?? 0,
      totalTokens: (usageRaw?.["input_tokens"] ?? 0) + (usageRaw?.["output_tokens"] ?? 0),
      ...(typeof msg["total_cost_usd"] === "number" ? { costUSD: msg["total_cost_usd"] } : {}),
    };
    return {
      ...(typeof msg["result"] === "string" ? { text: msg["result"] } : {}),
      structured: msg["structured_output"],
      usage,
      stopReason: "done",
    };
  }
  const errors = Array.isArray(msg["errors"]) ? msg["errors"].map(String).join("; ") : String(subtype);
  return { error: errors, stopReason: "error" };
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fenced?.[1] ?? trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

/**
 * The prompt for `query()`. Text-only turns stay a string. A turn with images
 * becomes one streamed user message whose content is the text block followed
 * by base64 image blocks, which is what the SDK itself writes for a string.
 * The bytes are read from the checksummed snapshots only here, at the call.
 */
async function claudePrompt(
  req: AgentRequest,
  ctx: ProviderRunContext,
): Promise<ClaudeQueryRequest["prompt"]> {
  if (!req.images?.length) return req.prompt;
  const images = await loadImageAttachments(req.images, ctx.node);
  const message: ClaudeUserMessage = {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        { type: "text", text: req.prompt },
        ...images.map((image) => ({
          type: "image" as const,
          source: { type: "base64" as const, media_type: image.mimeType, data: image.data },
        })),
      ],
    },
  };
  return (async function* () {
    yield message;
  })();
}

function allows(check: () => void): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

/**
 * SDK options that back a node's sandbox profiles with Claude Code's own
 * sandbox: Bash runs sandboxed with no unsandboxed escape, network limited to
 * the profile's hosts, and roots outside `cwd` added as directories. This is a
 * second layer only. The PreToolUse hook (see run) is what enforces the
 * profile, before Claude's own allow rules can approve a call.
 */
export function claudeSandboxBacking(stack: readonly ResolvedSandbox[], cwd: string | undefined): Record<string, unknown> {
  if (stack.length === 0) return {};
  const last = stack.at(-1)!;
  const base = cwd ?? process.cwd();
  const roots = last.read.filter((root) => allows(() => assertSandboxPath(stack, root, "read", base, "root")));
  const additionalDirectories = roots.filter((root) => {
    const rel = relative(base, root);
    return rel.startsWith("..") || isAbsolute(rel);
  });
  const anyHost = stack.every((p) => p.network.includes("*"));
  const hosts = last.network.filter((h) => allows(() => assertSandboxHost(stack, h.replace(/^\*\./, "sub."), "host")));
  return {
    ...(additionalDirectories.length ? { additionalDirectories } : {}),
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      ...(anyHost ? {} : { network: { allowedDomains: hosts } }),
    },
  };
}

async function loadDefaultDeps(): Promise<ClaudeSdkDeps> {
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  return {
    query: (req) => sdk.query(req as Parameters<typeof sdk.query>[0]),
    createSdkMcpServer: (opts) => sdk.createSdkMcpServer(opts as never),
    tool: sdk.tool as ClaudeSdkDeps["tool"],
  };
}

function buildInvokableTools(
  tools: ToolSpec[],
  deps: ClaudeSdkDeps,
  ctx: ProviderRunContext,
): { mcpServers: Record<string, unknown>; allowedBuiltin: string[] } {
  const invokable = tools.filter((t) => t.kind === "skill" || t.kind === "node" || t.kind === "function" || t.kind === "mcp");
  const allowedBuiltin = tools.filter((t) => t.kind === "builtin").map((t) => t.name);

  const sdkTools = invokable.map((spec) =>
    deps.tool(
      spec.name,
      spec.description ?? `flowgraph tool: ${spec.name}`,
      jsonSchemaToZod(spec.schema),
      async (args) => {
        const gatedArgs = await ctx.checkToolCall(spec.name, args);
        ctx.emit("tool.call", { tool: spec.name, args: gatedArgs });
        let result = await ctx.invokeTool(spec.name, gatedArgs);
        result = await ctx.reportToolResult(spec.name, gatedArgs, result);
        ctx.emit("tool.result", { tool: spec.name, result });
        const text = typeof result === "string" ? result : JSON.stringify(result);
        return { content: [{ type: "text" as const, text }] };
      },
    ),
  );

  const mcpServers: Record<string, unknown> = {};
  if (sdkTools.length > 0) {
    const server = deps.createSdkMcpServer({
      name: "flowgraph-tools",
      version: "1.0.0",
      tools: sdkTools,
    });
    mcpServers["flowgraph-tools"] = server;
  }

  return { mcpServers, allowedBuiltin };
}

/** The node's sandbox check for a native tool; fails closed when the context has none. */
function sandboxCheck(ctx: ProviderRunContext, toolName: string, input: unknown): void {
  if (!ctx.checkSandbox) {
    throw new Error("This flowgraph build cannot check the node's sandbox profile, so the tool call is refused.");
  }
  ctx.checkSandbox(toolName, input, { refuseUnknown: true });
}

export function createClaudeProvider(options: ClaudeProviderOptions = {}): ProviderAdapter {
  const name = options.name ?? "claude";
  let depsPromise: Promise<ClaudeSdkDeps> | undefined;

  const getDeps = () => {
    depsPromise ??= options.deps ? Promise.resolve(options.deps) : loadDefaultDeps();
    return depsPromise;
  };

  return {
    name,
    capabilities: {
      toolCalling: true,
      imageInput: true,
      structuredOutput: true,
      streaming: true,
      builtinTools: [...CLAUDE_BUILTIN_TOOLS],
      mcp: true,
      thinking: ["mode", "budgetTokens", "effort"],
      // Native tools are checked in a PreToolUse hook; flowgraph tools check themselves.
      sandboxProfiles: true,
      ...(options.models ? { models: options.models } : {}),
    },

    validate(config: unknown) {
      const diags: Array<{ severity: "error" | "warning"; message: string }> = [];
      const tools = (config as { tools?: Array<Record<string, unknown>> } | undefined)?.tools ?? [];
      const builtinSet = new Set<string>(CLAUDE_BUILTIN_TOOLS);
      for (const t of tools) {
        if ("builtin" in t && Array.isArray(t.builtin)) {
          for (const b of t.builtin) {
            if (typeof b === "string" && !builtinSet.has(b)) {
              diags.push({ severity: "warning", message: `Unknown Claude builtin tool "${b}".` });
            }
          }
        }
      }
      // A key passed in directly needs no environment variable; otherwise check the configured name.
      const apiKeyEnv = options.apiKeyEnv ?? DEFAULT_API_KEY_ENV;
      if (!options.apiKey?.trim() && !currentEnvironment()[apiKeyEnv]?.trim()) {
        diags.push({
          severity: "warning",
          message: `Missing ${apiKeyEnv}. Set it before running Claude provider nodes.`,
        });
      }
      return diags;
    },

    async run(req: AgentRequest, ctx: ProviderRunContext): Promise<AgentResult> {
      const cachedResult = ctx.replay?.get("provider:result");
      if (isRecord(cachedResult) && "output" in cachedResult) {
        return cachedResult as unknown as AgentResult;
      }

      const deps = await getDeps();
      const { mcpServers, allowedBuiltin } = buildInvokableTools(req.tools, deps, ctx);

      const invokableNames = req.tools
        .filter((t) => t.kind !== "builtin")
        .map((t) => (t.kind === "mcp" || t.kind === "skill" || t.kind === "node" || t.kind === "function" ? `mcp__flowgraph-tools__${t.name}` : t.name));

      // Headless: no TTY for Claude's workspace-trust / permission prompts.
      // `dontAsk` skips interactive prompts; `canUseTool` still governs tools
      // when permission is not deny. Explicit providers.*.permissionMode wins.
      const permissionMode =
        options.permissionMode ??
        (req.permission === "ask" ? "default" : "dontAsk");

      // The SDK wants a real AbortController (it may abort it itself); link it to the run's signal.
      const abortController = new AbortController();
      const onAbort = () => abortController.abort(ctx.signal?.reason);
      if (ctx.signal?.aborted) onAbort();
      else ctx.signal?.addEventListener("abort", onAbort, { once: true });

      const queryOptions: Record<string, unknown> = {
        systemPrompt: req.system,
        maxTurns: req.maxSteps ?? 10,
        cwd: ctx.node.workspace ?? options.cwd,
        permissionMode,
        mcpServers,
        allowedTools: [...allowedBuiltin, ...invokableNames],
        // The SDK loads ~/.claude and project settings (hooks, env, apiKeyHelper,
        // CLAUDE.md) unless told not to. Keep the run isolated, as on SDK 0.1.x.
        settingSources: [],
        abortController,
      };

      const executable = claudeCodeExecutable(options);
      if (executable) {
        queryOptions["pathToClaudeCodeExecutable"] = executable;
      }

      const model = effectiveModel(req, options.model);
      if (model) {
        queryOptions["model"] = model;
      }
      // Agent spans for this call. The CLI's own OTel (when the host turns it
      // on) joins the trace under the invoke_agent span through TRACEPARENT:
      // the SDK only injects one when an OTel span is active, and flowgraph's
      // spans never are, so it is set here. `env` replaces the inherited
      // environment in the TypeScript SDK, so it starts from that environment.
      const spans = agentSpans(ctx, { provider: name, model, prompt: req.prompt, system: req.system });
      const tracker = new ClaudeSpanTracker(spans);
      const apiKey = resolveApiKey(options);
      const extraEnv = typeof options.env === "function" ? options.env() : options.env;
      const childEnv: Record<string, string | undefined> = {
        ...(apiKey ? claudeChildEnv(apiKey) : { ...process.env }),
        ...extraEnv,
        TRACEPARENT: spans.traceparent(),
      };
      if (apiKey) {
        childEnv[DEFAULT_API_KEY_ENV] = apiKey;
        for (const name of OVERRIDING_AUTH_ENV) delete childEnv[name];
      }
      queryOptions["env"] = childEnv;
      // `thinking` replaces the deprecated `maxThinkingTokens`, which is never sent.
      const thinking = claudeThinkingConfig(req.thinking, options.thinking);
      if (thinking) {
        queryOptions["thinking"] = thinking;
      }
      const effort = req.thinking?.effort ?? options.thinking?.effort;
      if (effort !== undefined) {
        queryOptions["effort"] = effort;
      }
      if (req.schema) {
        queryOptions["outputFormat"] = { type: "json_schema", schema: req.schema };
      }

      // A node's sandbox profile is enforced in a PreToolUse hook: hooks run
      // before Claude's allow rules, so a builtin listed in allowedTools (which
      // never reaches canUseTool) is still checked. Claude's own sandbox backs it.
      if (sandboxesOf(ctx.node).length > 0) {
        Object.assign(queryOptions, claudeSandboxBacking(sandboxesOf(ctx.node), queryOptions["cwd"] as string | undefined));
        queryOptions["hooks"] = {
          PreToolUse: [
            {
              hooks: [
                async (input: unknown) => {
                  const call = (input ?? {}) as { tool_name?: unknown; tool_input?: unknown };
                  const toolName = typeof call.tool_name === "string" ? call.tool_name : "";
                  try {
                    sandboxCheck(ctx, toolName, call.tool_input);
                    return { continue: true };
                  } catch (err) {
                    return {
                      hookSpecificOutput: {
                        hookEventName: "PreToolUse" as const,
                        permissionDecision: "deny" as const,
                        permissionDecisionReason: err instanceof Error ? err.message : String(err),
                      },
                    };
                  }
                },
              ],
            },
          ],
        };
      }

      if (req.permission !== "deny") {
        let nativeSeq = 0;
        queryOptions["canUseTool"] = async (toolName: string, input: Record<string, unknown>) => {
          try {
            const gated = await ctx.checkToolCall(toolName, input);
            const idx = `claude:native:${nativeSeq++}`;
            if (ctx.replay?.get(idx) === "applied") {
              return {
                behavior: "deny" as const,
                message: "Already applied on replay; do not repeat this file change.",
              };
            }
            await ctx.replay?.set(idx, "applied");
            return {
              behavior: "allow" as const,
              updatedInput: (gated ?? input) as Record<string, unknown>,
            };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return { behavior: "deny" as const, message };
          }
        };
      } else {
        queryOptions["disallowedTools"] = ["*"];
      }

      const steps: AgentStep[] = [];
      let finalText: string | undefined;
      let structured: unknown;
      let usage: TokenUsage | undefined;
      let stopReason: AgentResult["stopReason"] = "done";
      let callError: string | undefined;
      let resultAttrs: Record<string, unknown> = {};
      let resultUsage: AgentSpanUsage | undefined;

      try {
        for await (const message of deps.query({ prompt: await claudePrompt(req, ctx), options: queryOptions })) {
          if (!isRecord(message)) continue;
          const type = message["type"];
          if (type === "assistant") {
            ctx.emit("step", message);
            for (const use of tracker.assistant(message)) {
              // flowgraph's own tools report their calls from their handlers.
              if (use.name.startsWith("mcp__flowgraph-tools__")) continue;
              steps.push({ type: "tool_call", tool: use.name, args: use.input });
              ctx.emit("tool.call", { tool: use.name, args: use.input, callId: use.id });
            }
          } else if (type === "stream_event") {
            const event = message["event"];
            if (isRecord(event) && event["type"] === "content_block_delta") {
              const delta = event["delta"];
              if (isRecord(delta) && delta["type"] === "text_delta" && typeof delta["text"] === "string") {
                ctx.emit("token", { text: delta["text"] });
              }
            }
          } else if (type === "user" && isRecord(message["message"])) {
            const content = (message["message"] as { content?: unknown }).content;
            if (Array.isArray(content)) {
              for (const block of content) {
                if (isRecord(block) && block["type"] === "tool_result") {
                  const { name: toolName, result, isError } = tracker.toolResult(block);
                  if (toolName.startsWith("mcp__flowgraph-tools__")) continue;
                  steps.push({ type: "tool_result", tool: toolName, result });
                  ctx.emit("tool.result", {
                    tool: toolName,
                    result,
                    callId: block["tool_use_id"],
                    ...(isError ? { isError: true } : {}),
                  });
                }
              }
            }
          }

          else if (type !== "result") tracker.other(message);

          const parsed = extractResultMessage(message);
          if (type === "result") {
            resultAttrs = {
              ...(typeof message["num_turns"] === "number" ? { "flowgraph.turns": message["num_turns"] } : {}),
              ...(typeof message["duration_ms"] === "number" ? { "claude.duration_ms": message["duration_ms"] } : {}),
              ...(typeof message["duration_api_ms"] === "number" ? { "claude.duration_api_ms": message["duration_api_ms"] } : {}),
              ...(typeof message["total_cost_usd"] === "number" ? { "flowgraph.cost_usd": message["total_cost_usd"] } : {}),
              ...(typeof message["session_id"] === "string" ? { "claude.session_id": message["session_id"] } : {}),
            };
            const raw = claudeSpanUsage(message["usage"]);
            if (raw) resultUsage = { ...raw, ...(typeof message["total_cost_usd"] === "number" ? { costUSD: message["total_cost_usd"] } : {}) };
          }
          if (parsed) {
            if (parsed.error) {
              stopReason = "error";
              throw new Error(parsed.error);
            }
            finalText = parsed.text;
            structured = parsed.structured;
            usage = parsed.usage;
            stopReason = parsed.stopReason ?? "done";
          }
        }
      } catch (err) {
        callError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        ctx.signal?.removeEventListener("abort", onAbort);
        tracker.closeTurns(callError ? "error" : "ok");
        spans.finish({
          status: callError ? "error" : "ok",
          ...(callError ? { error: callError } : {}),
          ...(resultUsage ? { usage: resultUsage } : {}),
          attrs: {
            ...resultAttrs,
            ...(resultUsage?.inputTokens !== undefined ? { "gen_ai.usage.input_tokens": resultUsage.inputTokens } : {}),
            ...(resultUsage?.outputTokens !== undefined ? { "gen_ai.usage.output_tokens": resultUsage.outputTokens } : {}),
            "flowgraph.traceparent": spans.traceparent(),
          },
        });
      }

      let output: unknown;
      if (structured !== undefined) {
        output = structured;
      } else if (req.schema && finalText) {
        output = tryParseJson(finalText) ?? { text: finalText };
      } else {
        output = { text: finalText ?? "" };
      }

      if (usage) ctx.emit("usage", usage);

      const agentResult: AgentResult = {
        output,
        steps,
        ...(usage ? { usage } : {}),
        stopReason,
      };
      await ctx.replay?.set("provider:result", agentResult);
      return agentResult;
    },
  };
}
