// Core public API

import "./preflight-env.js";

export {
  loadGraph,
  validateSpec,
  envExpansionCollisionDiagnostics,
  NODE_BODY_ENV_EXPANSION,
} from "./loader.js";
export type { ValidateSpecOptions } from "./loader.js";
export { hostSupportDiagnostics, type HostSupportOptions } from "./runtime/host-support.js";
export {
  mcpHostDiagnostics,
  resolveMcpConnectors,
  unresolvedMcpConnectors,
  type McpConnectorDefs,
  type McpHostOptions,
} from "./runtime/mcp-host.js";
export { loadGraphImports, readGraphImportAliases, withUnresolvedImports } from "./runtime/load-imports.js";
export type { LoadGraphImportsOptions, LoadGraphImportsResult, GraphImportAliases } from "./runtime/load-imports.js";
export {
  collectNodeWriteChannels,
  ensureDeclaredOutputChannels,
  undeclaredOutputChannelDiagnostics,
  unconditionalFanOutDiagnostics,
  hitlRouteDiagnostics,
  gateDeadlineDiagnostics,
  hitlSelectDiagnostics,
  hitlRouterMergeDiagnostics,
  graphEdges,
} from "./runtime/validate-graph.js";
export {
  hitlOutcomes,
  hitlOutcomeKey,
  hitlRouteTargets,
  hitlRoutesOnAnswer,
  normalizeHitlRoutes,
  resolveHitlRoute,
  HITL_DEFAULT_ROUTE,
} from "./nodes/hitl-routes.js";
export type { HitlRoute, HitlOutcomes } from "./nodes/hitl-routes.js";
export { applyOutput, isOutputNone, keepsRawOutput, OUTPUTS_CHANNEL } from "./runtime/apply-output.js";
export {
  decodeCliInput,
  resolveAndValidateInput,
  resolveGraphInput,
  isInputValidationError,
  InputValidationError,
} from "./inputs.js";
export { compileGraph, resolveGraphWorkspace, ResumeAttemptsExhaustedError, assertResumeValue } from "./compiler.js";
export { readThreadWorkspace } from "./runtime/thread-workspace.js";
export {
  NODE_SANDBOX,
  SANDBOX_ENFORCING_TYPES,
  SandboxDeniedError,
  assertSandboxArgv,
  assertSandboxHost,
  assertSandboxMcp,
  assertSandboxPath,
  assertSandboxShellLine,
  assertSandboxToolCall,
  assertSandboxUrl,
  commandMatches,
  mcpGrantMatches,
  resolveSandboxProfile,
  sandboxAllowsAnyHost,
  sandboxAllowsMcp,
  sandboxesOf,
  type ResolvedSandbox,
  type SandboxAccess,
  type SandboxToolCheck,
} from "./sandbox/profile.js";
export { parseShellLine, ShellLineRefused, type SimpleCommand } from "./sandbox/shell-words.js";
export {
  NODE_POLICY,
  NodePolicyError,
  assertNodeTypeAllowed,
  assertSubgraphFileAllowed,
  assertSecretAllowed,
  assertToolAllowed,
  assertFunctionAllowed,
  assertHostExecAllowed,
  assertNodeSpecAllowed,
  assertGraphRuntimeAllowed,
  assertNoReservedChannels,
  assertNoReservedInput,
  withoutReservedKeys,
  assertAgentRefAllowed,
  assertScriptFileAllowed,
  assertImportsAllowed,
  assertInboundWebhookAllowed,
  isReservedChannel,
  reservedStateMapRefs,
  reservedInputRefs,
  reservedTemplateRefs,
  templateRefs,
  RESERVED_CHANNEL_PREFIX,
  hostExecAllowed,
  registeredToolNamesOf,
  BUILTIN_TOOL_TARGETS,
  nodePolicyOf,
  type NodePolicy,
  type NodePolicyErrorCode,
  type TemplateRefs,
} from "./node-policy.js";
export {
  classifyAddress,
  DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES,
  DEFAULT_OUTBOUND_TIMEOUT_MS,
  guardedFetch,
  hostIsAllowListed,
  type AddressVerdict,
  type GuardedFetchInit,
  type OutboundHttpPolicy,
  type OutboundResolver,
} from "./outbound-http.js";
export type { MemoryHostOptions } from "./compiler.js";
export { FlowgraphMemorySaver, type FlowgraphMemorySaverOptions } from "./checkpoint/memory-saver.js";
export {
  CHECKPOINT_INLINE_MAX_BYTES,
  CHECKPOINT_PIN_CHANNELS,
  CHECKPOINT_PRUNED,
  THREAD_MOVED_ON,
  THREAD_WAIT_NOT_RECORDED,
  type ThreadWaitErrorCode,
  DEFAULT_ACTIVE_TTL_MS,
  DEFAULT_CHECKPOINT_RETENTION,
  ThreadRunGuard,
  abandonedActivePolicy,
  abandonedFallbackCutoff,
  checkpointPrunedError,
  isRetentionSaver,
  resolveCheckpointRetention,
  retentionDurationMs,
  retentionStatusForRun,
  selectRetainedCheckpointIds,
  threadDeletionRequested,
  failedDeletionRequested,
  finishedTtlRequested,
} from "./checkpoint/retention.js";
export type {
  ActiveRowPolicy,
  ActiveThreadMark,
  CheckpointRetentionInput,
  CheckpointRetentionSaver,
  CheckpointThreadStatus,
  SavedThreadStatus,
  CheckpointVacuum,
  ResolvedCheckpointRetention,
} from "./checkpoint/retention.js";
export * from "./memory/index.js";
export { memoryNode } from "./nodes/memory.js";
export {
  DEFAULT_MAX_RESUME_ATTEMPTS,
  interruptUntilValid,
  resumeValidationInfo,
} from "./runtime/resume-validation.js";
export type { ResumeValidationInfo } from "./runtime/resume-validation.js";
export type { GraphSpec, NodeSpec, EdgeSpec, InputField, InputFieldType } from "@flowgraph/spec";
export type {
  CompileOptions,
  RunOptions,
  ResumeOptions,
  GraphChangedNotice,
  ContinueOptions,
  RunResult,
  CompiledGraph,
  PrepareInvocationOptions,
  PreparedInvocation,
  InterruptInfo,
  InterruptPolicy,
  StateSnapshot,
  SweepGatesOptions,
  GateSweep,
  GateNotice,
} from "./compiler.js";

