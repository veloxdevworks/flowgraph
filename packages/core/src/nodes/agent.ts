/**
 * Built-in node type: `agent`
 *
 * An LLM-driven agent (hub) that exposes skills/nodes/functions as tools
 * (spokes). Delegates the agent loop to a pluggable provider.
 */

import { SandboxDeniedError, sandboxesOf } from "../sandbox/profile.js";
import { z } from "zod";
import { AgentWithSchema } from "@flowgraph/spec";
import { renderDeep, stringifyRendered } from "@flowgraph/expr";
import { defineNode, type CompiledNode, type BuildContext, type NodeResult } from "../registry.js";
import type { NodeRunContext } from "../context.js";
import { getTool, providerFor, providerNamesFor } from "../providers/registry.js";
import { modelRequest } from "../providers/model-choice.js";
import { normalizeTools, expandSkillTools, mergeTools, toolApprovalClass, type ToolRef, type ToolWiring } from "../providers/tools.js";
import { expandMcpTools, requireMcpHub } from "../mcp/expand.js";
import { unsupportedThinking, type AgentRequest, type AgentResult, type AgentThinking, type ProviderRunContext, type TokenUsage } from "../providers/types.js";
import { askHuman, askHumanTool, legacyAskHuman } from "../providers/ask-human.js";
import { checkSandboxToolCall, checkToolCall, reportToolResult } from "../providers/governance.js";
import { approvalBlockedTools, approvalUnsupportedMessage, gatedToolNames, hasUngated, hookReachesUngated, ungatedTools } from "../providers/approval.js";
import { agentApprovals, describeApprovals, hasRestrictions, type ApprovalPolicy } from "../providers/approval-policy.js";
import { loadResolvedAgent } from "./agent-runner.js";
import { assertAgentRefAllowed, assertToolAllowed, nodePolicyOf } from "../node-policy.js";
import { applyOutput } from "./output.js";
import { createLegacyWriteCursor, LEGACY_TOOL_SCOPE, type LegacyToolScope } from "../memory/handle.js";
import { MEMORY_RUNTIME, type MemoryRuntime } from "../memory/runtime.js";
import { childRunConfig, isGraphInterrupt, recordedInterrupts, recordedToolResult, ReplayMismatchError, ReplayStore, replayNodeKey, replayedToolResult, runScopeOf, skipInterrupts, taskScratchpad, toolArgsHash } from "../providers/replay-cache.js";
import { ISSUES_CHANNEL } from "../runtime/state-annotation.js";
import { nodeMemory, runMemoryOf } from "../memory/run-memory.js";
import type { AgentDef } from "../agents/schema.js";
import { ISSUE_CODE, type RunIssue } from "../runtime/run-issues.js";
import type { ToolExecutor, NormalizedTools } from "../providers/tools.js";
import type { AgentMemoryConfig } from "../memory/recall.js";
import { MEMORY_RECALL_DEFAULT_TOKENS } from "../memory/types.js";
import { appendRecallSection, bindAgentMemory, memorySearchTool, mergeAgentMemory, recallForAgent, rememberTool } from "./agent-memory.js";
import { resolveContextPolicy, recallBudget } from "../context/policy.js";
import type { ContextConfigInput, ContextPolicy } from "../context/types.js";
import { capIssueLines } from "../context/issues.js";
import { getTokenEstimator } from "../context/estimator.js";
import { startAgentContext, type AgentContextSession } from "./agent-context.js";
import { agentOutputProblem, validateAgentOutput } from "../runtime/agent-output.js";
import { isNonRetryable } from "../runtime/retry.js";
import { flowFailure } from "../runtime/failure.js";
import { imageError, resolveAgentImages } from "../providers/images.js";

import {bindNodeReplay,isPendingStep,pendingStep,uncertainStep} from "../providers/replay-persistence.js";

/** Replay entry marking a node execution that records its approval requests. */
const APPROVALS_RECORDED = "approval:recorded";

/** The agent node's own bookkeeping tools, which approval policies never ask about. */
const BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set(["report_issue"]);

const configSchema = AgentWithSchema;
type Config = z.infer<typeof configSchema>;

