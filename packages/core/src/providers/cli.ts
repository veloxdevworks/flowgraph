/**
 * Local CLI agent provider — shells out to Claude Code / Cursor / Codex / Grok.
 *
 * Single-shot (prompt → text response). Tool calls run in the CLI's own agent
 * loop; flowgraph does not mediate them. What the CLI can take is passed on:
 * effort (Claude, Codex, Grok), builtin tools as an allow-list and the graph's
 * MCP servers (Claude). What it cannot honor (a sandbox profile, the other
 * `with.thinking` fields) is ignored with a lint warning, unless the provider
 * is `strict`, which refuses those nodes instead.
 */

import { execFile as execFileCb, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { McpServerLaunch } from "../mcp/types.js";
import { currentEnvironment } from "../environment.js";
import { cliProviderEnv } from "../runtime/child-env.js";
import { assertEnvNameReadable } from "../runtime/secret-scope.js";
import { observeSecret } from "../runtime/secret-redaction.js";
import {
  defineProvider,
  type AgentRequest,
  type AgentResult,
  type AgentThinking,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderRunContext,
  type ToolSpec,
} from "./types.js";
import { effectiveModel } from "./model-choice.js";

const execFile = promisify(execFileCb);
const DEFAULT_CLI_TIMEOUT_MS = 300_000;

export type CliVendor = "claude" | "cursor" | "codex" | "grok";

const DEFAULT_BINARIES: Record<CliVendor, string> = {
  claude: "claude",
  /**
   * Prefer `cursor-agent` — bare `agent` collides with Grok Build's PATH alias
   * (`~/.grok/bin/agent`), which often wins over Cursor's `agent` symlink.
   */
  cursor: "cursor-agent",
  codex: "codex",
  grok: "grok",
};

/** Binaries to probe for a vendor (first hit wins). */
function binaryCandidatesFor(vendor: CliVendor): string[] {
  if (vendor === "cursor") {
    // Unambiguous name first; bare `agent` only if fingerprint confirms Cursor.
    return ["cursor-agent", "agent"];
  }
  return [DEFAULT_BINARIES[vendor]];
}

export interface CliProviderOptions {
  name: string;
  vendor: CliVendor;
  model?: string;
  cwd?: string;
  /** Override the binary name/path (defaults per vendor). */
  binary?: string;
  /**
   * Wall-clock limit for one CLI invocation (default five minutes). 0 means no
   * limit of its own; the node's `timeout` and run cancellation still apply.
   */
  timeoutMs?: number;
  /**
   * Refuse nodes whose sandbox profile or `with.thinking` fields the CLI cannot
   * honor (the behavior before best-effort). Default false: run them without.
   */
  strict?: boolean;
  /**
   * Extra environment for the CLI process (for example a token such as XAI_API_KEY). The process
   * otherwise gets only an allowlist of the host environment: see cliProviderEnv.
   */
  env?: Record<string, string>;
  /**
   * Host variables the CLI process inherits by name (`providers.<name>.inheritEnv`), such as
   * AWS_* for Claude Code on Bedrock or GH_TOKEN for its tools. A name that is a secret (by its
   * name or because the host resolved it as one) must be in the running graph's `secrets:`, and
   * a declared one is redacted; node policy `blockSecrets` applies.
   */
  inheritEnv?: readonly string[];
  /** The provider's `apiKeyEnv` (a CLI fallback): passed to the CLI even when host-resolved. */
  apiKeyEnv?: string;
  /** Injected for tests. */
  execFileFn?: typeof execFile;
  /** Injected for tests. */
  detectFn?: (binary: string) => Promise<boolean>;
}

export function defaultBinaryFor(vendor: CliVendor): string {
  return DEFAULT_BINARIES[vendor];
}

/** Map a non-cli provider kind/vendor to a local CLI vendor when possible. */
export function cliVendorForProviderKind(
  kind: string,
  vendor?: string,
): CliVendor | undefined {
  if (kind === "cli") {
    if (vendor === "claude" || vendor === "cursor" || vendor === "codex" || vendor === "grok") {
      return vendor;
    }
    return undefined;
  }
  if (kind === "claude") return "claude";
  if (kind === "cursor") return "cursor";
  if (kind === "codex") return "codex";
  if (kind === "langchain") {
    if (vendor === "openai") return "codex";
    if (vendor === "xai") return "grok";
    if (vendor === "anthropic") return "claude";
  }
  return undefined;
}

/** Env var that the SDK-based provider for this kind would require. */
export function apiKeyEnvForProviderKind(kind: string, vendor?: string): string | undefined {
  if (kind === "claude") return "ANTHROPIC_API_KEY";
  if (kind === "cursor") return "CURSOR_API_KEY";
  if (kind === "codex") return "CODEX_API_KEY";
  if (kind === "langchain") {
    switch (vendor) {
      case "anthropic":
        return "ANTHROPIC_API_KEY";
      case "google":
        return "GOOGLE_API_KEY";
      case "xai":
        return "XAI_API_KEY";
      case "ollama":
        return undefined;
      case "openai":
      default:
        return "OPENAI_API_KEY";
    }
  }
  return undefined;
}

/**
 * CLI settings for a `providers:` entry: top-level on `kind: cli`, under
 * `cliFallback` on the kinds a host may run through a local CLI.
 */
export interface CliFallbackSettings {
  strict?: boolean;
  timeoutMs?: number;
  binary?: string;
  /** Host variables the CLI inherits by name; pass to createCliProvider as `inheritEnv`. */
  inheritEnv?: string[];
  /** The provider's `apiKeyEnv` (not on `kind: cli`); pass to createCliProvider as `apiKeyEnv`. */
  apiKeyEnv?: string;
}

export function cliFallbackOptions(cfg: unknown): CliFallbackSettings {
  if (!cfg || typeof cfg !== "object") return {};
  const c = cfg as Record<string, unknown>;
  const raw = c["kind"] === "cli" ? c : c["cliFallback"];
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: CliFallbackSettings = {};
  if (typeof src["strict"] === "boolean") out.strict = src["strict"];
  if (typeof src["timeoutMs"] === "number") out.timeoutMs = src["timeoutMs"];
  const binary = src["binary"] ?? (c["kind"] !== "cli" ? c["binary"] : undefined);
  if (typeof binary === "string" && binary) out.binary = binary;
  if (Array.isArray(src["inheritEnv"])) {
    const names = src["inheritEnv"].filter((n): n is string => typeof n === "string" && n.length > 0);
    if (names.length > 0) out.inheritEnv = names;
  }
  if (c["kind"] !== "cli" && typeof c["apiKeyEnv"] === "string" && c["apiKeyEnv"]) out.apiKeyEnv = c["apiKeyEnv"];
  return out;
}

export function hasApiKey(envName: string | undefined, env: NodeJS.ProcessEnv = currentEnvironment()): boolean {
  if (!envName) return false;
  const v = env[envName];
  return typeof v === "string" && v.trim().length > 0;
}

export async function detectLocalCli(
  vendorOrBinary: CliVendor | string,
  opts: {
    binary?: string;
    detectFn?: (binary: string) => Promise<boolean>;
    /** Injected for tests — used to fingerprint bare `agent` vs Grok. */
    helpFn?: (binary: string) => Promise<string>;
  } = {},
): Promise<{ ok: boolean; binary: string }> {
  const detect = opts.detectFn ?? checkBinOnPath;
  if (opts.binary) {
    const ok = await detect(opts.binary);
    return { ok, binary: opts.binary };
  }
  if (vendorOrBinary in DEFAULT_BINARIES) {
    const vendor = vendorOrBinary as CliVendor;
    const candidates = binaryCandidatesFor(vendor);
    for (const binary of candidates) {
      if (!(await detect(binary))) continue;
      if (
        vendor === "cursor" &&
        binary === "agent" &&
        !(await isCursorAgentBinary(binary, opts.helpFn))
      ) {
        continue;
      }
      return { ok: true, binary };
    }
    return { ok: false, binary: DEFAULT_BINARIES[vendor] };
  }
  const ok = await detect(vendorOrBinary);
  return { ok, binary: vendorOrBinary };
}

/**
 * Synchronous probe for hosts that cannot await (for example `validate()`).
 * Only unambiguous binary names are accepted, so Cursor's bare `agent` alias
 * (which needs a `--help` fingerprint) is skipped.
 */
export function detectLocalCliSync(
  vendor: CliVendor,
  opts: { detectFn?: (binary: string) => boolean } = {},
): { ok: boolean; binary: string } {
  const detect = opts.detectFn ?? checkBinOnPathSync;
  for (const binary of binaryCandidatesFor(vendor)) {
    if (vendor === "cursor" && binary === "agent") continue;
    if (detect(binary)) return { ok: true, binary };
  }
  return { ok: false, binary: DEFAULT_BINARIES[vendor] };
}

function checkBinOnPathSync(name: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function checkBinOnPath(name: string): Promise<boolean> {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    await execFile(cmd, [name]);
    return true;
  } catch {
    return false;
  }
}

/** True when `binary --help` looks like Cursor Agent (not Grok Build's `agent` alias). */
async function isCursorAgentBinary(
  binary: string,
  helpFn?: (binary: string) => Promise<string>,
): Promise<boolean> {
  try {
    const text =
      (await helpFn?.(binary)) ??
      (await execFile(binary, ["--help"], {
        timeout: 4000,
        maxBuffer: 256 * 1024,
      }).then(
        ({ stdout, stderr }) => `${stdout}\n${stderr}`,
        (err: unknown) => {
          // Some CLIs print help on stderr / non-zero exit — still usable.
          if (err && typeof err === "object" && "stdout" in err) {
            const e = err as { stdout?: string; stderr?: string };
            return `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
          }
          throw err;
        },
      ));
    if (/Grok Build/i.test(text)) return false;
    if (/Cursor Agent/i.test(text)) return true;
    return false;
  } catch {
    return false;
  }
}

/** Claude Code builtin tools that `--allowedTools` can name. */
export const CLAUDE_CLI_BUILTIN_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Bash",
  "Glob",
  "Grep",
  "WebSearch",
  "WebFetch",
  "NotebookEdit",
  "TodoWrite",
  "Task",
] as const;

/** The `with.thinking` fields each CLI maps onto a flag. */
const CLI_THINKING: Record<CliVendor, Array<keyof AgentThinking>> = {
  claude: ["effort"],
  codex: ["effort"],
  grok: ["effort"],
  cursor: [],
};

/**
 * What a local CLI provider for `vendor` supports. Flowgraph tools (functions,
 * skills, nodes) never reach a CLI; Claude also takes builtin tools and MCP
 * servers. Used by the adapter and by offline lint.
 */
export function cliProviderCapabilities(
  vendor: CliVendor,
  opts: { strict?: boolean | undefined; model?: string | undefined } = {},
): ProviderCapabilities {
  return {
    path: "cli",
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    imageInput: false,
    mcp: vendor === "claude",
    ...(vendor === "claude" ? { builtinTools: [...CLAUDE_CLI_BUILTIN_TOOLS] } : {}),
    thinking: [...CLI_THINKING[vendor]],
    sandboxProfiles: false,
    // The CLI runs its tools itself; `--permission-mode dontAsk` cannot ask a human.
    nativeToolGating: false,
    nativeTools: "always",
    bestEffort: opts.strict !== true,
    ...(opts.model ? { models: [opts.model] } : {}),
  };
}

interface CliCallOptions {
  model?: string | undefined;
  effort?: AgentThinking["effort"];
  allowedTools?: string[];
  mcpConfigPath?: string | undefined;
}

function buildArgs(vendor: CliVendor, prompt: string, call: CliCallOptions = {}): string[] {
  const { model, effort } = call;
  switch (vendor) {
    case "claude": {
      // `-p` skips Claude's workspace-trust dialog. `dontAsk` denies any tool
      // not pre-approved — there is no TTY after flowgraph hands off — so the
      // node's builtin and MCP tools go in `--allowedTools`.
      const args = ["-p", prompt, "--output-format", "json", "--permission-mode", "dontAsk"];
      if (model) args.push("--model", model);
      if (effort) args.push("--effort", effort);
      if (call.allowedTools?.length) args.push("--allowedTools", call.allowedTools.join(","));
      // `--allowedTools` only pre-approves. `--tools` limits the builtins offered
      // to the node's own ("" offers none); MCP tools are not builtins.
      if (call.allowedTools) args.push("--tools", call.allowedTools.filter((t) => !t.startsWith("mcp__")).join(","));
      if (call.mcpConfigPath) args.push("--mcp-config", call.mcpConfigPath, "--strict-mcp-config");
      return args;
    }
    case "cursor": {
      // `-p` is headless; Cursor still prompts to trust the cwd unless `--trust`
      // is set (Desktop/sidecar has no TTY to answer that dialog).
      const args = ["-p", "--trust", prompt];
      if (model) args.push("--model", model);
      return args;
    }
    case "codex": {
      const args = ["exec", "--skip-git-repo-check", prompt];
      if (model) args.push("-m", model);
      // Codex tops out at xhigh.
      if (effort) args.push("-c", `model_reasoning_effort="${effort === "max" ? "xhigh" : effort}"`);
      return args;
    }
    case "grok": {
      const args = ["-p", prompt];
      if (model) args.push("-m", model);
      if (effort) args.push("--effort", effort);
      return args;
    }
  }
}

/** `--allowedTools` entries for a Claude CLI call: builtins by name, MCP tools as mcp__server__tool. */
function claudeAllowedTools(tools: ToolSpec[], mcpServers: ReadonlySet<string>): string[] {
  const builtins = new Set<string>(CLAUDE_CLI_BUILTIN_TOOLS);
  const out: string[] = [];
  for (const tool of tools) {
    if ((tool.kind === "builtin" || tool.kind === "function") && builtins.has(tool.name)) {
      out.push(tool.name);
    } else if (tool.kind === "mcp" && tool.ref) {
      const slash = tool.ref.indexOf("/");
      const server = slash < 0 ? tool.ref : tool.ref.slice(0, slash);
      if (mcpServers.has(server)) out.push(`mcp__${server}__${tool.ref.slice(slash + 1)}`);
    }
  }
  return [...new Set(out)];
}

/** Claude's `--mcp-config` document for the servers a node's tools use. */
function claudeMcpConfig(servers: Record<string, McpServerLaunch>): string {
  const mcpServers: Record<string, unknown> = {};
  for (const [name, launch] of Object.entries(servers)) {
    mcpServers[name] =
      launch.type === "stdio"
        ? { type: "stdio", command: launch.command, args: launch.args ?? [], ...(launch.env ? { env: launch.env } : {}) }
        : { type: "http", url: launch.url, ...(launch.headers ? { headers: launch.headers } : {}) };
  }
  return JSON.stringify({ mcpServers });
}

function parseCliStdout(vendor: CliVendor, stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return "";

  // Claude JSON / Grok streaming-json: try to parse; fall back to raw text.
  if (vendor === "claude" || vendor === "grok") {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        // Claude Code JSON often has `result` or `content`
        if (typeof obj.result === "string") return obj.result;
        if (typeof obj.content === "string") return obj.content;
        return parsed;
      }
      return parsed;
    } catch {
      // Grok may emit NDJSON — take the last non-empty line that parses.
      const lines = trimmed.split("\n").filter((l) => l.trim());
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(lines[i]!) as unknown;
          if (parsed && typeof parsed === "object") {
            const obj = parsed as Record<string, unknown>;
            if (typeof obj.result === "string") return obj.result;
            if (typeof obj.content === "string") return obj.content;
            if (typeof obj.text === "string") return obj.text;
          }
          return parsed;
        } catch {
          /* keep scanning */
        }
      }
      return trimmed;
    }
  }

  return trimmed;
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

export function createCliProvider(options: CliProviderOptions): ProviderAdapter {
  const vendor = options.vendor;
  const runExec = options.execFileFn ?? execFile;
  const detectFn = options.detectFn;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error("CLI timeoutMs must be 0 (no limit) or a positive finite number");
  }

  return defineProvider({
    name: options.name,
    capabilities: cliProviderCapabilities(vendor, { strict: options.strict, model: options.model }),

    async run(req: AgentRequest, ctx: ProviderRunContext): Promise<AgentResult> {
      const detected = await detectLocalCli(vendor, {
        ...(options.binary ? { binary: options.binary } : {}),
        ...(detectFn ? { detectFn } : {}),
      });
      if (!detected.ok) {
        throw new Error(
          `Local CLI provider "${options.name}": binary "${detected.binary}" not found on PATH. ` +
            `Install the ${vendor} CLI or set providers.${options.name}.binary.`,
        );
      }
      const binary = detected.binary;
      // A secret inherited by name needs the running graph's own declaration and is redacted.
      for (const name of options.inheritEnv ?? []) {
        if (assertEnvNameReadable(ctx.node, name, `CLI provider "${options.name}" inheritEnv`)) {
          observeSecret(currentEnvironment()[name]);
        }
      }

      let prompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;
      if (req.schema) {
        prompt = `${prompt}\n\nRespond with JSON matching this schema:\n${JSON.stringify(req.schema)}`;
      }
      const model = effectiveModel(req, options.model);
      const effort = CLI_THINKING[vendor].includes("effort") ? req.thinking?.effort : undefined;

      // Tools: Claude takes builtins and MCP servers; nothing else reaches a CLI.
      const call: CliCallOptions = { model, effort };
      let tempDir: string | undefined;
      const passed: string[] = [];
      const dropped: string[] = [];
      if (vendor === "claude") {
        const launches: Record<string, McpServerLaunch> = {};
        for (const tool of req.tools) {
          if (tool.kind !== "mcp" || !tool.ref) continue;
          const server = tool.ref.split("/")[0]!;
          if (server in launches) continue;
          const launch = ctx.node.mcp?.launchConfig?.(server);
          if (launch) launches[server] = launch;
        }
        call.allowedTools = claudeAllowedTools(req.tools, new Set(Object.keys(launches)));
        if (Object.keys(launches).length > 0) {
          // A file, not argv: server headers and env can carry secrets.
          tempDir = await mkdtemp(join(tmpdir(), "flowgraph-cli-mcp-"));
          call.mcpConfigPath = join(tempDir, "mcp.json");
          await writeFile(call.mcpConfigPath, claudeMcpConfig(launches), { mode: 0o600 });
        }
        const allowed = new Set(call.allowedTools);
        for (const tool of req.tools) {
          const asClaude = tool.kind === "mcp" && tool.ref
            ? `mcp__${tool.ref.split("/")[0]}__${tool.ref.slice(tool.ref.indexOf("/") + 1)}`
            : tool.name;
          (allowed.has(asClaude) ? passed : dropped).push(tool.name);
        }
      } else {
        dropped.push(...req.tools.map((t) => t.name));
      }
      if (dropped.length > 0) {
        ctx.node.logger.warn(
          `[cli:${vendor}] provider "${options.name}" cannot give the CLI these tools: ${dropped.join(", ")}`,
        );
      }
      const args = buildArgs(vendor, prompt, call);
      const cwd = ctx.node.workspace ?? options.cwd;

      ctx.emit("step", {
        provider: options.name,
        path: "cli",
        vendor,
        binary,
        model,
        ...(effort ? { effort } : {}),
        ...(passed.length ? { tools: passed } : {}),
      });

      try {
        const execution = runExec(binary, args, {
          cwd,
          maxBuffer: 20 * 1024 * 1024,
          timeout: timeoutMs,
          signal: ctx.signal,
          env: cliProviderEnv(vendor, options.env, {
            ...(options.inheritEnv ? { inherit: options.inheritEnv } : {}),
            ...(options.apiKeyEnv ? { apiKeyEnv: options.apiKeyEnv } : {}),
          }),
        });
        // The prompt is in argv. Leaving execFile's stdin pipe open makes
        // non-interactive CLIs wait forever for additional input.
        execution.child?.stdin?.end();
        const { stdout, stderr } = await execution;
        if (stderr?.trim()) {
          ctx.node.logger.debug(`[cli:${vendor}] stderr: ${stderr.trim().slice(0, 500)}`);
        }
        let output = parseCliStdout(vendor, stdout);
        if (req.schema && typeof output === "string") {
          output = tryParseJson(output) ?? { text: output };
        }
        return {
          output,
          messages: [
            ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
            { role: "user" as const, content: req.prompt },
            {
              role: "assistant" as const,
              content: typeof output === "string" ? output : JSON.stringify(output),
            },
          ],
          steps: [{ type: "message", text: typeof output === "string" ? output : JSON.stringify(output) }],
          stopReason: "done",
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const detail = (err as { killed?: boolean; signal?: string })?.killed && (err as { signal?: string }).signal === "SIGTERM"
          ? `timed out after ${timeoutMs}ms (set timeoutMs on the provider to change it): ${msg}`
          : msg;
        throw new Error(`Local CLI provider "${options.name}" (${binary}) failed: ${detail}`, {
          cause: err,
        });
      } finally {
        if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  });
}
