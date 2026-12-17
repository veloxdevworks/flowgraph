import { describe, it, expect, vi } from "vitest";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCliProvider,
  detectLocalCli,
  cliVendorForProviderKind,
  apiKeyEnvForProviderKind,
  hasApiKey,
  defaultBinaryFor,
  cliProviderCapabilities,
  cliFallbackOptions,
} from "./cli.js";
import { readFile } from "node:fs/promises";
import { withLaunchConfigs } from "../mcp/types.js";
import { withEnvironment } from "../environment.js";
import { resolveSecretLayers, staticSecretLayer } from "../secret-layers.js";
import type { ProviderRunContext } from "./types.js";
import { DECLARED_SECRETS } from "../runtime/secret-scope.js";
import { pickHostEnv } from "../runtime/child-env.js";

function fakeCtx(partial: Partial<ProviderRunContext> = {}): ProviderRunContext {
  return {
    node: {
      workspace: "/tmp/ws",
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as ProviderRunContext["node"],
    invokeTool: async () => undefined,
    checkToolCall: async (_n, a) => a,
    reportToolResult: async (_n, _a, r) => r,
    emit: vi.fn(),
    ...partial,
  };
}

describe("cli provider helpers", () => {
  it("maps provider kinds to CLI vendors", () => {
    expect(cliVendorForProviderKind("claude")).toBe("claude");
    expect(cliVendorForProviderKind("cursor")).toBe("cursor");
    expect(cliVendorForProviderKind("codex")).toBe("codex");
    expect(cliVendorForProviderKind("langchain", "openai")).toBe("codex");
    expect(cliVendorForProviderKind("langchain", "xai")).toBe("grok");
    expect(cliVendorForProviderKind("langchain", "anthropic")).toBe("claude");
    expect(cliVendorForProviderKind("langchain", "ollama")).toBeUndefined();
    expect(cliVendorForProviderKind("cli", "codex")).toBe("codex");
  });

  it("resolves default binaries and API key env names", () => {
    expect(defaultBinaryFor("cursor")).toBe("cursor-agent");
    expect(apiKeyEnvForProviderKind("claude")).toBe("ANTHROPIC_API_KEY");
    expect(apiKeyEnvForProviderKind("cursor")).toBe("CURSOR_API_KEY");
    expect(apiKeyEnvForProviderKind("codex")).toBe("CODEX_API_KEY");
    expect(apiKeyEnvForProviderKind("langchain", "openai")).toBe("OPENAI_API_KEY");
    expect(hasApiKey("OPENAI_API_KEY", { OPENAI_API_KEY: "sk-x" })).toBe(true);
    expect(hasApiKey("OPENAI_API_KEY", { OPENAI_API_KEY: "  " })).toBe(false);
    expect(hasApiKey(undefined)).toBe(false);
  });

  it("detectLocalCli uses injected detectFn", async () => {
    const ok = await detectLocalCli("claude", { detectFn: async () => true });
    expect(ok).toEqual({ ok: true, binary: "claude" });
    const miss = await detectLocalCli("cursor", { detectFn: async () => false });
    expect(miss).toEqual({ ok: false, binary: "cursor-agent" });
  });

  it("detectLocalCli prefers cursor-agent over agent when both exist", async () => {
    const detectFn = async (binary: string) => binary === "cursor-agent" || binary === "agent";
    const hit = await detectLocalCli("cursor", { detectFn });
    expect(hit).toEqual({ ok: true, binary: "cursor-agent" });
  });

  it("detectLocalCli rejects bare agent when it is Grok Build", async () => {
    const hit = await detectLocalCli("cursor", {
      detectFn: async (binary) => binary === "agent",
      helpFn: async () => "Grok Build TUI\nUsage: agent [OPTIONS]",
    });
    expect(hit).toEqual({ ok: false, binary: "cursor-agent" });
  });

  it("detectLocalCli accepts bare agent when help fingerprints as Cursor", async () => {
    const hit = await detectLocalCli("cursor", {
      detectFn: async (binary) => binary === "agent",
      helpFn: async () => "Usage: agent [options]\n\nStart the Cursor Agent",
    });
    expect(hit).toEqual({ ok: true, binary: "agent" });
  });
});

describe("createCliProvider", () => {
  it.each(["claude", "cursor", "codex", "grok"] as const)("bounds %s invocations with a default timeout", async (vendor) => {
    const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
    const provider = createCliProvider({ name: vendor, vendor, detectFn: async () => true, execFileFn: execFileFn as never });
    await provider.run({ prompt: "pong", tools: [], permission: "auto" }, fakeCtx());
    expect(execFileFn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ timeout: 300_000 }));
    if (vendor === "codex") expect((execFileFn.mock.calls[0] as unknown[])[1]).toContain("--skip-git-repo-check");
  });

  it.skipIf(process.platform === "win32")("closes stdin so a CLI waiting for EOF completes in a non-git directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fg-cli-eof-"));
    const binary = join(dir, "codex-stub");
    try {
      await writeFile(binary, `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on('end', () => process.stdout.write('pong'));\n`);
      await chmod(binary, 0o755);
      const provider = createCliProvider({ name: "codex", vendor: "codex", binary, timeoutMs: 2000, detectFn: async () => true });
      const ctx = fakeCtx();
      ctx.node.workspace = dir;
      const result = await provider.run({ prompt: "reply pong", tools: [], permission: "auto" }, ctx);
      expect(result.output).toBe("pong");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === "win32")("fails with a readable timeout when a CLI never exits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fg-cli-timeout-"));
    const binary = join(dir, "codex-stub");
    try {
      await writeFile(binary, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`);
      await chmod(binary, 0o755);
      const provider = createCliProvider({ name: "codex", vendor: "codex", binary, timeoutMs: 100, detectFn: async () => true });
      const ctx = fakeCtx();
      ctx.node.workspace = dir;
      await expect(provider.run({ prompt: "reply pong", tools: [], permission: "auto" }, ctx)).rejects.toThrow(/timed out after 100ms/);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("throws when binary is missing", async () => {
    const provider = createCliProvider({
      name: "local-claude",
      vendor: "claude",
      detectFn: async () => false,
    });
    await expect(
      provider.run({ prompt: "hi", tools: [], permission: "auto" }, fakeCtx()),
    ).rejects.toThrow(/not found on PATH/);
  });

  it("shells out and returns stdout as output", async () => {
    const execFileFn = vi.fn(async () => ({ stdout: '{"result":"hello from claude"}', stderr: "" }));
    const provider = createCliProvider({
      name: "local-claude",
      vendor: "claude",
      detectFn: async () => true,
      execFileFn: execFileFn as never,
    });
    const ctx = fakeCtx();
    const result = await provider.run({ prompt: "say hi", tools: [], permission: "auto" }, ctx);
    expect(result.stopReason).toBe("done");
    expect(result.output).toBe("hello from claude");
    expect(execFileFn).toHaveBeenCalledWith(
      "claude",
      expect.arrayContaining(["-p", "say hi", "--output-format", "json", "--permission-mode", "dontAsk"]),
      expect.objectContaining({ cwd: "/tmp/ws" }),
    );
  });

  it("when a schema is set, appends it to the prompt and wraps non-JSON stdout", async () => {
    const execFileFn = vi.fn(async () => ({ stdout: "**Status: ready**\n\nA plan.", stderr: "" }));
    const provider = createCliProvider({
      name: "local-cursor",
      vendor: "cursor",
      detectFn: async () => true,
      execFileFn: execFileFn as never,
    });
    const schema = {
      type: "object",
      properties: { status: { type: "string" }, question: { type: "string" } },
      required: ["status", "question"],
    };
    const result = await provider.run(
      { prompt: "interview", tools: [], permission: "auto", schema },
      fakeCtx(),
    );
    expect(result.output).toEqual({ text: "**Status: ready**\n\nA plan." });
    const args = (execFileFn.mock.calls[0] as unknown[])[1] as string[];
    expect(args.join(" ")).toContain("Respond with JSON matching this schema");
  });

  it("when a schema is set, parses JSON stdout into the structured object", async () => {
    const execFileFn = vi.fn(async () => ({
      stdout: '{"status":"need_more","question":"Which port?"}',
      stderr: "",
    }));
    const provider = createCliProvider({
      name: "local-cursor",
      vendor: "cursor",
      detectFn: async () => true,
      execFileFn: execFileFn as never,
    });
    const result = await provider.run(
      {
        prompt: "interview",
        tools: [],
        permission: "auto",
        schema: { type: "object" },
      },
      fakeCtx(),
    );
    expect(result.output).toEqual({ status: "need_more", question: "Which port?" });
  });

  it("prefers the node's workspace over the provider default cwd", async () => {
    const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
    const provider = createCliProvider({
      name: "local-cursor",
      vendor: "cursor",
      cwd: "/Users/me/.velox/flow",
      detectFn: async () => true,
      execFileFn: execFileFn as never,
    });
    await provider.run({ prompt: "implement", tools: [], permission: "auto" }, fakeCtx({
      node: {
        workspace: "/Users/me/code/device-farm",
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      } as never,
    }));
    expect(execFileFn).toHaveBeenCalledWith(
      "cursor-agent",
      expect.any(Array),
      expect.objectContaining({ cwd: "/Users/me/code/device-farm" }),
    );
  });

  it("passes --trust on cursor -p so headless runs skip the workspace prompt", async () => {
    const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
    const provider = createCliProvider({
      name: "local-cursor",
      vendor: "cursor",
      detectFn: async () => true,
      execFileFn: execFileFn as never,
    });
    await provider.run({ prompt: "interview", tools: [], permission: "auto" }, fakeCtx());
    expect(execFileFn).toHaveBeenCalledWith(
      "cursor-agent",
      ["-p", "--trust", "interview"],
      expect.objectContaining({ cwd: "/tmp/ws" }),
    );
  });

  it("builds codex exec args", async () => {
    const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
    const provider = createCliProvider({
      name: "local-codex",
      vendor: "codex",
      model: "gpt-5",
      detectFn: async () => true,
      execFileFn: execFileFn as never,
    });
    await provider.run({ prompt: "build it", tools: [], permission: "auto" }, fakeCtx());
    expect(execFileFn).toHaveBeenCalledWith(
      "codex",
      ["exec", "--skip-git-repo-check", "build it", "-m", "gpt-5"],
      expect.any(Object),
    );
  });

  it("passes effort, builtin tools and MCP servers to the claude CLI", async () => {
    let mcpConfig: unknown;
    const execFileFn = vi.fn(async (_bin: string, args: string[]) => {
      const at = args.indexOf("--mcp-config");
      mcpConfig = JSON.parse(await readFile(args[at + 1]!, "utf8"));
      return { stdout: "ok", stderr: "" };
    });
    const provider = createCliProvider({ name: "c", vendor: "claude", detectFn: async () => true, execFileFn: execFileFn as never });
    const warn = vi.fn();
    const ctx = fakeCtx({
      node: {
        workspace: "/tmp/ws",
        logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
        mcp: {
          launchConfig: (server: string) =>
            server === "atlassian" ? { type: "http", url: "https://mcp.example/sse", headers: { Authorization: "Bearer t" } } : undefined,
        },
      } as never,
    });
    await provider.run(
      {
        prompt: "go",
        permission: "auto",
        thinking: { effort: "high" },
        tools: [
          { name: "Read", kind: "builtin", ref: "Read" },
          { name: "Bash", kind: "function", ref: "fs.exec" },
          { name: "atlassian:search", kind: "mcp", ref: "atlassian/search" },
          { name: "browser:open", kind: "mcp", ref: "browser/open" },
          { name: "lookup", kind: "function", ref: "lookup" },
        ],
      },
      ctx,
    );
    const args = (execFileFn.mock.calls[0] as unknown[])[1] as string[];
    expect(args).toEqual(expect.arrayContaining(["--effort", "high", "--strict-mcp-config"]));
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Bash,mcp__atlassian__search");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Bash");
    expect(mcpConfig).toEqual({ mcpServers: { atlassian: { type: "http", url: "https://mcp.example/sse", headers: { Authorization: "Bearer t" } } } });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("browser:open, lookup"));
  });

  it("passes effort to codex and grok, and not to cursor", async () => {
    for (const [vendor, expected] of [
      ["codex", ["-c", 'model_reasoning_effort="xhigh"']],
      ["grok", ["--effort", "max"]],
    ] as const) {
      const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
      const provider = createCliProvider({ name: vendor, vendor, detectFn: async () => true, execFileFn: execFileFn as never });
      await provider.run({ prompt: "p", tools: [], permission: "auto", thinking: { effort: "max" } }, fakeCtx());
      expect((execFileFn.mock.calls[0] as unknown[])[1]).toEqual(expect.arrayContaining([...expected]));
    }
    const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
    const cursor = createCliProvider({ name: "cu", vendor: "cursor", detectFn: async () => true, execFileFn: execFileFn as never });
    await cursor.run({ prompt: "p", tools: [], permission: "auto", thinking: { effort: "high" } }, fakeCtx());
    expect((execFileFn.mock.calls[0] as unknown[])[1]).toEqual(["-p", "--trust", "p"]);
  });

  it("takes a configurable timeout (0 = none) and extra env", async () => {
    const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
    const provider = createCliProvider({ name: "g", vendor: "grok", timeoutMs: 0, env: { XAI_API_KEY: "xai-1" }, detectFn: async () => true, execFileFn: execFileFn as never });
    await provider.run({ prompt: "p", tools: [], permission: "auto" }, fakeCtx());
    expect(execFileFn).toHaveBeenCalledWith("grok", expect.any(Array), expect.objectContaining({ timeout: 0, env: expect.objectContaining({ XAI_API_KEY: "xai-1" }) }));
    expect(() => createCliProvider({ name: "g", vendor: "grok", timeoutMs: -1 })).toThrow(/timeoutMs/);
  });

  it("passes the CLI an allowlisted environment: defaults, proxy, its own vendor's vars and env", async () => {
    const layered = await resolveSecretLayers([{ name: "FG_CLI_LAYERED", required: true, org: "FG_CLI_LAYERED" }], [
      staticSecretLayer("user", { FG_CLI_LAYERED: "layered-value" }),
    ]);
    const host = {
      PATH: "/usr/bin",
      HOME: "/home/u",
      HTTPS_PROXY: "http://proxy:3128",
      no_proxy: "localhost",
      ANTHROPIC_API_KEY: "sk-ant",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
      OPENAI_API_KEY: "sk-openai",
      CURSOR_API_KEY: "cur",
      XAI_API_KEY: "xai",
      GITHUB_TOKEN: "gh",
      FG_CLI_STRAY: "stray",
    };
    const envFor = async (vendor: "claude" | "codex", extra?: Record<string, string>) => {
      const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
      const provider = createCliProvider({ name: vendor, vendor, detectFn: async () => true, execFileFn: execFileFn as never, ...(extra ? { env: extra } : {}) });
      await withEnvironment(host, () => withEnvironment(layered.values, () => provider.run({ prompt: "p", tools: [], permission: "auto" }, fakeCtx())));
      return (execFileFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
    };
    const claude = await envFor("claude", { EXTRA: "1" });
    expect(claude).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/u",
      HTTPS_PROXY: "http://proxy:3128",
      no_proxy: "localhost",
      ANTHROPIC_API_KEY: "sk-ant",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
      EXTRA: "1",
    });
    for (const name of ["OPENAI_API_KEY", "CURSOR_API_KEY", "XAI_API_KEY", "GITHUB_TOKEN", "FG_CLI_STRAY", "FG_CLI_LAYERED"]) {
      expect(claude).not.toHaveProperty(name);
    }
    const codex = await envFor("codex");
    expect(codex).toMatchObject({ PATH: "/usr/bin", OPENAI_API_KEY: "sk-openai" });
    expect(codex).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(codex).not.toHaveProperty("FG_CLI_LAYERED");
  });

  it("keeps host-resolved secrets with the vendor's prefix out, except its default key and the provider's apiKeyEnv", async () => {
    const layered = await resolveSecretLayers(
      ["ANTHROPIC_ADMIN_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_WORK_KEY"].map((name) => ({ name, required: true, org: name })),
      [staticSecretLayer("user", { ANTHROPIC_ADMIN_KEY: "admin", ANTHROPIC_API_KEY: "sk-ant", ANTHROPIC_WORK_KEY: "work" })],
    );
    const host = { PATH: "/usr/bin", OPENAI_API_KEY: "sk-openai", ANTHROPIC_BASE_URL: "https://proxy" };
    const envFor = async (opts: { apiKeyEnv?: string } = {}) => {
      const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
      const provider = createCliProvider({ name: "c", vendor: "claude", detectFn: async () => true, execFileFn: execFileFn as never, ...opts });
      await withEnvironment(host, () => withEnvironment(layered.values, () => provider.run({ prompt: "p", tools: [], permission: "auto" }, fakeCtx())));
      return (execFileFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
    };
    const env = await envFor();
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: "sk-ant", ANTHROPIC_BASE_URL: "https://proxy" });
    for (const name of ["ANTHROPIC_ADMIN_KEY", "ANTHROPIC_WORK_KEY", "OPENAI_API_KEY"]) expect(env).not.toHaveProperty(name);
    const withKey = await envFor({ apiKeyEnv: "ANTHROPIC_WORK_KEY" });
    expect(withKey).toMatchObject({ ANTHROPIC_WORK_KEY: "work" });
    expect(withKey).not.toHaveProperty("ANTHROPIC_ADMIN_KEY");
  });

  it("passes terminal, CA and Windows system variables, matched in any case on Windows", async () => {
    const host = { PATH: "/usr/bin", TERM: "xterm-256color", REQUESTS_CA_BUNDLE: "/ca.pem", all_proxy: "socks5://p", ComSpec: "C:\\Windows\\system32\\cmd.exe", "ProgramFiles(x86)": "C:\\PF86" };
    const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
    const provider = createCliProvider({ name: "c", vendor: "codex", detectFn: async () => true, execFileFn: execFileFn as never });
    await withEnvironment(host, () => provider.run({ prompt: "p", tools: [], permission: "auto" }, fakeCtx()));
    const env = (execFileFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
    expect(env).toMatchObject(host);
    await withEnvironment({ COMSPEC: "C:\\cmd.exe", PathExt: ".COM;.EXE", SYSTEMDRIVE: "C:" }, () => {
      expect(pickHostEnv(["ComSpec", "PATHEXT", "SystemDrive"], "win32")).toMatchObject({ COMSPEC: "C:\\cmd.exe", PathExt: ".COM;.EXE", SYSTEMDRIVE: "C:" });
      expect(pickHostEnv(["ComSpec", "SystemDrive"], "linux")).not.toHaveProperty("COMSPEC");
    });
  });

  it("inherits inheritEnv names: plain ones as is, a secret one only when the graph declares it", async () => {
    const host = { PATH: "/usr/bin", AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKIAEXAMPLE", FG_STRAY: "x" };
    const run = async (declared: string[], inheritEnv: string[]) => {
      const execFileFn = vi.fn(async () => ({ stdout: "ok", stderr: "" }));
      const provider = createCliProvider({ name: "bedrock", vendor: "claude", inheritEnv, detectFn: async () => true, execFileFn: execFileFn as never });
      const ctx = fakeCtx();
      (ctx.node as unknown as Record<symbol, unknown>)[DECLARED_SECRETS] = new Set(declared);
      await withEnvironment(host, () => provider.run({ prompt: "p", tools: [], permission: "auto" }, ctx));
      return (execFileFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
    };
    const plain = await run([], ["AWS_REGION"]);
    expect(plain).toMatchObject({ AWS_REGION: "us-east-1" });
    expect(plain).not.toHaveProperty("AWS_ACCESS_KEY_ID");
    expect(plain).not.toHaveProperty("FG_STRAY");
    await expect(run([], ["AWS_REGION", "AWS_ACCESS_KEY_ID"])).rejects.toThrow(
      'CLI provider "bedrock" inheritEnv reads secret "AWS_ACCESS_KEY_ID", which the graph does not declare',
    );
    expect(await run(["AWS_ACCESS_KEY_ID"], ["AWS_REGION", "AWS_ACCESS_KEY_ID"])).toMatchObject({ AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKIAEXAMPLE" });
  });

  it("declares best-effort CLI capabilities unless strict", () => {
    const caps = createCliProvider({ name: "c", vendor: "claude" }).capabilities;
    expect(caps).toMatchObject({ path: "cli", bestEffort: true, sandboxProfiles: false, imageInput: false, mcp: true, thinking: ["effort"] });
    expect(createCliProvider({ name: "c", vendor: "claude", strict: true }).capabilities.bestEffort).toBe(false);
    expect(cliProviderCapabilities("cursor")).toMatchObject({ mcp: false, thinking: [] });
  });

  it("reads CLI settings from kind: cli and from cliFallback", () => {
    expect(cliFallbackOptions({ kind: "cli", vendor: "claude", strict: true, timeoutMs: 0, binary: "/bin/claude" })).toEqual({ strict: true, timeoutMs: 0, binary: "/bin/claude" });
    expect(cliFallbackOptions({ kind: "claude", cliFallback: { timeoutMs: 900000 } })).toEqual({ timeoutMs: 900000 });
    expect(cliFallbackOptions({ kind: "claude", binary: "/x/claude" })).toEqual({ binary: "/x/claude" });
    expect(cliFallbackOptions({ kind: "cli", vendor: "claude", inheritEnv: ["AWS_REGION"] })).toEqual({ inheritEnv: ["AWS_REGION"] });
    expect(cliFallbackOptions({ kind: "claude", apiKeyEnv: "ANTHROPIC_WORK_KEY", cliFallback: { inheritEnv: ["GH_TOKEN"] } })).toEqual({ inheritEnv: ["GH_TOKEN"], apiKeyEnv: "ANTHROPIC_WORK_KEY" });
  });

  it("withLaunchConfigs hands over stdio and header servers, not OAuth ones", async () => {
    const hub = { listTools: async () => [{ name: "t" }], callTool: async () => 1, readResource: async () => 1, close: async () => undefined };
    const wrapped = withLaunchConfigs(hub, {
      fs: { transport: "stdio", command: "npx", args: ["srv"], env: { TOKEN: "x" } },
      jira: { transport: "http", url: "https://x/mcp", headers: { Authorization: "Bearer y" } },
      gh: { transport: "http", url: "https://gh/mcp", auth: { type: "oauth2" } },
    });
    expect(wrapped.launchConfig?.("fs")).toEqual({ type: "stdio", command: "npx", args: ["srv"], env: { TOKEN: "x" } });
    expect(wrapped.launchConfig?.("jira")).toEqual({ type: "http", url: "https://x/mcp", headers: { Authorization: "Bearer y" } });
    expect(wrapped.launchConfig?.("gh")).toBeUndefined();
    expect(await wrapped.listTools("fs")).toEqual([{ name: "t" }]);
  });
});

describe("detectLocalCliSync", () => {
  it("uses the injected probe and reports the default name when absent", async () => {
    const { detectLocalCliSync } = await import("./cli.js");
    expect(detectLocalCliSync("codex", { detectFn: () => true })).toEqual({ ok: true, binary: "codex" });
    expect(detectLocalCliSync("codex", { detectFn: () => false })).toEqual({ ok: false, binary: "codex" });
    expect(detectLocalCliSync("cursor", { detectFn: (b) => b === "agent" })).toEqual({ ok: false, binary: "cursor-agent" });
  });
});
