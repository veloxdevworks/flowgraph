import { describe, it, expect } from "vitest";
import { compileGraph, registerTool, type GraphSpec } from "@flowgraph/core";
import { createCodexProvider } from "./provider.js";
import { fakeCodex, reply } from "./testing.js";

const graph = (withBlock: Record<string, unknown>, node: Record<string, unknown> = {}): GraphSpec =>
  ({
    metadata: { name: "codex-tools" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "a", type: "agent", provider: "codex", with: { prompt: "p", output: { to: "answer" }, ...withBlock }, ...node }],
    edges: [
      { from: "START", to: "a" },
      { from: "a", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

describe("Codex adapter tools", () => {
  it("validate() rejects flowgraph function tools Codex cannot expose", () => {
    const provider = createCodexProvider({ apiKey: "k" });
    const diags = provider.validate!({ tools: [{ function: "lookup" }, { mcp: "docs" }] }, { id: "a" });
    expect(diags.filter((d) => d.severity === "error")).toHaveLength(1);
    expect(diags[0]!.message).toContain("lookup");
    expect(diags[0]!.message).toContain("mcp:docs");
    expect(diags[0]!.message).toContain("no tool callback");
  });

  it("validate() warns that builtin lists do not limit Codex, and rejects a sandbox profile", () => {
    const provider = createCodexProvider({ apiKey: "k", codexPathOverride: "/x/codex" });
    const diags = provider.validate!({ tools: [{ builtin: ["Read"] }] }, { id: "a", sandbox: true });
    expect(diags.map((d) => d.severity).sort()).toEqual(["error", "warning"]);
  });

  it("validate() warns when there is no API key", () => {
    const provider = createCodexProvider({ apiKeyEnv: "FGQA_CODEX_NO_SUCH_KEY" });
    expect(provider.validate!({}, { id: "a" }).some((d) => d.severity === "warning" && d.message.includes("codex login"))).toBe(true);
  });

  it("refuses a node with function tools at run time, before any turn", async () => {
    registerTool({ name: "codex_lookup", handler: () => ({ ok: true }) });
    const { factory, seen } = fakeCodex([reply("x")]);
    const provider = createCodexProvider({ apiKey: "k", codexFactory: factory });
    // Called directly, as a host that skips lint would.
    await expect(
      provider.run({ prompt: "p", tools: [{ name: "codex_lookup", kind: "function" }], permission: "auto" }, { node: { nodeId: "a" }, emit() {} } as never),
    ).rejects.toMatchObject({ code: "PROVIDER_TOOLS_UNSUPPORTED" });
    expect(seen.inputs).toHaveLength(0);
  });

  it("fails compile or run for a graph with function tools", async () => {
    registerTool({ name: "codex_lookup2", handler: () => ({ ok: true }) });
    const { factory, seen } = fakeCodex([reply("x")]);
    const outcome = await compileGraph(graph({ tools: [{ function: "codex_lookup2" }] }), {
      providers: [createCodexProvider({ apiKey: "k", codexFactory: factory })],
    }).then((c) => c.run({ threadId: "t" }), (e: unknown) => e);
    const message = outcome instanceof Error ? outcome.message : String((outcome as { error?: unknown }).error);
    expect(message).toContain("Codex");
    expect(seen.inputs).toHaveLength(0);
  });

  it("refuses with.permission: ask (Codex's own tools cannot be gated)", async () => {
    const { factory } = fakeCodex([reply("x")]);
    const outcome = await compileGraph(graph({ permission: "ask" }), {
      providers: [createCodexProvider({ apiKey: "k", codexFactory: factory })],
    }).then((c) => c.run({ threadId: "t" }), (e: unknown) => e);
    const message = outcome instanceof Error ? outcome.message : String((outcome as { error?: unknown }).error);
    expect(message).toContain("asks for tool approval");
  });
});
