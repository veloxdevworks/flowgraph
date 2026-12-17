import { describe, expect, it, vi } from "vitest";
import { GraphSpecSchema } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { createScriptedProvider, type AgentRequest } from "./providers/index.js";
import { offlineProviderValidations, providerConfigDiagnostics } from "./providers/diagnostics.js";

function graph(thinking: unknown, providers?: Record<string, unknown>, provider = "p") {
  return GraphSpecSchema.parse({
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "thinking" },
    ...(providers ? { providers } : {}),
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "think", type: "agent", provider, with: { prompt: "p", thinking, output: { to: "answer" } } }],
    edges: [
      { from: "START", to: "think" },
      { from: "think", to: "END" },
    ],
  });
}

describe("with.thinking", () => {
  it("reaches a provider that declares the field", async () => {
    const run = vi.fn((_req: AgentRequest) => ({ output: { text: "ok" }, stopReason: "done" as const }));
    const provider = createScriptedProvider("p", run, { thinking: ["budgetTokens"] });
    const r = await (await compileGraph(graph({ budgetTokens: 2048 }), { providers: [provider] })).run();
    expect(r.status, String(r.error)).toBe("completed");
    expect(run.mock.calls[0]![0]).toMatchObject({ thinking: { budgetTokens: 2048 } });
  });

  it("refuses at compile a field the provider cannot honor", async () => {
    const run = vi.fn((_req: AgentRequest) => ({ output: { text: "ok" }, stopReason: "done" as const }));
    const provider = createScriptedProvider("p", run, { thinking: ["budgetTokens"] });
    await expect(compileGraph(graph({ modelParams: { reasoning: "high" } }), { providers: [provider] })).rejects.toThrow(
      /nodes\.think\.with\.thinking\.modelParams: Provider "p" does not support with\.thinking\.modelParams/,
    );
    const silent = createScriptedProvider("p", run);
    await expect(compileGraph(graph({ budgetTokens: 1 }), { providers: [silent] })).rejects.toThrow(/thinking\.budgetTokens/);
    expect(run).not.toHaveBeenCalled();
  });

  it("fails the node before the call if the adapter stops supporting a field after compile", async () => {
    // Guards adapters whose capabilities are resolved late (plugins, hosts
    // that swap adapters); nothing is sent and nothing is billed.
    const run = vi.fn((_req: AgentRequest) => ({ output: { text: "ok" }, stopReason: "done" as const }));
    const provider = createScriptedProvider("p", run, { thinking: ["budgetTokens"] });
    const compiled = await compileGraph(graph({ budgetTokens: 1 }), { providers: [provider] });
    provider.capabilities.thinking = [];
    const r = await compiled.run();
    expect(r.status).toBe("error");
    expect(r.error).toMatchObject({ code: "PROVIDER_THINKING_UNSUPPORTED", retryable: false });
    expect(run).not.toHaveBeenCalled();
  });

  it("is reported by offline validation for declared providers", () => {
    const diags = (spec: ReturnType<typeof graph>) =>
      providerConfigDiagnostics(spec, offlineProviderValidations(spec)).filter((d) => d.path?.includes("thinking"));
    expect(diags(graph({ modelParams: { a: "b" } }, { p: { kind: "claude" } }))).toEqual([
      expect.objectContaining({ severity: "error", path: "nodes.think.with.thinking.modelParams" }),
    ]);
    expect(diags(graph({ budgetTokens: 10 }, { p: { kind: "cursor" } }))).toEqual([
      expect.objectContaining({ severity: "error", path: "nodes.think.with.thinking.budgetTokens" }),
    ]);
    expect(diags(graph({ budgetTokens: 10 }, { p: { kind: "langchain", vendor: "openai", model: "gpt-4o" } }))).toHaveLength(1);
    expect(diags(graph({ budgetTokens: 10 }, { p: { kind: "claude" } }))).toEqual([]);
    expect(diags(graph({ modelParams: { a: "b" } }, { p: { kind: "cursor" } }))).toEqual([]);
    expect(diags(graph({ mode: "adaptive", effort: "high" }, { p: { kind: "claude" } }))).toEqual([]);
    expect(diags(graph({ effort: "high" }, { p: { kind: "cursor" } }))).toEqual([
      expect.objectContaining({ severity: "error", path: "nodes.think.with.thinking.effort" }),
    ]);
    expect(diags(graph({ effort: "max" }, { p: { kind: "codex" } }))).toEqual([]);
    expect(diags(graph({ budgetTokens: 10 }, { p: { kind: "codex" } }))).toEqual([
      expect.objectContaining({ severity: "error", path: "nodes.think.with.thinking.budgetTokens" }),
    ]);
  });
});
