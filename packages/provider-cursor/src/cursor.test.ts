import { describe, it, expect } from "vitest";
import { compileGraph, registerTool, type GraphSpec } from "@flowgraph/core";
import { createCursorProvider, type CursorAgentFactory } from "./provider.js";

function fakeAgentFactory(streamEvents: unknown[], waitResult = { status: "finished", result: "Done." }): CursorAgentFactory {
  return async () => ({
    async send() {
      return {
        async *stream() {
          for (const e of streamEvents) yield e;
        },
        async wait() {
          return waitResult;
        },
      };
    },
    async [Symbol.asyncDispose]() {},
  });
}

const baseSpec = (withBlock: Record<string, unknown>): GraphSpec =>
  ({
    metadata: { name: "cursor-graph" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "agent", type: "agent", provider: "cursor", with: withBlock }],
    edges: [
      { from: "START", to: "agent" },
      { from: "agent", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

describe("@flowgraph/provider-cursor", () => {
  it("returns assistant text from stream + wait", async () => {
    const provider = createCursorProvider({
      apiKey: "test-key",
      agentFactory: fakeAgentFactory([
        { type: "assistant", message: { content: [{ type: "text", text: "Hello from Cursor." }] } },
      ]),
    });

    const compiled = await compileGraph(
      baseSpec({ prompt: "Hi", output: { to: "answer" } }),
      { providers: [provider] },
    );
    const r = await compiled.run({ input: {} });
    expect(r.status).toBe("completed");
    expect((r.state["answer"] as { text: string }).text).toBe("Done.");
  });

  it("invokes custom tools through governance", async () => {
    registerTool({ name: "lookup", handler: () => ({ ok: true }) });
    const provider = createCursorProvider({
      apiKey: "test-key",
      agentFactory: fakeAgentFactory([]),
    });

    const events: string[] = [];
    const compiled = await compileGraph(
      baseSpec({
        prompt: "lookup",
        tools: [{ function: "lookup" }],
        output: { to: "answer" },
      }),
      { providers: [provider], sinks: [(e) => { events.push(e.type); }] },
    );
    const r = await compiled.run({ input: {} });
    expect(r.status).toBe("completed");
    expect(events).toContain("agent.usage");
  });

  it("refuses builtin tools with permission ask (APPROVAL_UNSUPPORTED) instead of warning", async () => {
    let created = false;
    const provider = createCursorProvider({
      apiKey: "test-key",
      agentFactory: async (options) => {
        created = true;
        return fakeAgentFactory([])(options);
      },
    });
    // The adapter no longer warns on its own; core lint refuses the node.
    const diags = provider.validate?.({ tools: [{ builtin: ["Read"] }], permission: "ask" }) ?? [];
    expect(diags.filter((d) => !d.message.startsWith("Missing "))).toEqual([]);
    expect(provider.capabilities.nativeToolGating).toBe(false);

    const spec = baseSpec({ prompt: "go", tools: [{ builtin: ["Read"] }], permission: "ask", output: { to: "answer" } });
    await expect(compileGraph(spec, { providers: [provider] })).rejects.toThrow(/asks for tool approval \(with\.permission: ask\).*Read/);
    expect(created).toBe(false);
  });

  it("does not map permission ask onto Cursor's model-based autoReview", async () => {
    registerTool({ name: "cursor_review_lookup", handler: () => ({ ok: true }) });
    let created: Record<string, unknown> | undefined;
    const inner = fakeAgentFactory([]);
    const provider = createCursorProvider({
      apiKey: "test-key",
      agentFactory: async (opts) => {
        created = opts;
        return inner(opts);
      },
    });
    const spec = baseSpec({ prompt: "go", tools: [{ function: "cursor_review_lookup" }], permission: "ask", output: { to: "answer" } });
    await (await compileGraph(spec, { providers: [provider] })).run({ input: {} });
    expect((created?.["local"] as Record<string, unknown>)["autoReview"]).toBeUndefined();
  });

  it("validate checks the configured key, not a hardcoded variable name", () => {
    const missing = (p: ReturnType<typeof createCursorProvider>) =>
      (p.validate?.({}) ?? []).filter((d) => d.message.startsWith("Missing ")).map((d) => d.message);
    const saved = { ...process.env };
    try {
      delete process.env["CURSOR_API_KEY"];
      delete process.env["FGQA_CURSOR_KEY"];
      expect(missing(createCursorProvider({ apiKey: "configured-key", agentFactory: fakeAgentFactory([]) }))).toEqual([]);
      expect(missing(createCursorProvider({ apiKeyEnv: "FGQA_CURSOR_KEY", agentFactory: fakeAgentFactory([]) }))).toEqual([
        "Missing FGQA_CURSOR_KEY. Set it before running Cursor provider nodes.",
      ]);
      process.env["FGQA_CURSOR_KEY"] = "set";
      expect(missing(createCursorProvider({ apiKeyEnv: "FGQA_CURSOR_KEY", agentFactory: fakeAgentFactory([]) }))).toEqual([]);
    } finally {
      process.env = saved;
    }
  });

  it("trusts the local workspace by default (no TTY after handoff)", async () => {
    let created: Record<string, unknown> | undefined;
    const inner = fakeAgentFactory([]);
    const provider = createCursorProvider({
      apiKey: "test-key",
      agentFactory: async (opts) => {
        created = opts;
        return inner(opts);
      },
    });

    const compiled = await compileGraph(
      baseSpec({ prompt: "Hi", output: { to: "answer" } }),
      { providers: [provider] },
    );
    await compiled.run({ input: {} });
    const local = created?.["local"] as { trust?: boolean } | undefined;
    expect(local?.trust).toBe(true);
  });

  it("refuses a node with a sandbox profile, since Cursor's native tools cannot be checked", async () => {
    let created = false;
    const provider = createCursorProvider({
      apiKey: "test-key",
      agentFactory: async (options) => {
        created = true;
        return fakeAgentFactory([])(options);
      },
    });
    const spec = baseSpec({ prompt: "go", output: { to: "answer" } });
    (spec.nodes[0] as Record<string, unknown>)["sandbox"] = { read: ["."], commands: ["git status"] };
    await expect(compileGraph(spec, { providers: [provider] })).rejects.toThrow(/sandbox profile/);
    expect(created).toBe(false);

    const problem = provider.validate!({}, { id: "agent", sandbox: true }).find((d) => d.message.includes("sandbox profile"));
    expect(problem?.severity).toBe("error");
  });

  it("leaves Cursor's sandbox alone without a profile", async () => {
    let created: Record<string, unknown> | undefined;
    const factory = fakeAgentFactory([]);
    const provider = createCursorProvider({
      apiKey: "test-key",
      agentFactory: async (options) => {
        created = options;
        return factory(options);
      },
    });
    const compiled = await compileGraph(baseSpec({ prompt: "go", output: { to: "answer" } }), { providers: [provider] });
    await compiled.run({ input: {} });
    expect((created?.["local"] as Record<string, unknown>)["sandboxOptions"]).toBeUndefined();
  });
});
