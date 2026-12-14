import type { ApprovalPolicy, Diagnostic, GraphSpec, NodeSpec } from "@flowgraph/spec";
import { unsupportedThinking, type AgentThinking, type ProviderAdapter, type ProviderPlugin } from "./types.js";
import { getProvider, getProviderPlugin, getTool, validatePluginProviderOptions } from "./registry.js";
import { approvalBlockedTools, approvalUnsupportedMessage, CLAUDE_UNGATED_PERMISSION_MODES, gatedToolNames, hasUngated, hookReachesUngated, ungatedTools } from "./approval.js";
import { agentApprovals, describeApprovals, expandApprovalPolicy, hasRestrictions, type ResolvedApprovals } from "./approval-policy.js";
import { BUILTIN_TOOL_TARGETS } from "../node-policy.js";
import type { HookPhase, HookWhere } from "../hooks/types.js";
import { langchainConfigDiagnostics } from "./langchain/provider.js";
import { providerSecretDiagnostics } from "../runtime/secret-declarations.js";
import { effectiveModel } from "./model-choice.js";
import { cliProviderCapabilities, type CliVendor } from "./cli.js";

/** The parts of a provider adapter that config diagnostics read. */
export type ProviderValidation = Pick<ProviderAdapter, "name" | "validate"> & {
  capabilities: Partial<
    Pick<
      ProviderAdapter["capabilities"],
      "models" | "thinking" | "sandboxProfiles" | "bestEffort" | "imageInput" | "toolCalling" | "mcp" | "builtinTools" | "path" | "nativeToolGating" | "nativeTools" | "approvals"
    >
  >;
};

function providerNameOf(spec: GraphSpec, node: NodeSpec): string | undefined {
  if (typeof node.provider === "string") return node.provider;
  const fallback = spec.config?.defaults?.provider;
  return typeof fallback === "string" ? fallback : undefined;
}

function isModelNode(node: NodeSpec): boolean {
  const type = String(node.type);
  if (type === "agent") return true;
  if (type === "router" && (node.with as { mode?: unknown } | undefined)?.mode === "model")
    return true;
  return false;
}

/**
 * Validation-only adapters for offline checks (`flowgraph validate`), built
 * without loading vendor packages, reading credentials or calling the network.
 * LangChain entries in the graph's `providers:` block check builtin tools and
 * the configured model, as the adapter built from them at compile would.
 * Providers registered in this process answer with their own `validate()`.
 */
export function offlineProviderValidations(spec: GraphSpec): ProviderValidation[] {
  const out = new Map<string, ProviderValidation>();
  for (const [name, cfg] of Object.entries(spec.providers ?? {})) {
    // The SDK adapters live in their own packages; offline, only the
    // with.thinking fields they map are known (see their capabilities).
    if (cfg?.kind === "claude") {
      // As the adapter: a permissionMode that skips canUseTool runs Claude's own tools ungated.
      const ungated = claudeUngatedMode(cfg.permissionMode) !== undefined;
      out.set(name, { name, capabilities: { path: "sdk", toolCalling: true, mcp: true, imageInput: true, thinking: ["mode", "budgetTokens", "effort"], sandboxProfiles: true, nativeToolGating: false, ...(ungated ? { nativeTools: "always" as const } : {}) } });
    }
    if (cfg?.kind === "cursor") {
      out.set(name, { name, capabilities: { path: "sdk", toolCalling: true, mcp: true, imageInput: true, thinking: ["modelParams"], nativeToolGating: false, nativeTools: "always" } });
    }
    if (cfg?.kind === "cli") {
      out.set(name, { name, capabilities: cliProviderCapabilities(cfg.vendor as CliVendor, { strict: cfg.strict }) });
    }
    if (cfg?.kind !== "langchain") continue;
    out.set(name, {
      name,
      // The configured model is a default, not a list of known models (see factory.ts).
      capabilities: { path: "api", toolCalling: true, imageInput: true, sandboxProfiles: true },
      validate: langchainConfigDiagnostics,
    });
  }
  for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
    if (!node || typeof node !== "object") continue;
    const name = providerNameOf(spec, node);
    if (!name || out.has(name) || spec.providers?.[name]) continue;
    const registered = getProvider(name);
    if (registered) out.set(name, registered);
  }
  return [...out.values()];
}