export const agentNode = defineNode<Config>({
  type: "agent",
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  configSchema: configSchema as any,
  capabilities: { streaming: true, interruptible: true, sideEffecting: true, receivesTimeoutSignal: true, hostAccess: false },

  build(buildCtx: BuildContext, nodeSpec: Record<string, unknown>, config: Config): CompiledNode {
    const nodeProvider = nodeSpec["provider"] as string | undefined;
    const nodeModel = nodeSpec["model"] as string | undefined;
    // Shared, possibly-populated-later wiring object (the compiler fills in
    // invokeNode once all sibling nodes are built). Read lazily at call time.
    const wiring: ToolWiring =
      (buildCtx as BuildContext & { toolWiring?: ToolWiring }).toolWiring ?? {};
    assertHistoryChannelAllowed(String(nodeSpec["id"] ?? "?"), (config.context as { history?: unknown } | undefined)?.history);

    return {
      contract: {},
      capabilities: { streaming: true, interruptible: true, sideEffecting: true, receivesTimeoutSignal: true, hostAccess: false },

      async run(state: Record<string, unknown>, ctx: NodeRunContext): Promise<NodeResult> {
        let agentBody: string | undefined;
        let agentDef: AgentDef | undefined;
        if (config.agent) {
          assertAgentRefAllowed(nodePolicyOf(ctx), `agent node "${String(nodeSpec["id"])}"`);
          try {
            agentDef = await loadResolvedAgent(config.agent, ctx);
            agentBody = agentDef.body;
          } catch (err) {
            throw new Error(`agent node "${String(nodeSpec["id"])}": ${String(err)}`);
          }
        }
        // AGENT.md defaults; anything the node sets wins (lists and objects are replaced, not merged).
        const defaults = agentDef?.frontMatter;
        const schema = config.schema ?? defaults?.schema;
        const providerName =
          nodeProvider ?? defaults?.provider ?? ctx.config.defaults?.provider ?? defaultProviderName(ctx);
        // `model` and `thinking` belong to a provider: use the agent's only when the node
        // runs on the agent's own provider (or neither names one), never on another.
        const agentProviderInUse = defaults?.provider !== undefined ? providerName === defaults.provider : nodeProvider === undefined;
        const thinking = config.thinking ?? (agentProviderInUse ? defaults?.thinking : undefined);
        const model = nodeModel ?? (agentProviderInUse ? defaults?.model : undefined);
        if (!providerName) {
          throw new Error(
            `agent node "${String(nodeSpec["id"])}": no provider specified and none registered. ` +
              `Set node.provider, config.defaults.provider, or register a provider.`,
          );
        }
        const provider = providerFor(ctx, providerName);
        if (!provider) {
          throw new Error(
            `agent node "${String(nodeSpec["id"])}": provider "${providerName}" is not registered. ` +
              `Available: ${providerNamesFor(ctx).join(", ") || "(none)"}.`,
          );
        }
        const sandboxStack = sandboxesOf(ctx);
        if (sandboxStack.length > 0 && !provider.capabilities.sandboxProfiles && provider.capabilities.bestEffort) {
          // Best-effort providers (a local agent CLI) run the node unsandboxed; lint warned about it.
          ctx.logger.warn(
            `agent node "${ctx.nodeId}": provider "${providerName}" cannot enforce ${sandboxStack.at(-1)!.label}; running the node without the sandbox`,
          );
        } else if (sandboxStack.length > 0 && !provider.capabilities.sandboxProfiles) {
          throw new SandboxDeniedError(
            `agent node "${ctx.nodeId}": provider "${providerName}" runs tools of its own that ${sandboxStack.at(-1)!.label} cannot check, so the node cannot run under it`,
            "SANDBOX_UNSUPPORTED",
          );
        }

        const nodeInput =
          (ctx as NodeRunContext & { _input?: Record<string, unknown> })._input ?? {};
        const scope = { state, input: nodeInput, config: ctx.config, run: ctx.meta };


        const contextPolicy = resolveContextPolicy(
          buildCtx.contextDefaults,
          config.context as ContextConfigInput | undefined,
          { outputMaxTokens: config.maxTokens },
        );

        // Recall memory (never written to state). Templates see it as {{ memory.<id> }}.
        // Under a context budget, recall gets at most half of it.
        // An agent definition brings its own memory: agent scope (org-wide,
        // shared by every flow that uses it) and AGENT.md memory defaults.
        const agentName = agentDef?.frontMatter.name;
        if (agentName) bindAgentMemory(ctx, agentName);
        let memoryConfig = mergeAgentMemory(agentDef?.frontMatter.memory as AgentMemoryConfig | undefined, config.memory as AgentMemoryConfig | undefined);
        if (contextPolicy && memoryConfig?.recall?.length) {
          memoryConfig = { ...memoryConfig, maxTokens: recallBudget(contextPolicy, memoryConfig.maxTokens ?? MEMORY_RECALL_DEFAULT_TOKENS) };
        }
        const recall = await recallForAgent(ctx, memoryConfig, scope, [config.prompt, config.system, agentBody]);
        const tplScope = recall ? { ...scope, memory: recall.vars } : scope;

        const prompt = stringifyRendered(renderDeep(config.prompt, tplScope));
        const imageRefs = config.images === undefined ? undefined : renderDeep(config.images, tplScope);
        if (imageRefs !== undefined && (!Array.isArray(imageRefs) || imageRefs.length > 0) && !provider.capabilities.imageInput) {
          throw imageError("PROVIDER_IMAGE_INPUT_UNSUPPORTED", `Provider "${providerName}" does not support image inputs; use an image-capable adapter and model`);
        }
        const images = config.images === undefined ? undefined : await resolveAgentImages(imageRefs, ctx);

        let system: string | undefined;
        if (agentBody !== undefined) {
          const agentSystem = stringifyRendered(renderDeep(agentBody, tplScope));
          const extra = config.system ? stringifyRendered(renderDeep(config.system, tplScope)) : undefined;
          system = extra ? `${agentSystem}\n\n${extra}` : agentSystem;
        } else if (config.system) {
          system = stringifyRendered(renderDeep(config.system, tplScope));
        }
        system = prependKnownIssues(system, state, contextPolicy);
        system = appendRecallSection(system, recall);

        const declared = (config.tools ?? defaults?.tools ?? []) as ToolRef[];
        const reportsIssues = declared.some(t => "function" in t && t.function === "report_issue");
        const { normalized, mcpRefs, skillRefs } = normalizeTools(declared.filter(t => !("function" in t && t.function === "report_issue")), wiring);
        let { specs, executors } = reportsIssues ? mergeTools(normalized, reportIssueTool()) : normalized;
        const remember = rememberTool(ctx, memoryConfig, scope);
        if (remember) ({ specs, executors } = mergeTools({ specs, executors }, remember));
        const memoryTools = memorySearchTool(ctx, memoryConfig);
        if (memoryTools) ({ specs, executors } = mergeTools({ specs, executors }, memoryTools));
        if (skillRefs.length > 0) {
          const expanded = await expandSkillTools(skillRefs, ctx);
          ({ specs, executors } = mergeTools({ specs, executors }, expanded));
        }
        if (mcpRefs.length > 0) {
          const expanded = await expandMcpTools(mcpRefs, requireMcpHub(ctx), sandboxesOf(ctx));
          ({ specs, executors } = mergeTools({ specs, executors }, expanded));
        }

        const req: AgentRequest = {
          prompt,
          ...(images?.length ? { images } : {}),
          system,
          tools: specs,
          schema,
          ...modelRequest(model, providerName, ctx.config.defaults),
          maxSteps: config.maxSteps,
          maxTokens: config.maxTokens,
          ...(thinking ? { thinking } : {}),
          permission: config.permission ?? ctx.config.permission ?? "auto",
          streaming: config.streaming,
        };

        const unsupported = unsupportedThinking(req.thinking, provider.capabilities);
        if (unsupported.length > 0 && provider.capabilities.bestEffort && req.thinking) {
          ctx.logger.warn(
            `agent node "${String(nodeSpec["id"])}": provider "${providerName}" ignores with.thinking.${unsupported.join(", with.thinking.")}`,
          );
          const kept = Object.fromEntries(
            Object.entries(req.thinking).filter(([key]) => !unsupported.includes(key as keyof AgentThinking)),
          ) as AgentThinking;
          if (Object.keys(kept).length > 0) req.thinking = kept;
          else delete req.thinking;
        } else if (unsupported.length > 0) {
          throw Object.assign(
            new Error(`agent node "${String(nodeSpec["id"])}": provider "${providerName}" does not support with.thinking.${unsupported.join(", with.thinking.")}`),
            { code: "PROVIDER_THINKING_UNSUPPORTED", retryable: false },
          );
        }

        // The node's approval policy: host and graph default (ctx.config.approvals),
        // the node's own, and a blanket ask for the legacy with.permission: ask.
        const approvals = agentApprovals({
          host: ctx.config?.approvals,
          node: nodeSpec["approvals"] as ApprovalPolicy | undefined,
          permission: req.permission,
        });
        const toolClasses = new Map(specs.map((t) => [t.name, toolApprovalClass(t, { mcpCategories: wiring.mcpCategories, exempt: BOOKKEEPING_TOOLS })]));

        // Approval the provider cannot enforce is refused before any call
        // (lint reports the same: APPROVAL_UNSUPPORTED). Unlike a sandbox,
        // a best-effort provider does not run the node without it.
        const ungated = ungatedTools(provider.capabilities, specs.filter((t) => t.kind === "builtin").map((t) => t.name));
        if (hasUngated(ungated) && req.permission !== "deny") {
          const blocked = approvalBlockedTools(provider.capabilities, ungated, approvals);
          const ask = hasUngated(blocked);
          const scopes = ctx.hooks?.has("agent:beforeToolCall")
            ? ctx.hooks.scopes?.("agent:beforeToolCall") ?? [undefined]
            : [];
          const gated = gatedToolNames(provider.capabilities, specs.filter((t) => t.kind !== "builtin").map((t) => t.name));
          const hook = scopes.some((where) => hookReachesUngated(where, { nodeId: ctx.nodeId, nodeType: ctx.nodeType }, ungated, gated));
          if (ask || hook) {
            throw Object.assign(
              new Error(approvalUnsupportedMessage({
                nodeId: String(nodeSpec["id"] ?? ctx.nodeId),
                provider: providerName,
                cli: provider.capabilities.path === "cli",
                ask,
                hook,
                tools: ask ? blocked : ungated,
                ...(ask && req.permission !== "ask" ? { approvals: describeApprovals(approvals) } : {}),
              })),
              { code: "APPROVAL_UNSUPPORTED", retryable: false },
            );
          }
        }

        const governance: import("../providers/governance.js").GovernanceCtx = {
          node: ctx,
          state,
          permission: req.permission ?? "auto",
          // Unmapped builtins have a placeholder executor; they are provider-native.
          isFlowgraphTool: (name) => executors.has(name) && specs.some((t) => t.name === name && t.kind !== "builtin"),
          approvals,
          classify: (name) => toolClasses.get(name),
          provider: providerName,
        };

        // Replay entries belong to this execution of the graph (see RunScope);
        // outside one (a node run directly), nothing is replayed across calls.
        const runScope = runScopeOf(lgConfigOf(ctx));
        const replayStore = runScope?.replay ?? new ReplayStore();
        const cacheKey = replayNodeKey(runScope?.path ?? [], ctx.nodeId);
        await bindNodeReplay(ctx,cacheKey);
        let requestIdentity = toolArgsHash({ provider: providerName, request: req });
        const savedIdentity = replayStore.get(cacheKey, "agent:request");
        if (savedIdentity !== undefined && savedIdentity !== requestIdentity) {
          // Finish an in-flight request with the exact tool contract that raised its interrupt.
          const legacyTools = specs.map(tool => tool.kind === "function" && tool.ref === "ask_human"
            ? { ...tool, ...legacyAskHuman }
            : tool);
          const legacyIdentity = toolArgsHash({ provider: providerName, request: { ...req, tools: legacyTools } });
          if (savedIdentity !== legacyIdentity || getTool("ask_human") !== askHumanTool) {
            throw new ReplayMismatchError(`Agent "${ctx.nodeId}" request changed while recovering completed steps; fork into a new execution instead of reusing incompatible results`);
          }
          req.tools = legacyTools;
          requestIdentity = legacyIdentity;
          executors.set("ask_human", async (args, toolCtx) => {
            assertToolAllowed(nodePolicyOf(toolCtx), "ask_human", 'agent tool "ask_human"');
            return askHuman(args, toolCtx, true);
          });
        }
        // Approval requests are recorded with the call they were raised for
        // (see governance.ts). A node resumed from a run an older release
        // suspended has a saved request but no marker, and no records.
        const legacyApprovals = savedIdentity !== undefined && replayStore.get(cacheKey, APPROVALS_RECORDED) === undefined;
        if (savedIdentity === undefined && (hasRestrictions(approvals) || ctx.hooks?.has("agent:beforeToolCall"))) {
          replayStore.set(cacheKey, APPROVALS_RECORDED, 1);
        }
        governance.approvalLog = {
          get: (index) => replayStore.get(cacheKey, index),
          set: async (index, value) => { replayStore.set(cacheKey, index, value); await replayStore.flush(cacheKey); },
          callPrefix: [...(runScope?.path ?? []), ctx.nodeId].join("/"),
          ...(legacyApprovals ? { legacy: true } : {}),
        };
        replayStore.set(cacheKey, "agent:request", requestIdentity);
        await replayStore.flush(cacheKey);
        let toolSeq = 0;
        // Older builds counted every tool write on the outermost agent's
        // handle, in call order. A nested agent reuses that cursor, namespace
        // and node id. A fresh cursor per outermost execution matches that
        // numbering, including a resume that skips calls already cached.
        const inherited = (ctx as unknown as Record<symbol, unknown>)[LEGACY_TOOL_SCOPE] as LegacyToolScope | undefined;
        const legacyWrites = inherited?.cursor ?? createLegacyWriteCursor();
        // A provider may hand a tool error back to the model; a replay
        // mismatch (or an approval answer resumed onto another call) must
        // fail the node instead.
        let mismatch: Error | undefined;
        const gate = async (name: string, args: unknown, opts?: { callId?: string | undefined }): Promise<unknown> => {
          // The node is going to fail; a provider that hands the error to the model runs nothing more.
          if (mismatch) throw mismatch;
          try {
            return await checkToolCall(governance, name, args, opts);
          } catch (err) {
            if ((err as { code?: unknown } | null)?.code === "APPROVAL_CALL_MISMATCH") mismatch ??= err as Error;
            throw err;
          }
        };

        let reportedUsage: TokenUsage | undefined;
        const providerCtx: ProviderRunContext = {
          ...(ctx.accounting && provider.capabilities.callAccounting ? { meterCall: <T>(invoke: () => Promise<T>, options: import("../usage/ledger.js").MeteredCallOptions<T>) => ctx.accounting!.call(ctx, invoke, { priced: { provider: providerName, model: req.model, modelSource: req.modelSource }, ...options }) } : {}),
          node: ctx,
          signal: ctx.signal,
          emit: (type, data) => {
            if (type === "usage") {
              if (!provider.capabilities.callAccounting) reportedUsage = sumUsage(reportedUsage, data as TokenUsage);
              return; // The accounting layer owns usage events; result.usage is a fallback.
            }
            ctx.emit(`agent.${type}` as import("../events.js").EventType, data);
          },
          replay: {
            get: (index) => replayStore.get(cacheKey, index),
            set: async (index, value) => { replayStore.set(cacheKey, index, value); await replayStore.flush(cacheKey); },
          },
          checkToolCall: (name, args, opts) => gate(name, args, opts),
          checkSandbox: (name, args, opts) => checkSandboxToolCall(governance, name, args, opts),
          reportToolResult: (name, args, result) => reportToolResult(governance, name, args, result),
          async invokeTool(name, args, opts) {
            const exec = executors.get(name);
            if (!exec) throw new Error(`agent node: tool "${name}" is not available.`);

            // Always run permission/HITL so LangGraph interrupt indices stay aligned on replay.
            const callArgs = await gate(name, args, opts);
            const toolIndex = `tool:${toolSeq++}`;
            // A cached result is reused only for the same tool and arguments.
            const cached = replayStore.get(cacheKey, toolIndex);
            if (isPendingStep(cached)) throw uncertainStep(cached);
            if (cached !== undefined) {
              try {
                const replayed = replayedToolResult(cached, name, args, `agent node "${ctx.nodeId}" ${toolIndex}`);
                // The call is not run again, so neither are the interrupts it answered.
                skipInterrupts(taskScratchpad(lgConfigOf(ctx)), recordedInterrupts(cached));
                return replayed;
              } catch (err) {
                if (err instanceof ReplayMismatchError) mismatch ??= err;
                throw err;
              }
            }

            ctx.emit("agent.tool.call", { tool: name, args: callArgs });
            // A node called as a tool runs one level below this agent, under
            // this call's index, so its replay entries are its own and are
            // saved with this agent's when it interrupts (see RunScope).
            const lgConfig = lgConfigOf(ctx);
            const toolLg = lgConfig ? toolCallConfig(lgConfig, ctx.nodeId, toolIndex) : undefined;
            const toolCtx = toolLg ? { ...ctx, _lgConfig: toolLg } : ctx;
            // This call is cached or retried as a whole. Its memory id is the
            // call's path plus the tool and its arguments, so a resume that
            // skips an earlier cached call still matches this call, and a
            // different call at the same index does not. Older builds recorded
            // the write on the outermost agent's attempt, so the positional id
            // uses that namespace, node id and shared counter. A nested agent
            // reads the same scope off this context.
            const memoryRuntime = (ctx as unknown as Record<symbol, unknown>)[MEMORY_RUNTIME] as MemoryRuntime | undefined;
            const parentConf = (lgConfig?.configurable ?? {}) as Record<string, unknown>;
            const legacyScope: LegacyToolScope = inherited ?? {
              checkpointNs: typeof parentConf["checkpoint_ns"] === "string" ? parentConf["checkpoint_ns"] : "",
              nodeId: ctx.nodeId,
              cursor: legacyWrites,
            };
            (toolCtx as unknown as Record<symbol, unknown>)[LEGACY_TOOL_SCOPE] = legacyScope;
            const toolMemory = memoryRuntime?.memoryForConfig(
              toolLg,
              ctx.nodeId,
              {
                runId: ctx.meta?.runId,
                threadId: ctx.meta?.threadId,
                onWrite: (w) => ctx.emit("memory.write", { nodeId: ctx.nodeId, tool: name, ...w }),
                agent: agentName,
              },
              legacyScope,
              { name, argsHash: toolArgsHash(callArgs) },
            );
            const runMemory = runMemoryOf(ctx);
            if (toolMemory) toolCtx.memory = runMemory ? nodeMemory(toolMemory, runMemory, ctx) : toolMemory;
            let result: unknown;
            replayStore.set(cacheKey,toolIndex,pendingStep("tool",{tool:name,args}));
            await replayStore.flush(cacheKey);
            const pad = taskScratchpad(lgConfig);
            const interruptsBefore = pad?.interruptCounter;
            try {
              result = await exec(callArgs, toolCtx, state);
            } catch (err) {
              // Reaching this catch means the tool has settled. A cooperative
              // abort can be retried; an operation still running after abort
              // never reaches here and keeps its uncertain receipt.
              if (isGraphInterrupt(err) || flowFailure(err) || ctx.signal?.aborted) {
                replayStore.delete(cacheKey, toolIndex);
                await replayStore.flush(cacheKey);
              }
              if (isGraphInterrupt(err) || err instanceof ReplayMismatchError || isNonRetryable(err) || ctx.signal?.aborted) throw err;
              result = { isError: true, error: { code: (err as { code?: unknown } | null)?.code ?? "TOOL_ERROR", message: err instanceof Error ? err.message : String(err) } };
            }
            ctx.emit("agent.tool.result", { tool: name, result });

            result = await reportToolResult(governance, name, callArgs, result);
            const interrupts = pad && interruptsBefore !== undefined ? pad.interruptCounter - interruptsBefore : 0;
            replayStore.set(cacheKey, toolIndex, recordedToolResult(name, args, result, interrupts));
            await replayStore.flush(cacheKey);
            return result;
          },
        };

        ctx.emit("agent.step", { provider: providerName, model, tools: specs.map((t) => t.name) });

        try {
          let contextSession: AgentContextSession | undefined;
          if (contextPolicy) {
            contextSession = startAgentContext({
              policy: contextPolicy,
              ctx,
              state,
              nodeLabel: String(nodeSpec["id"] ?? ctx.nodeId),
              agentProvider: providerName,
              agentModel: req.model,
              cacheKey,
              replayStore,
              sharedHistory: !!contextPolicy.history && !!buildCtx.sharedHistoryChannels?.has(contextPolicy.history),
              system,
              prompt,
              ...(images?.length ? { images } : {}),
              tools: specs,
              onUsage: (usage) => {
                if (ctx.accounting) return;
                ctx.emit("agent.usage", { ...usage, purpose: "context.summary" });
                enforceBudget(ctx, usage);
              },
            });
            await contextSession.prepare(req, provider);
            providerCtx.context = contextSession.manager;
          }

          const callProvider = async (request: AgentRequest, runCtx: ProviderRunContext): Promise<AgentResult> => {
            reportedUsage = undefined;
            const out = ctx.accounting && !provider.capabilities.callAccounting
              ? await ctx.accounting.call(ctx, () => provider.run(request, runCtx), {
                  kind: "provider", priced: { provider: providerName, model: request.model, modelSource: request.modelSource }, usage: r => maxUsage(r.usage, reportedUsage), errorUsage: () => reportedUsage, errorOutcomeUnknown: err => !isGraphInterrupt(err),
                })
              : await provider.run(request, runCtx);
            if (ctx.accounting) ctx.accounting.enforce(ctx);
            return out;
          };
          const repairs = schema ? config.outputRepairs ?? 0 : 0;
          // A provider that validates its own output throws AGENT_OUTPUT_INVALID instead of
          // returning the reply; with repairs left, that is a rejected reply like any other.
          let thrownProblem: string | undefined;
          let result: AgentResult;
          try {
            result = await callProvider(req, providerCtx);
          } catch (err) {
            if (repairs === 0 || (err as { code?: unknown } | null)?.code !== "AGENT_OUTPUT_INVALID") throw err;
            thrownProblem = err instanceof Error ? err.message : String(err);
            result = { output: (err as { output?: unknown }).output, stopReason: "done" };
          }
          if (mismatch) throw mismatch;

          if (result.stopReason === "maxSteps") {
            const maxSteps = req.maxSteps ?? 10;
            ctx.emit("custom.agent.maxSteps", { maxSteps, nodeId: ctx.nodeId });
            ctx.logger.warn(
              `agent node "${String(nodeSpec["id"])}" stopped after maxSteps (${maxSteps}) tool-loop iterations.`,
            );
            ctx.issue({
              code: ISSUE_CODE.MAX_STEPS,
              severity: "warning",
              message: `agent stopped after maxSteps (${maxSteps}) tool-loop iterations`,
              impact: "The agent may not have finished its task.",
              remediation: "Raise with.maxSteps or split the work across more nodes.",
              detail: { maxSteps },
            });
          }

          if (!ctx.accounting && result.usage) {
            ctx.emit("agent.usage", result.usage);
            enforceBudget(ctx, result.usage);
          }

          if (result.stopReason !== "done") {
            if (!["maxSteps","interrupted","error"].includes(result.stopReason)) throw Object.assign(new Error(`agent node "${ctx.nodeId}": invalid stopReason ${JSON.stringify(result.stopReason)}. Allowed values: done, maxSteps, interrupted, error.`),{code:"AGENT_STOP_REASON_INVALID",retryable:false});
            throw Object.assign(new Error(`agent node "${ctx.nodeId}" did not complete: ${result.stopReason}${result.stopReason === "maxSteps" ? ` (${req.maxSteps ?? 10} steps)` : ""}`), { code: result.stopReason === "maxSteps" ? "AGENT_MAX_STEPS" : "AGENT_INCOMPLETE", retryable: false, partialOutput: result.output });
          }
          // with.outputRepairs: re-prompt with the validation errors before failing the node.
          let problem = thrownProblem ?? agentOutputProblem(result.output, schema, `agent node "${ctx.nodeId}" schema`);
          for (let attempt = 1; problem && attempt <= repairs; attempt++) {
            providerCtx.emit("step", { type: "output.repair", attempt, maxAttempts: repairs, errors: problem });
            const repairReq: AgentRequest = {
              ...req,
              prompt: schemaRepairPrompt(req.prompt, result.output, problem),
              tools: [],
            };
            delete repairReq.images;
            // Each repair has its own replay entries, so a resumed node does not
            // mistake the rejected reply for this turn's answer.
            const repairCtx: ProviderRunContext = {
              ...providerCtx,
              replay: {
                get: (index) => replayStore.get(cacheKey, `repair:${attempt}:${index}`),
                set: async (index, value) => { replayStore.set(cacheKey, `repair:${attempt}:${index}`, value); await replayStore.flush(cacheKey); },
              },
            };
            let repaired: AgentResult;
            try {
              repaired = await callProvider(repairReq, repairCtx);
            } catch (err) {
              // A provider that validates its own output throws instead of returning it.
              if ((err as { code?: unknown } | null)?.code !== "AGENT_OUTPUT_INVALID") throw err;
              problem = err instanceof Error ? err.message : String(err);
              continue;
            }
            if (mismatch) throw mismatch;
            if (!ctx.accounting && repaired.usage) {
              ctx.emit("agent.usage", repaired.usage);
              enforceBudget(ctx, repaired.usage);
            }
            if (repaired.stopReason !== "done") break;
            result = repaired;
            problem = agentOutputProblem(result.output, schema, `agent node "${ctx.nodeId}" schema`);
          }
          validateAgentOutput(result.output, schema, `agent node "${ctx.nodeId}" schema`);

          replayStore.clear(cacheKey);

          const historyUpdate = contextSession?.historyUpdate(result);
          return {
            update: {
              ...applyOutput(config.output, result.output, {
                nodeId: String(nodeSpec["id"] ?? ctx.nodeId),
                scope,
              }),
              ...(historyUpdate ?? {}),
            },
          };
        } catch (err) {
          // Completed steps remain available for retries and crash recovery.
          throw err;
        }
      },
    };
  },
});

