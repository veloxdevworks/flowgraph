/**
 * Build provider adapters from a graph spec's `providers` block.
 *
 * SDK providers retain their declared credentials and endpoint. Local agents
 * are used only when the graph explicitly declares `kind: cli`.
 */

import type { ProviderAdapter } from "@flowgraph/core";
import {
  createLangChainProviderFromConfig,
  isKnownLangChainVendor,
  createCliProvider,
  mockProvider,
  getProvider,
  registerProvider,
  detectLocalCli,
  type CliVendor,
} from "@flowgraph/core";
import type { GraphSpec } from "@flowgraph/spec";
// Registers the media vendors (xai, openai, tripo, meshy, elevenlabs) so `image`/`video`/`model3d`/`audio`
// nodes can resolve providers declared in the graph.
import "@flowgraph/media";

async function loadClaudeFactory() {
  try {
    const mod = await import("@flowgraph/provider-claude");
    return mod.createClaudeProviderFromConfig;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Cannot find") || msg.includes("ERR_MODULE_NOT_FOUND")) {
      throw new Error(
        "Claude provider is not installed. Install it: pnpm add @flowgraph/provider-claude @anthropic-ai/claude-agent-sdk @anthropic-ai/sdk @modelcontextprotocol/sdk zod@^4",
        { cause: err },
      );
    }
    throw err;
  }
}

async function loadCursorFactory() {
  try {
    const mod = await import("@flowgraph/provider-cursor");
    return mod.createCursorProviderFromConfig;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Cannot find") || msg.includes("ERR_MODULE_NOT_FOUND")) {
      throw new Error(
        "Cursor provider is not installed. Install it: pnpm add @flowgraph/provider-cursor @cursor/sdk",
        { cause: err },
      );
    }
    throw err;
  }
}

async function loadCodexFactory() {
  try {
    const mod = await import("@flowgraph/provider-codex");
    return mod.createCodexProviderFromConfig;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Cannot find") || msg.includes("ERR_MODULE_NOT_FOUND")) {
      throw new Error(
        "Codex provider is not installed. Install it: pnpm add @flowgraph/provider-codex @openai/codex-sdk",
        { cause: err },
      );
    }
    throw err;
  }
}

async function loadDeepAgentsFactory() {
  const specifier = "@flowgraph/provider-deepagents";
  try {
    const mod = await (Function("s", "return import(s)")(specifier) as Promise<{
      createDeepAgentsProviderFromConfig: (
        name: string,
        cfg: unknown,
        opts: { cwd?: string; spec?: GraphSpec },
      ) => Promise<ProviderAdapter>;
    }>);
    return mod.createDeepAgentsProviderFromConfig;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("Cannot find") ||
      msg.includes("ERR_MODULE_NOT_FOUND") ||
      msg.includes("Failed to resolve")
    ) {
      throw new Error(
        "Deep Agents provider is not installed. Install it: pnpm add @flowgraph/provider-deepagents deepagents",
        { cause: err },
      );
    }
    throw err;
  }
}

export async function buildProviders(
  spec: GraphSpec,
  cwd = process.cwd(),
): Promise<ProviderAdapter[]> {
  const providers: ProviderAdapter[] = [];
  const built = new Set<string>();

  for (const [name, cfg] of Object.entries(spec.providers ?? {})) {
    if ((cfg as { kind?: string }).kind === "media") {
      // Media (image/video/3D/audio) providers are built by compileGraph from the
      // same providers: block; there is no agent adapter to create here.
      continue;
    }
    switch (cfg.kind) {
      case "cli": {
        const vendor = cfg.vendor as CliVendor;
        const detected = await detectLocalCli(vendor, {
          ...(cfg.binary ? { binary: cfg.binary } : {}),
        });
        if (!detected.ok) {
          throw new Error(
            `Provider "${name}": local CLI binary "${detected.binary}" not found on PATH.`,
          );
        }
        providers.push(
          createCliProvider({
            name,
            vendor,
            ...(cfg.model ? { model: cfg.model } : {}),
            cwd: cfg.cwd ?? cwd,
            ...(cfg.binary ? { binary: cfg.binary } : {}),
            ...(cfg.strict !== undefined ? { strict: cfg.strict } : {}),
            ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}),
            ...(cfg.inheritEnv?.length ? { inheritEnv: cfg.inheritEnv } : {}),
          }),
        );
        break;
      }
      case "langchain": {
        providers.push(await createLangChainProviderFromConfig(name, cfg, { cwd, secrets: spec.secrets }));
        break;
      }
      case "claude": {
        const createClaude = await loadClaudeFactory();
        providers.push(await createClaude(name, cfg, { cwd, secrets: spec.secrets }));
        break;
      }
      case "cursor": {
        const createCursor = await loadCursorFactory();
        providers.push(await createCursor(name, cfg, { cwd, secrets: spec.secrets }));
        break;
      }
      case "codex": {
        const createCodex = await loadCodexFactory();
        providers.push(await createCodex(name, cfg, { cwd, secrets: spec.secrets }));
        break;
      }
      case "deepagents": {
        const createDeep = await loadDeepAgentsFactory();
        providers.push(await createDeep(name, cfg, { cwd, spec }));
        break;
      }
      case "plugin":
        // Plugin providers are resolved and options-validated per compile by compileGraph.
        continue;
      default:
        throw new Error(
          `Provider "${name}": unsupported kind "${(cfg as { kind?: string }).kind}".`,
        );
    }
    built.add(name);
  }

  const defaultName = spec.config?.defaults?.provider;
  if (defaultName && !built.has(defaultName) && isKnownLangChainVendor(defaultName)) {
    const model = spec.config?.defaults?.model;
    providers.push(
      await createLangChainProviderFromConfig(
        defaultName,
        { kind: "langchain", vendor: defaultName, ...(model ? { model } : {}) },
        { cwd, secrets: spec.secrets },
      ),
    );
    built.add(defaultName);
  }

  const needsDeepHub =
    Object.values(spec.providers ?? {}).some((p) => p.kind === "deepagents");
  if (needsDeepHub && !built.has("deepagents") && !providers.some((p) => p.name === "deepagents")) {
    const createDeep = await loadDeepAgentsFactory();
    providers.push(await createDeep("deepagents", { kind: "deepagents" }, { cwd, spec }));
    built.add("deepagents");
  }

  if (!getProvider("mock")) registerProvider(mockProvider);
  return providers;
}