/**
 * Compile- and validate-time checks for provider options the runtime would
 * otherwise ignore. Each adapter's `validate()` runs and known model ids are
 * checked. Compile passes the graph's adapters; offline validation passes
 * `offlineProviderValidations(spec)`. A node on the built-in `langchain`
 * provider with no adapter still gets the LangChain builtin-tool warnings.
 */
export function providerConfigDiagnostics(
  spec: GraphSpec,
  providers: readonly ProviderValidation[] = [],
  opts: {
    pluginRegistry?: ReadonlyMap<string, ProviderPlugin>;
    checkPluginOptions?: boolean;
    /** The host's default `with.permission` (compile's `runConfig.permission`). */
    permission?: "auto" | "ask" | "deny" | undefined;
    /** The host's approval policy (compile's `runConfig.approvals`). */
    approvals?: ApprovalPolicy | undefined;
    /** Hooks the host registers besides the graph's `runtime.hooks` (compile's `hooks`). */
    hooks?: ReadonlyArray<{ phase: HookPhase; where?: HookWhere | undefined }> | undefined;
  } = {},
): Diagnostic[] {
  const byName = new Map(providers.map((p) => [p.name, p]));
  const out: Diagnostic[] = [];

  if (opts.checkPluginOptions !== false) {
    for (const [name, cfg] of Object.entries(spec.providers ?? {})) {
      if (cfg?.kind !== "plugin") continue;
      const pluginName = cfg.plugin ?? name;
      const plugin = opts.pluginRegistry?.get(pluginName) ?? getProviderPlugin(pluginName);
      if (!plugin) continue;
      const checked = validatePluginProviderOptions(plugin, cfg.options, {
        name,
        ...(cfg.model !== undefined ? { model: cfg.model } : {}),
        ...(cfg.apiKeyEnv !== undefined ? { apiKeyEnv: cfg.apiKeyEnv } : {}),
      });
      for (const err of checked.errors) {
        out.push({
          severity: "error",
          code: "PROVIDER_OPTIONS_INVALID",
          message: `Provider "${name}" (plugin "${pluginName}"): ${err}`,
          path: `providers.${name}.options`,
        });
      }
      for (const warn of checked.warnings) {
        out.push({
          severity: "warning",
          code: "PROVIDER_CONFIG_UNSUPPORTED",
          message: `Provider "${name}" (plugin "${pluginName}"): ${warn}`,
          path: `providers.${name}.options`,
        });
      }
    }
  }

  for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
    if (!node || typeof node !== "object" || !isModelNode(node)) continue;
    const name = providerNameOf(spec, node);
    const adapter = name ? byName.get(name) : undefined;
    const declared = name ? spec.providers?.[name] : undefined;
    const langchain =
      declared?.kind === "langchain" ||
      adapter?.name === "langchain" ||
      name === "langchain";

    if (adapter?.validate) {
      const providerModel = declared && "model" in declared && typeof declared.model === "string" ? declared.model : undefined;
      const requested = effectiveModel(
        name && name === spec.config?.defaults?.provider
          ? { model: typeof node.model === "string" ? node.model : spec.config?.defaults?.model, modelSource: typeof node.model === "string" ? "node" : "default" }
          : { model: typeof node.model === "string" ? node.model : undefined, modelSource: "node" },
        providerModel,
      );
      const validateNode = {
        id: node.id,
        ...(typeof requested === "string" ? { model: requested } : {}),
        ...((node as { sandbox?: unknown }).sandbox !== undefined ? { sandbox: true } : {}),
      };
      for (const diag of adapter.validate(node.with ?? {}, validateNode)) {
        out.push({
          severity: diag.severity,
          code: diag.severity === "error" ? "PROVIDER_CONFIG_ERROR" : "PROVIDER_CONFIG_UNSUPPORTED",
          message: diag.message,
          path: `nodes.${node.id}.with`,
        });
      }
    } else if (langchain) {
      for (const diag of langchainConfigDiagnostics(node.with ?? {})) {
        out.push({
          severity: diag.severity,
          code: diag.severity === "error" ? "PROVIDER_CONFIG_ERROR" : "PROVIDER_CONFIG_UNSUPPORTED",
          message: diag.message,
          path: `nodes.${node.id}.with.tools`,
        });
      }
    }

    if (adapter) out.push(...capabilityDiagnostics(node, name ?? adapter.name, adapter));
    if (adapter) out.push(...approvalDiagnostics(spec, node, name ?? adapter.name, adapter, opts));

    const models = adapter?.capabilities?.models;
    const model = typeof node.model === "string" ? node.model : undefined;
    if (model && models && models.length > 0 && !models.includes(model)) {
      out.push({
        severity: "warning",
        code: "PROVIDER_MODEL_UNKNOWN",
        message: `Model "${model}" is not in the known models for provider "${name ?? "unknown"}" (${models.join(", ")}). The override is still forwarded; the provider may reject it.`,
        path: `nodes.${node.id}.model`,
      });
    }
  }
  out.push(...providerSecretDiagnostics(spec));
  return out;
}