export {
  ONCE_CHANNEL,
  REPLAY_CHANNEL,
  MAP_COLLECT_CHANNEL,
  MAP_TASK_CHANNEL,
  SERVICES_CHANNEL,
  WORKTREES_CHANNEL,
  INHERITED_WORKTREES_CHANNEL,
  ownWorktreePaths,
  inheritedWorktreePaths,
  usableWorktreePaths,
  ISSUES_CHANNEL,
  GATE_HISTORY_CHANNEL,
  ChannelWriteError,
  RESERVED_STATE_CHANNELS,
} from "./runtime/state-annotation.js";
export { ReplayMismatchError, ReplayStore, replayNodeKey, runScopeOf, runSignalOf, isGraphInterrupt, type RunScope } from "./providers/replay-cache.js";
export { inspectThreadLastRun, type ThreadLastRun } from "./runtime/thread-outcome.js";
export { inspectGateHistory, gateHistoryEntry, type GateDecision } from "./runtime/gate-history.js";
export { parseDuration, sleep } from "./runtime/duration.js";
export {
  GATE_TIMEOUT_ROUTE,
  gateDeadlineData,
  isGateTimeout,
  timeoutOnlyRouteTarget,
} from "./runtime/gate-deadline.js";
export type { GateDeadlineData } from "./runtime/gate-deadline.js";
export { runWithPolicy, isTimeoutError } from "./runtime/retry.js";
export type { RetryConfig } from "./runtime/retry.js";
export {
  ensureWebhookServer,
  closeWebhookServers,
  closeWebhookServer,
  waitForWebhookResume,
  buildWebhookUrl,
  getWebhookRoute,
  DEFAULT_WEBHOOK_HOST,
  DEFAULT_WEBHOOK_PORT,
} from "./runtime/webhook-server.js";
export type {
  WebhookServerConfig,
  WebhookServerInfo,
  WebhookRoute,
  WebhookResumeFn,
} from "./runtime/webhook-server.js";

export { registry, NodeRegistry, defineNode, describeNodeTypes } from "./registry.js";
export type {
  NodeFactory,
  RegisterNodeOptions,
  RegisterReducerOptions,
  CompiledNode,
  BuildContext,
  NodeResult,
  NodeContract,
  NodeCapabilities,
  ReducerFn,
  NodeUiMeta,
  NodeTypeDescriptor,
  RunEndHookContext,
  SubgraphEndHookContext,
  HydrateHookContext,
  CompileContextHookInput,
  RunLifecycleHooks,
} from "./registry.js";
export { registerFunction } from "./nodes/function.js";
export { registerFunction as registerFn } from "./nodes/function.js";
export { runScriptSandboxed } from "./nodes/script.js";
export { FlowFailureError } from "./runtime/failure.js";
export { failNode } from "./nodes/fail.js";
export type {
  RunScriptSandboxedOptions,
  RunScriptSandboxedResult,
  ScriptPermissions,
} from "./nodes/script.js";

