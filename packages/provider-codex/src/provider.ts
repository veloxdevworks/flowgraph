/**
 * OpenAI Codex SDK provider adapter for flowgraph.
 *
 * The SDK drives the `codex` CLI over JSONL. Codex runs its own tools (shell,
 * file edits, web search, MCP servers from its own config) inside its own
 * sandbox; the SDK has no per-call callback, so flowgraph tools never reach
 * the model and flowgraph tool gating never sees Codex's tool calls.
 */

import { PROVIDER_BINARY_MISSING, codexBinaryAvailableSync, codexBinaryMissing, CODEX_BINARY_MISSING_HELP, resolveCodexBinary, type CodexBinaryProbes } from "./binary.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProviderAdapter,
  AgentRequest,
  AgentThinking,
  AgentResult,
  ProviderRunContext,
  AgentStep,
  TokenUsage,
} from "@flowgraph/core";
import { agentOutputProblem, cliProviderEnv, currentEnvironment, effectiveModel, loadImageAttachments } from "@flowgraph/core";

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type CodexApprovalPolicy = "never" | "on-request" | "on-failure" | "untrusted";
export type CodexWebSearchMode = "disabled" | "cached" | "indexed" | "live";

/** The SDK's `UserInput` entries. */
export type CodexInputPart = { type: "text"; text: string } | { type: "local_image"; path: string };
export type CodexInput = string | CodexInputPart[];

/** The SDK's `ThreadOptions` fields the adapter sets. */
export interface CodexThreadOptions {
  model?: string;
  sandboxMode?: CodexSandboxMode;
  workingDirectory?: string;
  skipGitRepoCheck?: boolean;
  modelReasoningEffort?: string;
  networkAccessEnabled?: boolean;
  webSearchMode?: CodexWebSearchMode;
  approvalPolicy?: CodexApprovalPolicy;
}

/** The part of the SDK's `Thread` the adapter uses. */
export interface CodexThreadHandle {
  runStreamed(input: CodexInput, turnOptions?: { outputSchema?: unknown; signal?: AbortSignal }): Promise<{ events: AsyncIterable<unknown> }>;
}

/** The part of the SDK's `Codex` the adapter uses. */
export interface CodexClientHandle {
  startThread(options?: CodexThreadOptions): CodexThreadHandle;
}

/** The SDK's `CodexOptions`. */
export interface CodexClientOptions {
  apiKey?: string;
  baseUrl?: string;
  codexPathOverride?: string;
  env: Record<string, string>;
  config?: Record<string, unknown>;
}

export type CodexClientFactory = (options: CodexClientOptions) => CodexClientHandle | Promise<CodexClientHandle>;

export interface CodexProviderOptions {
  name?: string;
  model?: string;
  /** API key; otherwise read from `apiKeyEnv`, else CODEX_API_KEY, then OPENAI_API_KEY. Without one the Codex CLI's own login is used. */
  apiKey?: string;
  /** Environment variable that holds the API key when `apiKey` is not given. */
  apiKeyEnv?: string;
  cwd?: string;
  /** Codex's sandbox for its shell and file edits (default `read-only`). */
  sandboxMode?: CodexSandboxMode;
  /** Codex approval policy (default `never`: there is no one to ask in a headless run). */
  approvalPolicy?: CodexApprovalPolicy;
  networkAccessEnabled?: boolean;
  webSearchMode?: CodexWebSearchMode;
  /** Codex refuses a directory that is not a git repository unless this is set (default true). */
  skipGitRepoCheck?: boolean;
  baseUrl?: string;
  /**
   * Path to the `codex` binary. Default: the binary bundled with `@openai/codex` if it resolves,
   * else `codex` on PATH. With neither, a run fails with `PROVIDER_BINARY_MISSING`.
   */
  codexPathOverride?: string;
  /** Replaces the bundled/PATH lookups; tests only. An injected `codexFactory` skips the lookup unless this is set. */
  binaryProbes?: CodexBinaryProbes;
  /** Extra `--config` overrides for the CLI (SDK `config`). */
  config?: Record<string, unknown>;
  /** Environment for the Codex process. Default: the host variables a Codex CLI gets (`cliProviderEnv("codex")`). */
  env?: Record<string, string>;
  models?: string[];
  /** Builds the SDK client; tests inject a fake so no binary or network is needed. */
  codexFactory?: CodexClientFactory;
  /** Default reasoning effort; a node's `with.thinking.effort` overrides it. */
  thinking?: Pick<AgentThinking, "effort">;
  /**
   * Follow-up turns allowed when `with.schema` output does not validate
   * (0–2, default 2). Each repair is another billed Codex turn.
   */
  outputRepairs?: number;
}

