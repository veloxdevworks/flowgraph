import { currentEnvironment, isHostSecretName } from "../environment.js";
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

/**
 * Copy the named host variables that are actually set. Missing names are omitted. On Windows,
 * where variable names are case-insensitive, a name also matches a host variable that differs
 * only in case (ComSpec / COMSPEC), and is copied under the host's spelling.
 */
export function pickHostEnv(names: readonly string[], platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const host = currentEnvironment();
  const env: NodeJS.ProcessEnv = {};
  let upper: Map<string, string> | undefined;
  for (const name of names) {
    if (Object.hasOwn(host, name)) {
      env[name] = host[name];
      continue;
    }
    if (platform !== "win32") continue;
    upper ??= new Map(Object.keys(host).map((key) => [key.toUpperCase(), key]));
    const key = upper.get(name.toUpperCase());
    if (key !== undefined) env[key] = host[key];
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
] as const;

/**
 * User profile and terminal settings a local CLI agent reads its own login, settings and shell
 * from: the user name (macOS keychain lookups), shell, terminal and locale, time zone, XDG
 * directories, the ssh agent socket (git over ssh), and the Windows profile and system folders
 * (`os.homedir()` on Windows reads USERPROFILE, not HOME; ComSpec and PATHEXT run commands).
 * Paths and settings only.
 */
export const CLI_PROFILE_ENV = [
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "TZ",
  "LC_CTYPE",
  "LANGUAGE",
  "SSH_AUTH_SOCK",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "USERPROFILE",
  "USERNAME",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "ComSpec",
  "PATHEXT",
  "SystemDrive",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramData",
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

/** The API key each CLI vendor reads by default; it passes even when the host resolved it as a secret. */
export const CLI_VENDOR_KEY_ENVS: Readonly<Record<CliVendor, readonly string[]>> = {
  claude: ["ANTHROPIC_API_KEY"],
  cursor: ["CURSOR_API_KEY"],
  codex: ["OPENAI_API_KEY"],
  grok: ["XAI_API_KEY", "GROK_API_KEY"],
};

export interface CliProviderEnvOptions {
  /**
   * Host variables the provider asked for by name (`providers.<name>.inheritEnv`). The caller
   * checks them against the graph's `secrets:` first (see assertEnvNameReadable).
   */
  inherit?: readonly string[];
  /** The provider's own `apiKeyEnv`: passes by prefix even when the host resolved it as a secret. */
  apiKeyEnv?: string;
}

/**
 * Environment for a local CLI provider process (`kind: cli` or a CLI fallback): the default
 * allowlist, proxy/CA and profile variables, the vendor's own prefixed variables, the names in
 * `opts.inherit`, then `extra` (the provider's `env` option). Everything else in the host
 * environment stays out: other vendors' keys, and secrets a host resolved for a graph that carry
 * the vendor's prefix (an ANTHROPIC_ADMIN_KEY resolved for another graph) unless they are the
 * vendor's default key, the provider's apiKeyEnv or inherited by name.
 */
export function cliProviderEnv(
  vendor: CliVendor,
  extra?: Record<string, string>,
  opts: CliProviderEnvOptions = {},
): NodeJS.ProcessEnv {
  const prefixes = CLI_VENDOR_ENV_PREFIXES[vendor] ?? [];
  const ownKeys = new Set<string>([...(CLI_VENDOR_KEY_ENVS[vendor] ?? []), ...(opts.apiKeyEnv ? [opts.apiKeyEnv] : [])]);
  const vendorNames = Object.keys(currentEnvironment()).filter(
    (name) => prefixes.some((p) => name.startsWith(p)) && (!isHostSecretName(name) || ownKeys.has(name)),
  );
  return {
    ...pickHostEnv([...DEFAULT_INHERITED_ENV, ...CLI_NETWORK_ENV, ...CLI_PROFILE_ENV, ...vendorNames, ...(opts.inherit ?? [])]),
    ...extra,
  };
}
