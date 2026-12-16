/**
 * Build a LangChain ChatModel from declarative provider config (YAML `providers` block).
 */

import type { LangChainVendor, ProviderConfig } from "@flowgraph/spec";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderAdapter } from "../types.js";
import {
  createLangChainProvider,
  type ChatModelLike,
  type LangChainProviderOptions,
} from "./provider.js";

const DEFAULT_API_KEY_ENV: Record<LangChainVendor, string | undefined> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  xai: "XAI_API_KEY",
  ollama: undefined,
  google: "GOOGLE_API_KEY",
  bedrock: undefined,
};

const VENDOR_PACKAGES: Record<LangChainVendor, string> = {
  openai: "@langchain/openai",
  anthropic: "@langchain/anthropic",
  xai: "@langchain/xai",
  ollama: "@langchain/ollama",
  google: "@langchain/google-genai",
  bedrock: "@langchain/aws",
};

export interface LangChainProviderConfigInput {
  kind?: "langchain";
  vendor: LangChainVendor | string;
  model?: string | undefined;
  options?: Record<string, unknown> | undefined;
  baseUrl?: string | undefined;
  apiKeyEnv?: string | undefined;
  region?: string | undefined;
}

function isLangChainVendor(v: string): v is LangChainVendor {
  return (
    v === "openai" ||
    v === "anthropic" ||
    v === "xai" ||
    v === "ollama" ||
    v === "google" ||
    v === "bedrock"
  );
}

function readEnvKey(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") return undefined;
  return raw.trim();
}

function resolveApiKey(
  vendor: LangChainVendor,
  apiKeyEnv: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const primary = readEnvKey(apiKeyEnv, env);
  if (primary) return primary;
  if (vendor === "xai" && apiKeyEnv === "XAI_API_KEY") {
    return readEnvKey("GROK_API_KEY", env);
  }
  return undefined;
}

function installHint(vendor: string): string {
  const pkg = isLangChainVendor(vendor) ? VENDOR_PACKAGES[vendor] : `@langchain/${vendor}`;
  return `Install the vendor package: pnpm add ${pkg}`;
}

async function importVendorModule(
  vendor: LangChainVendor,
  cwd: string,
): Promise<Record<string, new (opts: Record<string, unknown>) => unknown>> {
  const pkg = VENDOR_PACKAGES[vendor];
  // Prefer cwd-relative resolution (project installs / tests), then bare
  // import so bundled hosts (desktop sidecar) that install vendor packages
  // next to flowgraph-core still resolve them without a graph-local node_modules.
  try {
    const req = createRequire(path.join(cwd, "package.json"));
    const resolved = req.resolve(pkg);
    return (await import(pathToFileURL(resolved).href)) as Record<
      string,
      new (opts: Record<string, unknown>) => unknown
    >;
  } catch {
    // continue to bare import
  }
  try {
    return (await import(pkg)) as Record<string, new (opts: Record<string, unknown>) => unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("Cannot find module") ||
      msg.includes("Cannot find package") ||
      msg.includes("ERR_MODULE_NOT_FOUND")
    ) {
      throw new Error(`LangChain vendor "${vendor}" is not installed. ${installHint(vendor)}`, {
        cause: err,
      });
    }
    throw err;
  }
}

