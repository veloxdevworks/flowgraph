/**
 * Node Registry — maps type strings to NodeFactory implementations.
 * Each graph compilation forks from the base registry so imported plugins stay
 * scoped to that compile rather than leaking into process-wide state.
 */

import { z } from "zod";
import { isNamespacedPluginType, zodToConfigJsonSchema, type Diagnostic, type GraphSpec } from "@flowgraph/spec";
import type { ContextConfigInput } from "./context/types.js";
import type { NodeRunContext } from "./context.js";
import type { NodePolicy } from "./node-policy.js";

export interface NodeContract {
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
}

export type NodeCapabilities = {
  sideEffecting?: boolean;
  streaming?: boolean;
  interruptible?: boolean;
  routing?: boolean;
  /** Ends execution deliberately, without requiring an outgoing END edge. */
  terminal?: boolean;
  /**
   * The node stops its work when `ctx.signal` aborts for a node `timeout`, and undoes nothing a
   * retry needs. Without either timeout-signal capability, `ctx.signal` is the run's
   * own and aborting it means the run was cancelled, so a node may treat it as
   * permission to cancel paid work or kill what it started.
   */
  stopsOnTimeout?: boolean;
  /**
   * Receive an attempt's timeout signal without waiting for the entire invocation
   * to settle. The node must guard work that ignores cancellation before retrying.
   */
  receivesTimeoutSignal?: boolean;
  /**
   * Whether this node type can access host resources (processes, local files,
   * ports, binaries, etc.). Defaults to `true` for safety: untrusted upload
   * policies allow only node types explicitly marked `hostAccess: false`.
   *
   * Setting `hostAccess: false` means the node type is safe for untrusted
   * graphs only alongside the server's `blockHostExec`, `allowedFunctions`,
   * `allowedTools`, `blockInboundWebhooks`, and `blockSubgraphFiles` guards
   * (for example, `workshop` and `hitl` review-mode git diffs rely on
   * `blockHostExec`, `function` relies on `allowedFunctions`, `agent` relies
   * on `allowedTools`, `wait` relies on `blockInboundWebhooks`, and `subgraph`
   * relies on `blockSubgraphFiles`).
   */
  hostAccess?: boolean;
};

export type NodeResult =
  | { update: Record<string, unknown> }
  | { command: { goto?: string | string[]; update?: Record<string, unknown> } }
  | { interrupt: { reason: string; payload?: unknown } };

export interface CompiledNode {
  contract: NodeContract;
  capabilities: NodeCapabilities;
  run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult>;
}

export interface BuildContext {
  graphName: string;
  /** Per-compile node & reducer registry (defaults to the global base registry). */
  registry?: NodeRegistry;
  /**
   * Set when this node was placed on a remote worker (ADR-0020). Only `subgraph` reads it:
   * it replaces the in-process child run with a dispatch, keeping its state seeding and merge.
   */
  remote?: import("./placement/remote.js").RemoteNodeExecutor;
  /** `runtime.worktrees.root` (raw; resolved against the run workspace). */
  worktreeRoot?: string;
  resolveSkill?: (uses: string) => Promise<unknown>;
  resolveSubgraph?: (uses: string) => Promise<unknown>;
  /** `runtime.context`: graph-wide context budget defaults for agent nodes. */
  contextDefaults?: ContextConfigInput;
  /** History channels that more than one agent in this graph uses (with.context.history). */
  sharedHistoryChannels?: ReadonlySet<string>;
  /** Wiring for node-as-tool execution, populated by the compiler. */
  toolWiring?: {
    invokeNode?: (
      id: string,
      args: Record<string, unknown>,
      ctx: NodeRunContext,
      state?: Record<string, unknown>,
    ) => Promise<unknown>;
    /** Look up description/schema for a sibling node exposed as a tool. */
    resolveToolMeta?: (nodeId: string) => {
      description?: string;
      schema?: Record<string, unknown>;
    } | undefined;
  };
}

/**
 * Display metadata a node type carries so UIs can list it and render a form
 * without bespoke code (ADR-0017). All fields optional.
 */
