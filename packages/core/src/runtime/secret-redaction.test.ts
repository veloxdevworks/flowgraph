import { describe, expect, it } from "vitest";
import type { GraphSpec } from "@flowgraph/spec";
import { compileGraph } from "../compiler.js";
import { validateSpec } from "../loader.js";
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

  it("accepts valid patterns", () => {
    expect(validateSpec(graph(["tok-[0-9]+"])).filter((d) => d.code === "REDACT_PATTERN_INVALID")).toEqual([]);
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
  });
});
