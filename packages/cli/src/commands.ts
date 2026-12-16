import "./product-nodes.js";
import { Command } from "commander";
import pc from "picocolors";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { graphEdges, loadGraph, readThreadWorkspace, resolveGraphWorkspace, validateSpec, memoryHostDiagnostics, hostSupportDiagnostics, mcpHostDiagnostics, compileGraph, DryRun, consoleSink, sizeLimitedSink, DEFAULT_EVENT_MAX_FIELD_BYTES, loadGraphImports, readGraphImportAliases, withUnresolvedImports, preflightGraphSkills, preflightGraphAgents, preflightGraphRequires, graphWithAgentDefaults, mcpHostView, closeWebhookServers, PlacementUnsatisfiedError, decodeCliInput, resolveGraphInput, isInputValidationError, type RunOptions, type ResumeOptions, type InterruptInfo, type RunResult } from "@flowgraph/core";
import { isError, generateJsonSchema, type Diagnostic } from "@flowgraph/spec";
import { buildRecoveryCommand } from "./recovery-command.js";
import { buildMediaCommand } from "./media-command.js";
import {buildReplayCommand} from "./replay-command.js";
import { buildUsageCommand } from "./usage-command.js";
import { buildMemoryCommand } from "./memory-command.js";
import { buildThreadCommand } from "./thread-command.js";
import { buildSkillsCommand } from "./skills-command.js";
import { buildFlowCommand } from "./flow-command.js";
import { continuationMailbox, awaitAutomaticContinuations } from "./run-continuations.js";
import { abortOnSignals } from "./run-signal.js";
import { checkpointerOption, CLI_MEMORY_BACKENDS, formatInterruptReason, promptResolver, serializePendingInterrupts } from "./interrupts.js";
import { mcpHubForRun, closeMcpHub, loginMcpServer, mcpOAuthStatus, logoutMcpServer } from "./mcp.js";
import { buildProviders } from "./providers.js";
import { registerLocalTools } from "./local-tools.js";
import { loadDotenvFromCwd } from "./env.js";
import { checkGraphSource, graphChangedMessage, graphSourceHash, recordGraphSource, resolveCliGraphRef } from "./graph-source.js";
import { loadTargetsFile, placementCompileOptions, placementLines } from "./placement.js";
import { templateFor, listTemplates } from "./templates.js";
import { migrateSpec } from "./migrate.js";
import { printDiagnostics, printBanner, printSuccess, printError, printInfo, printWarning, formatDuration } from "./ui.js";

/** `loadGraph` and `validateSpec` both report an undeclared `${NAME}` in config; show it once. */
function uniqueDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
  return [...new Map(diagnostics.map((d) => [`${d.file}:${d.severity}:${d.code}:${d.path}:${d.message}`, d])).values()];
}

function printFailedUsage(result: RunResult): void {
  if (!["error", "aborted"].includes(result.status)) return;
  console.error(`Thread: ${result.threadId ?? "unknown"}`);
  if (/UNCERTAIN|UNRESOLVED|THREAD_BUSY/.test((result.error as {code?:string})?.code ?? "")) console.error(`Inspect all recovery blockers: flowgraph recover <graph> --thread ${result.threadId}`);
  if (result.usage) console.error(`Usage (known): tokens=${result.usage.totalTokens}, usd=${result.usage.costUSD}; pending=${result.usage.pendingCalls}, unknown=${result.usage.unknownCalls}, unpriced=${result.usage.unpricedCalls}, unreportedTokens=${result.usage.unreportedTokenCalls}`);
}

function printIssues(result: RunResult): void {
  const issues = result.issues ?? [];
  if (issues.length === 0) return;
  printWarning(`Issues (${issues.length})`);
  for (const issue of issues) {
    const loc = issue.nodeId ? ` [${issue.nodeId}]` : "";
    printWarning(`  • [${issue.severity}] ${issue.code}${loc}: ${issue.message}`);
    if (issue.impact) printInfo(`      impact: ${issue.impact}`);
    if (issue.remediation) printInfo(`      fix: ${issue.remediation}`);
  }
}

function webhookUrlFromInterrupts(interrupts: InterruptInfo[] | undefined): string | undefined {
  for (const it of interrupts ?? []) {
    const payload = it.payload as { data?: { webhookUrl?: string; mode?: string } } | undefined;
    if (payload?.data?.mode === "webhook" && typeof payload.data.webhookUrl === "string") {
      return payload.data.webhookUrl;
    }
  }
  return undefined;
}

function reportInterrupts(interrupts: InterruptInfo[] | undefined, threadId: string | undefined): void {
  const webhookUrl = webhookUrlFromInterrupts(interrupts);
  if (webhookUrl) {
    printWarning("Run interrupted — waiting for inbound webhook.");
    for (const interrupt of interrupts ?? []) {
      const url = webhookUrlFromInterrupts([interrupt]);
      if (url) printInfo(`  POST ${url}`);
    }
    printInfo("  (GET the same URL to verify the listener is up)");
    return;
  }
  printWarning("Run interrupted (awaiting human input).");
  for (const it of interrupts ?? []) {
    printInfo(`  • ${it.id}: ${formatInterruptReason(it, "")}${it.deadlineAt ? ` (deadline ${it.deadlineAt})` : ""}`);
    if (it.validationError) printWarning(`    Previous answer rejected (${it.attempt}/${it.maxAttempts}): ${it.validationError}`);
  }
  if (threadId) {
    if ((interrupts ?? []).some(it=>it.kind === "form" || (it.payload as {data?:{schema?:unknown;select?:string}})?.data?.schema || ["one","many"].includes((it.payload as {data?:{select?:string}})?.data?.select ?? ""))) {
      printInfo(`This gate requires an answer matching its schema or an artifact selection. Inspect its payload: flowgraph resume <graph> --thread ${threadId} --list`);
      return;
    }
    if (interrupts?.length && interrupts.every(it=>(it.payload as {data?:{mode?:string}})?.data?.mode === "until")) {
      printInfo(`Wait for the displayed deadline, then continue with: flowgraph resume <graph> --thread ${threadId}`);
      return;
    }
    const sample = (it: InterruptInfo) => {
      if (it.kind === "review") return {decision:it.choices?.includes("approve")?"approve":it.choices?.[0]??"approve"};
      if (it.kind === "question") return "your answer";
      if (it.kind === "choice") return it.choices?.[0] ?? "your choice";
      if (["form","selection"].includes(it.kind ?? "")) return "<answer matching the gate schema>";
      return {approved:true};
    };
    const answers=(interrupts ?? []).map(it=>[it.id,sample(it)]);
    const example = "'" + JSON.stringify(answers.length > 1 ? Object.fromEntries(answers) : answers[0]?.[1] ?? true) + "'";
    printInfo(`Resume with: flowgraph resume <graph> --thread ${threadId} --resume ${example}`);
  } else {
    printInfo("Tip: pass --thread <id> so the run is resumable.");
  }
}

