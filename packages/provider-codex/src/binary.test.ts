import { describe, expect, it } from "vitest";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { resolveCodexBinary, codexBinaryAvailableSync } from "./binary.js";
import { createCodexProvider } from "./provider.js";
import { createCodexProviderFromConfig } from "./factory.js";
import { fakeCodex, reply, usage } from "./testing.js";

const missing = { bundled: () => false, onPath: async () => ({ ok: false, binary: "codex" }), onPathSync: () => ({ ok: false, binary: "codex" }) };

describe("resolveCodexBinary", () => {
  it("prefers the explicit override", async () => {
    expect(await resolveCodexBinary("/x/codex", { bundled: () => true })).toEqual({ source: "override", path: "/x/codex" });
  });
  it("uses the bundled binary before PATH", async () => {
    expect(await resolveCodexBinary(undefined, { bundled: () => true, onPath: async () => ({ ok: true, binary: "codex" }) })).toEqual({ source: "bundled" });
  });
  it("falls back to codex on PATH", async () => {
    expect(await resolveCodexBinary(undefined, { ...missing, onPath: async () => ({ ok: true, binary: "codex" }) })).toEqual({ source: "path", path: "codex" });
  });
  it("returns undefined when nothing is found", async () => {
    expect(await resolveCodexBinary(undefined, missing)).toBeUndefined();
    expect(codexBinaryAvailableSync(undefined, missing)).toBe(false);
    expect(codexBinaryAvailableSync("/x", missing)).toBe(true);
  });
});

const spec = {
  metadata: { name: "codex" },
  state: { channels: { answer: { type: "object" } } },
  nodes: [{ id: "a", type: "agent", provider: "codex", with: { prompt: "p", output: { to: "answer" } } }],
  edges: [{ from: "START", to: "a" }, { from: "a", to: "END" }],
  runtime: { checkpoint: { enabled: false } },
} as unknown as GraphSpec;

describe("codex provider binary lookup", () => {
  it("fails before any turn with PROVIDER_BINARY_MISSING", async () => {
    const { factory, seen } = fakeCodex([reply("x", usage(1, 1, 0))]);
    const provider = createCodexProvider({ apiKey: "k", codexFactory: factory, binaryProbes: missing });
    const compiled = await compileGraph(spec, { providers: [provider] });
    const r = await compiled.run({ threadId: "t" });
    expect(r.status).toBe("error");
    expect(String(r.error)).toContain("npm i -g @openai/codex");
    expect(seen.clients).toHaveLength(0);
    const warn = provider.validate?.({}, { id: "a" }) ?? [];
    expect(warn.some((d) => d.severity === "warning" && d.message.includes("brew install codex"))).toBe(true);
  });

  it("passes the PATH binary to the SDK as codexPathOverride", async () => {
    const { factory, seen } = fakeCodex([reply("ok", usage(1, 1, 0))]);
    const provider = createCodexProvider({
      apiKey: "k",
      codexFactory: factory,
      binaryProbes: { ...missing, onPath: async () => ({ ok: true, binary: "/usr/bin/codex" }) },
    });
    const compiled = await compileGraph(spec, { providers: [provider] });
    expect((await compiled.run({ threadId: "t" })).status).toBe("completed");
    expect(seen.clients[0]!.codexPathOverride).toBe("/usr/bin/codex");
  });

  it("maps the spec's codexPath", async () => {
    const provider = await createCodexProviderFromConfig("codex", { kind: "codex", codexPath: "/opt/codex" });
    expect(provider.validate?.({}, { id: "a" }).some((d) => d.message.includes("No codex binary"))).toBe(false);
  });
});
