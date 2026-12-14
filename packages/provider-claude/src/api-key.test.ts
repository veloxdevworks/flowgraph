import { afterEach, describe, expect, it, vi } from "vitest";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { createClaudeProvider, type ClaudeProviderOptions } from "./provider.js";

vi.mock("./provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider.js")>();
  return { ...actual, createClaudeProvider: vi.fn(actual.createClaudeProvider) };
});
import { createClaudeProviderFromConfig } from "./factory.js";

const spec = {
  metadata: { name: "claude-api-key" },
  state: { channels: { answer: { type: "object" } } },
  nodes: [{ id: "ask", type: "agent", provider: "claude", with: { prompt: "p", output: { to: "answer" } } }],
  edges: [
    { from: "START", to: "ask" },
    { from: "ask", to: "END" },
  ],
  runtime: { checkpoint: { enabled: false } },
} as unknown as GraphSpec;

function capturingDeps(sink: { options?: Record<string, unknown> }): NonNullable<ClaudeProviderOptions["deps"]> {
  return {
    query: async function* (req) {
      sink.options = req.options;
      yield { type: "result", subtype: "success", result: "ok" };
    },
    createSdkMcpServer: () => ({}),
    tool: () => ({}),
  };
}

async function runWith(provider: ReturnType<typeof createClaudeProvider>) {
  const r = await (await compileGraph(spec, { providers: [provider] })).run();
  expect(r.status, String(r.error)).toBe("completed");
}

describe("Claude API key reaches Claude Code", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("passes an explicit apiKey as ANTHROPIC_API_KEY in the child env, not as an unknown option", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient");
    vi.stubEnv("FGQA_KEEP_ME", "kept");
    const sink: { options?: Record<string, unknown> } = {};
    await runWith(createClaudeProvider({ apiKey: "sk-explicit", deps: capturingDeps(sink) }));
    expect(sink.options).not.toHaveProperty("apiKey");
    const env = sink.options!["env"] as Record<string, string | undefined>;
    expect(env["ANTHROPIC_API_KEY"]).toBe("sk-explicit");
    // Claude Code gets the agent allowlist, not the rest of the host environment.
    expect(env).not.toHaveProperty("FGQA_KEEP_ME");
    expect(env["PATH"]).toBe(process.env["PATH"]);
  });

  it("reads a custom apiKeyEnv at run time when no apiKey is given", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient");
    vi.stubEnv("FGQA_CLAUDE_KEY", "sk-custom");
    const sink: { options?: Record<string, unknown> } = {};
    await runWith(createClaudeProvider({ apiKeyEnv: "FGQA_CLAUDE_KEY", deps: capturingDeps(sink) }));
    expect((sink.options!["env"] as Record<string, string>)["ANTHROPIC_API_KEY"]).toBe("sk-custom");
  });

  it("drops credentials Claude Code would prefer over the configured key", async () => {
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "bearer-ambient");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-ambient");
    const sink: { options?: Record<string, unknown> } = {};
    await runWith(createClaudeProvider({ apiKey: "sk-explicit", deps: capturingDeps(sink) }));
    const env = sink.options!["env"] as Record<string, string | undefined>;
    expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    // The host's own environment is not modified.
    expect(process.env["ANTHROPIC_AUTH_TOKEN"]).toBe("bearer-ambient");
  });

  it("passes the agent allowlist and the ambient key when no key is configured", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "oauth-ambient");
    vi.stubEnv("FGQA_GRAPH_SECRET", "ghp_should_not_leak");
    const sink: { options?: Record<string, unknown> } = {};
    await runWith(createClaudeProvider({ deps: capturingDeps(sink) }));
    expect(sink.options).not.toHaveProperty("apiKey");
    const env = sink.options!["env"] as Record<string, string | undefined>;
    expect(env["ANTHROPIC_API_KEY"]).toBe("sk-ambient");
    // No configured key: Claude Code's own credential lookup still works.
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("oauth-ambient");
    expect(env).not.toHaveProperty("FGQA_GRAPH_SECRET");
  });

  it("adds the names in inheritEnv", async () => {
    vi.stubEnv("FGQA_GH_TOKEN", "ghp_opt_in");
    vi.stubEnv("FGQA_OTHER", "left-out");
    const sink: { options?: Record<string, unknown> } = {};
    await runWith(createClaudeProvider({ apiKey: "sk-explicit", inheritEnv: ["FGQA_GH_TOKEN"], deps: capturingDeps(sink) }));
    const env = sink.options!["env"] as Record<string, string | undefined>;
    expect(env["FGQA_GH_TOKEN"]).toBe("ghp_opt_in");
    expect(env).not.toHaveProperty("FGQA_OTHER");
  });

  it("uses a declared custom apiKeyEnv from provider config end to end", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient");
    vi.stubEnv("FGQA_CLAUDE_FACTORY_KEY", "sk-from-config");
    const sink: { options?: Record<string, unknown> } = {};
    const { createClaudeProvider: real } = await vi.importActual<typeof import("./provider.js")>("./provider.js");
    vi.mocked(createClaudeProvider).mockImplementationOnce((o) => real({ ...o, deps: capturingDeps(sink) }));
    const provider = await createClaudeProviderFromConfig(
      "claude",
      { kind: "claude", apiKeyEnv: "FGQA_CLAUDE_FACTORY_KEY" },
      { secrets: ["FGQA_CLAUDE_FACTORY_KEY"] },
    );
    await runWith(provider);
    expect((sink.options!["env"] as Record<string, string>)["ANTHROPIC_API_KEY"]).toBe("sk-from-config");
  });
});