export { createEventBus, consoleSink, jsonlSink, sizeLimitedSink, limitEventSize, limitFieldSize, DEFAULT_EVENT_MAX_FIELD_BYTES } from "./events.js";
export type { TruncatedField, FlowgraphEvent, EventType, EventBus, EventSink, EventScope } from "./events.js";

export {
  createEnvSecretProvider,
  createDotenvSecretProvider,
  createRedactor,
  createSecretSetup,
  redactingSink,
  DEFAULT_REDACT_PATTERNS,
} from "./secrets.js";
export type { SecretProvider, Redactor } from "./secrets.js";
export {
  DECLARED_SECRETS,
  UndeclaredSecretError,
  assertSecretDeclared,
  declaredSecretsOf,
  isSecretLikeEnvName,
  secretScope,
  undeclaredSecretMessage,
  undeclaredEnvNameMessage,
  undeclaredBaseUrlKeyMessage,
} from "./runtime/secret-scope.js";
export {
  providerSecretDiagnostics,
  secretNamesIn,
  secretReferenceDiagnostics,
} from "./runtime/secret-declarations.js";
export { expandGraphEnv, MIN_REDACTED_CONFIG_VALUE, recordGraphEnvExpansion, type GraphEnvExpansion } from "./runtime/config-env.js";

export {
  createLogger,
} from "./context.js";
export type { RunContext, NodeRunContext, RunConfig, Logger, InterruptKind, ResumeProvenance } from "./context.js";

export type { McpHub, McpToolInfo, McpToolAnnotations, McpServerLaunch, McpServerDefsForLaunch } from "./mcp/types.js";
export { launchConfigFromDef, withLaunchConfigs } from "./mcp/types.js";
export { acquireThreadRun, inspectThreadRun, releaseThreadRun, defaultThreadRunOwner, type ThreadRunClaim, type ThreadRunCoordinator, type ThreadRunOwner, type ThreadRunInfo } from "./checkpoint/execution-claim.js";
export { expandMcpTools, requireMcpHub, mcpToolName, parseMcpToolName, isMcpToolRef } from "./mcp/expand.js";
export { dryRunMcpHub, mcpToolNamesInSpec } from "./mcp/dry-run-hub.js";
export type { McpToolRef } from "./mcp/expand.js";
export { resolveSkillPath } from "./skill-resolver.js";
export type { SkillAliasMap, SkillResolverOptions } from "./skill-resolver.js";
export { discoverSkillUses, discoverSubgraphFileUses, walkNodes } from "./discover-skills.js";
export { resolveAgentPath } from "./agent-resolver.js";
export type { AgentAliasMap, AgentResolverOptions } from "./agent-resolver.js";
export { discoverAgentUses } from "./discover-agents.js";
export { loadAgentDef } from "./agents/loader.js";
export type { AgentDef, AgentFrontMatter } from "./agents/schema.js";
export { AgentFrontMatterSchema } from "./agents/schema.js";
export { preflightGraphSkills, preflightGraphAgents, preflightGraphRequires, graphWithAgentDefaults, mcpHostView, applyAgentDefaults } from "./preflight-graph.js";
export type { PreflightGraphOptions, PreflightGraphResult } from "./preflight-graph.js";
export { bundleGraphForRemote } from "./runtime/bundle-graph.js";
export type { BundleResult, BundleGraphOptions } from "./runtime/bundle-graph.js";
export {
  canonicalJson,
  hashGraphSpec,
  fingerprintGraphSource,
  graphSourceRecordPath,
  writeGraphSourceRecord,
  readGraphSourceRecord,
  GRAPH_SOURCE_SEGMENT_CAP,
} from "./runtime/graph-source.js";
export type { GraphSourceFingerprint, GraphSourceRecord, GraphSourceSegment } from "./runtime/graph-source.js";

// Versioned flows — flow.yaml, drafts and frozen versions
export * from "./flows/index.js";

// Hooks — lifecycle interception (mutate/veto/route/retry/interrupt)
export { createHookBus } from "./hooks/bus.js";
export type { HookBus, HookRunResult } from "./hooks/bus.js";
export { hooksFromSpec, defaultGuardrailHooks } from "./hooks/builtin.js";
export type {
  Hook,
  HookPhase,
  HookContext,
  HookResult,
  HookDirective,
  HookPayload,
  HookWhere,
} from "./hooks/types.js";

