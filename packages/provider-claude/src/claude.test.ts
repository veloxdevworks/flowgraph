import { describe, it, expect } from "vitest";
import { z } from "zod";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { compileGraph, registerTool, type GraphSpec } from "@flowgraph/core";
import { createClaudeProvider, type ClaudeQueryFn } from "./provider.js";

function fakeQuery(messages: unknown[]): ClaudeQueryFn {
  return async function* () {
    for (const m of messages) yield m;
  };
}

const baseSpec = (withBlock: Record<string, unknown>): GraphSpec =>
  ({
    metadata: { name: "claude-graph" },
    state: { channels: { answer: { type: "object" } } },
    nodes: [{ id: "agent", type: "agent", provider: "claude", with: withBlock }],
    edges: [
      { from: "START", to: "agent" },
      { from: "agent", to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
  }) as unknown as GraphSpec;

describe("@flowgraph/provider-claude", () => {
  it("returns text from a successful result message", async () => {
    const provider = createClaudeProvider({
      deps: {
        query: fakeQuery([
          { type: "result", subtype: "success", result: "All done.", usage: { input_tokens: 1, output_tokens: 2 } },
        ]),
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });

    const compiled = await compileGraph(
      baseSpec({ prompt: "Hi", output: { to: "answer" } }),
      { providers: [provider] },
    );
    const r = await compiled.run({ input: {} });
    expect(r.status).toBe("completed");
    expect((r.state["answer"] as { text: string }).text).toBe("All done.");
  });

  it("reports cache tokens, model, duration and turns from the result message", async () => {
    const provider = createClaudeProvider({
      deps: {
        query: fakeQuery([
          {
            type: "result", subtype: "success", result: "ok", total_cost_usd: 0.5, duration_ms: 900, num_turns: 3,
            usage: { input_tokens: 2, output_tokens: 7, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 },
            modelUsage: { "claude-haiku": { outputTokens: 1 }, "claude-opus": { outputTokens: 6 } },
          },
        ]),
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });
    const compiled = await compileGraph(baseSpec({ prompt: "Hi", output: { to: "answer" } }), { providers: [provider] });
    const r = await compiled.run({ input: {} });
    expect(r.usage).toMatchObject({ inputTokens: 2, outputTokens: 7, costUSD: 0.5 });
    const events: Array<{ type: string; data: unknown }> = [];
    const again = await compileGraph(baseSpec({ prompt: "Hi", output: { to: "answer" } }), { providers: [provider] });
    again.events.subscribe((e) => { events.push(e); });
    await again.run({ input: {} });
    expect(events.find((e) => e.type === "agent.usage")?.data).toMatchObject({
      cacheReadInputTokens: 1000, cacheCreationInputTokens: 50, model: "claude-opus", durationMs: 900, numTurns: 3,
    });
  });

  it("a call that sends rate_limit_event ran on a claude.ai subscription, whatever apiKeySource says; the run totals count it and the cache", async () => {
    const run = async (messages: unknown[]) => {
      const provider = createClaudeProvider({ deps: { query: fakeQuery(messages), createSdkMcpServer: () => ({}), tool: () => ({}) } });
      const compiled = await compileGraph(baseSpec({ prompt: "Hi", output: { to: "answer" } }), { providers: [provider] });
      const events: Array<{ type: string; data: unknown }> = [];
      compiled.events.subscribe((e) => { events.push(e); });
      const r = await compiled.run({ input: {} });
      return { r, usage: events.find((e) => e.type === "agent.usage")?.data };
    };
    const result = { type: "result", subtype: "success", result: "ok", total_cost_usd: 0.5, usage: { input_tokens: 2, output_tokens: 7, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 } };
    const sub = await run([
      { type: "system", subtype: "init", apiKeySource: "ANTHROPIC_API_KEY" },
      { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.09, resetsAt: 1 } },
      result,
    ]);
    expect(sub.usage).toMatchObject({ billing: "subscription", apiKeySource: "ANTHROPIC_API_KEY", rateLimit: { type: "five_hour", status: "allowed", utilization: 0.09 } });
    expect(sub.r.usage).toMatchObject({ cacheReadInputTokens: 1000, cacheCreationInputTokens: 50, subscriptionCalls: 1 });
    const key = await run([{ type: "system", subtype: "init", apiKeySource: "ANTHROPIC_API_KEY" }, result]);
    expect(key.usage).toMatchObject({ billing: "api-key", apiKeySource: "ANTHROPIC_API_KEY" });
    expect(key.r.usage?.subscriptionCalls ?? 0).toBe(0);
  });

  it("marks the cost as the SDK's estimate and names the SDK version", async () => {
    const provider = createClaudeProvider({
      deps: {
        query: fakeQuery([{ type: "result", subtype: "success", result: "ok", total_cost_usd: 0.25, usage: { input_tokens: 1, output_tokens: 1 } }]),
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });
    const compiled = await compileGraph(baseSpec({ prompt: "Hi", output: { to: "answer" } }), { providers: [provider] });
    const events: Array<{ type: string; data: unknown }> = [];
    compiled.events.subscribe((e) => { events.push(e); });
    await compiled.run({ input: {} });
    expect(events.find((e) => e.type === "agent.usage")?.data).toMatchObject({ costUSD: 0.25, costSource: "sdk-estimate", sdkVersion: expect.stringMatching(/^\d+\.\d+\.\d+/) });
  });

  it("maps builtin tools to allowedTools", async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    const provider = createClaudeProvider({
      deps: {
        query: (req) => {
          capturedOptions = req.options;
          return fakeQuery([{ type: "result", subtype: "success", result: "ok" }])(req);
        },
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });

    const compiled = await compileGraph(
      baseSpec({
        prompt: "read file",
        tools: [{ builtin: ["Read", "Grep"] }],
        output: { to: "answer" },
      }),
      { providers: [provider] },
    );
    await compiled.run({ input: {} });
    expect(capturedOptions?.["allowedTools"]).toEqual(expect.arrayContaining(["Read", "Grep"]));
    expect(capturedOptions?.["permissionMode"]).toBe("dontAsk");
  });

  it("offers only the node's declared builtins, and keeps flowgraph tools", async () => {
    registerTool({ name: "weather", handler: () => ({ tempF: 72 }) });
    let capturedOptions: Record<string, unknown> | undefined;
    const provider = createClaudeProvider({
      deps: {
        query: (req) => {
          capturedOptions = req.options;
          return fakeQuery([{ type: "result", subtype: "success", result: "ok" }])(req);
        },
        createSdkMcpServer: ({ tools }) => ({ tools }),
        tool: (name, _desc, schema, handler) => ({ name, schema, handler }),
      },
    });
    const compiled = await compileGraph(
      baseSpec({
        prompt: "go",
        tools: [{ builtin: ["Read", "Grep", "Glob"] }, { function: "weather" }],
        output: { to: "answer" },
      }),
      { providers: [provider] },
    );
    await compiled.run({ input: {} });
    expect(capturedOptions?.["tools"]).toEqual(["Read", "Grep", "Glob"]);
    expect(capturedOptions?.["allowedTools"]).toEqual(["Read", "Grep", "Glob", "mcp__flowgraph-tools__weather"]);
    // Only flowgraph's own MCP servers: the user's claude.ai connectors must not attach.
    expect(capturedOptions?.["strictMcpConfig"]).toBe(true);
    expect(capturedOptions?.["mcpServers"]).toHaveProperty("flowgraph-tools");
  });

  it("offers no builtins when the node lists none", async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    const provider = createClaudeProvider({
      deps: {
        query: (req) => {
          capturedOptions = req.options;
          return fakeQuery([{ type: "result", subtype: "success", result: "ok" }])(req);
        },
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });
    const compiled = await compileGraph(baseSpec({ prompt: "go", output: { to: "answer" } }), { providers: [provider] });
    await compiled.run({ input: {} });
    expect(capturedOptions?.["tools"]).toEqual([]);
  });

  it("wraps function tools in an SDK MCP server and invokes them", async () => {
    registerTool({ name: "weather", handler: () => ({ tempF: 72 }) });

    const provider = createClaudeProvider({
      deps: {
        query: fakeQuery([{ type: "result", subtype: "success", result: "72F" }]),
        createSdkMcpServer: ({ tools }) => ({ tools }),
        tool: (name, _desc, schema, handler) => ({ name, schema, handler }),
      },
    });

    const compiled = await compileGraph(
      baseSpec({
        prompt: "weather?",
        tools: [{ function: "weather" }],
        output: { to: "answer" },
      }),
      { providers: [provider] },
    );
    const r = await compiled.run({ input: {} });
    expect(r.status).toBe("completed");
  });

  it("validate warns on unknown builtin tools", () => {
    const provider = createClaudeProvider({
      deps: {
        query: fakeQuery([]),
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });
    const diags = provider.validate?.({ tools: [{ builtin: ["NotARealTool"] }] });
    expect(diags?.some((d) => d.message.includes("Unknown Claude builtin"))).toBe(true);
  });

  it("validate checks the configured key, not a hardcoded variable name", () => {
    const deps = { query: fakeQuery([]), createSdkMcpServer: () => ({}), tool: () => ({}) };
    const missing = (p: ReturnType<typeof createClaudeProvider>) =>
      (p.validate?.({}) ?? []).filter((d) => d.message.startsWith("Missing ")).map((d) => d.message);
    const saved = { ...process.env };
    try {
      delete process.env["ANTHROPIC_API_KEY"];
      delete process.env["FGQA_CLAUDE_KEY"];
      expect(missing(createClaudeProvider({ apiKey: "configured-key", deps }))).toEqual([]);
      expect(missing(createClaudeProvider({ apiKeyEnv: "FGQA_CLAUDE_KEY", deps }))).toEqual([
        "Missing FGQA_CLAUDE_KEY. Set it before running Claude provider nodes.",
      ]);
      process.env["FGQA_CLAUDE_KEY"] = "set";
      expect(missing(createClaudeProvider({ apiKeyEnv: "FGQA_CLAUDE_KEY", deps }))).toEqual([]);
    } finally {
      process.env = saved;
    }
  });

  it("declares its own tools ungated under a permissionMode that skips canUseTool", async () => {
    expect(createClaudeProvider().capabilities.nativeTools).toBeUndefined();
    expect(createClaudeProvider({ permissionMode: "bypassPermissions" }).capabilities.nativeTools).toBe("always");
    expect(createClaudeProvider({ permissionMode: "acceptEdits" }).capabilities.nativeTools).toBe("always");
    for (const permissionMode of ["default", "dontAsk", "plan"] as const) {
      expect(createClaudeProvider({ permissionMode }).capabilities.nativeTools).toBeUndefined();
    }
    // Compile refuses permission: ask even when the node lists only function tools.
    registerTool({ name: "claude_mode_lookup", handler: () => ({}) });
    const spec = baseSpec({ prompt: "Hi", tools: [{ function: "claude_mode_lookup" }], permission: "ask", output: { to: "answer" } });
    await expect(compileGraph(spec, { providers: [createClaudeProvider({ permissionMode: "bypassPermissions" })] })).rejects.toThrow(/always runs its own tools/);
    await expect(compileGraph(spec, { providers: [createClaudeProvider()] })).resolves.toBeDefined();
  });

  it("canUseTool routes native tools through governance", async () => {
    let canUseTool: ((name: string, input: Record<string, unknown>) => Promise<unknown>) | undefined;
    const provider = createClaudeProvider({
      deps: {
        query: (req) => {
          canUseTool = req.options["canUseTool"] as typeof canUseTool;
          return fakeQuery([{ type: "result", subtype: "success", result: "ok" }])(req);
        },
        createSdkMcpServer: () => ({}),
        tool: (name, _d, schema, handler) => {
          void z;
          return { name, schema, handler };
        },
      },
    });

    const graphSpec = baseSpec({
      prompt: "edit",
      tools: [{ builtin: ["Edit"] }],
      permission: "deny",
      output: { to: "answer" },
    });
    const compiled = await compileGraph(graphSpec, { providers: [provider] });
    await compiled.run({ input: {} });
    expect(canUseTool).toBeUndefined();
  });

  it("enforces a node's sandbox profile in a PreToolUse hook, before Claude's allow rules", async () => {
    let options: Record<string, unknown> | undefined;
    const provider = createClaudeProvider({
      deps: {
        query: (req) => {
          options = req.options;
          return fakeQuery([{ type: "result", subtype: "success", result: "ok" }])(req);
        },
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });
    const ws = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fg-claude-sb-")));
    await fs.mkdir(path.join(ws, "src"));
    const spec = {
      ...baseSpec({ prompt: "go", tools: [{ builtin: ["Bash", "Read"] }], output: { to: "answer" } }),
      runtime: { checkpoint: { enabled: false }, workspace: ws },
      sandboxes: { dev: { read: ["."], write: ["src"], commands: ["cat *", "ls *"], network: ["api.github.com"] } },
    } as unknown as GraphSpec;
    (spec.nodes[0] as Record<string, unknown>)["sandbox"] = "dev";
    const compiled = await compileGraph(spec, { providers: [provider], cwd: ws });
    expect((await compiled.run({ input: {} })).status).toBe("completed");

    // Bash and Read are pre-approved through allowedTools, which skips canUseTool; the hook still runs.
    expect(options?.["allowedTools"]).toEqual(expect.arrayContaining(["Bash", "Read"]));
    const hooks = options?.["hooks"] as { PreToolUse: Array<{ hooks: Array<(i: unknown) => Promise<Record<string, unknown>>> }> };
    const pre = (tool_name: string, tool_input: unknown) => hooks.PreToolUse[0]!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name, tool_input });
    const decision = (r: Record<string, unknown>) => (r["hookSpecificOutput"] as { permissionDecision?: string } | undefined)?.permissionDecision ?? "continue";

    expect(decision(await pre("Bash", { command: "ls src" }))).toBe("continue");
    expect(decision(await pre("Bash", { command: "cat /etc/passwd" }))).toBe("deny");
    expect(decision(await pre("Bash", { command: "cat ../../etc/passwd" }))).toBe("deny");
    expect(decision(await pre("Bash", { command: "cat $(echo /etc/passwd)" }))).toBe("deny");
    expect(decision(await pre("Bash", { command: "rm -rf src" }))).toBe("deny");
    expect(decision(await pre("Read", { file_path: "/etc/passwd" }))).toBe("deny");
    expect(decision(await pre("Write", { file_path: path.join(ws, "README.md") }))).toBe("deny");
    expect(decision(await pre("Write", { file_path: path.join(ws, "src", "x.ts") }))).toBe("continue");
    expect(decision(await pre("SomeFutureTool", {}))).toBe("deny");
    // A glob the shell would expand through links, and a non-web URL, are refused.
    expect(decision(await pre("Bash", { command: "cat src/*" }))).toBe("deny");
    expect(decision(await pre("WebFetch", { url: "file:///etc/passwd" }))).toBe("deny");
    expect(decision(await pre("Task", { prompt: "do it" }))).toBe("deny");
    expect(decision(await pre("mcp__github__get_file", {}))).toBe("deny");

    // Claude's own sandbox backs the profile: no unsandboxed escape, network limited to the profile's hosts.
    expect(options?.["sandbox"]).toEqual({
      enabled: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: ["api.github.com"] },
    });
    await fs.rm(ws, { recursive: true, force: true });
  });

  it("sets no hook or sandbox without a profile", async () => {
    let options: Record<string, unknown> | undefined;
    const provider = createClaudeProvider({
      deps: {
        query: (req) => {
          options = req.options;
          return fakeQuery([{ type: "result", subtype: "success", result: "ok" }])(req);
        },
        createSdkMcpServer: () => ({}),
        tool: () => ({}),
      },
    });
    const compiled = await compileGraph(baseSpec({ prompt: "go", output: { to: "answer" } }), { providers: [provider] });
    await compiled.run({ input: {} });
    expect(options?.["hooks"]).toBeUndefined();
    expect(options?.["sandbox"]).toBeUndefined();
  });
});