export interface NodeUiMeta {
  label?: string;
  description?: string;
  /** Palette group, e.g. "media". */
  category?: string;
  /** Lucide icon name, e.g. "image", "box". */
  icon?: string;
  /** CSS color for the node accent. */
  color?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface NodeFactory<Config = any> {
  type: string;
  configSchema: z.ZodType<Config>;
  capabilities: NodeCapabilities;
  /** Display metadata for palettes and generic inspectors. */
  ui?: NodeUiMeta;
  build(ctx: BuildContext, nodeSpec: Record<string, unknown>, config: Config): CompiledNode;
}

export type ReducerFn = (current: unknown, incoming: unknown) => unknown;

export interface RegisterNodeOptions {
  /** When true, require a namespaced plugin type (e.g. `acme:greet` or `@acme/pkg:greet`). */
  plugin?: boolean;
  /** Optional import specifier or origin describing where this node type was registered from. */
  source?: string;
}

export interface RegisterReducerOptions {
  /** Optional import specifier or origin describing where this reducer was registered from. */
  source?: string;
}

function registryError(code: string, message: string): Error & { code: string; retryable: false } {
  return Object.assign(new Error(message), { code, retryable: false as const });
}

export interface RunEndHookContext {
  spec: GraphSpec;
  threadId: string;
  state?: Record<string, unknown> | undefined;
  policy?: NodePolicy | undefined;
}

export interface SubgraphEndHookContext {
  /** The child graph, with `runtime.worktrees.cleanupOnEnd` resolved to the policy in effect for this invocation. */
  spec: GraphSpec;
  threadId: string;
  /** Only what the child created itself (its own `__worktrees`); never anything inherited from a parent. */
  state: Record<string, unknown>;
  /** "completed", or "error" for a failure, cancel or abort. Not called when the child pauses for a human. */
  outcome: "completed" | "error";
  policy?: NodePolicy | undefined;
}

export interface HydrateHookContext {
  spec: GraphSpec;
  threadId: string;
  snapshotValues?: Record<string, unknown> | undefined;
  nodePolicy?: NodePolicy | undefined;
}

export interface CompileContextHookInput {
  spec: GraphSpec;
  opts: Record<string, unknown>;
  contextBag: Record<symbol, unknown>;
}

export interface RunLifecycleHooks {
  onRunEnd?: (ctx: RunEndHookContext) => Promise<void>;
  /** An embedded subgraph invocation finished (not paused). Release what the child itself created. */
  onSubgraphEnd?: (ctx: SubgraphEndHookContext) => Promise<void>;
  onHydrate?: (ctx: HydrateHookContext) => Promise<void>;
}

export type GraphValidatorFn = (spec: GraphSpec) => Diagnostic[];
export type ToolInvokeCheckFn = (nodeSpec: Record<string, unknown>) => string | undefined;
export type CompileContextHookFn = (input: CompileContextHookInput) => void;
export type ProviderSecretResolverFn = (cfg: Record<string, unknown>) => string | undefined;
export type PreflightNodeCheckFn = (node: { id?: string; type?: string; with?: unknown }, path: string, cwd: string) => Promise<Diagnostic[]>;

export class NodeRegistry {
  private readonly parent?: NodeRegistry | undefined;
  private factories = new Map<string, NodeFactory>();
  private factorySources = new Map<string, string>();
  private reducers = new Map<string, ReducerFn>();
  private reducerSources = new Map<string, string>();
  private validators = new Map<string, { fn: GraphValidatorFn; compile: boolean }>();
  private toolInvokeChecks = new Map<string, ToolInvokeCheckFn>();
  private runLifecycles = new Map<string, RunLifecycleHooks>();
  private compileContexts = new Map<string, CompileContextHookFn>();
  private subgraphSymbols = new Set<symbol>();
  private providerSecretResolvers = new Map<string, ProviderSecretResolverFn>();
  private preflightChecks = new Map<string, PreflightNodeCheckFn>();

  constructor(parent?: NodeRegistry) {
    this.parent = parent;
  }

  /** Create an isolated child registry that reads from this registry without mutating it. */
  fork(): NodeRegistry {
    return new NodeRegistry(this);
  }

  private getFactorySource(type: string): string | undefined {
    return this.factorySources.get(type) ?? this.parent?.getFactorySource(type);
  }

