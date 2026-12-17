/**
 * Provider abstraction for intelligent (agent) nodes.
 *
 * A ProviderAdapter runs a tool-calling agent loop. flowgraph normalizes a
 * node's tools into ToolSpecs and hands the adapter a ProviderRunContext that
 * can invoke those tools back through the runtime (events/contracts/HITL).
 */

import type { z } from "zod";
import type { MeteredCallOptions } from "../usage/ledger.js";
import type { NodeRunContext } from "../context.js";
import type { ProviderContextManager } from "../context/types.js";
import type { Artifact } from "@flowgraph/spec";

/** Immutable image input stored as an Artifact, never inline base64 in history. */
export type ImageAttachment = Artifact & { role: "image"; sha256: string };
export const DEFAULT_IMAGE_TOKENS = 1024;

export interface ProviderCapabilities {
  /** Can send first-class image attachments to a model. */
  imageInput?: boolean;
  /** Provider wraps every actual paid call with ctx.meterCall (replays are excluded). */
  callAccounting?: boolean;
  toolCalling: boolean;
  /**
   * The provider sends `AgentRequest.messages` as real chat turns. Otherwise
   * the agent node renders history into the prompt as a transcript.
   */
  contextMessages?: boolean;
  structuredOutput: boolean;
  streaming: boolean;
  builtinTools?: string[];
  mcp?: boolean;
  models?: string[];
  /**
   * The `AgentThinking` fields this adapter maps onto its SDK. A node that sets
   * any other field fails with `PROVIDER_THINKING_UNSUPPORTED` before the call.
   */
  thinking?: Array<keyof AgentThinking>;
  /**
   * The adapter checks every tool call against a node's sandbox profile:
   * all tools go through `invokeTool` / `checkToolCall`, or native tools are
   * checked before they run (Claude's PreToolUse hook). Without it, an agent
   * node with a sandbox profile is refused (SANDBOX_UNSUPPORTED).
   */
  sandboxProfiles?: boolean;
  /**
   * Whether the adapter's provider-native tools (Claude's Read/Edit/Bash,
   * Cursor's file edits, everything a local agent CLI runs) pass through
   * `checkToolCall` before they run. `false`: they do not, so
   * `with.permission: ask` and `agent:beforeToolCall` hooks never see them,
   * and an agent node that asks for approval while it can reach them is
   * refused (APPROVAL_UNSUPPORTED): always when `nativeTools` is "always"
   * (unless only a hook scoped to one of its flowgraph tools asks), otherwise
   * when the node lists builtins that stay native. Leave it unset when the
   * adapter has no native tools (every tool goes through `invokeTool`).
   */
  nativeToolGating?: boolean;
  /**
   * Which of the provider's own tools a node can reach. "always": they run
   * whatever the node lists (a local agent CLI, Cursor's local agent, Claude
   * with `permissionMode` `bypassPermissions` or `acceptEdits`).
   * "listed" or unset: only the builtins the node lists (as on Claude, where
   * `dontAsk` denies anything not pre-approved).
   */
  nativeTools?: "listed" | "always";
  /**
   * How the adapter reaches its model: a vendor SDK or HTTP API, or a local
   * agent CLI (Claude Code, Cursor Agent, Codex, Grok Build). Hosts show it in
   * settings and the run log; lint uses it to say why a setting is ignored.
   */
  path?: "sdk" | "api" | "cli";
  /**
   * Run a node whose sandbox profile or `with.thinking` fields the adapter
   * cannot honor, without them, instead of refusing it. Lint warns on each
   * ignored setting. A local CLI provider sets this unless it is `strict`.
   */
  bestEffort?: boolean;
}

/** Per-node reasoning control (`with.thinking`). */
export interface AgentThinking {
  /** Thinking mode (Claude `thinking.type`): the model decides, a fixed budget, or off. */
  mode?: "adaptive" | "enabled" | "disabled" | undefined;
  /** Fixed thinking-token budget; 0 turns thinking off (Claude `thinking.budgetTokens`). */
  budgetTokens?: number | undefined;
  /** Named effort level (Claude `effort`). */
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | undefined;
  /** Vendor model parameters by id (Cursor `model.params`). */
  modelParams?: Record<string, string> | undefined;
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: ImageAttachment[] | undefined;
  name?: string;
  /** Stable id (history channels key messages by id). */
  id?: string;
  /** Assistant tool calls; each must be answered by a `tool` message with the same id. */
  toolCalls?: Array<{ id: string; name: string; args: unknown }>;
  /** For `tool` messages: the id of the call this result answers. */
  toolCallId?: string;
  /** flowgraph bookkeeping on system messages (e.g. the running summary). */
  meta?: Record<string, unknown>;
}