/** `--json-max-field`: a non-negative integer number of bytes; `0` keeps every field whole. */
function parseMaxField(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_EVENT_MAX_FIELD_BYTES;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`--json-max-field must be a non-negative integer number of bytes (got "${raw}"). Use 0 to keep every field whole.`);
  return Number(raw.trim());
}

function reportRunResult(result: RunResult, opts: { json?: boolean; failOnIssues?: boolean; durableCheckpoint?:boolean }): void {
  printFailedUsage(result);
  if (result.status === "completed") {
    if (!opts.json) { printSuccess(`Completed in ${formatDuration(result.durationMs)}`); printInfo(`Run ID: ${result.runId}`); printIssues(result); }
    if (opts.failOnIssues && (result.issues?.length ?? 0) > 0) { printError("Run completed with issues (--fail-on-issues)."); process.exitCode = 1; }
    return;
  }
  if (result.status === "interrupted" || result.status === "paused") {
    if (!opts.json) {
      reportInterrupts(result.interrupts, result.threadId);
      if (!opts.durableCheckpoint) printWarning("Checkpoint storage is not durable. After this process exits, resume needs SQLite or PostgreSQL checkpoint storage.");
    }
    process.exitCode = 3;
  } else {
    printError(result.status === "aborted" ? "Aborted" : `Failed: ${result.error?.message ?? "unknown error"}`);
    process.exitCode = result.status === "aborted" ? 130 : 1;
  }
}

/** Run with Ctrl-C, SIGTERM and SIGHUP cancelling it, including any automatic webhook wait. */
async function withCtrlC<T>(json: boolean | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cancel = abortOnSignals(() => {
    // Keeps stdout pure JSONL under --json.
    const say = json ? (text: string) => console.error(text) : printWarning;
    say("Stopping… (Ctrl-C again to exit now)");
  });
  try {
    return await run(cancel.signal);
  } finally {
    cancel.dispose();
  }
}

const program = new Command()
  .name("flowgraph")
  .description("Declarative orchestration layer on top of LangGraph.js")
  .version("0.1.0");

program.addCommand(buildSkillsCommand());
program.addCommand(buildFlowCommand());
program.addCommand(buildThreadCommand());
program.addCommand(buildUsageCommand());
program.addCommand(buildMemoryCommand());
program.addCommand(buildRecoveryCommand());
program.addCommand(buildMediaCommand());
program.addCommand(buildReplayCommand());

