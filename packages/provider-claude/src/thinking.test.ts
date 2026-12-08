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

  it("maps with.thinking.budgetTokens to an enabled thinking budget", async () => {
    expect((await queryOptions({ thinking: { budgetTokens: 12000 } }))["thinking"]).toEqual({
      type: "enabled",
      budgetTokens: 12000,
    });
  });

  it("turns thinking off for a budget of 0", async () => {
    expect((await queryOptions({ thinking: { budgetTokens: 0 } }))["thinking"]).toEqual({ type: "disabled" });
  });

  it.each([
    [{ mode: "adaptive" }, { type: "adaptive" }],
    [{ mode: "disabled" }, { type: "disabled" }],
    [{ mode: "enabled", budgetTokens: 2048 }, { type: "enabled", budgetTokens: 2048 }],
  ])("maps with.thinking %j to SDK thinking %j", async (thinking, expected) => {
    expect((await queryOptions({ thinking }))["thinking"]).toEqual(expected);
  });

  it.each(["low", "medium", "high", "xhigh", "max"])("sends effort %s as the SDK effort level", async (effort) => {
    const options = await queryOptions({ thinking: { effort } });
    expect(options["effort"]).toBe(effort);
    // Effort alone does not pick a thinking mode; the model default stays.
    expect(options).not.toHaveProperty("thinking");
  });

  it("combines effort with a thinking mode", async () => {
    const options = await queryOptions({ thinking: { mode: "adaptive", effort: "low" } });
    expect(options).toMatchObject({ thinking: { type: "adaptive" }, effort: "low" });
  });

  it("never sends the deprecated maxThinkingTokens", async () => {
    for (const thinking of [{ budgetTokens: 1 }, { budgetTokens: 0 }, { mode: "adaptive" }, {}]) {
      expect(await queryOptions({ thinking })).not.toHaveProperty("maxThinkingTokens");
    }
  });

  it("leaves the SDK default alone when nothing is set", async () => {
    const options = await queryOptions({});
    expect(options).not.toHaveProperty("thinking");
    expect(options).not.toHaveProperty("effort");
  });

  it("uses the provider default and lets the node override it", async () => {
    const opts = { thinking: { budgetTokens: 4000 } };
    expect((await queryOptions({}, opts))["thinking"]).toEqual({ type: "enabled", budgetTokens: 4000 });
    expect((await queryOptions({ thinking: { budgetTokens: 0 } }, opts))["thinking"]).toEqual({ type: "disabled" });
  });

  it("replaces a provider mode with the node's budget as a pair, and overrides effort on its own", async () => {
    const opts = { thinking: { mode: "adaptive" as const, effort: "high" as const } };
    // The node's budget does not combine with the provider's adaptive mode.
    expect(await queryOptions({ thinking: { budgetTokens: 1000 } }, opts)).toMatchObject({
      thinking: { type: "enabled", budgetTokens: 1000 },
      effort: "high",
    });
    // A node effort leaves the provider's thinking mode in place.
    expect(await queryOptions({ thinking: { effort: "low" } }, opts)).toMatchObject({
      thinking: { type: "adaptive" },
      effort: "low",
    });
  });

  it.each([
    { mode: "enabled" },
    { mode: "enabled", budgetTokens: 0 },
    { mode: "adaptive", budgetTokens: 1000 },
    { mode: "disabled", budgetTokens: 0 },
    { effort: "extreme" },
    { mode: "auto" },
  ])("refuses with.thinking %j at compile", async (thinking) => {
    await expect(queryOptions({ thinking })).rejects.toThrow(/thinking/);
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
      thinking: { budgetTokens: 3000, effort: "medium", smuggled: true } as never,
      // Unparsed config from a host: these keys must not reach the adapter.
      options: { apiKey: "sk-smuggled", permissionMode: "bypassPermissions", deps: {}, models: ["claude-sonnet-4.5"] } as never,
    });
    const passed = built.mock.calls[0]![0]!;
    expect(passed).toMatchObject({ apiKey: "sk-real", models: ["claude-sonnet-4.5"] });
    expect(passed.thinking).toEqual({ budgetTokens: 3000, effort: "medium" });
    expect(passed).not.toHaveProperty("permissionMode");
    expect(passed).not.toHaveProperty("deps");
  });
});
