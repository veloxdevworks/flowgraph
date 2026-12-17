/**
 * Build a Codex provider from declarative provider config (YAML `providers` block).
 */

import { assertSecretDeclared, type ProviderAdapter } from "@flowgraph/core";
import { declaredSecretNames, type CodexProviderConfig, type SecretDeclarationEntry } from "@flowgraph/spec";
import { createCodexProvider } from "./provider.js";

export interface CodexProviderFromConfigOptions {
  cwd?: string;
  /** The graph's top-level `secrets:`. An explicit `apiKeyEnv` is read only when it is listed here. */
  secrets?: readonly SecretDeclarationEntry[] | undefined;
}

export async function createCodexProviderFromConfig(
  name: string,
  cfg: CodexProviderConfig,
  options: CodexProviderFromConfigOptions = {},
): Promise<ProviderAdapter> {
  if (cfg.apiKeyEnv !== undefined) {
    assertSecretDeclared(new Set(declaredSecretNames(options.secrets)), cfg.apiKeyEnv, `Provider "${name}" apiKeyEnv`);
  }
  // A missing key is not fatal: the Codex CLI can use its own `codex login`.
  // The key is resolved per run from the current environment (see createCodexProvider).
  return createCodexProvider({
    name,
    cwd: options.cwd ?? process.cwd(),
    ...(cfg.apiKeyEnv ? { apiKeyEnv: cfg.apiKeyEnv } : {}),
    ...(cfg.model ? { model: cfg.model } : {}),
    ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
    ...(cfg.codexPath ? { codexPathOverride: cfg.codexPath } : {}),
    ...(cfg.sandboxMode ? { sandboxMode: cfg.sandboxMode } : {}),
    ...(cfg.thinking?.effort ? { thinking: { effort: cfg.thinking.effort } } : {}),
    ...(cfg.outputRepairs !== undefined ? { outputRepairs: cfg.outputRepairs } : {}),
    // Explicit allowlist: the options bag never reaches the adapter or the SDK wholesale.
    ...(cfg.options?.models ? { models: cfg.options.models } : {}),
  });
}
