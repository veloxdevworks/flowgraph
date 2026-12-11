/**
 * Build a Claude provider from declarative provider config (YAML `providers` block).
 */

import { assertSecretDeclared, currentEnvironment, type ProviderAdapter } from "@flowgraph/core";
import { declaredSecretNames, type ClaudeProviderConfig, type SecretDeclarationEntry } from "@flowgraph/spec";
import { createClaudeProvider, type ClaudePermissionMode, type ClaudeThinkingDefaults } from "./provider.js";

const DEFAULT_API_KEY_ENV = "ANTHROPIC_API_KEY";

function readEnvKey(name: string): string | undefined {
  const raw = currentEnvironment()[name];
  if (raw === undefined || raw === "") return undefined;
  return raw.trim();
}

function pickThinkingDefaults(t: NonNullable<ClaudeProviderConfig["thinking"]>): ClaudeThinkingDefaults {
  return {
    ...(t.mode !== undefined ? { mode: t.mode } : {}),
    ...(t.budgetTokens !== undefined ? { budgetTokens: t.budgetTokens } : {}),
    ...(t.effort !== undefined ? { effort: t.effort } : {}),
  };
}

export interface ClaudeProviderFromConfigOptions {
  cwd?: string;
  /** The graph's top-level `secrets:`. An explicit `apiKeyEnv` is read only when it is listed here. */
  secrets?: readonly SecretDeclarationEntry[] | undefined;
  /** Host-supplied environment for the Claude Code child (see `ClaudeProviderOptions.env`); never from graph YAML. */
  env?: Record<string, string> | (() => Record<string, string> | undefined);
  /** Host-chosen Claude Code executable (see ClaudeProviderOptions). Not settable from graph YAML. */
  pathToClaudeCodeExecutable?: string;
}

export async function createClaudeProviderFromConfig(
  name: string,
  cfg: ClaudeProviderConfig,
  options: ClaudeProviderFromConfigOptions = {},
): Promise<ProviderAdapter> {
  if (cfg.apiKeyEnv !== undefined) {
    assertSecretDeclared(new Set(declaredSecretNames(options.secrets)), cfg.apiKeyEnv, `Provider "${name}" apiKeyEnv`);
  }
  const apiKeyEnv = cfg.apiKeyEnv ?? DEFAULT_API_KEY_ENV;
  const apiKey = readEnvKey(apiKeyEnv);
  if (!apiKey) {
    throw new Error(
      `Missing API key for Claude provider "${name}". Set environment variable ${apiKeyEnv}.`,
    );
  }

  const cwd = cfg.cwd ?? options.cwd ?? process.cwd();
  const providerOpts = {
    name,
    apiKey,
    cwd,
    apiKeyEnv,
    ...(cfg.model ? { model: cfg.model } : {}),
    ...(cfg.permissionMode ? { permissionMode: cfg.permissionMode as ClaudePermissionMode } : {}),
    // Field by field, so nothing but the typed thinking defaults gets through.
    ...(cfg.thinking ? { thinking: pickThinkingDefaults(cfg.thinking) } : {}),
    // Explicit allowlist: the options bag never reaches the adapter or the SDK
    // wholesale, so it cannot override apiKey, permissionMode or the like.
    ...(cfg.options?.models ? { models: cfg.options.models } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable } : {}),
  };

  return createClaudeProvider(providerOpts);
}