export type ToolKind = "skill" | "node" | "function" | "builtin" | "mcp";

export interface ToolSpec {
  name: string;
  description?: string;
  /** JSON-schema-ish description of the tool's arguments. */
  schema?: Record<string, unknown>;
  kind: ToolKind;
  /** Original reference (skill alias, node id, package, etc.). */
  ref?: string;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUSD?: number;
  /** Where `costUSD` came from, for example `sdk-estimate` (a vendor SDK's own estimate, not a bill). Absent when unstated. */
  costSource?: string;
  /** Version of the vendor SDK that reported the usage. */
  sdkVersion?: string;
  /** Tokens served from the prompt cache; not part of `inputTokens`. */
  cacheReadInputTokens?: number;
  /** Tokens written to the prompt cache; not part of `inputTokens`. */
  cacheCreationInputTokens?: number;
  /** Model that actually served the call, when the provider reports it. */
  model?: string;
  /** Provider-reported wall time of the call. */
  durationMs?: number;
  /** Provider-reported number of model turns in the call. */
  numTurns?: number;
  /**
   * What paid for the call, when the provider can tell: `subscription` (a claude.ai login served it: quota, not a bill, so `costUSD` is
   * only a list-price equivalent) or `api-key`.
   */
  billing?: "subscription" | "api-key";
  /** The credential source the vendor SDK named (Claude: the init message's `apiKeySource`). It can name a key that was not used. */
  apiKeySource?: string;
  /** The last subscription rate-limit state seen during the call. */
  rateLimit?: { type?: string; status?: string; utilization?: number; resetsAt?: number };
}

export interface AgentStep {
  type: "thought" | "tool_call" | "tool_result" | "message";
  tool?: string;
  args?: unknown;
  result?: unknown;
  text?: string;
}

export interface AgentRequest {
  system?: string | undefined;
  prompt: string;
  images?: ImageAttachment[] | undefined;
  messages?: Message[] | undefined;
  tools: ToolSpec[];
  schema?: Record<string, unknown> | undefined;
  model?: string | undefined;
  /** `node` wins over the provider model. `default` applies only when that provider has no model of its own. */
  modelSource?: "node" | "default" | undefined;
  maxSteps?: number | undefined;
  maxTokens?: number | undefined;
  /** Node-level reasoning control; the adapter merges it over its provider default. */
  thinking?: AgentThinking | undefined;
  permission: "auto" | "ask" | "deny";
  streaming?: boolean | undefined;
}

export interface AgentResult {
  output: unknown;
  messages?: Message[];
  /** Assistant and tool messages this run produced, in order (used by with.context.record: all). */
  turn?: Message[];
  steps?: AgentStep[];
  usage?: TokenUsage;
  stopReason: "done" | "maxSteps" | "interrupted" | "error";
}

export interface AgentEvent {
  type: "step" | "tool.call" | "tool.result" | "token" | "usage";
  data: unknown;
}

/** Context handed to a provider's run/stream. */
export interface ProviderRunContext {
  /** Persist admission and usage for an actual paid call; never wrap a replay. */
  meterCall?<T>(invoke: () => Promise<T>, options: MeteredCallOptions<T>): Promise<T>;
  node: NodeRunContext;
  /**
   * Invoke a normalized tool by name; routes through the flowgraph runtime.
   * It runs the permission gate (`checkToolCall`), `agent:afterToolCall`
   * (`reportToolResult`) and the `tool.call` / `tool.result` events itself:
   * an adapter must not call or emit them again around it. A graph interrupt
   * it throws (an approval request) must reach the agent node, not the model.
   */
  invokeTool(name: string, args: unknown): Promise<unknown>;
  /**
   * Permission + hook gate for provider-native tools (not routed through invokeTool).
   * Returns possibly-mutated args; throws on deny/veto.
   */
  checkToolCall(name: string, args: unknown): Promise<unknown>;
  /**
   * The node's sandbox profile check alone, for an adapter that sees a
   * native tool call before its own permission rules (Claude's PreToolUse
   * hook). Throws SANDBOX_DENIED; no-op without a profile. `checkToolCall`
   * runs the same check.
   */
  checkSandbox?(name: string, args: unknown, opts?: { refuseUnknown?: boolean }): void;
  /** Hook-aware result mutation after a tool call completes. */
  reportToolResult(name: string, args: unknown, result: unknown): Promise<unknown>;
  emit(type: AgentEvent["type"], data: unknown): void;
  signal?: AbortSignal | undefined;
  /**
   * Per-node replay scratchpad. Providers record LLM responses (and the
   * agent node records tool results) so interrupt() resume does not re-bill
   * or re-execute completed steps.
   */
  replay?: {
    get(index: string): unknown | undefined;
    set(index: string, value: unknown): void | Promise<void>;
  };
  /**
   * Context budget for this agent (present when with.context or
   * runtime.context applies). Providers that run their own tool loop call
   * `fit` before every model call and send what it returns.
   */
  context?: ProviderContextManager;
}