async function loadVendorModel(
  cfg: LangChainProviderConfigInput,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ChatModelLike> {
  const vendor = cfg.vendor;
  if (!isLangChainVendor(vendor)) {
    throw new Error(
      `Unknown LangChain vendor "${vendor}". Supported: ${Object.keys(VENDOR_PACKAGES).join(", ")}.`,
    );
  }

  const modelOpts: Record<string, unknown> = { ...(cfg.options ?? {}) };
  // Node retry policy owns retries and emits node.retry for every retry.
  modelOpts["maxRetries"] = 0;
  if (cfg.model) modelOpts["model"] = cfg.model;

  const apiKeyEnv = cfg.apiKeyEnv ?? DEFAULT_API_KEY_ENV[vendor];
  if (apiKeyEnv) {
    const key = resolveApiKey(vendor, apiKeyEnv, env);
    if (!key) {
      const hints =
        vendor === "xai"
          ? `Set ${apiKeyEnv} (or GROK_API_KEY). Get a key at https://console.x.ai`
          : `Set environment variable ${apiKeyEnv}.`;
      throw new Error(`Missing API key for vendor "${vendor}". ${hints}`);
    }
    modelOpts["apiKey"] = key;
  }

  if (cfg.baseUrl) {
    if (vendor === "openai") {
      const configuration = modelOpts["configuration"];
      modelOpts["configuration"] = {
        ...(configuration && typeof configuration === "object" ? configuration : {}),
        baseURL: cfg.baseUrl,
      };
    } else if (vendor === "xai") {
      // ChatXAI reads `baseURL`; any other spelling silently falls back to api.x.ai.
      modelOpts["baseURL"] = cfg.baseUrl;
    } else if (vendor === "anthropic") {
      // ChatAnthropic reads `anthropicApiUrl`; any other spelling silently falls back to api.anthropic.com.
      modelOpts["anthropicApiUrl"] = cfg.baseUrl;
    } else {
      modelOpts["baseUrl"] = cfg.baseUrl;
    }
  }

  // Bedrock authenticates through the AWS SDK, not a single API key string.
  // Region comes from the config `region` field; credentials are passed
  // explicitly ONLY when access-key env vars are present, otherwise we let the
  // AWS default credential chain (profile / ~/.aws / SSO) resolve them.
  if (vendor === "bedrock") {
    if (cfg.region) modelOpts["region"] = cfg.region;
    const accessKeyId = readEnvKey("AWS_ACCESS_KEY_ID", env);
    const secretAccessKey = readEnvKey("AWS_SECRET_ACCESS_KEY", env);
    if (accessKeyId && secretAccessKey) {
      const credentials: Record<string, string> = { accessKeyId, secretAccessKey };
      const sessionToken = readEnvKey("AWS_SESSION_TOKEN", env);
      if (sessionToken) credentials["sessionToken"] = sessionToken;
      modelOpts["credentials"] = credentials;
    }
  }

  try {
    const mod = await importVendorModule(vendor, cwd);
    switch (vendor) {
      case "openai": {
        const ChatOpenAI = mod["ChatOpenAI"];
        if (!ChatOpenAI) throw new Error(`@langchain/openai: missing ChatOpenAI export`);
        return new ChatOpenAI(modelOpts) as unknown as ChatModelLike;
      }
      case "anthropic": {
        const ChatAnthropic = mod["ChatAnthropic"];
        if (!ChatAnthropic) throw new Error(`@langchain/anthropic: missing ChatAnthropic export`);
        return new ChatAnthropic(modelOpts) as unknown as ChatModelLike;
      }
      case "xai": {
        const ChatXAI = mod["ChatXAI"];
        if (!ChatXAI) throw new Error(`@langchain/xai: missing ChatXAI export`);
        return new ChatXAI(modelOpts) as unknown as ChatModelLike;
      }
      case "ollama": {
        const ChatOllama = mod["ChatOllama"];
        if (!ChatOllama) throw new Error(`@langchain/ollama: missing ChatOllama export`);
        return new ChatOllama(modelOpts) as unknown as ChatModelLike;
      }
      case "google": {
        const ChatGoogleGenerativeAI = mod["ChatGoogleGenerativeAI"];
        if (!ChatGoogleGenerativeAI)
          throw new Error(`@langchain/google-genai: missing ChatGoogleGenerativeAI export`);
        return new ChatGoogleGenerativeAI(modelOpts) as unknown as ChatModelLike;
      }
      case "bedrock": {
        const ChatBedrockConverse = mod["ChatBedrockConverse"];
        if (!ChatBedrockConverse)
          throw new Error(`@langchain/aws: missing ChatBedrockConverse export`);
        return new ChatBedrockConverse(modelOpts) as unknown as ChatModelLike;
      }
      default: {
        const _exhaustive: never = vendor;
        throw new Error(`Unhandled vendor: ${_exhaustive}`);
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes("not installed")) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Cannot find package") || msg.includes("ERR_MODULE_NOT_FOUND")) {
      throw new Error(`LangChain vendor "${vendor}" is not installed. ${installHint(vendor)}`, {
        cause: err,
      });
    }
    throw err;
  }
}

export interface LangChainProviderFromConfigOptions extends LangChainProviderOptions {
  /** Working directory for resolving optional vendor packages (graph cwd). */
  cwd?: string;
}

/**
 * Create a registered provider adapter from a `providers` block entry.
 */
export async function createLangChainProviderFromConfig(
  name: string,
  cfg: LangChainProviderConfigInput | ProviderConfig,
  options: LangChainProviderFromConfigOptions = {},
): Promise<ProviderAdapter> {
  if (cfg.kind !== undefined && cfg.kind !== "langchain") {
    throw new Error(`Provider "${name}": only kind "langchain" is supported (got "${cfg.kind}").`);
  }

  const cwd = options.cwd ?? process.cwd();
  // Capture this provider's authentication once. A later node-model override
  // must not pick up another run's temporary process environment.
  const env: NodeJS.ProcessEnv = {};
  const apiKeyEnv = cfg.apiKeyEnv ?? DEFAULT_API_KEY_ENV[cfg.vendor as LangChainVendor];
  const envKeys = [
    apiKeyEnv,
    cfg.vendor === "xai" ? "GROK_API_KEY" : undefined,
    ...(cfg.vendor === "bedrock"
      ? [
          "AWS_ACCESS_KEY_ID",
          "AWS_SECRET_ACCESS_KEY",
          "AWS_SESSION_TOKEN",
          "AWS_REGION",
          "AWS_PROFILE",
        ]
      : []),
  ];
  for (const key of envKeys) if (key && process.env[key] !== undefined) env[key] = process.env[key];
  const modelConfig: LangChainProviderConfigInput = {
    vendor: cfg.vendor,
    model: cfg.model,
    options: cfg.options,
    baseUrl: cfg.baseUrl,
    apiKeyEnv: cfg.apiKeyEnv,
    region: "region" in cfg ? cfg.region : undefined,
  };
  const model = await loadVendorModel(modelConfig, cwd, env);

  const providerOpts: LangChainProviderOptions = { name, ...options };
  if (cfg.model) {
    providerOpts.models = [cfg.model];
  }

  const base = createLangChainProvider(model, providerOpts);
  const variants = new Map<string, Promise<ProviderAdapter>>();
  return {
    ...base,
    async run(req, ctx) {
      const requested = req.model?.trim();
      if (!requested || requested === modelConfig.model) return base.run(req, ctx);
      if (requested.length > 512 || /[\x00-\x1f\x7f]/.test(requested))
        throw new Error(`Provider "${name}": invalid node model`);
      let adapter = variants.get(requested);
      if (!adapter) {
        adapter = loadVendorModel({ ...modelConfig, model: requested }, cwd, env).then((selected) =>
          createLangChainProvider(selected, { ...providerOpts, models: [requested] }),
        );
        variants.set(requested, adapter);
        // Keep a bounded cache while allowing independent, concurrent node models.
        if (variants.size > 32) variants.delete(variants.keys().next().value!);
      }
      return (await adapter).run(req, ctx);
    },
  };
}

/** Load the vendor ChatModel without wrapping it in a provider adapter. */
export async function createLangChainChatModelFromConfig(
  name: string,
  cfg: LangChainProviderConfigInput | ProviderConfig,
  options: LangChainProviderFromConfigOptions = {},
): Promise<ChatModelLike> {
  if (cfg.kind !== undefined && cfg.kind !== "langchain") {
    throw new Error(`Provider "${name}": only kind "langchain" is supported (got "${cfg.kind}").`);
  }
  const cwd = options.cwd ?? process.cwd();
  return loadVendorModel(
    {
      vendor: cfg.vendor,
      model: cfg.model,
      options: cfg.options,
      baseUrl: cfg.baseUrl,
      apiKeyEnv: cfg.apiKeyEnv,
      region: "region" in cfg ? cfg.region : undefined,
    },
    cwd,
  );
}

/** Known vendor ids for shorthand `config.defaults.provider: anthropic`. */
export const LANGCHAIN_VENDORS = Object.keys(VENDOR_PACKAGES) as LangChainVendor[];

export function isKnownLangChainVendor(name: string): name is LangChainVendor {
  return isLangChainVendor(name);
}
