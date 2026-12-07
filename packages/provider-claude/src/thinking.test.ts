import { afterEach, describe, it, expect, vi } from "vitest";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { createClaudeProvider, type ClaudeProviderOptions } from "./provider.js";

vi.mock("./provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider.js")>();
  return { ...actual, createClaudeProvider: vi.fn(actual.createClaudeProvider) };
});
import { createClaudeProviderFromConfig } from "./factory.js";

const spec = (withBlock: Record<string, unknown>): GraphSpec =>
  ({
    metadata: { name: "claude-thinking" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "think", type: "agent", provider: "claude", with: { prompt: "p", output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "think" },
      { from: "think", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

async function queryOptions(withBlock: Record<string, unknown>, opts: Omit<ClaudeProviderOptions, "deps"> = {}) {
  let captured: Record<string, unknown> | undefined;
  const provider = createClaudeProvider({
    ...opts,
    deps: {
      query: async function* (req) {
        captured = req.options;
        yield { type: "result", subtype: "success", result: "ok" };
      },
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
    },
  });
  const r = await (await compileGraph(spec(withBlock), { providers: [provider] })).run();
  expect(r.status, String(r.error)).toBe("completed");
  return captured!;
}

describe("Claude thinking control", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("maps with.thinking.budgetTokens to maxThinkingTokens", async () => {
    expect((await queryOptions({ thinking: { budgetTokens: 12000 } }))["maxThinkingTokens"]).toBe(12000);
  });

  it("passes 0 through to turn thinking off", async () => {
    expect((await queryOptions({ thinking: { budgetTokens: 0 } }))["maxThinkingTokens"]).toBe(0);
  });

  it("leaves the SDK default alone when nothing is set", async () => {
    expect(await queryOptions({})).not.toHaveProperty("maxThinkingTokens");
  });

  it("uses the provider default and lets the node override it", async () => {
    const opts = { thinking: { budgetTokens: 4000 } };
    expect((await queryOptions({}, opts))["maxThinkingTokens"]).toBe(4000);
    expect((await queryOptions({ thinking: { budgetTokens: 0 } }, opts))["maxThinkingTokens"]).toBe(0);
  });

  it("never sends effort or a thinking object on the pinned SDK", async () => {
    const options = await queryOptions({ thinking: { budgetTokens: 1 } });
    expect(options).not.toHaveProperty("effort");
    expect(options).not.toHaveProperty("thinking");
  });

  it("refuses Cursor model params at compile", async () => {
    await expect(queryOptions({ thinking: { modelParams: { a: "b" } } })).rejects.toThrow(/with\.thinking\.modelParams/);
  });

  it("builds from config with only allowlisted fields, ignoring a smuggled options bag", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-real");
    const built = vi.mocked(createClaudeProvider);
    built.mockClear();
    await createClaudeProviderFromConfig("claude", {
      kind: "claude",
      thinking: { budgetTokens: 3000 },
      // Unparsed config from a host: these keys must not reach the adapter.
      options: { apiKey: "sk-smuggled", permissionMode: "bypassPermissions", deps: {}, models: ["claude-sonnet-4.5"] } as never,
    });
    const passed = built.mock.calls[0]![0]!;
    expect(passed).toMatchObject({ apiKey: "sk-real", thinking: { budgetTokens: 3000 }, models: ["claude-sonnet-4.5"] });
    expect(passed).not.toHaveProperty("permissionMode");
    expect(passed).not.toHaveProperty("deps");
  });
});