// ---------------------------------------------------------------------------
// tui — interactive terminal UI (optional @flowgraph/tui package)
// ---------------------------------------------------------------------------
program
  .command("tui [graph]")
  .description("Launch the interactive TUI")
  .option("--cwd <dir>", "Working directory")
  .action(async (graphPath: string | undefined, opts: { cwd?: string }) => {
    try {
      const { launchTui } = await import("@flowgraph/tui");
      await launchTui({
        ...(graphPath ? { graphPath } : {}),
        cwd: opts.cwd ?? process.cwd(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Cannot find") || msg.includes("ERR_MODULE_NOT_FOUND")) {
        printError("TUI is not installed. Install it: pnpm add @flowgraph/tui");
      } else {
        printError(msg);
      }
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// validate
// ---------------------------------------------------------------------------
program
  .command("validate <graph>")
  .description("Validate a graph spec (offline, no side effects)")
  .option("--preflight", "Also check skill env deps")
  .option("--strict", "Treat warnings as errors")
  .option("--dry-run", "Check the graph as `run --dry-run` will: MCP host errors are warnings, since a dry run connects to no MCP server")
  .option("--format <format>", "Output format: pretty|json", "pretty")
  .action(async (graphRef: string, opts: { preflight?: boolean; strict?: boolean; dryRun?: boolean; format?: string }) => {
    const graphPath = await resolveCliGraphRef(graphRef, process.cwd());
    const cwd = path.dirname(path.resolve(process.cwd(), graphPath));
    const { spec, diagnostics: loadDiags } = await loadGraph(path.resolve(process.cwd(), graphPath), { cwd });
    const allDiags = [...loadDiags];

    if (spec) {
      // Aliases only. nodes/providers/reducers modules stay unloaded.
      const imported = readGraphImportAliases(spec);
      // Host checks see AGENT.md default tools as uses, as the run will.
      const hostView = await graphWithAgentDefaults(spec, { cwd, agentAliases: imported.agentAliases });
      allDiags.push(...withUnresolvedImports(spec, [
        ...validateSpec(spec),
        ...memoryHostDiagnostics(spec, { memoryBackends: CLI_MEMORY_BACKENDS, hostName: "flowgraph CLI" }),
        ...hostSupportDiagnostics(spec, { hostName: "flowgraph CLI" }),
        ...dryRunMcpSeverity(
          mcpHostDiagnostics(await mcpHostView(spec, { cwd, agentAliases: imported.agentAliases }), { hostName: "flowgraph CLI" }),
          opts.dryRun === true,
        ),
      ]));

      if (opts.preflight) {
        const pf = await preflightGraphSkills(hostView, {
          cwd,
          skillAliases: imported.skillAliases,
        });
        allDiags.push(...pf.diagnostics);
        if (opts.format !== "json" && pf.report) {
          console.log(pf.report);
        }
        const agentPf = await preflightGraphAgents(spec, {
          cwd,
          agentAliases: imported.agentAliases,
        });
        allDiags.push(...agentPf.diagnostics);
        const reqPf = await preflightGraphRequires(spec, { cwd });
        allDiags.push(...reqPf.diagnostics);
      }
    }

    allDiags.splice(0, allDiags.length, ...uniqueDiagnostics(allDiags));
    const strict = opts.strict ?? false;
    const hasError = allDiags.some((d) => isError(d) || (strict && d.severity === "warning"));

    if (opts.format === "json") {
      console.log(JSON.stringify(allDiags, null, 2));
    } else {
      if (allDiags.length === 0) {
        printSuccess(`${graphPath} is valid`);
      } else if (!hasError) {
        printSuccess(`${graphPath} is valid`);
        // Recommendations (info) show alongside warnings; they never fail a run or --strict.
        printDiagnostics(allDiags.filter((d) => d.severity === "warning" || d.severity === "info"), graphPath);
      } else {
        console.log(pc.bold(`\nValidating ${graphPath}`));
        printDiagnostics(allDiags, graphPath);
      }
    }

    process.exit(hasError ? 2 : 0);
  });

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------
program
  .command("run <graph>")
  .description("Run a graph")
  .option("--input <kv...>", "Initial state values (key=value or key=@file.json)")
  .option("--thread <id>", "Thread ID for checkpointing/resume")
  .option("--stream", "Stream events to stdout")
  .option("--json", "Emit events as JSONL on stdout")
  .option("--json-max-field <bytes>", `With --json: cut any string or array field of node.end, node.output, interrupt.raised and run.end larger than this (0 keeps everything)`, String(DEFAULT_EVENT_MAX_FIELD_BYTES))
  .option("--on-interrupt <policy>", "HITL policy: prompt|fail|approve|webhook", "fail")
  .option("--no-mcp-oauth", "Do not prompt for MCP OAuth on connect; fail if tokens are missing")
  .option("--fail-on-issues", "Exit 1 when the run recorded any issues")
  .option("--targets <file>", "Topology file (YAML/JSON) naming the workers that `runsOn` nodes may be placed on")
  .option("--cwd <dir>", "Working directory")
  .option("--workspace <dir>", "Execution workspace (original workspace required for legacy checkpoint recovery)")
  .option("--dry-run", "Answer every provider with a stand-in: no model calls, thinking ignored, schemas stubbed")
  .option("--dry-run-fixture <file>", "With --dry-run: YAML/JSON file of per-node outputs and gate answers")
  .action(async (
    graphPath: string,
    opts: {
      dryRun?: boolean;
      dryRunFixture?: string;
      targets?: string;
      input?: string[];
      thread?: string;
      stream?: boolean;
      json?: boolean;
      jsonMaxField?: string;
      onInterrupt?: "prompt" | "fail" | "approve" | "webhook";
      noMcpOauth?: boolean;
      failOnIssues?: boolean;
      cwd?: string;
      workspace?: string;
    },
  ) => {
    const cwd = opts.cwd ?? process.cwd();
    loadDotenvFromCwd(cwd);
    graphPath = await resolveCliGraphRef(graphPath, cwd);

    const { spec, diagnostics: loadDiags } = await loadGraph(graphPath, { cwd });
    if (!spec) {
      printDiagnostics(loadDiags, graphPath);
      throw Object.assign(new Error(`Failed to load graph: ${loadDiags[0]?.message ?? graphPath}`), {code:"GRAPH_LOAD_FAILED",exitCode:2});
    }

    const graphDir = path.dirname(path.resolve(cwd, graphPath));

    const imported = await loadGraphImports(spec, { cwd: graphDir });
    // Host checks see AGENT.md default tools as uses, as the run will.
    const hostView = await graphWithAgentDefaults(spec, { cwd: graphDir, agentAliases: imported.agentAliases });

    const lintDiags = [
      ...validateSpec(spec, { registry: imported.registry }),
      ...memoryHostDiagnostics(spec, { memoryBackends: CLI_MEMORY_BACKENDS, hostName: "flowgraph CLI" }),
      ...hostSupportDiagnostics(spec, { hostName: "flowgraph CLI" }),
      // A dry run connects to no MCP server (its hub lists tool names from the graph), so a
      // server this host cannot reach is a warning then, not a reason to refuse the run.
      ...dryRunMcpSeverity(
        mcpHostDiagnostics(await mcpHostView(spec, { cwd: graphDir, agentAliases: imported.agentAliases }), { hostName: "flowgraph CLI" }),
        opts.dryRun === true,
      ),
    ];
    const fatalDiags = uniqueDiagnostics([...loadDiags, ...lintDiags]).filter(isError);
    if (fatalDiags.length > 0) {
      printError("Graph has errors:");
      printDiagnostics(fatalDiags, graphPath);
      throw Object.assign(new Error(`Graph validation failed: ${fatalDiags[0]?.message ?? "invalid graph"}`), {code:"GRAPH_VALIDATION_FAILED",exitCode:2});
    }
    const hostWarnings = lintDiags.filter((d) => d.severity === "warning" && (d.code === "TRIGGERS_HOST_UNSUPPORTED" || dryRunDowngraded.has(d)));
    if (hostWarnings.length) printDiagnostics(hostWarnings, graphPath);

    const preflight = await preflightGraphSkills(hostView, {
      cwd: graphDir,
      skillAliases: imported.skillAliases,
    });
    if (!preflight.ok) {
      printError("Skill preflight failed — fix environment before running:");
      if (preflight.report) console.error(preflight.report);
      else printDiagnostics(preflight.diagnostics, graphPath);
      throw Object.assign(new Error(preflight.diagnostics[0]?.message ?? "SKILL_PREFLIGHT_FAILED"), {code:"SKILL_PREFLIGHT_FAILED",exitCode:2});
    }
    const agentPreflight = await preflightGraphAgents(spec, {
      cwd: graphDir,
      agentAliases: imported.agentAliases,
    });
    if (!agentPreflight.ok) {
      printError("Agent preflight failed — fix agent definitions before running:");
      printDiagnostics(agentPreflight.diagnostics, graphPath);
      throw Object.assign(new Error(agentPreflight.diagnostics[0]?.message ?? "AGENT_PREFLIGHT_FAILED"), {code:"AGENT_PREFLIGHT_FAILED",exitCode:2});
    }
    const reqPreflight = await preflightGraphRequires(spec, { cwd: graphDir });
    if (!reqPreflight.ok) {
      printError("Toolchain preflight failed — install missing binaries or set onMissingTool: skip:");
      printDiagnostics(reqPreflight.diagnostics, graphPath);
      throw Object.assign(new Error(reqPreflight.diagnostics[0]?.message ?? "TOOLCHAIN_PREFLIGHT_FAILED"), {code:"TOOLCHAIN_PREFLIGHT_FAILED",exitCode:2});
    }
    for (const d of reqPreflight.diagnostics.filter((x) => x.severity === "warning")) {
      if (opts.json) console.error(d.message); else printWarning(d.message);
    }

    // Parse --input flags and validate against declared `inputs` schema (fail fast)
    let rawInput: Record<string, unknown>;
    try {
      rawInput = await parseInputFlags(spec, opts.input ?? [], cwd);
      // Checked here to fail before preflight work. The text was decoded once, by declared type,
      // so compiled.run() checks these typed values as they are.
      resolveGraphInput(spec, rawInput);
    } catch (err) {
      if (isInputValidationError(err)) {
        printError(err.message);
        console.error("Pass values with --input key=value (or key=@file.json).");
        throw Object.assign(err,{code:"INPUT_INVALID",exitCode:1});
      }
      throw err;
    }

    // Build sinks
    const sinks = opts.json
      ? [sizeLimitedSink(consoleSink({ format: "json" }), parseMaxField(opts.jsonMaxField))]
      : opts.stream
        ? [consoleSink({ format: "pretty" })]
        : [];

    // A dry run never connects to MCP servers (no OAuth prompt either): compile gives it a stand-in hub.
    const mcpOpt: Awaited<ReturnType<typeof mcpHubForRun>> = opts.dryRun
      ? {}
      : await mcpHubForRun(
          spec,
          cwd,
          { json: opts.json, noMcpOauth: opts.noMcpOauth },
          (msg) => opts.json ? console.error(msg) : printInfo(msg),
        );
    if (opts.dryRunFixture && !opts.dryRun) {
      throw Object.assign(new Error("--dry-run-fixture needs --dry-run"), { code: "USAGE", exitCode: 2 });
    }
    const dryRun = opts.dryRun
      ? new DryRun(opts.dryRunFixture ? { fixturePath: path.resolve(cwd, opts.dryRunFixture) } : {})
      : undefined;
    const providers = dryRun ? [] : await buildProviders(spec, cwd);
    const checkpointOpts = await checkpointerOption(spec, { cwd, onNotice: (m) => (opts.json ? console.error(m) : printInfo(m)) });
    const savedWorkspace = opts.thread && checkpointOpts.checkpointer && typeof checkpointOpts.checkpointer === "object"
      ? await readThreadWorkspace(checkpointOpts.checkpointer, opts.thread)
      : undefined;
    const executionWorkspace = savedWorkspace ?? (opts.workspace !== undefined
      ? path.resolve(cwd, opts.workspace)
      : spec.runtime?.workspace ? resolveGraphWorkspace(spec, graphDir) : path.resolve(cwd));
    const localTools = await registerLocalTools(spec, cwd, { workspace: executionWorkspace });
    for (const w of localTools.warnings) {if(opts.json)console.error(w);else printWarning(w);}
    const sourceHash = await graphSourceHash(spec, graphDir);
    let placement: Awaited<ReturnType<typeof placementCompileOptions>> | undefined;
    if (opts.targets) {
      const targets = await loadTargetsFile(opts.targets, cwd);
      if (!targets.topology) {
        printError(`Invalid --targets file ${opts.targets}:`);
        printDiagnostics(targets.diagnostics, opts.targets);
        await closeMcpHub(mcpOpt.mcp);
        throw Object.assign(new Error("Invalid --targets file"),{code:"TARGETS_INVALID",exitCode:2});
      }
      placement = await placementCompileOptions(spec, targets.topology, {
        graphDir,
        subgraphAliases: imported.subgraphAliases,
        loadGraph,
      });
    }
    const continuations = continuationMailbox();
    let compiled;
    try {
      compiled = await compileGraph(spec, {
        hostName: "flowgraph CLI",
        cwd,
        graphPath,
        ...(opts.workspace !== undefined ? { workspace: opts.workspace } : {}),
        sinks,
        providers,
        ...(dryRun ? { dryRun } : {}),
        onWaitTimeout: continuations.publish,
        ...checkpointOpts,
        ...mcpOpt,
        ...(placement ? { placement } : {}),
      });
    } catch (err) {
      if (err instanceof PlacementUnsatisfiedError) {
        printError(err.message);
        await closeMcpHub(mcpOpt.mcp);
        throw Object.assign(err,{code:"PLACEMENT_UNSATISFIED",exitCode:2});
      }
      throw err;
    }
    // Where each placed node will run, before anything starts (stderr under --json keeps stdout JSONL).
    for (const line of placementLines(compiled.placements)) {
      if (opts.json) console.error(line);
      else printInfo(line);
    }

    if (!opts.json && !opts.stream) {
      printBanner(`Running ${spec.metadata.name}`);
    }

    const policy = opts.onInterrupt ?? "fail";
    const runOpts: RunOptions = { input: rawInput, onInterrupt: policy };
    if (opts.thread !== undefined) runOpts.threadId = opts.thread;
    // Record the graph this thread starts on, so `flowgraph resume` can tell when it changed.
    if (opts.thread?.trim()) await recordGraphSource(executionWorkspace, opts.thread, path.resolve(cwd, graphPath), sourceHash);
    if (policy === "prompt") runOpts.resolveInterrupt = promptResolver;
    let result;
    try {
      result = await withCtrlC(opts.json, async (signal) => {
        const initial = await compiled.run({ ...runOpts, signal });
        if (!opts.thread?.trim() && initial.threadId) await recordGraphSource(executionWorkspace, initial.threadId, path.resolve(cwd, graphPath), sourceHash);
        if (!opts.json && initial.status === "interrupted" && webhookUrlFromInterrupts(initial.interrupts)) reportInterrupts(initial.interrupts, initial.threadId);
        return awaitAutomaticContinuations(initial, continuations, (threadId) => compiled.getState(threadId, { applyWaitTimeouts: false }), signal);
      });
      reportRunResult(result, {...opts,durableCheckpoint: spec.runtime?.checkpoint?.enabled !== false && ["sqlite","postgres"].includes(spec.runtime?.checkpoint?.backend ?? "memory")});
    } finally {
      await closeWebhookServers();
      await closeMcpHub(mcpOpt.mcp);
    }
  });

// ---------------------------------------------------------------------------
// resume
// ---------------------------------------------------------------------------
program
  .command("resume <graph>")
  .description("Resume an interrupted run on a given thread")
  .requiredOption("--thread <id>", "Thread ID to resume")
  .option("--list", "List pending interrupts for the thread and exit")
  .option("--resume <json>", "Resume value passed to the interrupt (JSON). When several interrupts are pending, a map keyed by interrupt id")
  .option("--from <checkpointId>", "Resume from a historical checkpoint id")
  .option("--actor <name>", "Who is answering; recorded (unverified) with the time in the thread's gate history")
  .option("--replay-workspace <dir>", "Separate output workspace for historical side effects")
  .option("--require-same-graph", "Refuse to resume when the graph or a file it uses changed since the thread started")
  .option("--stream", "Stream events to stdout")
  .option("--json", "Emit events as JSONL on stdout")
  .option("--json-max-field <bytes>", `With --json: cut any string or array field of node.end, node.output, interrupt.raised and run.end larger than this (0 keeps everything)`, String(DEFAULT_EVENT_MAX_FIELD_BYTES))
  .option("--on-interrupt <policy>", "HITL policy if it interrupts again: prompt|fail|approve|webhook", "fail")
  .option("--no-mcp-oauth", "Do not prompt for MCP OAuth on connect; fail if tokens are missing")
  .option("--fail-on-issues", "Exit 1 when the run recorded any issues")
  .option("--cwd <dir>", "Working directory")
  .option("--workspace <dir>", "Execution workspace (original workspace required for legacy checkpoint recovery)")
  .action(async (
    graphPath: string,
    opts: {
      thread: string;
      list?: boolean;
      resume?: string;
      from?: string;
      actor?: string;
      replayWorkspace?: string;
      requireSameGraph?: boolean;
      stream?: boolean;
      json?: boolean;
      jsonMaxField?: string;
      onInterrupt?: "prompt" | "fail" | "approve" | "webhook";
      noMcpOauth?: boolean;
      failOnIssues?: boolean;
      cwd?: string;
      workspace?: string;
    },
  ) => {
    const cwd = opts.cwd ?? process.cwd();
    loadDotenvFromCwd(cwd);
    graphPath = await resolveCliGraphRef(graphPath, cwd);
    const { spec, diagnostics: loadDiags } = await loadGraph(graphPath, { cwd });
    if (!spec) {
      printDiagnostics(loadDiags, graphPath);
      throw Object.assign(new Error(`Failed to load graph: ${loadDiags[0]?.message ?? graphPath}`), {code:"GRAPH_LOAD_FAILED",exitCode:2});
    }

    const graphDir = path.dirname(path.resolve(cwd, graphPath));
    const imported = await loadGraphImports(spec, { cwd: graphDir });
    const hostView = await graphWithAgentDefaults(spec, { cwd: graphDir, agentAliases: imported.agentAliases });
    const preflight = await preflightGraphSkills(hostView, {
      cwd: graphDir,
      skillAliases: imported.skillAliases,
    });
    if (!preflight.ok) {
      printError("Skill preflight failed:");
      if (preflight.report) console.error(preflight.report);
      else printDiagnostics(preflight.diagnostics, graphPath);
      throw Object.assign(new Error(preflight.diagnostics[0]?.message ?? "SKILL_PREFLIGHT_FAILED"), {code:"SKILL_PREFLIGHT_FAILED",exitCode:2});
    }
    const agentPreflight = await preflightGraphAgents(spec, {
      cwd: graphDir,
      agentAliases: imported.agentAliases,
    });
    if (!agentPreflight.ok) {
      printError("Agent preflight failed:");
      printDiagnostics(agentPreflight.diagnostics, graphPath);
      throw Object.assign(new Error(agentPreflight.diagnostics[0]?.message ?? "AGENT_PREFLIGHT_FAILED"), {code:"AGENT_PREFLIGHT_FAILED",exitCode:2});
    }
    const reqPreflight = await preflightGraphRequires(spec, { cwd: graphDir });
    if (!reqPreflight.ok) {
      printError("Toolchain preflight failed:");
      printDiagnostics(reqPreflight.diagnostics, graphPath);
      throw Object.assign(new Error(reqPreflight.diagnostics[0]?.message ?? "TOOLCHAIN_PREFLIGHT_FAILED"), {code:"TOOLCHAIN_PREFLIGHT_FAILED",exitCode:2});
    }

    let resumeValue: unknown;
    if (opts.resume !== undefined) {
      try { resumeValue = JSON.parse(opts.resume) as unknown; }
      catch { resumeValue = opts.resume; }
    }

    const sinks = opts.json
      ? [sizeLimitedSink(consoleSink({ format: "json" }), parseMaxField(opts.jsonMaxField))]
      : opts.stream
        ? [consoleSink({ format: "pretty" })]
        : [];

    const mcpOpt = await mcpHubForRun(
      spec,
      cwd,
      { json: opts.json, noMcpOauth: opts.noMcpOauth },
      (msg) => opts.json ? console.error(msg) : printInfo(msg),
    );
    const providers = await buildProviders(spec, cwd);
    const checkpointOpts = await checkpointerOption(spec, { cwd, onNotice: (m) => (opts.json ? console.error(m) : printInfo(m)) });
    const savedWorkspace = checkpointOpts.checkpointer && typeof checkpointOpts.checkpointer === "object"
      ? await readThreadWorkspace(checkpointOpts.checkpointer, opts.thread, opts.from ? { checkpointId: opts.from } : {})
      : undefined;
    const executionWorkspace = opts.replayWorkspace ? path.resolve(cwd, opts.replayWorkspace) : savedWorkspace ?? (opts.workspace !== undefined
      ? path.resolve(cwd, opts.workspace)
      : spec.runtime?.workspace ? resolveGraphWorkspace(spec, graphDir) : path.resolve(cwd));
    const localTools = await registerLocalTools(spec, cwd, { workspace: executionWorkspace });
    for (const w of localTools.warnings) {if(opts.json)console.error(w);else printWarning(w);}
    const sourceHash = await graphSourceHash(spec, graphDir);
    const sourceCheck = await checkGraphSource(executionWorkspace, opts.thread, sourceHash);
    if (sourceCheck.status === "changed" && !opts.list) {
      const message = graphChangedMessage(opts.thread, sourceCheck);
      if (opts.requireSameGraph) {
        throw Object.assign(new Error(message.replace("Resuming on the current graph; a node it no longer has cannot continue.", "Restore the graph or resume without --require-same-graph.")), { code: "GRAPH_CHANGED_SINCE_START", exitCode: 2 });
      }
      if (opts.json) console.error(message); else printWarning(message);
    }
    const continuations = continuationMailbox();
    const compiled = await compileGraph(spec, {
      hostName: "flowgraph CLI",
      cwd,
      graphPath,
      ...(opts.workspace !== undefined ? { workspace: opts.workspace } : {}),
      sinks,
      providers,
      onWaitTimeout: continuations.publish,
      ...checkpointOpts,
      ...mcpOpt,
    });

    const snap = await compiled.getState(opts.thread, { applyWaitTimeouts: false });
    if (!snap) {
      await closeMcpHub(mcpOpt.mcp);
      throw Object.assign(new Error(`No checkpoint found for thread "${opts.thread}". Use a durable checkpoint backend (sqlite or postgres).`), {code:"THREAD_NOT_FOUND",exitCode:2});
    }

    if (opts.list) {
      const listed = serializePendingInterrupts(opts.thread, snap.interrupts);
      if (opts.json) {
        console.log(JSON.stringify(listed, null, 2));
      } else {
        if (listed.interrupts.length === 0) {
          printInfo(`No pending interrupts for thread "${opts.thread}".`);
          if (snap.next.length > 0) {
            printInfo(`Next nodes: ${snap.next.join(", ")}`);
          }
        } else {
          printInfo(`Pending interrupts for thread "${opts.thread}":`);
          for (const it of snap.interrupts) {
            printInfo(`  • ${it.id} [${it.kind ?? "approval"}] ${formatInterruptReason(it, "")}`);
            if (it.choices?.length) {
              for (const [i, c] of it.choices.entries()) {
                printInfo(`      ${i + 1}. ${c}`);
              }
            }
          }
        }
      }
      await closeMcpHub(mcpOpt.mcp);
      process.exit(0);
    }

    if (!opts.json && !opts.stream) printBanner(`Resuming ${spec.metadata.name} (thread ${opts.thread})`);
    // From here the thread runs on this graph; later resumes compare against it.
    // Every resume adds a segment with the hash it ran on, changed or not.
    if (!opts.from) await recordGraphSource(executionWorkspace, opts.thread, path.resolve(cwd, graphPath), sourceHash, "resume");

    const policy = opts.onInterrupt ?? "fail";
    const resumeOpts: ResumeOptions = { threadId: opts.thread, resume: resumeValue, onInterrupt: policy, ...(sourceCheck.status === "changed" ? { graphChanged: { recordedAt: sourceCheck.recordedAt, startedHash: sourceCheck.startedHash, currentHash: sourceCheck.currentHash, ...(sourceCheck.originalHash ? { originalHash: sourceCheck.originalHash } : {}), graphPath: path.resolve(cwd, graphPath), message: graphChangedMessage(opts.thread, sourceCheck) } } : {}), ...(opts.actor ? { actor: opts.actor } : {}), ...(opts.replayWorkspace?{replayWorkspace:path.resolve(cwd,opts.replayWorkspace)}:{}) };
    if (policy === "prompt") resumeOpts.resolveInterrupt = promptResolver;
    let result;
    try {
      result = await withCtrlC(opts.json, async (signal) => {
        const initial = await (opts.from
          ? compiled.resumeFrom({ ...resumeOpts, signal, checkpointId: opts.from })
          : compiled.resume({ ...resumeOpts, signal }));
        if (!opts.json && initial.status === "interrupted" && webhookUrlFromInterrupts(initial.interrupts)) reportInterrupts(initial.interrupts, initial.threadId);
        return awaitAutomaticContinuations(initial, continuations, (threadId) => compiled.getState(threadId, { applyWaitTimeouts: false }), signal);
      });
      reportRunResult(result, {...opts,durableCheckpoint: spec.runtime?.checkpoint?.enabled !== false && ["sqlite","postgres"].includes(spec.runtime?.checkpoint?.backend ?? "memory")});
    } catch(err) {
      if ((err as {code?:string}).code === "RESUME_VALUE_REQUIRED") {
        (err as Error).message=`Thread "${opts.thread}" needs an answer. Pass --resume false or --resume null to deny, or --resume '<answer-json>'. Pending interrupt ids: ${snap.interrupts.map(it=>it.id).join(", ")}. Use --list to inspect gate payloads.`;
      }
      throw err;
    } finally {
      await closeWebhookServers();
      await closeMcpHub(mcpOpt.mcp);
    }
  });

// ---------------------------------------------------------------------------
// mcp — inspect MCP servers declared in a graph
// ---------------------------------------------------------------------------
const mcpCmd = program
  .command("mcp")
  .description("Inspect MCP servers declared in a graph spec");

mcpCmd
  .command("tools <graph>")
  .description("List tools exposed by each mcpServers entry")
  .option("--cwd <dir>", "Working directory")
  .option("--no-mcp-oauth", "Do not prompt for MCP OAuth on connect; fail if tokens are missing")
  .action(async (graphPath: string, opts: { cwd?: string; noMcpOauth?: boolean }) => {
    const cwd = opts.cwd ?? process.cwd();
    const { spec, diagnostics: loadDiags } = await loadGraph(graphPath, { cwd });
    if (!spec) {
      printDiagnostics(loadDiags, graphPath);
      throw Object.assign(new Error(`Failed to load graph: ${loadDiags[0]?.message ?? graphPath}`), {code:"GRAPH_LOAD_FAILED",exitCode:2});
    }
    if (!spec.mcpServers || Object.keys(spec.mcpServers).length === 0) {
      printInfo("No mcpServers declared in this graph.");
      return;
    }
    const mcpOpt = await mcpHubForRun(
      spec,
      cwd,
      { noMcpOauth: opts.noMcpOauth },
      (msg) => printInfo(msg),
    );
    if (!mcpOpt.mcp) {
      printError("Could not create MCP hub.");
      process.exit(2);
    }
    try {
      for (const server of Object.keys(spec.mcpServers)) {
        console.log(pc.bold(`\n${server}`));
        const tools = await mcpOpt.mcp.listTools(server);
        if (tools.length === 0) {
          console.log("  (no tools)");
          continue;
        }
        for (const t of tools) {
          const desc = t.description ? ` — ${t.description}` : "";
          console.log(`  ${pc.cyan(t.name)}${desc}`);
        }
      }
    } finally {
      await closeWebhookServers();
      await closeMcpHub(mcpOpt.mcp);
    }
  });

const mcpAuthCmd = mcpCmd.command("auth").description("OAuth 2.1 for remote MCP servers");

mcpAuthCmd
  .command("login <graph> <server>")
  .description("Complete OAuth 2.1 browser consent for a remote MCP server")
  .option("--cwd <dir>", "Working directory")
  .option("--no-open", "Print the authorization URL instead of opening a browser")
  .action(async (
    graphPath: string,
    serverName: string,
    opts: { cwd?: string; open?: boolean },
  ) => {
    const cwd = opts.cwd ?? process.cwd();
    const { spec, diagnostics: loadDiags } = await loadGraph(graphPath, { cwd });
    if (!spec) {
      printDiagnostics(loadDiags, graphPath);
      throw Object.assign(new Error(`Failed to load graph: ${loadDiags[0]?.message ?? graphPath}`), {code:"GRAPH_LOAD_FAILED",exitCode:2});
    }

    try {
      printBanner(`OAuth login: ${serverName}`);
      const result = await loginMcpServer(spec, serverName, cwd, {
        openBrowser: opts.open !== false,
        onRedirect: (url) => printInfo(`Authorization URL: ${url.toString()}`),
      });
      printSuccess(`Connected to "${result.serverName}"`);
      printInfo(`Tokens saved: ${result.storePath}`);
      if (result.hasRefreshToken) printInfo("Refresh token stored — future runs will auto-refresh.");
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

mcpAuthCmd
  .command("status <graph> [server]")
  .description("Show OAuth token status for MCP servers in a graph")
  .option("--cwd <dir>", "Working directory")
  .action(async (graphPath: string, serverName: string | undefined, opts: { cwd?: string }) => {
    const cwd = opts.cwd ?? process.cwd();
    const { spec, diagnostics: loadDiags } = await loadGraph(graphPath, { cwd });
    if (!spec) {
      printDiagnostics(loadDiags, graphPath);
      throw Object.assign(new Error(`Failed to load graph: ${loadDiags[0]?.message ?? graphPath}`), {code:"GRAPH_LOAD_FAILED",exitCode:2});
    }

    const rows = await mcpOAuthStatus(spec, cwd, serverName);
    if (rows.length === 0) {
      printInfo("No OAuth-configured HTTP MCP servers in this graph.");
      return;
    }
    for (const row of rows) {
      const status = row.connected ? pc.green("connected") : pc.yellow("not connected");
      console.log(`${pc.bold(row.server)}: ${status}`);
      console.log(`  store: ${row.storePath}`);
      if (row.hasRefreshToken) console.log("  refresh token: yes");
    }
  });

mcpAuthCmd
  .command("logout <graph> <server>")
  .description("Clear stored OAuth tokens for an MCP server")
  .option("--cwd <dir>", "Working directory")
  .action(async (graphPath: string, serverName: string, opts: { cwd?: string }) => {
    const cwd = opts.cwd ?? process.cwd();
    const { spec, diagnostics: loadDiags } = await loadGraph(graphPath, { cwd });
    if (!spec) {
      printDiagnostics(loadDiags, graphPath);
      throw Object.assign(new Error(`Failed to load graph: ${loadDiags[0]?.message ?? graphPath}`), {code:"GRAPH_LOAD_FAILED",exitCode:2});
    }

    try {
      await logoutMcpServer(spec, serverName, cwd);
      printSuccess(`Cleared OAuth session for "${serverName}".`);
    } catch (err) {
      printError(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

// ---------------------------------------------------------------------------
// graph (inspect)
// ---------------------------------------------------------------------------
program
  .command("graph <graphPath>")
  .description("Inspect a graph (topology)")
  .option("--format <format>", "Output format: ascii|mermaid|json", "ascii")
  .action(async (graphPath: string, opts: { format?: string }) => {
    const { spec, diagnostics } = await loadGraph(graphPath);
    if (!spec) { printDiagnostics(diagnostics, graphPath); process.exit(2); }

    if (opts.format === "json") {
      console.log(JSON.stringify({ metadata: spec.metadata, nodes: spec.nodes.map((n) => ({ id: n.id, type: n.type })), edges: spec.edges }, null, 2));
    } else if (opts.format === "mermaid") {
      console.log(toMermaid(spec));
    } else {
      console.log(toAscii(spec));
    }
  });

// ---------------------------------------------------------------------------
// schema — emit the Graph JSON Schema (for editor autocomplete / CI)
// ---------------------------------------------------------------------------
program
  .command("schema")
  .description("Print the flowgraph Graph JSON Schema (for editor autocomplete)")
  .option("--out <file>", "Write to a file instead of stdout")
  .action(async (opts: { out?: string }) => {
    const schema = generateJsonSchema();
    const json = JSON.stringify(schema, null, 2);
    if (opts.out) {
      const dest = path.resolve(process.cwd(), opts.out);
      await fs.writeFile(dest, json + "\n", "utf-8");
      printSuccess(`Wrote JSON Schema to ${opts.out}`);
      printInfo("Tip: add a header to your YAML for editor autocomplete:");
      printInfo(`  # yaml-language-server: $schema=${opts.out}`);
    } else {
      console.log(json);
    }
  });

// ---------------------------------------------------------------------------
// new / init — scaffold a starter graph from a template
// ---------------------------------------------------------------------------
const scaffold = async (
  name: string,
  opts: { template?: string; dir?: string },
): Promise<void> => {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) {
    printError(`Graph name "${name}" must be kebab-case (e.g. my-graph).`);
    process.exit(2);
  }
  const templateName = opts.template ?? "hello";
  const result = templateFor(templateName, name);
  if (!result) {
    printError(`Unknown template "${templateName}". Available: ${listTemplates().join(", ")}.`);
    process.exit(2);
  }
  const dir = path.resolve(process.cwd(), opts.dir ?? ".");
  await fs.mkdir(dir, { recursive: true });

  const resolvedPaths = result.files.map((f) => path.join(dir, f.path));
  for (const dest of resolvedPaths) {
    try {
      await fs.access(dest);
      printError(`File already exists: ${dest}`);
      process.exit(1);
    } catch {
      /* does not exist — ok */
    }
  }

  for (const file of result.files) {
    const dest = path.join(dir, file.path);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, file.content, { flag: "wx" });
  }

  const graphRel = path.relative(process.cwd(), path.join(dir, result.graphFile));
  printSuccess(`Created ${result.files.length} file(s) (template: ${templateName})`);
  for (const file of result.files) {
    printInfo(`  ${path.relative(process.cwd(), path.join(dir, file.path))}`);
  }
  printInfo(`Next: flowgraph validate ${graphRel}`);
  printInfo(`      flowgraph run ${graphRel} --stream --input 'name=World'`);
};

program
  .command("new <name>")
  .description("Scaffold a new graph from a template")
  .option("--template <t>", `Template: ${listTemplates().join("|")}`, "hello")
  .option("--dir <dir>", "Target directory", ".")
  .action(scaffold);

program
  .command("init <name>")
  .description("Alias for `new` — scaffold a new graph from a template")
  .option("--template <t>", `Template: ${listTemplates().join("|")}`, "hello")
  .option("--dir <dir>", "Target directory", ".")
  .action(scaffold);

// ---------------------------------------------------------------------------
// migrate — upgrade a graph spec toward the current apiVersion
// ---------------------------------------------------------------------------
program
  .command("migrate <graph>")
  .description("Migrate a graph spec toward the current apiVersion (flowgraph/v1)")
  .option("--write", "Write changes back to the file (otherwise dry-run)")
  .action(async (graphPath: string, opts: { write?: boolean }) => {
    const resolved = path.resolve(process.cwd(), graphPath);
    let raw: string;
    try { raw = await fs.readFile(resolved, "utf-8"); }
    catch { printError(`Cannot read ${graphPath}`); process.exit(2); }

    let result: ReturnType<typeof migrateSpec>;
    try {
      result = migrateSpec(raw);
    } catch (err) {
      printError(`Cannot migrate ${graphPath}: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    const { changed, output, notes, manual } = result;
    for (const note of notes) printInfo(`  • ${note}`);
    for (const item of manual) printWarning(`  • needs a decision: ${item}`);
    if (!changed) {
      printSuccess(`${graphPath} is already up to date (flowgraph/v1).`);
      return;
    }
    if (opts.write) {
      await fs.writeFile(resolved, output, "utf-8");
      printSuccess(`Migrated ${graphPath} in place.`);
    } else {
      printWarning("Dry run — re-run with --write to apply. Proposed result:");
      console.log(output);
    }
  });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * `--input key=value` text is decoded once, by the type the graph declares for the key.
 * `key=@file.json` is already JSON: the parsed value is used as it is.
 */
async function parseInputFlags(
  spec: import("@flowgraph/spec").GraphSpec,
  flags: string[],
  cwd: string,
): Promise<Record<string, unknown>> {
  const text: Record<string, string> = {};
  const files: Record<string, unknown> = {};
  for (const flag of flags) {
    const eq = flag.indexOf("=");
    if (eq < 0) continue;
    const key = flag.slice(0, eq);
    const val = flag.slice(eq + 1);
    if (val.startsWith("@")) {
      const filePath = path.resolve(cwd, val.slice(1));
      const raw = await fs.readFile(filePath, "utf-8");
      files[key] = JSON.parse(raw) as unknown;
    } else {
      text[key] = val;
    }
  }
  return { ...decodeCliInput(spec, text), ...files };
}

function toMermaid(spec: import("@flowgraph/spec").GraphSpec): string {
  const lines = ["graph TD"];
  for (const edge of graphEdges(spec)) {
    const from = edge.from === "START" ? "START([START])" : edge.from;
    const to = edge.to === "END" ? "END([END])" : edge.to;
    lines.push(`  ${from} -->${edge.label ? `|${edge.label}|` : ""} ${to}`);
  }
  return lines.join("\n");
}

function toAscii(spec: import("@flowgraph/spec").GraphSpec): string {
  const lines: string[] = [];
  lines.push(pc.bold(`Graph: ${spec.metadata.name}`));
  lines.push("");
  lines.push(pc.dim("Nodes:"));
  for (const n of spec.nodes) {
    lines.push(`  ${pc.cyan(n.id)} [${n.type}]${n.name ? ` — ${n.name}` : ""}`);
  }
  lines.push("");
  lines.push(pc.dim("Edges:"));
  for (const edge of graphEdges(spec)) {
    lines.push(`  ${edge.from} → ${edge.to}${edge.label ? ` (${edge.label})` : ""}`);
  }
  return lines.join("\n");
}

export { program };

const DRY_RUN_MCP_NOTE = "(dry run: MCP is not connected, so this does not stop the run)";

/** The MCP host errors a dry run can ignore: it connects to no server, so an unknown one cannot fail it. */
const DRY_RUN_MCP_CODES: ReadonlySet<string> = new Set(["MCP_SERVER_UNKNOWN", "MCP_CONNECTOR_UNKNOWN"]);
/** Diagnostics `dryRunMcpSeverity` turned into warnings, so the run prints them. */
const dryRunDowngraded = new WeakSet<Diagnostic>();

/** In a dry run, the MCP host errors in DRY_RUN_MCP_CODES become warnings. Any other error stays one. */
function dryRunMcpSeverity(diagnostics: Diagnostic[], dryRun: boolean): Diagnostic[] {
  if (!dryRun) return diagnostics;
  return diagnostics.map((d) => {
    if (d.severity !== "error" || !d.code || !DRY_RUN_MCP_CODES.has(d.code)) return d;
    const warning: Diagnostic = { ...d, severity: "warning", message: `${d.message} ${DRY_RUN_MCP_NOTE}` };
    dryRunDowngraded.add(warning);
    return warning;
  });
}