const REPAIR_OUTPUT_MAX_CHARS = 20_000;

/**
 * The prompt for a `with.outputRepairs` turn. It repeats the task, because a
 * provider may not keep the earlier turn, and shows the rejected reply and why.
 *
 * @internal Exported for tests.
 */
export function schemaRepairPrompt(prompt: string, output: unknown, errors: string): string {
  let previous: string;
  try {
    previous = output === undefined ? "(not available)" : typeof output === "string" ? output : JSON.stringify(output, null, 2) ?? String(output);
  } catch {
    previous = String(output);
  }
  if (previous.length > REPAIR_OUTPUT_MAX_CHARS) previous = `${previous.slice(0, REPAIR_OUTPUT_MAX_CHARS)}\n… (truncated)`;
  return [
    prompt,
    "",
    "---",
    "Your previous reply to this task did not match the required output schema.",
    `Validation errors: ${errors}`,
    "Your previous reply was:",
    previous,
    "",
    "Reply again with the complete corrected result. Keep what was right and fix what the errors name. Do not redo work you already did.",
  ].join("\n");
}

function prependKnownIssues(
  system: string | undefined,
  state: Record<string, unknown>,
  contextPolicy?: ContextPolicy,
): string | undefined {
  const issues = (state[ISSUES_CHANNEL] as RunIssue[] | undefined) ?? [];
  if (issues.length === 0) return system;
  let lines = issues.map((i) => {
    const loc = i.nodeId ? ` [${i.nodeId}]` : "";
    const impact = i.impact ? ` Impact: ${i.impact}` : "";
    const fix = i.remediation ? ` Remediation: ${i.remediation}` : "";
    return `- [${i.severity}] ${i.code}${loc}: ${i.message}.${impact}${fix}`;
  });
  // Under a context budget the issues section has its own cap (newest kept).
  if (contextPolicy) lines = capIssueLines(lines, contextPolicy.issuesMaxTokens, getTokenEstimator(contextPolicy.estimator));
  const block = lines.join("\n");
  const section =
    `Known issues so far (these may affect result quality; try to remediate if you can):\n${block}`;
  return system ? `${system}\n\n${section}` : section;
}

