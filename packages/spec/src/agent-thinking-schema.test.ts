import { describe, expect, it } from "vitest";
import { AgentWithSchema, ClaudeProviderConfigSchema, CodexProviderConfigSchema, CursorProviderConfigSchema } from "./index.js";

describe("with.thinking", () => {
  it("accepts a token budget and model params", () => {
    expect(AgentWithSchema.safeParse({ prompt: "p", thinking: { budgetTokens: 0 } }).success).toBe(true);
    expect(AgentWithSchema.safeParse({ prompt: "p", thinking: { budgetTokens: 16000 } }).success).toBe(true);
    expect(AgentWithSchema.safeParse({ prompt: "p", thinking: { modelParams: { thinking: "high" } } }).success).toBe(true);
  });

  it.each([
    { effort: "high" },
    { effort: "max", mode: "adaptive" },
    { mode: "disabled" },
    { mode: "enabled", budgetTokens: 2048 },
  ])("accepts named Claude controls %j", (thinking) => {
    expect(AgentWithSchema.safeParse({ prompt: "p", thinking }).success).toBe(true);
  });

  it.each([
    { budgetTokens: -1 },
    { budgetTokens: 1.5 },
    { modelParams: { thinking: 3 } },
    { effort: "extreme" },
    { mode: "auto" },
    { mode: "enabled" },
    { mode: "adaptive", budgetTokens: 1000 },
    { mode: "disabled", budgetTokens: 0 },
    { maxThinkingTokens: 1000 },
  ])("rejects %j", (thinking) => {
    expect(AgentWithSchema.safeParse({ prompt: "p", thinking }).success).toBe(false);
  });
});

describe("Claude and Cursor provider options", () => {
  it("accept provider-level thinking defaults", () => {
    expect(ClaudeProviderConfigSchema.safeParse({ kind: "claude", thinking: { budgetTokens: 4000 } }).success).toBe(true);
    expect(ClaudeProviderConfigSchema.safeParse({ kind: "claude", thinking: { mode: "adaptive", effort: "high" } }).success).toBe(true);
    expect(ClaudeProviderConfigSchema.safeParse({ kind: "claude", thinking: { mode: "enabled" } }).success).toBe(false);
    expect(CursorProviderConfigSchema.safeParse({ kind: "cursor", thinking: { modelParams: { a: "b" } }, outputRepairs: 1 }).success).toBe(true);
  });

  it.each(["apiKey", "permissionMode", "extraArgs", "maxThinkingTokens", "agentFactory"])(
    "refuse %s smuggled through options",
    (key) => {
      expect(ClaudeProviderConfigSchema.safeParse({ kind: "claude", options: { [key]: "x" } }).success).toBe(false);
      expect(CursorProviderConfigSchema.safeParse({ kind: "cursor", options: { [key]: "x" } }).success).toBe(false);
    },
  );

  it("refuse a provider-level thinking field the adapter cannot honor", () => {
    expect(ClaudeProviderConfigSchema.safeParse({ kind: "claude", thinking: { modelParams: { a: "b" } } }).success).toBe(false);
    expect(CursorProviderConfigSchema.safeParse({ kind: "cursor", thinking: { budgetTokens: 10 } }).success).toBe(false);
    expect(CursorProviderConfigSchema.safeParse({ kind: "cursor", thinking: { effort: "high" } }).success).toBe(false);
  });

  it("still accept options.models", () => {
    expect(ClaudeProviderConfigSchema.safeParse({ kind: "claude", options: { models: ["claude-sonnet-4.5"] } }).success).toBe(true);
  });

  it("bound Cursor outputRepairs to 0–2", () => {
    expect(CursorProviderConfigSchema.safeParse({ kind: "cursor", outputRepairs: 3 }).success).toBe(false);
  });
});

describe("Codex provider options", () => {
  it("accepts sandboxMode, effort and outputRepairs", () => {
    expect(CodexProviderConfigSchema.safeParse({ kind: "codex", sandboxMode: "workspace-write", thinking: { effort: "max" }, outputRepairs: 1 }).success).toBe(true);
  });

  it("refuses an unknown sandboxMode, other thinking fields, a smuggled option and outputRepairs above 2", () => {
    expect(CodexProviderConfigSchema.safeParse({ kind: "codex", sandboxMode: "none" }).success).toBe(false);
    expect(CodexProviderConfigSchema.safeParse({ kind: "codex", thinking: { budgetTokens: 10 } }).success).toBe(false);
    expect(CodexProviderConfigSchema.safeParse({ kind: "codex", options: { apiKey: "x" } }).success).toBe(false);
    expect(CodexProviderConfigSchema.safeParse({ kind: "codex", outputRepairs: 3 }).success).toBe(false);
  });
});

describe("codexPath", () => {
  it("accepts a path and refuses an empty one", () => {
    expect(CodexProviderConfigSchema.safeParse({ kind: "codex", codexPath: "/usr/local/bin/codex" }).success).toBe(true);
    expect(CodexProviderConfigSchema.safeParse({ kind: "codex", codexPath: "" }).success).toBe(false);
  });
});
