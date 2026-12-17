/**
 * Which `codex` binary the SDK should run.
 *
 * Order: explicit `codexPathOverride`, then the binary bundled with
 * `@openai/codex` (npm installs), then `codex` on PATH (the user's own CLI).
 */

import { createRequire } from "node:module";
import { detectLocalCli, detectLocalCliSync } from "@flowgraph/core";

export const PROVIDER_BINARY_MISSING = "PROVIDER_BINARY_MISSING";

export type CodexBinarySource = "override" | "bundled" | "path";

export interface ResolvedCodexBinary {
  source: CodexBinarySource;
  /** Absent for `bundled`: the SDK finds its own binary. Otherwise the path or command to run. */
  path?: string;
}

/** Injection points so tests need neither the SDK's binary nor a real PATH. */
export interface CodexBinaryProbes {
  /** True when the SDK's bundled `@openai/codex` platform binary resolves. */
  bundled?: () => boolean;
  /** `codex` on PATH. */
  onPath?: () => Promise<{ ok: boolean; binary: string }>;
  onPathSync?: () => { ok: boolean; binary: string };
}

const PLATFORM_PACKAGES: Record<string, string> = {
  "linux-x64": "@openai/codex-linux-x64",
  "linux-arm64": "@openai/codex-linux-arm64",
  "darwin-x64": "@openai/codex-darwin-x64",
  "darwin-arm64": "@openai/codex-darwin-arm64",
  "win32-x64": "@openai/codex-win32-x64",
  "win32-arm64": "@openai/codex-win32-arm64",
};

/** Mirrors the SDK's lookup: `@openai/codex` next to the SDK, then its platform package. */
export function sdkBundledBinaryResolves(): boolean {
  const platformPackage = PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
  if (!platformPackage) return false;
  try {
    const sdkRequire = createRequire(createRequire(import.meta.url).resolve("@openai/codex-sdk"));
    const launcher = sdkRequire.resolve("@openai/codex/package.json");
    createRequire(launcher).resolve(`${platformPackage}/package.json`);
    return true;
  } catch {
    return false;
  }
}

export async function resolveCodexBinary(
  override: string | undefined,
  probes: CodexBinaryProbes = {},
): Promise<ResolvedCodexBinary | undefined> {
  if (override) return { source: "override", path: override };
  if ((probes.bundled ?? sdkBundledBinaryResolves)()) return { source: "bundled" };
  const found = await (probes.onPath ?? (() => detectLocalCli("codex")))();
  return found.ok ? { source: "path", path: found.binary } : undefined;
}

export function codexBinaryAvailableSync(override: string | undefined, probes: CodexBinaryProbes = {}): boolean {
  if (override) return true;
  if ((probes.bundled ?? sdkBundledBinaryResolves)()) return true;
  return (probes.onPathSync ?? (() => detectLocalCliSync("codex")))().ok;
}

export const CODEX_BINARY_MISSING_HELP =
  "install the Codex CLI (`npm i -g @openai/codex` or `brew install codex`) or set codexPathOverride (codexPath in the provider config)";

export function codexBinaryMissing(provider: string): Error {
  return Object.assign(
    new Error(`Codex provider "${provider}" found no codex binary: ${CODEX_BINARY_MISSING_HELP}.`),
    { code: PROVIDER_BINARY_MISSING, retryable: false },
  );
}