function reportIssueTool(): NormalizedTools {
  const executors = new Map<string, ToolExecutor>();
  executors.set("report_issue", async (args, ctx) => {
    const rec = (args ?? {}) as Record<string, unknown>;
    const message = String(rec["message"] ?? "").trim();
    if (!message) return { ok: false, error: "message is required" };
    const severity = rec["severity"] === "error" ? "error" : "warning";
    const issue = ctx.issue({
      code: ISSUE_CODE.AGENT_REPORTED,
      severity,
      message,
      ...(typeof rec["impact"] === "string" && rec["impact"] ? { impact: rec["impact"] } : {}),
      ...(typeof rec["remediation"] === "string" && rec["remediation"] ? { remediation: rec["remediation"] } : {}),
    });
    return { ok: true, issue };
  });
  return {
    specs: [
      {
        name: "report_issue",
        kind: "function",
        ref: "report_issue",
        description:
          "Record a non-fatal issue that may affect result quality (missing tools, skipped verification, unverifiable claims). Use this when you could not complete a check you believe is important.",
        schema: {
          type: "object",
          properties: {
            message: { type: "string", description: "What went wrong or could not be verified" },
            impact: { type: "string", description: "How this might affect the result" },
            remediation: { type: "string", description: "What would fix it on a later run" },
            severity: { type: "string", enum: ["warning", "error"] },
          },
          required: ["message"],
        },
      },
    ],
    executors,
  };
}

