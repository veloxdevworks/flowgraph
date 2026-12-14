import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_INHERITED_ENV, DEFAULT_INHERITED_ENV, agentChildEnv, pickHostEnv } from "./child-env.js";
import { withEnvironment } from "../environment.js";

afterEach(() => vi.unstubAllEnvs());

describe("DEFAULT_INHERITED_ENV", () => {
  it("includes operational path and locale names and excludes identity and secret-like names", () => {
    const names = new Set<string>(DEFAULT_INHERITED_ENV);
    for (const required of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "SystemRoot", "WINDIR"]) {
      expect(names.has(required)).toBe(true);
    }
    expect(names.has("USER")).toBe(false);
    expect(names.has("SHELL")).toBe(false);
    for (const name of names) {
      expect(name).not.toMatch(/key|token|secret|password|credential|auth/i);
    }
  });
});

describe("pickHostEnv", () => {
  it("copies only names that are present and skips a missing decoy", () => {
    vi.stubEnv("HOME", "/tmp/fgqa-home");
    vi.stubEnv("TMPDIR", "/tmp/fgqa-tmpdir");
    vi.stubEnv("FGQA_DECOY", "decoy-only");
    const env = pickHostEnv(["HOME", "TMPDIR", "FGQA_DECOY_ABSENT"]);
    expect(env.HOME).toBe("/tmp/fgqa-home");
    expect(env.TMPDIR).toBe("/tmp/fgqa-tmpdir");
    expect(Object.hasOwn(env, "FGQA_DECOY_ABSENT")).toBe(false);
    expect(Object.hasOwn(env, "FGQA_DECOY")).toBe(false);
  });
});

describe("agentChildEnv", () => {
  const host = {
    PATH: "/usr/bin",
    HOME: "/home/bot",
    HTTPS_PROXY: "http://proxy:3128",
    NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
    ANTHROPIC_API_KEY: "sk-agent",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    OPENAI_API_KEY: "sk-openai",
    CURSOR_API_KEY: "cur",
    XAI_API_KEY: "xai",
    GITHUB_TOKEN: "ghp_graph",
    JIRA_TOKEN: "jira",
    AWS_SECRET_ACCESS_KEY: "aws",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
    OTEL_EXPORTER_OTLP_HEADERS: "x-honeycomb-team=secret",
  };

  it("keeps the allowlist and the vendor's own variables, and drops everything else", () => {
    const env = agentChildEnv("claude", { env: host });
    expect(env).toMatchObject({
      PATH: "/usr/bin",
      HOME: "/home/bot",
      HTTPS_PROXY: "http://proxy:3128",
      NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
      ANTHROPIC_API_KEY: "sk-agent",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
    });
    for (const name of ["OPENAI_API_KEY", "CURSOR_API_KEY", "XAI_API_KEY", "GITHUB_TOKEN", "JIRA_TOKEN", "AWS_SECRET_ACCESS_KEY", "OTEL_EXPORTER_OTLP_HEADERS"]) {
      expect(env, name).not.toHaveProperty(name);
    }
  });

  it("gives each vendor only its own credentials", () => {
    expect(agentChildEnv("codex", { env: host })).toMatchObject({ OPENAI_API_KEY: "sk-openai" });
    expect(agentChildEnv("codex", { env: host })).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(agentChildEnv("cursor", { env: host })).toMatchObject({ CURSOR_API_KEY: "cur" });
    expect(agentChildEnv("grok", { env: host })).toMatchObject({ XAI_API_KEY: "xai" });
    expect(agentChildEnv("grok", { env: host })).not.toHaveProperty("CURSOR_API_KEY");
  });

  it("adds names listed in inheritEnv", () => {
    const env = agentChildEnv("claude", { env: host, inheritEnv: ["GITHUB_TOKEN", "FGQA_ABSENT"] });
    expect(env.GITHUB_TOKEN).toBe("ghp_graph");
    expect(env).not.toHaveProperty("JIRA_TOKEN");
    expect(Object.hasOwn(env, "FGQA_ABSENT")).toBe(false);
  });

  it("passes cloud credentials to Claude Code only when it is told to use that platform", () => {
    expect(agentChildEnv("claude", { env: { ...host, CLAUDE_CODE_USE_BEDROCK: "0" } })).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(agentChildEnv("claude", { env: { ...host, CLAUDE_CODE_USE_BEDROCK: "1" } })).toHaveProperty("AWS_SECRET_ACCESS_KEY", "aws");
  });

  it("reads the run's environment, so layered secrets stay out unless listed", () => {
    const env = withEnvironment({ FGQA_LAYERED: "from-keychain" }, () => agentChildEnv("claude"));
    expect(env).not.toHaveProperty("FGQA_LAYERED");
    const listed = withEnvironment({ FGQA_LAYERED: "from-keychain" }, () => agentChildEnv("claude", { inheritEnv: ["FGQA_LAYERED"] }));
    expect(listed.FGQA_LAYERED).toBe("from-keychain");
  });

  it("lists no credential names in the shared allowlist", () => {
    for (const name of AGENT_INHERITED_ENV) expect(name).not.toMatch(/key|token|secret|password|credential|auth/i);
  });
});