/** How lint names the provider's path in a message. */
function providerLabel(name: string, adapter: ProviderValidation): string {
  return adapter.capabilities.path === "cli" ? `provider "${name}" (local CLI)` : `provider "${name}"`;
}

/**
 * Checks a node against what its provider declares it supports: sandbox,
 * `with.thinking`, images and tools. A best-effort provider (a local CLI not
 * set to strict) runs the node anyway, so what it ignores is a warning;
 * otherwise the node would be refused at run time, which is an error.
 */
function capabilityDiagnostics(node: NodeSpec, name: string, adapter: ProviderValidation): Diagnostic[] {
  const out: Diagnostic[] = [];
  const caps = adapter.capabilities;
  const label = providerLabel(name, adapter);
  const strictHint = caps.path === "cli" ? " Set strict: true on the provider (cliFallback.strict for a fallback) to refuse the node instead." : "";

  if ((node as { sandbox?: unknown }).sandbox !== undefined && !caps.sandboxProfiles) {
    out.push(
      caps.bestEffort
        ? {
            severity: "warning",
            code: "SANDBOX_NOT_ENFORCED",
            message: `Node "${node.id}" has a sandbox profile, but ${label} cannot enforce it: the node will run without the sandbox.${strictHint}`,
            path: `nodes.${node.id}.sandbox`,
          }
        : {
            severity: "error",
            code: "SANDBOX_UNSUPPORTED",
            message: `Node "${node.id}" has a sandbox profile, but ${label} runs tools of its own that the profile cannot check; the node would be refused at run time`,
            path: `nodes.${node.id}.sandbox`,
          },
    );
  }

  const thinking = (node.with as { thinking?: AgentThinking } | undefined)?.thinking;
  if (thinking) {
    for (const field of unsupportedThinking(thinking, { thinking: caps.thinking ?? [] })) {
      out.push(
        caps.bestEffort
          ? {
              severity: "warning",
              code: "PROVIDER_SETTING_IGNORED",
              message: `${capitalize(label)} does not support with.thinking.${field}; it will be ignored.${strictHint}`,
              path: `nodes.${node.id}.with.thinking.${field}`,
            }
          : {
              severity: "error",
              code: "PROVIDER_CONFIG_ERROR",
              message: `Provider "${name}" does not support with.thinking.${field}.`,
              path: `nodes.${node.id}.with.thinking.${field}`,
            },
      );
    }
  }

  const images = (node.with as { images?: unknown } | undefined)?.images;
  if (images !== undefined && !(Array.isArray(images) && images.length === 0) && caps.imageInput !== true) {
    out.push({
      severity: "error",
      code: "PROVIDER_IMAGE_INPUT_UNSUPPORTED",
      message: `Node "${node.id}" sends images, but ${label} does not support image input; the node would fail at run time. Use an image-capable provider (claude, cursor or langchain).`,
      path: `nodes.${node.id}.with.images`,
    });
  }

  const tools = (node.with as { tools?: unknown } | undefined)?.tools;
  if (Array.isArray(tools) && tools.length > 0) {
    const unavailable: string[] = [];
    for (const t of tools as Array<Record<string, unknown>>) {
      if (!t || typeof t !== "object") continue;
      if (typeof t["mcp"] === "string") {
        if (caps.mcp !== true) unavailable.push(`mcp:${t["mcp"]}`);
      } else if (Array.isArray(t["builtin"])) {
        // Adapters with their own loop check builtins in validate(); here only CLIs.
        if (caps.toolCalling !== false || adapter.validate) continue;
        for (const b of t["builtin"]) {
          if (typeof b !== "string") continue;
          if (!caps.builtinTools?.includes(b)) unavailable.push(b);
        }
      } else if (caps.toolCalling === false) {
        const ref = t["function"] ?? t["skill"] ?? t["node"];
        if (typeof ref === "string") unavailable.push(ref);
      }
    }
    if (unavailable.length > 0) {
      out.push({
        severity: "warning",
        code: "PROVIDER_TOOLS_UNSUPPORTED",
        message: `${capitalize(label)} cannot give node "${node.id}" these tools: ${unavailable.join(", ")}. The node runs without them.`,
        path: `nodes.${node.id}.with.tools`,
      });
    }
  }
  return out;
}