/** The node a provider `validate()` call is checking. */
export interface ProviderValidateNode {
  id: string;
  model?: string | undefined;
  /** The node declares a sandbox profile. */
  sandbox?: boolean | undefined;
}

export interface ProviderAdapter {
  name: string;
  capabilities: ProviderCapabilities;
  run(req: AgentRequest, ctx: ProviderRunContext): Promise<AgentResult>;
  stream?(req: AgentRequest, ctx: ProviderRunContext): AsyncIterable<AgentEvent>;
  /**
   * Options the provider cannot honor. `node` names the node and the model it
   * asks for (node `model`, else `config.defaults.model`).
   */
  validate?(config: unknown, node?: ProviderValidateNode): Array<{ severity: "error" | "warning"; message: string }>;
}

export function defineProvider(adapter: ProviderAdapter): ProviderAdapter {
  return adapter;
}

/** Context passed to a provider plugin when instantiating a `kind: plugin` entry. */
export interface ProviderPluginContext {
  /** Provider key declared under `providers:`. */
  name: string;
  /** Optional default model from `providers.<name>.model`. */
  model?: string | undefined;
  /** Optional env var name from `providers.<name>.apiKeyEnv`. */
  apiKeyEnv?: string | undefined;
  /** Resolved API key value when `apiKeyEnv` is set and present in the host environment. */
  apiKey?: string | undefined;
}

/**
 * Factory for a `kind: plugin` provider entry. Validates `options` (via Zod
 * `optionsSchema` and/or `validateOptions`) before building the adapter.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface ProviderPlugin<Options = any> {
  /** Plugin name matched by `providers.<name>.plugin` (or `<name>` when omitted). */
  name: string;
  /** Optional Zod schema validating `providers.<name>.options`. */
  optionsSchema?: z.ZodType<Options>;
  /** Optional semantic validator for `providers.<name>.options`. */
  validateOptions?: (
    options: Options,
    ctx: ProviderPluginContext,
  ) => Array<{ severity: "error" | "warning"; message: string }>;
  /** Create a ProviderAdapter configured with the validated options. */
  create(options: Options, ctx: ProviderPluginContext): ProviderAdapter | Promise<ProviderAdapter>;
}

export function defineProviderPlugin<Options = Record<string, unknown>>(
  plugin: ProviderPlugin<Options>,
): ProviderPlugin<Options> {
  return plugin;
}

export function isProviderPlugin(value: unknown): value is ProviderPlugin {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate["name"] !== "string" || candidate["name"].trim().length === 0) return false;
  if (typeof candidate["create"] !== "function") return false;
  if ("run" in candidate && candidate["run"] !== undefined) return false;
  if (candidate["optionsSchema"] !== undefined) {
    const schema = candidate["optionsSchema"];
    if (
      schema == null ||
      typeof schema !== "object" ||
      typeof (schema as { safeParse?: unknown }).safeParse !== "function"
    ) {
      return false;
    }
  }
  if (candidate["validateOptions"] !== undefined && typeof candidate["validateOptions"] !== "function") {
    return false;
  }
  return true;
}

/** Fields of `thinking` the provider cannot honor (empty when all are supported). */
export function unsupportedThinking(
  thinking: AgentThinking | undefined,
  capabilities: Pick<ProviderCapabilities, "thinking">,
): Array<keyof AgentThinking> {
  if (!thinking) return [];
  const supported = new Set(capabilities.thinking ?? []);
  return (Object.keys(thinking) as Array<keyof AgentThinking>).filter(
    (key) => thinking[key] !== undefined && !supported.has(key),
  );
}
