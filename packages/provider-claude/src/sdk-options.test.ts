import { describe, expect, it } from "vitest";
import { compileGraph, type GraphSpec } from "@flowgraph/core";
import { CLAUDE_CODE_EXECUTABLE_ENV, claudeCodeExecutable, createClaudeProvider } from "./provider.js";

const spec = {
  metadata: { name: "claude-sdk-options" },
  state: { channels: { answer: { type: "object" } } },
  nodes: [{ id: "ask", type: "agent", provider: "claude", with: { prompt: "p", output: { to: "answer" } } }],
  edges: [
    { from: "START", to: "ask" },
    { from: "ask", to: "END" },
  ],
  runtime: { checkpoint: { enabled: false } },
} as unknown as GraphSpec;

function provider(
  result: Record<string, unknown>,
  sink: { options?: Record<string, unknown> } = {},
  extra: { pathToClaudeCodeExecutable?: string } = {},
) {
  return createClaudeProvider({
    ...extra,
    deps: {
      query: async function* (req) {
        sink.options = req.options;
        yield { type: "result", ...result };
      },
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
    },
  });
}

describe("Claude SDK 0.3 options", () => {
  it("keeps the run isolated from ~/.claude and project settings", async () => {
    const sink: { options?: Record<string, unknown> } = {};
    const r = await (await compileGraph(spec, { providers: [provider({ subtype: "success", result: "ok" }, sink)] })).run();
    expect(r.status).toBe("completed");
    // 0.3 loads every settings source when this is omitted.
    expect(sink.options!["settingSources"]).toEqual([]);
  });

  it("hands the SDK a real AbortController", async () => {
    const sink: { options?: Record<string, unknown> } = {};
    await (await compileGraph(spec, { providers: [provider({ subtype: "success", result: "ok" }, sink)] })).run();
    expect(sink.options!["abortController"]).toBeInstanceOf(AbortController);
  });

  it("fails the node on an API error that the SDK reports as subtype success", async () => {
    const r = await (
      await compileGraph(spec, {
        providers: [provider({ subtype: "success", is_error: true, result: "Invalid API key · Fix external API key" })],
      })
    ).run();
    expect(r.status).toBe("error");
    expect(String(r.error)).toContain("Invalid API key");
  });

  describe("Claude Code executable", () => {
    it("passes no path by default, so the SDK uses its platform package", async () => {
      const saved = process.env[CLAUDE_CODE_EXECUTABLE_ENV];
      delete process.env[CLAUDE_CODE_EXECUTABLE_ENV];
      try {
        const sink: { options?: Record<string, unknown> } = {};
        await (await compileGraph(spec, { providers: [provider({ subtype: "success", result: "ok" }, sink)] })).run();
        expect(sink.options).not.toHaveProperty("pathToClaudeCodeExecutable");
      } finally {
        if (saved !== undefined) process.env[CLAUDE_CODE_EXECUTABLE_ENV] = saved;
      }
    });

    it("passes the host's path from the option or the environment", async () => {
      const sink: { options?: Record<string, unknown> } = {};
      const p = provider({ subtype: "success", result: "ok" }, sink, { pathToClaudeCodeExecutable: "/opt/claude" });
      await (await compileGraph(spec, { providers: [p] })).run();
      expect(sink.options!["pathToClaudeCodeExecutable"]).toBe("/opt/claude");
      expect(claudeCodeExecutable({}, { [CLAUDE_CODE_EXECUTABLE_ENV]: " /cache/claude " })).toBe("/cache/claude");
      expect(claudeCodeExecutable({ pathToClaudeCodeExecutable: "/a" }, { [CLAUDE_CODE_EXECUTABLE_ENV]: "/b" })).toBe("/a");
      expect(claudeCodeExecutable({}, { [CLAUDE_CODE_EXECUTABLE_ENV]: "" })).toBeUndefined();
    });
  });
});