// Provider abstraction for agent nodes
export {
  defineProvider,
  defineProviderPlugin,
  isProviderPlugin,
  registerProvider,
  getProvider,
  hasProvider,
  listProviders,
  registerProviderPlugin,
  unregisterProviderPlugin,
  getProviderPlugin,
  listProviderPlugins,
  validatePluginProviderOptions,
  createPluginProvider,
  providerFor,
  providerNamesFor,
  graphProviderList,
  GRAPH_PROVIDERS,
  registerTool,
  getTool,
  mockProvider,
  createScriptedProvider,
  stubFromSchema,
  DryRun,
  DryRunFixtureError,
  dryRunFrom,
  loadDryRunFixture,
  parseDryRunFixture,
  createCliProvider,
  detectLocalCli,
  detectLocalCliSync,
  defaultBinaryFor,
  cliVendorForProviderKind,
  apiKeyEnvForProviderKind,
  hasApiKey,
  cliProviderCapabilities,
  cliFallbackOptions,
  CLAUDE_CLI_BUILTIN_TOOLS,
  normalizeTools,
  expandSkillTools,
  skillToolSpec,
  skillInputsSchema,
  mergeTools,
  checkToolCall,
  checkSandboxToolCall,
  reportToolResult,
  requireToolApproval,
} from "./providers/index.js";
export { PROVIDER_WRAPS, markProviderWrapper, unwrapProvider, isSameProvider } from "./providers/identity.js";
export { effectiveModel, modelRequest } from "./providers/model-choice.js";
export type { ModelSource } from "./providers/model-choice.js";
export { agentOutputProblem, validateAgentOutput } from "./runtime/agent-output.js";
export { loadImageAttachments, type LoadedImage } from "./providers/images.js";
export { DEFAULT_IMAGE_TOKENS, unsupportedThinking, type AgentThinking } from "./providers/types.js";
export { providerConfigDiagnostics, offlineProviderValidations, type ProviderValidation } from "./providers/diagnostics.js";
export type {
  ProviderAdapter,
  ProviderPlugin,
  ProviderPluginContext,
  PluginOptionsValidationResult,
  ProviderValidateNode,
  ProviderCapabilities,
  ProviderRunContext,
  AgentRequest,
  AgentResult,
  AgentEvent,
  AgentStep,
  ToolSpec,
  ToolKind,
  Message,
  ImageAttachment,
  TokenUsage,
  ToolFunctionDef,
  GraphProviders,
  SkillToolRef,
  ToolRef,
  ToolWiring,
  ToolExecutor,
  NormalizedTools,
  GovernanceCtx,
  CliVendor,
  CliProviderOptions,
  CliFallbackSettings,
  SchemaStubOptions,
  DryRunFixture,
  DryRunGateFixture,
  DryRunNodeFixture,
  DryRunOptions,
} from "./providers/index.js";
export type { BudgetState } from "./context.js";

// Built-in LangChain provider (agent nodes)
export {
  createLangChainProvider,
  createLangChainProviderFromConfig,
  createLangChainChatModelFromConfig,
  isKnownLangChainVendor,
  LANGCHAIN_VENDORS,
} from "./providers/langchain/index.js";
export type {
  ChatModelLike,
  LangChainModelOverrides,
  LangChainProviderOptions,
  LangChainProviderConfigInput,
  LangChainProviderFromConfigOptions,
} from "./providers/langchain/index.js";

// Built-in node exports
export {
  routerNode,
  httpNode,
  functionNode,
  codeNode,
  shellNode,
  scriptNode,
  waitNode,
  skillNode,
  agentNode,
  intelligentNode,
  subgraphNode,
  spawnNode,
  awaitNode,
  mapNode,
  mcpNode,
  hitlNode,
} from "./nodes/index.js";

// Background child runs (spawn / await)
export { spawnAwaitDiagnostics, type SpawnHandle, type SpawnRecord } from "./nodes/spawn.js";
export { backgroundRun, cancelBackgroundRun, type BackgroundRun } from "./runtime/background-runs.js";

