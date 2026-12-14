import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import { defaultGuardrailHooks, hooksFromSpec } from "../hooks/builtin.js";
import { loadGraph, validateSpec } from "../loader.js";
import { createRedactor, createSecretSetup } from "../secrets.js";
import {
  compileRedactPatterns,
  isCredentialCookieName,
  MIN_REDACTED_SECRET_LENGTH,
  REDACTED,
  SecretRedaction,
  setCookieRedactions,
} from "./secret-redaction.js";

describe("credential cookie names", () => {
  it.each(["session_id", "sid", "auth-token", "XSRF-TOKEN", "refreshToken", "connect.sid", "ASP.NET_SessionId", "XSRFToken", "jwt", "api_key"])(
    "%s qualifies",
    (name) => expect(isCredentialCookieName(name)).toBe(true),
  );

  it.each(["sessionid", "sessid", "PHPSESSID", "JSESSIONID", "csrftoken", "apikey", "django_sessionid", "x-apikey"])(
    "compound %s qualifies",
    (name) => expect(isCredentialCookieName(name)).toBe(true),
  );

  it.each(["monkey", "Access-Mode", "theme", "keyboard_layout", "authority", "consent", "sidebar", "tokenizer", "sessionless", "apikeys"])(
    "%s does not qualify",
    (name) => expect(isCredentialCookieName(name)).toBe(false),
  );

  it("registers an 8-character bare value only under a credential name", () => {
    expect(setCookieRedactions("monkey=abcd1234; Path=/")).toEqual(["monkey=abcd1234"]);
    expect(setCookieRedactions("Access-Mode=readwrite")).toEqual(["Access-Mode=readwrite"]);
    expect(setCookieRedactions("session_id=abcd1234; HttpOnly")).toEqual(["session_id=abcd1234", "abcd1234"]);
    expect(setCookieRedactions("refreshToken=abcd1234")).toEqual(["refreshToken=abcd1234", "abcd1234"]);
    expect(setCookieRedactions("PHPSESSID=abcd1234; Path=/")).toEqual(["PHPSESSID=abcd1234", "abcd1234"]);
    expect(setCookieRedactions("csrftoken=abcd1234")).toEqual(["csrftoken=abcd1234", "abcd1234"]);
    expect(setCookieRedactions("monkey=abcdefghijklmnop")).toEqual(["monkey=abcdefghijklmnop", "abcdefghijklmnop"]);
  });
});