  register(factory: NodeFactory, opts: RegisterNodeOptions = {}): void {
    const existing = this.get(factory.type);
    if (existing !== undefined) {
      if (existing === factory) return;
      const existingSource = this.getFactorySource(factory.type);
      const target = existingSource
        ? `node type imported from "${existingSource}"`
        : this.parent?.has(factory.type)
          ? "built-in or host node type"
          : "node type";
      throw registryError(
        "PLUGIN_TYPE_COLLISION",
        `Node type "${factory.type}" collides with an already-registered ${target}.`,
      );
    }
    if (opts.plugin && !isNamespacedPluginType(factory.type)) {
      throw registryError(
        "PLUGIN_TYPE_INVALID",
        `Plugin node type "${factory.type}" must be namespaced (for example "acme:my-node" or "@acme/pkg:my-node").`,
      );
    }
    this.factories.set(factory.type, factory);
    if (opts.source) this.factorySources.set(factory.type, opts.source);
  }

  get(type: string): NodeFactory | undefined {
    return this.factories.get(type) ?? this.parent?.get(type);
  }

  has(type: string): boolean {
    return this.factories.has(type) || (this.parent?.has(type) ?? false);
  }

  /**
   * True only when `type` is registered AND explicitly marked `hostAccess: false`.
   * Any unregistered type or plugin/package type without `hostAccess: false`
   * defaults to unsafe for untrusted uploads.
   */
  isUntrustedSafe(type: string): boolean {
    return this.get(type)?.capabilities?.hostAccess === false;
  }

  types(): string[] {
    if (!this.parent) return [...this.factories.keys()];
    return [...new Set([...this.parent.types(), ...this.factories.keys()])];
  }

  private getReducerSource(name: string): string | undefined {
    return this.reducerSources.get(name) ?? this.parent?.getReducerSource(name);
  }

  registerReducer(name: string, fn: ReducerFn, opts: RegisterReducerOptions = {}): void {
    const existing = this.getReducer(name);
    if (existing !== undefined) {
      if (existing === fn) return;
      const existingSource = this.getReducerSource(name);
      const target = existingSource
        ? `reducer imported from "${existingSource}"`
        : "built-in or host reducer";
      throw registryError(
        "PLUGIN_REDUCER_COLLISION",
        `Reducer "${name}" collides with an already-registered ${target}.`,
      );
    }
    this.reducers.set(name, fn);
    if (opts.source) this.reducerSources.set(name, opts.source);
  }

  getReducer(name: string): ReducerFn | undefined {
    return this.reducers.get(name) ?? this.parent?.getReducer(name);
  }

  hasReducer(name: string): boolean {
    return this.reducers.has(name) || (this.parent?.hasReducer(name) ?? false);
  }

  private collectValidators(): Map<string, { fn: GraphValidatorFn; compile: boolean }> {
    const merged = this.parent ? this.parent.collectValidators() : new Map<string, { fn: GraphValidatorFn; compile: boolean }>();
    for (const [id, entry] of this.validators) merged.set(id, entry);
    return merged;
  }

  registerValidator(id: string, fn: GraphValidatorFn, opts: { compile?: boolean } = {}): void {
    this.validators.set(id, { fn, compile: opts.compile ?? false });
  }

  runValidators(spec: GraphSpec): Diagnostic[] {
    const out: Diagnostic[] = [];
    for (const { fn } of this.collectValidators().values()) out.push(...fn(spec));
    return out;
  }

  runCompileValidators(spec: GraphSpec): Diagnostic[] {
    const out: Diagnostic[] = [];
    for (const { fn, compile } of this.collectValidators().values()) {
      if (compile) out.push(...fn(spec));
    }
    return out;
  }

  private collectToolInvokeChecks(): Map<string, ToolInvokeCheckFn> {
    const merged = this.parent ? this.parent.collectToolInvokeChecks() : new Map<string, ToolInvokeCheckFn>();
    for (const [id, fn] of this.toolInvokeChecks) merged.set(id, fn);
    return merged;
  }

  registerToolInvokeCheck(id: string, fn: ToolInvokeCheckFn): void {
    this.toolInvokeChecks.set(id, fn);
  }

  checkToolInvoke(nodeSpec: Record<string, unknown> | undefined): string | undefined {
    if (!nodeSpec) return undefined;
    for (const fn of this.collectToolInvokeChecks().values()) {
      const msg = fn(nodeSpec);
      if (msg) return msg;
    }
    return undefined;
  }

  private collectRunLifecycles(): Map<string, RunLifecycleHooks> {
    const merged = this.parent ? this.parent.collectRunLifecycles() : new Map<string, RunLifecycleHooks>();
    for (const [id, hooks] of this.runLifecycles) merged.set(id, hooks);
    return merged;
  }