/** Most follow-up turns spent repairing schema output. */
export const MAX_OUTPUT_REPAIRS = 2;

function repairBudget(value: number | undefined): number {
  if (value === undefined) return MAX_OUTPUT_REPAIRS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_OUTPUT_REPAIRS) {
    throw Object.assign(
      new Error(`Codex provider outputRepairs must be an integer from 0 to ${MAX_OUTPUT_REPAIRS}; got ${String(value)}`),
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

/** Codex tops out at `xhigh`. */
export function codexEffort(effort: AgentThinking["effort"] | undefined): string | undefined {
  return effort === undefined ? undefined : effort === "max" ? "xhigh" : effort;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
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

async function defaultCodexFactory(options: CodexClientOptions): Promise<CodexClientHandle> {
  const { Codex } = await import("@openai/codex-sdk");
  return new Codex(options as ConstructorParameters<typeof Codex>[0]) as unknown as CodexClientHandle;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Flowgraph tool kinds Codex cannot be given (it has no tool callback). */
const FLOWGRAPH_TOOL_KINDS = ["function", "skill", "node", "mcp"] as const;

function unsupportedToolRefs(tools: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(tools)) return out;
  for (const t of tools) {
    if (!isRecord(t)) continue;
    for (const kind of FLOWGRAPH_TOOL_KINDS) {
      const ref = t[kind];
      if (typeof ref === "string") out.push(kind === "mcp" ? `mcp:${ref}` : ref);
    }
  }
  return out;
}

function toolsUnsupported(provider: string, refs: string[]): Error {
  return Object.assign(
    new Error(
      `Codex provider "${provider}" cannot give an agent node flowgraph tools (${refs.join(", ")}): the Codex SDK has no tool callback, ` +
        "so they would never be offered to the model or pass the tool gate. Remove them, or use provider: claude, cursor or langchain.",
    ),
    { code: "PROVIDER_TOOLS_UNSUPPORTED", retryable: false },
  );
}

/** A Codex event's thread item as a flowgraph tool call, or undefined for items that are not tool use. */
function toolCallOf(item: Record<string, unknown>): { tool: string; args: unknown } | undefined {
  switch (item["type"]) {
    case "command_execution":
      return { tool: "shell", args: { command: item["command"] } };
    case "file_change":
      return { tool: "file_change", args: { changes: item["changes"] } };
    case "mcp_tool_call":
      return { tool: `mcp:${String(item["server"])}/${String(item["tool"])}`, args: item["arguments"] };
    case "web_search":
      return { tool: "web_search", args: { query: item["query"] } };
    case "collab_tool_call":
    case "tool_call":
      return { tool: String(item["tool"] ?? "tool"), args: undefined };
    default:
      return undefined;
  }
}

function toolResultOf(item: Record<string, unknown>): unknown {
  switch (item["type"]) {
    case "command_execution":
      return { output: item["aggregated_output"], exitCode: item["exit_code"], status: item["status"] };
    case "file_change":
      return { changes: item["changes"], status: item["status"] };
    case "mcp_tool_call":
      return item["error"] !== undefined ? { error: item["error"], status: item["status"] } : { result: item["result"], status: item["status"] };
    default:
      return { status: item["status"] };
  }
}

export function createCodexProvider(options: CodexProviderOptions = {}): ProviderAdapter {
  const name = options.name ?? "codex";
  const codexFactory = options.codexFactory ?? defaultCodexFactory;
  // A test-injected factory never starts a binary, so there is nothing to look for.
  const checkBinary = !options.codexFactory || options.binaryProbes !== undefined;

  const resolveKey = (): string | undefined => {
    if (options.apiKey?.trim()) return options.apiKey.trim();
    const env = currentEnvironment();
    const names = options.apiKeyEnv ? [options.apiKeyEnv] : ["CODEX_API_KEY", "OPENAI_API_KEY"];
    for (const n of names) {
      const v = env[n]?.trim();
      if (v) return v;
    }
    return undefined;
  };

  return {
    name,
    capabilities: {
      path: "sdk",
      // Codex has no tool callback: flowgraph tools and MCP servers never reach it.
      toolCalling: false,
      imageInput: true,
      structuredOutput: true,
      streaming: true,
      mcp: false,
      thinking: ["effort"],
      // Codex's own tools run inside its sandbox without passing checkToolCall.
      nativeToolGating: false,
      nativeTools: "always",
      ...(options.models ? { models: options.models } : {}),
    },

    validate(config: unknown, node?: { id: string; model?: string | undefined; sandbox?: boolean | undefined }) {
      const diags: Array<{ severity: "error" | "warning"; message: string }> = [];
      const label = node ? `Node "${node.id}"` : "A node";

      if (node?.sandbox) {
        diags.push({
          severity: "error",
          message:
            `${label} has a sandbox profile, but Codex's native tools (shell, file edits) cannot be checked against it: ` +
            "the Codex SDK only offers its own coarse sandbox modes. Use provider: claude or langchain.",
        });
      }

      const tools = isRecord(config) ? config["tools"] : undefined;
      const refs = unsupportedToolRefs(tools);
      if (refs.length > 0) {
        diags.push({
          severity: "error",
          message:
            `${label} lists flowgraph tools (${refs.join(", ")}) that the Codex SDK cannot expose: it has no tool callback or per-node MCP wiring. ` +
            "The node is refused at run time; use provider: claude, cursor or langchain.",
        });
      }
      if (Array.isArray(tools) && tools.some((t) => isRecord(t) && Array.isArray(t["builtin"]))) {
        diags.push({
          severity: "warning",
          message: `${label} lists builtin tools, but Codex is not limited by them: it keeps its own shell, file edits and search, bounded only by its sandbox mode.`,
        });
      }

      if (checkBinary && !codexBinaryAvailableSync(options.codexPathOverride, options.binaryProbes)) {
        diags.push({
          severity: "warning",
          message: `No codex binary found: ${CODEX_BINARY_MISSING_HELP}. Codex nodes fail with ${PROVIDER_BINARY_MISSING} until then.`,
        });
      }

      if (!resolveKey()) {
        diags.push({
          severity: "warning",
          message: `No Codex API key (${options.apiKeyEnv ?? "CODEX_API_KEY or OPENAI_API_KEY"}). Codex nodes will use the Codex CLI's own login (codex login) if there is one.`,
        });
      }
      return diags;
    },

    async run(req: AgentRequest, ctx: ProviderRunContext): Promise<AgentResult> {
      const cachedResult = ctx.replay?.get("provider:result");
      if (isRecord(cachedResult) && "output" in cachedResult) {
        return cachedResult as unknown as AgentResult;
      }

      // Refuse what no reply can fix before the first billed turn.
      const refs = req.tools.filter((t) => t.kind !== "builtin").map((t) => t.name);
      if (refs.length > 0) throw toolsUnsupported(name, refs);
      const label = `agent node "${ctx.node.nodeId}" schema`;
      const repairs = req.schema ? repairBudget(options.outputRepairs) : 0;
      if (req.schema) agentOutputProblem(null, req.schema, label); // throws AGENT_SCHEMA_INVALID

      const model = effectiveModel(req, options.model);
      const apiKey = resolveKey();
      const effort = codexEffort(req.thinking?.effort ?? options.thinking?.effort);
      const threadOptions: CodexThreadOptions = {
        ...(model ? { model } : {}),
        sandboxMode: options.sandboxMode ?? "read-only",
        approvalPolicy: options.approvalPolicy ?? "never",
        skipGitRepoCheck: options.skipGitRepoCheck ?? true,
        ...((ctx.node.workspace ?? options.cwd) ? { workingDirectory: (ctx.node.workspace ?? options.cwd)! } : {}),
        ...(effort ? { modelReasoningEffort: effort } : {}),
        ...(options.networkAccessEnabled !== undefined ? { networkAccessEnabled: options.networkAccessEnabled } : {}),
        ...(options.webSearchMode ? { webSearchMode: options.webSearchMode } : {}),
      };
      const binary = checkBinary ? await resolveCodexBinary(options.codexPathOverride, options.binaryProbes) : undefined;
      if (checkBinary && !binary) throw codexBinaryMissing(name);
      const codexPath = binary?.path ?? options.codexPathOverride;
      const client = await codexFactory({
        ...(apiKey ? { apiKey } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(codexPath ? { codexPathOverride: codexPath } : {}),
        ...(options.config ? { config: options.config } : {}),
        // Explicit env: without it the SDK hands the Codex process the whole host environment.
        env: (options.env ?? cliProviderEnv("codex", {}, { ...(options.apiKeyEnv ? { apiKeyEnv: options.apiKeyEnv } : {}) })) as Record<string, string>,
      });
      const thread = client.startThread(threadOptions);

      const steps: AgentStep[] = [];
      const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      let cacheRead = 0;
      let cacheWrite = 0;

      /** One Codex turn: stream its events, return the final agent message. */
      const runTurn = async (input: CodexInput): Promise<string> => {
        ctx.signal?.throwIfAborted();
        const { events } = await thread.runStreamed(input, {
          ...(req.schema ? { outputSchema: req.schema } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
        let finalText = "";
        let completed = false;
        let lastError: string | undefined;
        const started = new Set<string>();
        try {
          for await (const event of events) {
            if (!isRecord(event)) continue;
            const type = event["type"];
            if (type === "turn.started") {
              finalText = "";
            } else if (type === "turn.completed") {
              completed = true;
              const u = isRecord(event["usage"]) ? event["usage"] : {};
              const num = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
              // Codex's input_tokens count cached tokens; flowgraph reports them separately.
              const cached = num("cached_input_tokens");
              const written = num("cache_write_input_tokens");
              const input = Math.max(0, num("input_tokens") - cached - written);
              const output = num("output_tokens");
              usage.inputTokens! += input;
              usage.outputTokens! += output;
              usage.totalTokens! += input + output;
              cacheRead += cached;
              cacheWrite += written;
              // Report each turn as it ends, so a later failing turn does not lose it; the node sums these.
              ctx.emit("usage", {
                inputTokens: input,
                outputTokens: output,
                totalTokens: input + output,
                ...(cached ? { cacheReadInputTokens: cached } : {}),
                ...(written ? { cacheCreationInputTokens: written } : {}),
              });
            } else if (type === "turn.failed") {
              const err = event["error"];
              const message = isRecord(err) && typeof err["message"] === "string" ? err["message"] : "Codex turn failed";
              throw Object.assign(new Error(`Codex turn failed: ${message}`), { code: "PROVIDER_RUN_FAILED" });
            } else if (type === "error") {
              // May be a transient notice followed by a retry; only fatal if the turn never completes.
              lastError = typeof event["message"] === "string" ? event["message"] : "Codex reported an error";
            } else if (type === "item.started" || type === "item.completed") {
              const item = event["item"];
              if (!isRecord(item)) continue;
              const id = typeof item["id"] === "string" ? item["id"] : undefined;
              const call = toolCallOf(item);
              if (call) {
                if (type === "item.started") {
                  if (id) started.add(id);
                  steps.push({ type: "tool_call", tool: call.tool, args: call.args });
                  ctx.emit("tool.call", { tool: call.tool, args: call.args });
                } else {
                  if (!id || !started.has(id)) {
                    steps.push({ type: "tool_call", tool: call.tool, args: call.args });
                    ctx.emit("tool.call", { tool: call.tool, args: call.args });
                  }
                  const result = toolResultOf(item);
                  steps.push({ type: "tool_result", tool: call.tool, result });
                  ctx.emit("tool.result", { tool: call.tool, result });
                }
              } else if (type === "item.completed") {
                const text = typeof item["text"] === "string" ? item["text"] : undefined;
                if (item["type"] === "agent_message" && text !== undefined) {
                  finalText = text;
                  steps.push({ type: "message", text });
                  ctx.emit("step", event);
                  ctx.emit("token", { text });
                } else if (item["type"] === "reasoning" && text !== undefined) {
                  steps.push({ type: "thought", text });
                  ctx.emit("step", event);
                } else if (item["type"] === "todo_list" || item["type"] === "error") {
                  ctx.emit("step", event);
                }
              }
            }
          }
        } catch (err) {
          ctx.signal?.throwIfAborted();
          throw err;
        }
        ctx.signal?.throwIfAborted();
        if (!completed) {
          throw Object.assign(new Error(`Codex run ended without completing the turn${lastError ? `: ${lastError}` : ""}`), {
            code: "PROVIDER_RUN_FAILED",
          });
        }
        return finalText;
      };

      // Images go to Codex as files (`local_image`); written only for this call and removed after it.
      let imageDir: string | undefined;
      let output: unknown;
      try {
        let first: CodexInput = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;
        if (req.images?.length) {
          const images = await loadImageAttachments(req.images, ctx.node);
          imageDir = await mkdtemp(join(tmpdir(), "fg-codex-images-"));
          const parts: CodexInputPart[] = [{ type: "text", text: first as string }];
          for (const [i, image] of images.entries()) {
            const path = join(imageDir, `image-${i}.${IMAGE_EXTENSIONS[image.mimeType] ?? "bin"}`);
            await writeFile(path, Buffer.from(image.data, "base64"));
            parts.push({ type: "local_image", path });
          }
          first = parts;
        }

        let finalText = await runTurn(first);
        if (req.schema) {
          // Codex enforces the schema server side; the engine's validator still has the last word,
          // with a bounded number of follow-up turns on the same thread. Images go on turn one only.
          output = tryParseJson(finalText) ?? { text: finalText };
          let problem = agentOutputProblem(output, req.schema, label);
          for (let attempt = 1; problem && attempt <= repairs; attempt++) {
            ctx.emit("step", { type: "output.repair", attempt, maxAttempts: repairs, errors: problem });
            finalText = await runTurn(repairPrompt(problem, req.schema));
            output = tryParseJson(finalText) ?? { text: finalText };
            problem = agentOutputProblem(output, req.schema, label);
          }
          // Still invalid: return it; the agent node fails with AGENT_OUTPUT_INVALID.
        } else {
          output = { text: finalText };
        }
      } finally {
        if (imageDir) await rm(imageDir, { recursive: true, force: true });
      }

      if (cacheRead) usage.cacheReadInputTokens = cacheRead;
      if (cacheWrite) usage.cacheCreationInputTokens = cacheWrite;
      const agentResult: AgentResult = { output, steps, usage, stopReason: "done" };
      await ctx.replay?.set("provider:result", agentResult);
      return agentResult;
    },
  };
}
