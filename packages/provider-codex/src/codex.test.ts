import { describe, it, expect, afterEach, vi } from "vitest";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { createCodexProvider, codexEffort, type CodexProviderOptions } from "./provider.js";
import { fakeCodex, reply, usage, type FakeTurn } from "./testing.js";

const spec = (withBlock: Record<string, unknown> = {}, node: Record<string, unknown> = {}): GraphSpec =>
  ({
    metadata: { name: "codex" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "a", type: "agent", provider: "codex", with: { prompt: "p", output: { to: "answer" }, ...withBlock }, ...node }],
    edges: [
      { from: "START", to: "a" },
      { from: "a", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

async function run(turns: FakeTurn[], withBlock: Record<string, unknown> = {}, opts: Partial<CodexProviderOptions> = {}, node: Record<string, unknown> = {}) {
  const { factory, seen } = fakeCodex(turns);
  const provider = createCodexProvider({ apiKey: "test-key", codexFactory: factory, ...opts });
  const compiled = await compileGraph(spec(withBlock, node), { providers: [provider] });
  const events: Array<{ type: string; data?: unknown }> = [];
  compiled.events.subscribe((e) => { events.push(e as never); });
  const r = await compiled.run({ threadId: "t" });
  return { r, seen, events, provider };
}

describe("Codex adapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns the final agent message and reports usage", async () => {
    const { r, seen } = await run([reply("hello", usage(100, 40, 7))]);
    expect(r.status, String(r.error)).toBe("completed");
    expect(r.state?.["answer"]).toEqual({ text: "hello" });
    expect(seen.inputs).toEqual(["p"]);
    expect(seen.clients[0]!.apiKey).toBe("test-key");
  });

  it("maps cached tokens out of inputTokens", async () => {
    const { factory } = fakeCodex([reply("x", usage(100, 40, 7))]);
    const provider = createCodexProvider({ apiKey: "k", codexFactory: factory });
    const emitted: unknown[] = [];
    const result = await provider.run(
      { prompt: "p", tools: [], permission: "auto" },
      { node: { nodeId: "n" }, emit: (t: string, d: unknown) => { if (t === "usage") emitted.push(d); } } as never,
    );
    expect(result.usage).toMatchObject({ inputTokens: 60, outputTokens: 7, totalTokens: 67, cacheReadInputTokens: 40 });
    expect(emitted).toEqual([{ inputTokens: 60, outputTokens: 7, totalTokens: 67, cacheReadInputTokens: 40 }]);
  });

  it("starts the thread read-only, never asking, with the node model and effort (max runs as xhigh)", async () => {
    const { seen } = await run([reply("x")], { thinking: { effort: "max" } }, { cwd: "/tmp/w" }, { model: "gpt-5-codex" });
    expect(seen.threads[0]).toMatchObject({
      model: "gpt-5-codex",
      sandboxMode: "read-only",
      approvalPolicy: "never",
      skipGitRepoCheck: true,
      modelReasoningEffort: "xhigh",
    });
    expect(codexEffort("high")).toBe("high");
    expect(codexEffort(undefined)).toBeUndefined();
  });

  it("uses the provider's sandboxMode and default effort", async () => {
    const { seen } = await run([reply("x")], {}, { sandboxMode: "workspace-write", thinking: { effort: "low" } });
    expect(seen.threads[0]).toMatchObject({ sandboxMode: "workspace-write", modelReasoningEffort: "low" });
  });

  it("prepends the system prompt to the turn input", async () => {
    const { seen } = await run([reply("x")], { system: "Be brief." });
    expect(seen.inputs[0]).toBe("Be brief.\n\np");
  });

  it("gives Codex an explicit environment without unrelated host secrets", async () => {
    vi.stubEnv("FGQA_UNRELATED_SECRET", "nope");
    vi.stubEnv("OPENAI_BASE_URL", "https://example.test");
    const { seen } = await run([reply("x")]);
    const env = seen.clients[0]!.env;
    expect(env["FGQA_UNRELATED_SECRET"]).toBeUndefined();
    expect(env["PATH"]).toBeDefined();
  });

  it("reads the key from the environment when none is passed", async () => {
    vi.stubEnv("CODEX_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "sk-env");
    const { factory, seen } = fakeCodex([reply("x")]);
    const compiled = await compileGraph(spec(), { providers: [createCodexProvider({ codexFactory: factory })] });
    await compiled.run({ threadId: "t" });
    expect(seen.clients[0]!.apiKey).toBe("sk-env");
  });

  it("records tool use and messages as steps and events", async () => {
    const { r, events } = await run([
      {
        events: [
          { type: "turn.started" },
          { type: "item.started", item: { id: "c", type: "command_execution", command: "ls", aggregated_output: "", status: "in_progress" } },
          { type: "item.completed", item: { id: "c", type: "command_execution", command: "ls", aggregated_output: "a\n", exit_code: 0, status: "completed" } },
          { type: "item.completed", item: { id: "f", type: "file_change", changes: [{ path: "a", kind: "add" }], status: "completed" } },
          { type: "item.completed", item: { id: "r", type: "reasoning", text: "thinking" } },
          { type: "item.completed", item: { id: "m", type: "agent_message", text: "done" } },
          { type: "turn.completed", usage: usage() },
        ],
      },
    ]);
    expect(r.status, String(r.error)).toBe("completed");
    const types = events.map((e) => e.type);
    expect(types.filter((t) => t === "agent.tool.call")).toHaveLength(2);
    expect(types.filter((t) => t === "agent.tool.result")).toHaveLength(2);
    expect(events.find((e) => e.type === "agent.tool.result")?.data).toMatchObject({ tool: "shell", result: { output: "a\n", exitCode: 0 } });
  });

  it("fails the node when the turn fails", async () => {
    const { r } = await run([{ events: [{ type: "turn.started" }, { type: "turn.failed", error: { message: "rate limited" } }] }]);
    expect(r.status).toBe("error");
    expect(String(r.error)).toContain("rate limited");
  });

  it("fails when the stream ends without completing, naming the last error", async () => {
    const { r } = await run([{ events: [{ type: "error", message: "stream disconnected" }] }]);
    expect(r.status).toBe("error");
    expect(String(r.error)).toContain("stream disconnected");
  });

  it("surfaces an error thrown by the SDK (for example a missing binary)", async () => {
    const { r } = await run([{ throws: new Error("Unable to locate Codex CLI binaries") }]);
    expect(r.status).toBe("error");
    expect(String(r.error)).toContain("Unable to locate Codex CLI binaries");
  });

  it("passes the run's AbortSignal to the SDK", async () => {
    const { factory, seen } = fakeCodex([reply("x")]);
    const provider = createCodexProvider({ apiKey: "k", codexFactory: factory });
    const controller = new AbortController();
    await provider.run({ prompt: "p", tools: [], permission: "auto" }, { node: { nodeId: "n" }, emit() {}, signal: controller.signal } as never);
    expect(seen.turnOptions[0]?.signal).toBe(controller.signal);
  });

  it("does not start a turn once aborted", async () => {
    const { factory, seen } = fakeCodex([reply("x")]);
    const provider = createCodexProvider({ apiKey: "k", codexFactory: factory });
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.run({ prompt: "p", tools: [], permission: "auto" }, { node: { nodeId: "n" }, emit() {}, signal: controller.signal } as never),
    ).rejects.toBeDefined();
    expect(seen.inputs).toHaveLength(0);
  });

  describe("structured output", () => {
    const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false };

    it("sends the schema as outputSchema and parses the reply", async () => {
      const { r, seen } = await run([reply('{"n":3}')], { schema });
      expect(r.status, String(r.error)).toBe("completed");
      expect(r.state?.["answer"]).toEqual({ n: 3 });
      expect(seen.turnOptions[0]?.outputSchema).toEqual(schema);
    });

    it("repairs an invalid reply on the same thread", async () => {
      const { r, seen } = await run([reply('{"n":"x"}'), reply('{"n":4}')], { schema });
      expect(r.status, String(r.error)).toBe("completed");
      expect(r.state?.["answer"]).toEqual({ n: 4 });
      expect(seen.threads).toHaveLength(1);
      expect(seen.inputs).toHaveLength(2);
      expect(String(seen.inputs[1])).toContain("did not match the required JSON schema");
    });

    it("stops repairing after outputRepairs and fails the node", async () => {
      const { r, seen } = await run([reply("nope")], { schema }, { outputRepairs: 1 });
      expect(r.status).toBe("error");
      expect(seen.inputs).toHaveLength(2);
    });

    it("refuses an invalid outputRepairs before any turn", async () => {
      const { r, seen } = await run([reply("{}")], { schema }, { outputRepairs: 5 });
      expect(r.status).toBe("error");
      expect(seen.inputs).toHaveLength(0);
    });
  });

  it("declares its capabilities", () => {
    const caps = createCodexProvider({ apiKey: "k" }).capabilities;
    expect(caps).toMatchObject({ path: "sdk", toolCalling: false, mcp: false, imageInput: true, structuredOutput: true, thinking: ["effort"], nativeToolGating: false, nativeTools: "always" });
  });
});