  registerRunLifecycle(id: string, hooks: RunLifecycleHooks): void {
    this.runLifecycles.set(id, hooks);
  }

  async runEndHooks(ctx: RunEndHookContext): Promise<void> {
    for (const { onRunEnd } of this.collectRunLifecycles().values()) {
      if (onRunEnd) await onRunEnd(ctx);
    }
  }

  async subgraphEndHooks(ctx: SubgraphEndHookContext): Promise<void> {
    for (const { onSubgraphEnd } of this.collectRunLifecycles().values()) {
      if (onSubgraphEnd) await onSubgraphEnd(ctx);
    }
  }

  async runHydrateHooks(ctx: HydrateHookContext): Promise<void> {
    for (const { onHydrate } of this.collectRunLifecycles().values()) {
      if (onHydrate) await onHydrate(ctx);
    }
  }

  private collectCompileContexts(): Map<string, CompileContextHookFn> {
    const merged = this.parent ? this.parent.collectCompileContexts() : new Map<string, CompileContextHookFn>();
    for (const [id, fn] of this.compileContexts) merged.set(id, fn);
    return merged;
  }

  registerCompileContext(id: string, fn: CompileContextHookFn): void {
    this.compileContexts.set(id, fn);
  }

  applyCompileContexts(input: CompileContextHookInput): void {
    for (const fn of this.collectCompileContexts().values()) fn(input);
  }

  registerSubgraphContextSymbol(sym: symbol): void {
    this.subgraphSymbols.add(sym);
  }

  subgraphContextSymbols(): symbol[] {
    if (!this.parent) return [...this.subgraphSymbols];
    return [...new Set([...this.parent.subgraphContextSymbols(), ...this.subgraphSymbols])];
  }

  registerProviderSecretResolver(kind: string, fn: ProviderSecretResolverFn): void {
    this.providerSecretResolvers.set(kind, fn);
  }

  resolveProviderDefaultSecret(cfg: Record<string, unknown>): string | undefined {
    const kind = typeof cfg.kind === "string" ? cfg.kind : undefined;
    if (!kind) return undefined;
    const fn = this.providerSecretResolvers.get(kind);
    if (fn) return fn(cfg);
    return this.parent?.resolveProviderDefaultSecret(cfg);
  }

  registerPreflightCheck(nodeType: string, fn: PreflightNodeCheckFn): void {
    this.preflightChecks.set(nodeType, fn);
  }

  async runPreflightChecks(
    node: { id?: string; type?: string; with?: unknown },
    path: string,
    cwd: string,
  ): Promise<Diagnostic[]> {
    const fn = typeof node.type === "string" ? this.preflightChecks.get(node.type) : undefined;
    if (fn) return fn(node, path, cwd);
    return this.parent ? this.parent.runPreflightChecks(node, path, cwd) : [];
  }
}

export const registry = new NodeRegistry();

/** Helper for defining a node factory with proper typing */
export function defineNode<Config>(factory: NodeFactory<Config>): NodeFactory<Config> {
  return factory;
}

/** What a UI needs to list a node type and render an inspector for it. */
export interface NodeTypeDescriptor {
  type: string;
  label: string;
  description?: string;
  category: string;
  icon?: string;
  color?: string;
  capabilities: NodeCapabilities;
  /** JSON Schema of the node's `with` block. */
  configSchema?: Record<string, unknown>;
}

/** Every registered node type (built-in and plugin) as UI descriptors. */
export function describeNodeTypes(reg: NodeRegistry = registry): NodeTypeDescriptor[] {
  return reg.types().map((type) => {
    const f = reg.get(type)!;
    let configSchema: Record<string, unknown> | undefined;
    try {
      configSchema = zodToConfigJsonSchema(f.configSchema);
    } catch {
      configSchema = undefined; // a schema that cannot be described still lists
    }
    return {
      type,
      label: f.ui?.label ?? type,
      ...(f.ui?.description ? { description: f.ui.description } : {}),
      category: f.ui?.category ?? "custom",
      ...(f.ui?.icon ? { icon: f.ui.icon } : {}),
      ...(f.ui?.color ? { color: f.ui.color } : {}),
      capabilities: f.capabilities,
      ...(configSchema ? { configSchema } : {}),
    };
  });
}