/**
 * A builtin that stays provider-native: it is not mapped onto a registered
 * flowgraph tool (see BUILTIN_TOOL_TARGETS). Lint cannot see what a host
 * registers later, so a builtin counts as mapped only when its target is
 * registered in this process or the graph's `localTools.fs` enables it (the
 * CLI registers those before a run); otherwise it is treated as native. The
 * agent node checks the resolved tools again at run time.
 */
function staysNative(spec: GraphSpec, builtin: string): boolean {
  const target = BUILTIN_TOOL_TARGETS[builtin];
  if (!target) return true;
  if (getTool(target)) return false;
  const fs = (spec as { localTools?: { fs?: { operations?: unknown } } }).localTools?.fs;
  if (!fs || typeof fs !== "object") return true;
  const operations = Array.isArray(fs.operations) ? fs.operations : ["read", "list"];
  return !operations.includes(target.replace(/^fs_/, ""));
}

/**
 * The names of a node's tools that go through `invokeTool`, as far as lint
 * knows them: function and node refs, skills by the last segment of their ref
 * (the usual tool name; a front-matter `name` is not read), builtins mapped
 * onto a flowgraph tool, and MCP tools (`server:tool`). An MCP ref without a
 * `tools` list is discovered at run time, so a hook's `where.tool` on that
 * server counts. The agent node checks the resolved tools again.
 */
function lintGatedToolNames(spec: GraphSpec, refs: readonly unknown[], scopes: ReadonlyArray<HookWhere | undefined>): string[] {
  const names: string[] = [];
  for (const ref of refs) {
    if (!ref || typeof ref !== "object") continue;
    const r = ref as { function?: unknown; node?: unknown; skill?: unknown; builtin?: unknown; mcp?: unknown; tools?: unknown };
    if (typeof r.function === "string") names.push(r.function);
    if (typeof r.node === "string") names.push(r.node);
    if (typeof r.skill === "string") {
      const seg = r.skill.split("/").filter(Boolean).pop() ?? r.skill;
      names.push(seg.replace(/[^a-zA-Z0-9_-]/g, "_"));
    }
    if (Array.isArray(r.builtin)) for (const b of r.builtin) if (typeof b === "string" && !staysNative(spec, b)) names.push(b);
    if (typeof r.mcp === "string") {
      const server = r.mcp;
      if (Array.isArray(r.tools)) {
        for (const t of r.tools) if (typeof t === "string") names.push(`${server}:${t}`);
      } else {
        for (const where of scopes) if (where?.tool?.startsWith(`${server}:`)) names.push(where.tool);
      }
    }
  }
  return names;
}

