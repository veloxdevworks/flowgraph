import { currentEnvironment } from "../environment.js";
/**
 * Default host environment inherited by `shell` and `script` children.
 *
 * Keep this list minimal: operational paths and locale only, never credentials.
 * Authors opt in anything else with shell `with.inheritEnv` or explicit `with.env`.
 *
 * Included:
 * - PATH — locate binaries (already required before this allowlist existed)
 * - HOME, TMPDIR, and Windows TEMP/TMP — user and temp dirs used by git, npm, ssh, gh
 * - LANG, LC_ALL — locale / UTF-8; no secrets
 * - SystemRoot, WINDIR — required for many Windows programs
 *
 * Not included (not required once HOME is present; opt in if a graph needs them):
 * - USER, SHELL
 */

export const DEFAULT_INHERITED_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "SystemRoot",
  "WINDIR",
] as const;

/** Copy the named host variables that are actually set. Missing names are omitted. */
export function pickHostEnv(names: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of names) {
    if (Object.hasOwn(currentEnvironment(), name)) env[name] = currentEnvironment()[name];
  }
  return env;
}

/** Agent CLIs a provider can start as a child process. */
export type AgentCliVendor = "claude" | "cursor" | "codex" | "grok";

/**
 * Extra non-credential host variables an agent CLI (Claude Code, Codex, Cursor
 * CLI, Grok Build) needs on top of {@link DEFAULT_INHERITED_ENV}: user and
 * terminal identity, per-user config dirs, Windows profile paths, and the
 * proxy and CA settings that let it reach its API from behind an egress proxy.
 */
export const AGENT_INHERITED_ENV = [
  ...DEFAULT_INHERITED_ENV,
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "TZ",
  "LANGUAGE",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "ComSpec",
  "PATHEXT",
  "ProgramData",
  "ProgramFiles",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "TRACEPARENT",
  "TRACESTATE",
] as const;

/**
 * Variables each agent CLI reads for its own model access and settings, by
 * prefix. These include the agent's own credential (for example
 * ANTHROPIC_API_KEY): the agent cannot run without it, so treat that key as
 * readable by the agent and scope it accordingly.
 */
const AGENT_VENDOR_PREFIXES: Record<AgentCliVendor, readonly string[]> = {
  claude: ["ANTHROPIC_", "CLAUDE_CODE_", "CLAUDE_CONFIG_DIR", "DISABLE_", "MCP_TIMEOUT", "MCP_TOOL_TIMEOUT", "MAX_MCP_OUTPUT_TOKENS", "MAX_THINKING_TOKENS", "API_TIMEOUT_MS", "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS"],
  codex: ["OPENAI_", "CODEX_", "AZURE_OPENAI_"],
  cursor: ["CURSOR_"],
  grok: ["XAI_", "GROK_"],
};

function truthy(value: string | undefined): boolean {
  return !!value && value !== "0" && value.toLowerCase() !== "false";
}

/** Cloud-platform prefixes Claude Code needs only when told to reach Claude through that platform. */
function claudePlatformPrefixes(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  if (truthy(env["CLAUDE_CODE_USE_BEDROCK"])) out.push("AWS_");
  if (truthy(env["CLAUDE_CODE_USE_VERTEX"])) out.push("GOOGLE_", "CLOUD_ML_", "VERTEX_", "GCLOUD_");
  return out;
}

/**
 * The environment for an agent CLI child process. Like `shell` and `script`,
 * it starts from an allowlist instead of the whole host environment, so the
 * agent's shell tool cannot print every credential the host holds.
 *
 * It holds {@link AGENT_INHERITED_ENV}, the vendor's own variables
 * (`ANTHROPIC_*`, `CLAUDE_CODE_*`, `OPENAI_*`, `CODEX_*`, `CURSOR_*`,
 * `XAI_*`…), `OTEL_*` telemetry settings except `*HEADERS*` (which carry
 * exporter credentials), and each name in `inheritEnv`. Graph secrets, tokens
 * for other services and the rest of the host environment are left out unless
 * listed in `inheritEnv`.
 */
export function agentChildEnv(
  vendor: AgentCliVendor,
  opts: { inheritEnv?: readonly string[] | undefined; env?: NodeJS.ProcessEnv } = {},
): NodeJS.ProcessEnv {
  const host = opts.env ?? currentEnvironment();
  const prefixes = [...AGENT_VENDOR_PREFIXES[vendor], ...(vendor === "claude" ? claudePlatformPrefixes(host) : [])];
  const names = new Set<string>([...AGENT_INHERITED_ENV, ...(opts.inheritEnv ?? [])]);
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(host)) {
    if (value === undefined) continue;
    const keep =
      names.has(name) ||
      prefixes.some((p) => name.startsWith(p)) ||
      (name.startsWith("OTEL_") && !name.includes("HEADERS"));
    if (keep) out[name] = value;
  }
  return out;
}
