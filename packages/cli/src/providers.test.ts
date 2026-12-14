import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import * as core from "@flowgraph/core";
import { buildProviders } from "./providers.js";

describe("buildProviders", () => {
  it("PLAT-382: supplies the built-in mock as a registry fallback",async()=>{
    const providers=await buildProviders({metadata:{name:"mock"},nodes:[{id:"a",type:"agent",provider:"mock"}],edges:[]} as unknown as GraphSpec);
    expect(providers).toEqual([]);
    expect(core.getProvider("mock")).toBeDefined();
  });
  beforeEach(() => {
    vi.spyOn(core, "createLangChainProviderFromConfig").mockImplementation(async (name: string) => ({
      name,
      capabilities: { toolCalling: true, structuredOutput: true, streaming: false },
      run: async () => ({ output: {}, steps: [], stopReason: "done" as const }),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("never detects or substitutes a local CLI for a declared SDK provider", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("FGQA_EXPLICIT_KEY", "decoy-only");
    const detect = vi.spyOn(core, "detectLocalCli").mockResolvedValue({ ok: true, binary: "codex" });
    const local = vi.spyOn(core, "createCliProvider");
    const cfg = { kind: "langchain", vendor: "openai", model: "test-model", apiKeyEnv: "FGQA_EXPLICIT_KEY", baseUrl: "http://127.0.0.1:1/v1" };
    const providers = await buildProviders({ metadata: { name: "explicit-provider" }, nodes: [], edges: [], providers: { main: cfg } } as unknown as GraphSpec);
    expect(detect).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(core.createLangChainProviderFromConfig).toHaveBeenCalledWith("main", cfg, expect.any(Object));
    expect(providers[0]?.name).toBe("main");
  });

  it("passes a kind: cli provider's inheritEnv to createCliProvider", async () => {
    vi.spyOn(core, "detectLocalCli").mockResolvedValue({ ok: true, binary: "claude" });
    const local = vi.spyOn(core, "createCliProvider");
    const cfg = { kind: "cli", vendor: "claude", inheritEnv: ["AWS_REGION", "AWS_ACCESS_KEY_ID"] };
    await buildProviders({ metadata: { name: "bedrock" }, nodes: [], edges: [], secrets: ["AWS_ACCESS_KEY_ID"], providers: { bedrock: cfg } } as unknown as GraphSpec);
    expect(local).toHaveBeenCalledWith(expect.objectContaining({ name: "bedrock", vendor: "claude", inheritEnv: ["AWS_REGION", "AWS_ACCESS_KEY_ID"] }));
  });

  it("builds named providers from spec.providers", async () => {
    const spec = {
      metadata: { name: "test" },
      nodes: [],
      edges: [],
      providers: {
        main: { kind: "langchain" as const, vendor: "anthropic" as const, model: "claude-3-5-sonnet-latest" },
      },
    } as unknown as GraphSpec;

    const providers = await buildProviders(spec);
    expect(providers).toHaveLength(1);
    expect(providers[0]!.name).toBe("main");
  });

  it("synthesizes provider when defaults.provider is a bare vendor name", async () => {
    const spec = {
      metadata: { name: "test" },
      nodes: [],
      edges: [],
      config: { defaults: { provider: "openai", model: "gpt-4o" } },
    } as unknown as GraphSpec;

    const providers = await buildProviders(spec);
    expect(providers).toHaveLength(1);
    expect(providers[0]!.name).toBe("openai");
  });

  it("does not duplicate when defaults.provider matches a providers key", async () => {
    const spec = {
      metadata: { name: "test" },
      nodes: [],
      edges: [],
      providers: {
        main: { kind: "langchain" as const, vendor: "anthropic" as const },
      },
      config: { defaults: { provider: "main" } },
    } as unknown as GraphSpec;

    const providers = await buildProviders(spec);
    expect(providers).toHaveLength(1);
    expect(providers[0]!.name).toBe("main");
  });

  it("builds claude providers via dynamic import", async () => {
    vi.doMock("@flowgraph/provider-claude", () => ({
      createClaudeProviderFromConfig: vi.fn(async (name: string) => ({
        name,
        capabilities: { toolCalling: true, structuredOutput: true, streaming: true },
        run: async () => ({ output: {}, steps: [], stopReason: "done" as const }),
      })),
    }));

    const spec = {
      metadata: { name: "test" },
      nodes: [],
      edges: [],
      providers: {
        claude: { kind: "claude" as const, model: "claude-sonnet-4.5" },
      },
    } as unknown as GraphSpec;

    const { buildProviders: build } = await import("./providers.js");
    const providers = await build(spec);
    expect(providers).toHaveLength(1);
    expect(providers[0]!.name).toBe("claude");
  });
  it("leaves kind: media entries to compileGraph (no agent adapter, no error)", async () => {
    const spec = {
      metadata: { name: "test" },
      nodes: [],
      edges: [],
      providers: {
        main: { kind: "langchain" as const, vendor: "anthropic" as const },
        art: { kind: "media" as const, vendor: "tripo" },
      },
    } as unknown as GraphSpec;

    const providers = await buildProviders(spec);
    expect(providers.map((p) => p.name)).toEqual(["main"]);
  });
});
