import { afterEach, describe, it, expect, vi } from "vitest";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { createCursorProvider, type CursorModelInfo, type CursorProviderOptions } from "./provider.js";
import { createCursorProviderFromConfig } from "./factory.js";

vi.mock("./provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider.js")>();
  return { ...actual, createCursorProvider: vi.fn(actual.createCursorProvider) };
});

const catalog: CursorModelInfo[] = [
  {
    id: "gpt-5",
    aliases: ["gpt5"],
    parameters: [{ id: "reasoning", values: [{ value: "low" }, { value: "high" }] }],
  },
  { id: "composer-2.5" },
];

const spec = (withBlock: Record<string, unknown>, model = "gpt-5"): GraphSpec =>
  ({
    metadata: { name: "cursor-thinking" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "think", type: "agent", provider: "cursor", model, with: { prompt: "p", output: { to: "answer" }, ...withBlock } }],
    edges: [
      { from: "START", to: "think" },
      { from: "think", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

async function run(withBlock: Record<string, unknown>, opts: Partial<CursorProviderOptions> = {}, model?: string) {
  const created: Array<Record<string, unknown>> = [];
  const provider = createCursorProvider({
    apiKey: "k",
    ...opts,
    agentFactory: async (o) => {
      created.push(o);
      return {
        async send() {
          return { async *stream() {}, async wait() { return { status: "finished", result: "ok" }; } };
        },
        async [Symbol.asyncDispose]() {},
      };
    },
  });
  const r = await (await compileGraph(spec(withBlock, model), { providers: [provider] })).run();
  return { r, created, provider };
}

describe("Cursor thinking control", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("passes listed model params as model.params", async () => {
    const { r, created } = await run({ thinking: { modelParams: { reasoning: "high" } } }, { modelCatalog: catalog });
    expect(r.status, String(r.error)).toBe("completed");
    expect(created[0]!["model"]).toEqual({ id: "gpt-5", params: [{ id: "reasoning", value: "high" }] });
  });

  it("matches the model by alias", async () => {
    const { r } = await run({ thinking: { modelParams: { reasoning: "low" } } }, { modelCatalog: catalog }, "gpt5");
    expect(r.status, String(r.error)).toBe("completed");
  });

  it("sends no params when none are set, without listing models", async () => {
    const listModels = vi.fn(async () => catalog);
    const { created } = await run({}, { listModels });
    expect(created[0]!["model"]).toEqual({ id: "gpt-5" });
    expect(listModels).not.toHaveBeenCalled();
  });

  it.each([
    [{ effort: "high" }, /no parameter "effort" \(known: reasoning\)/],
    [{ reasoning: "max" }, /does not accept "max" \(allowed: low, high\)/],
  ])("fails validate() on %j when a catalog is given", async (modelParams, message) => {
    await expect(run({ thinking: { modelParams } }, { modelCatalog: catalog })).rejects.toThrow(message);
  });

  it("lists models once and fails the node before any agent is created on an unknown id", async () => {
    const listModels = vi.fn(async () => catalog);
    const provider = createCursorProvider({ apiKey: "k", listModels, agentFactory: vi.fn() });
    const compiled = await compileGraph(spec({ thinking: { modelParams: { effort: "high" } } }), { providers: [provider] });
    const first = await compiled.run();
    const second = await compiled.run();
    for (const r of [first, second]) {
      expect(r.status).toBe("error");
      expect(r.error).toMatchObject({ code: "PROVIDER_MODEL_PARAM_UNKNOWN", retryable: false });
    }
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it("accepts ids and values that only a model variant lists", async () => {
    const { r, created } = await run(
      { thinking: { modelParams: { thinking: "on" } } },
      { modelCatalog: [{ id: "gpt-5", variants: [{ params: [{ id: "thinking", value: "on" }] }] }] },
    );
    expect(r.status, String(r.error)).toBe("completed");
    expect(created[0]!["model"]).toEqual({ id: "gpt-5", params: [{ id: "thinking", value: "on" }] });
  });

  it("codes a failed model listing and lists again on the next run", async () => {
    const listModels = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(catalog);
    const provider = createCursorProvider({
      apiKey: "k",
      listModels,
      agentFactory: async () => ({
        async send() {
          return { async *stream() {}, async wait() { return { status: "finished", result: "ok" }; } };
        },
        async [Symbol.asyncDispose]() {},
      }),
    });
    const compiled = await compileGraph(spec({ thinking: { modelParams: { reasoning: "low" } } }), { providers: [provider] });
    const first = await compiled.run();
    expect(first.error).toMatchObject({ code: "PROVIDER_MODEL_LIST_FAILED", retryable: true });
    const second = await compiled.run();
    expect(second.status, String(second.error)).toBe("completed");
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it("refuses params for a model the account cannot see", async () => {
    const { r, created } = await run({ thinking: { modelParams: { reasoning: "low" } } }, { listModels: async () => catalog }, "secret-model");
    expect(r.error).toMatchObject({ code: "PROVIDER_MODEL_PARAM_UNKNOWN" });
    expect(r.error?.message).toMatch(/not in this account's Cursor model list/);
    expect(created).toHaveLength(0);
  });

  it("merges provider default params under node params key by key", async () => {
    const { created } = await run(
      { thinking: { modelParams: { reasoning: "high" } } },
      { modelCatalog: [{ id: "gpt-5", parameters: [...catalog[0]!.parameters!, { id: "verbosity", values: [{ value: "low" }] }] }], thinking: { modelParams: { reasoning: "low", verbosity: "low" } } },
    );
    expect(created[0]!["model"]).toEqual({ id: "gpt-5", params: [{ id: "reasoning", value: "high" }, { id: "verbosity", value: "low" }] });
  });

  it("refuses a Claude token budget at compile", async () => {
    await expect(run({ thinking: { budgetTokens: 100 } }, { modelCatalog: catalog })).rejects.toThrow(/with\.thinking\.budgetTokens/);
  });

  it("builds from config with only allowlisted fields, ignoring a smuggled options bag", async () => {
    vi.stubEnv("CURSOR_API_KEY", "real");
    const built = vi.mocked(createCursorProvider);
    built.mockClear();
    await createCursorProviderFromConfig("cursor", {
      kind: "cursor",
      thinking: { modelParams: { reasoning: "high" } },
      outputRepairs: 1,
      options: { apiKey: "smuggled", agentFactory: "x", runtime: "cloud", models: ["gpt-5"] } as never,
    });
    const passed = built.mock.calls[0]![0]!;
    expect(passed).toMatchObject({ apiKey: "real", runtime: "local", outputRepairs: 1, models: ["gpt-5"], thinking: { modelParams: { reasoning: "high" } } });
    expect(passed).not.toHaveProperty("agentFactory");
  });
});