function defaultProviderName(ctx: NodeRunContext): string | undefined {
  const all = providerNamesFor(ctx);
  return all.length === 1 ? all[0] : all.includes("mock") ? "mock" : undefined;
}

export function enforceBudget(ctx: NodeRunContext, usage: { totalTokens?: number; costUSD?: number }): void {
  const budget = ctx.budget;
  if (!budget) return;
  budget.usedTokens += usage.totalTokens ?? 0;
  budget.usedUSD += usage.costUSD ?? 0;

  const overTokens = budget.maxTokens !== undefined && budget.usedTokens > budget.maxTokens;
  const overUSD = budget.maxUSD !== undefined && budget.usedUSD > budget.maxUSD;
  if (!overTokens && !overUSD) return;

  const detail = `tokens=${budget.usedTokens}/${budget.maxTokens ?? "∞"}, usd=${budget.usedUSD}/${budget.maxUSD ?? "∞"}`;
  ctx.emit("custom.budget.exceeded", { detail, onExceed: budget.onExceed });
  if (budget.onExceed === "fail") {
    throw new Error(`Budget exceeded (${detail}).`);
  }
  if (budget.onExceed === "interrupt") {
    ctx.interrupt({ reason: `Budget exceeded (${detail})`, data: { usedTokens: budget.usedTokens, usedUSD: budget.usedUSD } });
  } else {
    ctx.logger.warn(`Budget exceeded (${detail}) — continuing (onExceed: warn).`);
    ctx.issue({
      code: ISSUE_CODE.BUDGET_EXCEEDED,
      severity: "warning",
      message: `Budget exceeded (${detail}) — continuing (onExceed: warn)`,
      impact: "Later agent steps may be truncated or lower quality.",
      remediation: "Raise runtime.budget.maxTokens / maxUSD, or set onExceed: fail to stop instead of degrading.",
      detail: { usedTokens: budget.usedTokens, usedUSD: budget.usedUSD },
    });
  }
}