describe("invalid redaction patterns fail closed", () => {
  const graph = (patterns: string[]): GraphSpec =>
    ({
      metadata: { name: "bad-redact" },
      nodes: [],
      edges: [{ from: "START", to: "END" }],
      runtime: { secrets: { redact: { patterns } } },
    }) as unknown as GraphSpec;

  it("refuses to compile a graph whose pattern is not a valid regex, naming the pattern", async () => {
    await expect(compileGraph(graph(["tok-[0-9]+", "(unclosed"]))).rejects.toMatchObject({
      code: "REDACT_PATTERN_INVALID",
      message: expect.stringContaining('"(unclosed"'),
    });
  });

  it("reports the pattern from validateSpec, at the top level and in an inline subgraph", () => {
    const top = validateSpec(graph(["(unclosed"]));
    expect(top).toContainEqual(expect.objectContaining({
      severity: "error",
      code: "REDACT_PATTERN_INVALID",
      path: "runtime.secrets.redact.patterns[0]",
      message: expect.stringContaining('"(unclosed"'),
    }));
    const nested = validateSpec({
      metadata: { name: "outer" },
      nodes: [{ id: "child", type: "subgraph", spec: graph(["ok", "[a-"]) }],
      edges: [{ from: "START", to: "child" }, { from: "child", to: "END" }],
    } as unknown as GraphSpec);
    expect(nested.some((d) => d.code === "REDACT_PATTERN_INVALID" && d.severity === "error" && d.message.includes('"[a-"'))).toBe(true);
  });

  it.each(["tok-[0-9]+", "\\btoken\\b", "(?<=a)b", "b(?=c)", "^abc", "abc$", "(?<=é)x", "sk-[a-z0-9]{20,}"])(
    "accepts %j",
    (pattern) => {
      expect(validateSpec(graph([pattern])).filter((d) => d.code === "REDACT_PATTERN_INVALID")).toEqual([]);
    },
  );

  it.each([
    "", "x*", "(a|)", "^", "\\b", "(?<=a)", "$", "(?=b)",
    "(?<=d)", "(?=,)", "(?<=')", "(?<=\\()", "(?<=0)", "(?<=\\r)", "(?<=~)",
    "(?<=é)", "(?<=\\u00e9)", "(?<=[é])", "(?<=ab)", "(?<=\\x41)", "(?<=[^\\x00-\\x7f])",
  ])("rejects %j, which can match the empty string", async (pattern) => {
    expect(validateSpec(graph([pattern]))).toContainEqual(expect.objectContaining({
      severity: "error",
      code: "REDACT_PATTERN_INVALID",
      path: "runtime.secrets.redact.patterns[0]",
      message: expect.stringContaining("can match the empty string"),
    }));
    expect(() => compileRedactPatterns([pattern])).toThrow(/can match the empty string/);
    await expect(compileGraph(graph([pattern]))).rejects.toMatchObject({ code: "REDACT_PATTERN_INVALID" });
  });

  it("refuses to compile an inline subgraph's bad pattern, at its prefixed path", async () => {
    const parent = {
      metadata: { name: "outer" },
      nodes: [{ id: "child", type: "subgraph", spec: graph(["ok", "[a-"]) }],
      edges: [{ from: "START", to: "child" }, { from: "child", to: "END" }],
    } as unknown as GraphSpec;
    const err = await compileGraph(parent).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "REDACT_PATTERN_INVALID" });
    expect((err as { diagnostics: unknown[] }).diagnostics).toContainEqual(expect.objectContaining({
      code: "REDACT_PATTERN_INVALID",
      path: "nodes.child.spec.runtime.secrets.redact.patterns[1]",
    }));
  });

  it("hooksFromSpec and defaultGuardrailHooks throw rather than skip", () => {
    expect(() => hooksFromSpec(graph(["(unclosed"]))).toThrow(expect.objectContaining({ code: "REDACT_PATTERN_INVALID" }));
    expect(() => defaultGuardrailHooks(graph(["(unclosed"]))).toThrow(expect.objectContaining({ code: "REDACT_PATTERN_INVALID" }));
    expect(() => defaultGuardrailHooks(graph(["x*"]))).toThrow(/can match the empty string/);
    expect(() => hooksFromSpec(graph(["tok-[0-9]+"]))).not.toThrow();
    expect(() => defaultGuardrailHooks(graph(["tok-[0-9]+"]))).not.toThrow();
  });

  it("a file subgraph's bad pattern is reported by loadGraph and fails closed when the node runs", async () => {
    // compileGraph loads `uses` files only to check a `with.entry`, so a bad child pattern is
    // refused when the subgraph node loads the child, before any child node runs.
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-redact-uses-"));
    try {
      await fs.writeFile(path.join(dir, "child.yaml"), yaml.stringify({
        apiVersion: "flowgraph/v1",
        kind: "Graph",
        metadata: { name: "child" },
        runtime: { secrets: { redact: { patterns: ["(unclosed"] } } },
        nodes: [],
        edges: [{ from: "START", to: "END" }],
      }));
      const parent = {
        apiVersion: "flowgraph/v1",
        kind: "Graph",
        metadata: { name: "parent" },
        nodes: [{ id: "embed", type: "subgraph", uses: "./child.yaml" }],
        edges: [{ from: "START", to: "embed" }, { from: "embed", to: "END" }],
      };
      await fs.writeFile(path.join(dir, "parent.yaml"), yaml.stringify(parent));

      const loaded = await loadGraph("parent.yaml", { cwd: dir });
      expect(loaded.diagnostics.some((d) => d.code === "REDACT_PATTERN_INVALID" && d.severity === "error")).toBe(true);

      const spec = parent as unknown as GraphSpec;
      expect(validateSpec(spec).filter((d) => d.code === "REDACT_PATTERN_INVALID")).toEqual([]);
      const result = await (await compileGraph(spec, { cwd: dir })).run({ input: {} });
      expect(result.status).toBe("error");
      expect(JSON.stringify(result)).toContain("(unclosed");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("never skips a bad pattern at runtime", async () => {
    expect(() => compileRedactPatterns(["ok", "(unclosed"])).toThrow(/patterns\[1\] "\(unclosed" is not a valid regular expression/);
    await expect(createSecretSetup({ redactPatterns: ["(unclosed"] })).rejects.toMatchObject({ code: "REDACT_PATTERN_INVALID" });
  });
});

describe("minimum secret length", () => {
  it.each(["abc123", "abc1234"])("a %s-character secret is masked in text and counted as known", (secret) => {
    expect(secret.length).toBeGreaterThanOrEqual(MIN_REDACTED_SECRET_LENGTH);
    const policy = new SecretRedaction();
    policy.observe(secret);
    const text = `the key is ${secret} today`;
    expect(policy.redact(text)).toBe(`the key is ${REDACTED} today`);
    expect(policy.containsKnown(text)).toBe(true);
    expect(createRedactor([secret])(text)).toBe(`the key is ${REDACTED} today`);
  });

  it("a shorter secret is masked only as a whole value and is not counted as known in text", () => {
    const policy = new SecretRedaction();
    policy.observe("abcde");
    expect(policy.redact("abcde")).toBe(REDACTED);
    expect(policy.redact("x abcde y")).toBe("x abcde y");
    expect(policy.containsKnown("x abcde y")).toBe(false);
    expect(createRedactor(["abcde"])("x abcde y")).toBe("x abcde y");
  });
});