// Shared node & runtime helpers for node packages
export {
  performHttpRequest,
  redactHeaders,
  redactUrlSecrets,
  redactSensitiveFields,
  maskResponseForEvent,
  type PerformHttpRequestOptions,
  type PerformHttpRequestResult,
} from "./nodes/http-request.js";
export {
  resolveGateArtifacts,
  captureFailuresNotice,
  resolveSelection,
  normalizeArtifactPath,
  type GateArtifacts,
  type GateCaptureFailure,
  type HitlSelect,
  type SelectionOpts,
} from "./nodes/hitl-artifacts.js";
export { collectGitDiff } from "./runtime/git-diff.js";
export { assertContractSchema } from "./runtime/json-schema.js";
export { enforceBudget } from "./nodes/agent.js";
export { CLI_NETWORK_ENV, CLI_PROFILE_ENV, CLI_VENDOR_ENV_PREFIXES, CLI_VENDOR_KEY_ENVS, DEFAULT_INHERITED_ENV, cliProviderEnv, pickHostEnv } from "./runtime/child-env.js";
export type { CliProviderEnvOptions } from "./runtime/child-env.js";
export { normalizeShellText } from "./nodes/shell.js";
export { runScopedKey, sanitizeRunKey } from "./runtime/run-key.js";
export {
  createOutputWriter,
  describeArtifactFile,
  artifactDir,
  extensionForMime,
  mimeForExtension,
  roleForMime,
  probeImageSize,
  toPosix,
  safeSegment,
  redactUrl,
  artifactsExist,
  readArtifactBytes,
  MAX_ARTIFACT_BYTES,
  type ArtifactOutputInput,
  type OutputWriterOptions,
} from "./runtime/artifacts.js";

export type { RunIssue, RunIssueSeverity, IssueInput } from "./runtime/run-issues.js";
export {
  appendRunIssue,
  readRunIssues,
  runIssuesPath,
  runIssuesKey,
  ISSUE_CODE,
  ISSUES_CHANNEL_CAP,
} from "./runtime/run-issues.js";
export { checkBinOnPath, isMissingBinaryError, toolNotFoundMessage } from "./runtime/which.js";

// Context budgets for agent nodes (with.context / runtime.context)
export {
  registerTokenEstimator,
  getTokenEstimator,
  hasTokenEstimator,
  bytesEstimator,
  messageTokens,
  ContextWindow,
  ContextOverflowError,
  resolveContextPolicy,
  extractiveSummarizer,
  capToolResult,
  toUnits,
  fromStoredMessage,
  toLangChainMessage,
  summaryMessageId,
  CONTEXT_DEFAULT_MAX_TOKENS,
} from "./context/index.js";
export type {
  TokenEstimator,
  ContextPolicy,
  ContextConfigInput,
  ContextStats,
  ContextStrategy,
  ContextMessage,
  FittedContext,
  ProviderContextManager,
  Summarizer,
  SummarizeRequest,
} from "./context/index.js";
export { isNonRetryable } from "./runtime/retry.js";

// Node placement (ADR-0020)
export * from "./placement/index.js";
export { CORE_VERSION } from "./version.js";
export { CORE_BUILTIN_NODE_TYPES } from "./nodes/index.js";

export { UsageLedger, usageLedgerOf, withUsageLedger, inspectThreadUsage, resolveThreadUsage, type RunUsage, type UsageRecord, type UsageReceipt, type UnresolvedUsageReceipt, type UsageCheckpointStore, type MeteredCallOptions } from "./usage/ledger.js";

export {inspectThreadReplay,resolveThreadReplay} from "./providers/replay-persistence.js";
export type {ReplayCheckpointStore} from "./providers/replay-persistence.js";

export { currentEnvironment, withEnvironment } from "./environment.js";
export {
  SECRET_SCOPE_ORDER,
  SecretsUnresolvedError,
  OrgSecretsConfigError,
  resolveSecretLayers,
  checkSecretLayers,
  secretsUnresolvedMessage,
  staticSecretLayer,
  environmentSecretLayer,
  collectSecretDeclarations,
  parseOrgSecretsConfig,
  loadOrgSecretsConfig,
  defaultOrgSecretsConfigPaths,
  orgSecretLayer,
  describeOrgSecretRef,
  defaultOrgSecretBackends,
  envOrgSecretBackend,
  onePasswordOrgSecretBackend,
  hashicorpVaultOrgSecretBackend,
} from "./secret-layers.js";
export type {
  SecretScope,
  SecretLookup,
  SecretLayer,
  SecretStatus,
  SecretCheck,
  SecretResolution,
  SecretDeclaration,
  OrgSecretEntry,
  OrgSecretsConfig,
  OrgSecretBackend,
  ExecFileLike,
} from "./secret-layers.js";

export { recordOwnWorktree, OWN_WORKTREE_SINK_KEY, type OwnWorktreeEntry } from "./runtime/own-worktree-sink.js";