/**
 * `__`-prefixed channels belong to the engine (issues, replay, services, ...).
 * An agent's history channel gets removals and summaries written to it, so it
 * may never be one of them, under any node policy.
 */
export function assertHistoryChannelAllowed(nodeId: string, history: unknown): void {
  if (typeof history === "string" && history.startsWith("__")) {
    throw new Error(
      `agent node "${nodeId}": with.context.history "${history}" is a reserved channel (names starting with "__" belong to the engine); use a channel of your own with type: messages`,
    );
  }
}

/**
 * The config a node called as a tool runs with: one run scope level below this
 * agent, under the call's index, and in its own checkpoint namespace, so two
 * subgraph calls in one task (the same subgraph twice, say) never resume each
 * other's checkpoints. LangGraph treats `:` and `|` in a namespace as
 * separators, so the segment uses neither.
 *
 * LangGraph also suffixes the namespace of the second and later subgraphs a
 * task invokes with a per-task counter. A resumed agent skips the calls it has
 * a cached result for, so that counter would shift and a child would open the
 * wrong checkpoint; each call therefore counts its own subgraphs, while
 * everything else on the task's scratchpad (interrupt counter, resume values)
 * stays shared.
 */
function toolCallConfig(
  config: { configurable?: Record<string, unknown> },
  nodeId: string,
  toolIndex: string,
): { configurable?: Record<string, unknown> } {
  const scoped = childRunConfig(childRunConfig(config, nodeId), toolIndex);
  const prev = scoped.configurable ?? {};
  const segment = `${nodeId}.${toolIndex.replace(":", "")}`.replace(/[:|]/g, "_");
  const prevNs = typeof prev["checkpoint_ns"] === "string" ? prev["checkpoint_ns"] : "";
  const configurable: Record<string, unknown> = { ...prev, checkpoint_ns: prevNs ? `${prevNs}|${segment}` : segment };
  const scratchpad = prev[SCRATCHPAD_KEY];
  if (scratchpad && typeof scratchpad === "object") configurable[SCRATCHPAD_KEY] = ownSubgraphCounter(scratchpad);
  return { ...scoped, configurable };
}