/**
 * APPROVAL_UNSUPPORTED: an agent node asks for per-call approval (an
 * approval policy that asks or refuses a category its provider's own tools
 * can exercise, including the legacy `with.permission: ask`, or an
 * `agent:beforeToolCall` hook that applies to it) while its provider runs
 * tools the gate never sees. Always an error, also on a best-effort
 * provider: an ignored approval is a false promise.
 */
function approvalDiagnostics(
  spec: GraphSpec,
  node: NodeSpec,
  name: string,
  adapter: ProviderValidation,
  opts: { permission?: "auto" | "ask" | "deny" | undefined; approvals?: ApprovalPolicy | undefined; hooks?: ReadonlyArray<{ phase: HookPhase; where?: HookWhere | undefined }> | undefined },
): Diagnostic[] {
  if (String(node.type) !== "agent") return [];
  const w = (node.with ?? {}) as { permission?: unknown; tools?: unknown };
  const refs: unknown[] = Array.isArray(w.tools) ? w.tools : [];
  const builtins: string[] = [];
  for (const t of refs) {
    const list = t && typeof t === "object" ? (t as { builtin?: unknown }).builtin : undefined;
    if (Array.isArray(list)) for (const b of list) if (typeof b === "string" && staysNative(spec, b)) builtins.push(b);
  }
  const tools = ungatedTools(adapter.capabilities, builtins);
  if (!hasUngated(tools)) return [];
  const permission = w.permission ?? opts.permission ?? "auto";
  const nodeApprovals = (node as { approvals?: ApprovalPolicy }).approvals;
  const graphApprovals = spec.config?.defaults?.approvals;
  let policy: ResolvedApprovals;
  try {
    policy = agentApprovals({ host: opts.approvals, graph: graphApprovals, node: nodeApprovals, permission: permission as "auto" | "ask" | "deny" });
  } catch {
    // An invalid policy is reported by the schema; the agent node refuses it at run time.
    return [];
  }
  const legacyAsk = permission === "ask";
  const blocked = permission === "deny" ? [] : approvalBlockedTools(adapter.capabilities, tools, policy);
  const ask = hasUngated(blocked);
  const scopes = [
    ...(spec.runtime?.hooks ?? []).filter((h) => h.on === "agent:beforeToolCall").map((h) => h.where as HookWhere | undefined),
    ...(opts.hooks ?? []).filter((h) => h.phase === "agent:beforeToolCall").map((h) => h.where),
  ];
  const gated = gatedToolNames(adapter.capabilities, lintGatedToolNames(spec, refs, scopes));
  const hook = permission !== "deny" && scopes.some((where) => hookReachesUngated(where, { nodeId: node.id, nodeType: String(node.type) }, tools, gated));
  if (!ask && !hook) return [];
  const cfg = spec.providers?.[name];
  const permissionMode = tools === "all" && cfg?.kind === "claude" ? claudeUngatedMode(cfg.permissionMode) : undefined;
  const restricts = (p: ApprovalPolicy | undefined) => {
    try {
      return p !== undefined && hasRestrictions(expandApprovalPolicy(p));
    } catch {
      return false;
    }
  };
  const path = !ask
    ? `nodes.${node.id}.with.tools`
    : legacyAsk
      ? `nodes.${node.id}.with.permission`
      : restricts(nodeApprovals)
        ? `nodes.${node.id}.approvals`
        : restricts(graphApprovals)
          ? "config.defaults.approvals"
          : `nodes.${node.id}`;
  return [{
    severity: "error",
    code: "APPROVAL_UNSUPPORTED",
    message: approvalUnsupportedMessage({
      nodeId: node.id,
      provider: name,
      cli: adapter.capabilities.path === "cli",
      ask,
      hook,
      tools: ask ? blocked : tools,
      permissionMode,
      ...(ask && !legacyAsk ? { approvals: describeApprovals(policy) } : {}),
    }),
    path,
  }];
}

/** A Claude provider's `permissionMode` when it lets Claude run its own tools without `canUseTool`. */
function claudeUngatedMode(mode: unknown): string | undefined {
  return typeof mode === "string" && CLAUDE_UNGATED_PERMISSION_MODES.includes(mode) ? mode : undefined;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
