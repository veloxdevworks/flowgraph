import { currentEnvironment } from "../environment.js";
import type { CliVendor } from "../providers/cli.js";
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

/**
 * Proxy and CA settings a local CLI agent needs to reach its vendor from behind a corporate
 * proxy. No credentials (a proxy URL with a password in it is the host's choice to set).
 */
export const CLI_NETWORK_ENV = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

/**
 * User profile locations a local CLI agent reads its own login and settings from: the user name
 * (macOS keychain lookups), XDG directories, and the Windows profile folders (`os.homedir()` on
 * Windows reads USERPROFILE, not HOME). Paths only.
 */
export const CLI_PROFILE_ENV = [
  "USER",
  "LOGNAME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
] as const;

/**
 * Host variables each local CLI vendor gets by prefix: its own API key and settings. A vendor
 * never receives another vendor's variables.
 */
export const CLI_VENDOR_ENV_PREFIXES: Readonly<Record<CliVendor, readonly string[]>> = {
  claude: ["ANTHROPIC_", "CLAUDE_"],
  cursor: ["CURSOR_"],
  codex: ["OPENAI_", "CODEX_"],
  grok: ["XAI_", "GROK_"],
};

/**
 * Environment for a local CLI provider process (`kind: cli` or a CLI fallback): the default
 * allowlist, proxy/CA and profile variables, the vendor's own prefixed variables, then `extra`
 * (the provider's `env` option). Everything else in the host environment, including other
 * vendors' keys and secrets a host resolved for the graph, stays out.
 */
export function cliProviderEnv(vendor: CliVendor, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const prefixes = CLI_VENDOR_ENV_PREFIXES[vendor] ?? [];
  const vendorNames = Object.keys(currentEnvironment()).filter((name) => prefixes.some((p) => name.startsWith(p)));
  return {
    ...pickHostEnv([...DEFAULT_INHERITED_ENV, ...CLI_NETWORK_ENV, ...CLI_PROFILE_ENV, ...vendorNames]),
    ...extra,
  };
}