/** LangGraph's per-task scratchpad key (`CONFIG_KEY_SCRATCHPAD`). */
const SCRATCHPAD_KEY = "__pregel_scratchpad";

function ownSubgraphCounter(scratchpad: object): object {
  let subgraphCounter = 0;
  return new Proxy(scratchpad, {
    get: (target, key, receiver) => (key === "subgraphCounter" ? subgraphCounter : Reflect.get(target, key, receiver)),
    set: (target, key, value, receiver) => {
      if (key !== "subgraphCounter") return Reflect.set(target, key, value, receiver);
      subgraphCounter = Number(value);
      return true;
    },
  });
}

function lgConfigOf(ctx: unknown): { configurable?: Record<string, unknown> } | undefined {
  return (ctx as { _lgConfig?: { configurable?: Record<string, unknown> } })._lgConfig;
}

function sumUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  const out = { ...a };
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "costUSD"] as const) if (b[key] !== undefined) out[key] = (out[key] ?? 0) + b[key]!;
  return out;
}
function maxUsage(a?: TokenUsage, b?: TokenUsage): TokenUsage | undefined {
  if (!a && !b) return undefined;
  const out = { ...a };
  for (const key of ["inputTokens", "outputTokens", "totalTokens", "costUSD"] as const) if (b?.[key] !== undefined) out[key] = Math.max(out[key] ?? 0, b[key]!);
  return out;
}
