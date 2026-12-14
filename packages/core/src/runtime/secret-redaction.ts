import { AsyncLocalStorage } from "node:async_hooks";

/** The one marker that replaces a redacted value, in text and in masked header values alike. */
export const REDACTED = "[REDACTED]";

/**
 * The shortest observed secret that is masked wherever it appears in text, and that
 * {@link SecretRedaction.containsKnown} reports. A shorter value is masked only when it is a whole
 * value, so ordinary words and numbers stay intact; it never counts as a known secret in text.
 */
export const MIN_REDACTED_SECRET_LENGTH = 6;

/** Why `pattern` cannot be used as a `runtime.secrets.redact.patterns` entry, or `undefined` when it can. */
export function redactPatternProblem(pattern: string): string | undefined {
  try {
    new RegExp(pattern, "i");
  } catch (err) {
    return `is not a valid regular expression: ${(err as Error).message}`;
  }
  // A pattern that can match zero characters (`x*`, `\\b`, `(?<=a)`) would put the marker between
  // characters or words, and make every text count as holding a secret.
  if (matchesZeroWidth(pattern)) return "can match the empty string, so it would redact every text";
  return undefined;
}

/** Texts a zero-width match shows up in: empty, word boundaries, letters, digits and punctuation. */
const FIXED_PROBES = ["", "a", "aa", "a b", "Ab1_ -.:/=\n\tZ9", "token=abc123; secret: XYZ_9\nline2"];

/** Every ASCII control-space and printable character, and a few non-ASCII ones, in one text. */
const ALL_CHARS_PROBE = (() => {
  let text = "\t\n\v\f\r";
  for (let code = 0x20; code < 0x7f; code++) text += String.fromCharCode(code);
  return `${text}\u00a0\u00e9\u00fc\u4e2d\u2028\u{1f600}`;
})();

/**
 * The pattern's own text with its escapes decoded, so a lookaround on a character or sequence the
 * pattern names (`(?<=é)`, `(?<=\\u00e9)`, `(?=ab)`) finds that character in some probe.
 */
function decodedPatternText(pattern: string): string {
  return pattern.replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|c([a-z])|([\s\S]))/gi, (_m, braced, u4, x2, control, other) => {
    const hex = braced ?? u4 ?? x2;
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    if (control !== undefined) return String.fromCharCode(control.toUpperCase().charCodeAt(0) % 32);
    const simple: Record<string, string> = { n: "\n", r: "\r", t: "\t", v: "\v", f: "\f", "0": "\0" };
    return simple[other] ?? other;
  });
}

/**
 * Whether `pattern` produces a zero-length match on any probe. Best effort: it probes every ASCII
 * character, some non-ASCII ones, and the characters the pattern itself names, which covers
 * anchors, word boundaries and lookarounds on a literal, an escape or a class member.
 */
function matchesZeroWidth(pattern: string): boolean {
  const re = new RegExp(pattern, "gi");
  const decoded = decodedPatternText(pattern);
  const probes = [...FIXED_PROBES, ALL_CHARS_PROBE, pattern, decoded, `${decoded}${ALL_CHARS_PROBE}${decoded}`];
  for (const probe of probes) {
    for (const match of probe.matchAll(re)) {
      if (match[0].length === 0) return true;
    }
  }
  return false;
}

/**
 * Compile `runtime.secrets.redact.patterns` (case-insensitive, global). An invalid pattern, or one
 * that can match the empty string, throws `REDACT_PATTERN_INVALID` naming it, rather than being skipped: a dropped pattern would leave the
 * values it was meant to hide unredacted.
 */
export function compileRedactPatterns(patterns: readonly string[] | undefined): RegExp[] {
  return (patterns ?? []).map((pattern, index) => {
    const problem = redactPatternProblem(pattern);
    if (problem !== undefined) {
      throw Object.assign(new Error(`runtime.secrets.redact.patterns[${index}] ${JSON.stringify(pattern)} ${problem}`), {
        code: "REDACT_PATTERN_INVALID",
        retryable: false,
      });
    }
    return new RegExp(pattern, "gi");
  });
}

const DEFAULT_SENSITIVE_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "x-auth-token",
];

/** Whole name segments that mark a credential cookie; `monkey` or `Access-Mode` do not qualify. */
const CREDENTIAL_COOKIE_WORDS = new Set([
  "sess", "session", "sid", "token", "auth", "jwt", "secret", "key", "csrf", "xsrf", "login", "remember", "refresh",
  // Common names written as one word, which segmentation cannot split.
  "sessionid", "sessid", "phpsessid", "jsessionid", "csrftoken", "apikey",
]);

/** Split a cookie name on `-`, `_`, `.` and case boundaries: `refreshToken` → refresh, token; `XSRFToken` → xsrf, token. */
function cookieNameSegments(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

export function isCredentialCookieName(name: string): boolean {
  return cookieNameSegments(name).some((segment) => CREDENTIAL_COOKIE_WORDS.has(segment));
}

/**
 * The parts of a Set-Cookie header to redact: `name=value` whenever the value is non-empty, and the
 * bare value only when it is long enough to be a credential rather than an ordinary word or flag
 * (16+ characters, or 8+ under a credential-like cookie name). Masking `default` or `true` would
 * corrupt unrelated run data.
 */
export function setCookieRedactions(header: string): string[] {
  const pair = header.split(";", 1)[0]!.trim();
  const eq = pair.indexOf("=");
  const name = eq < 0 ? "" : pair.slice(0, eq).trim();
  const value = (eq < 0 ? pair : pair.slice(eq + 1)).trim().replace(/^"(.*)"$/, "$1");
  if (!value) return [];
  const out = eq < 0 ? [] : [pair];
  if (value.length >= 16 || (value.length >= 8 && isCredentialCookieName(name))) out.push(value);
  return out;
}

/** Shared by embedded graphs during an invocation; never enumerates the host environment. */
export class SecretRedaction {
  private readonly values = new Set<string>();
  private readonly patterns = new Map<string, RegExp>();
  private readonly headers = new Set<string>();
  constructor(patterns: RegExp[] = [], headers: string[] = []) {
    for (const name of [...DEFAULT_SENSITIVE_HEADERS, ...headers]) this.headers.add(name.toLowerCase());
    for (const p of patterns) this.patterns.set(String(p), p);
  }
  observe(value: string | undefined): void {
    if (value) this.values.add(value);
  }
  isSensitiveHeader(name: string): boolean {
    return this.headers.has(name.toLowerCase());
  }
  observeHeaders(headers: Record<string, unknown> | undefined): void {
    for (const [key, value] of Object.entries(headers ?? {}))
      if (this.isSensitiveHeader(key) && typeof value === "string" && value !== "***" && value !== REDACTED) {
        this.observe(value);
        if (/^Bearer\s+/i.test(value)) this.observe(value.replace(/^Bearer\s+/i, ""));
        if (key.toLowerCase() === "set-cookie") for (const part of setCookieRedactions(value)) this.observe(part);
      }
  }
  /** A per-invocation copy: values observed during one invocation never reach another. */
  fork(): SecretRedaction {
    const copy = new SecretRedaction([...this.patterns.values()], [...this.headers]);
    for (const value of this.values) copy.values.add(value);
    return copy;
  }
  absorb(other: SecretRedaction): void {
    for (const name of other.headers) this.headers.add(name);
    for (const value of other.values) this.values.add(value);
    for (const [key, p] of other.patterns) this.patterns.set(key, p);
  }
  /**
   * True when `text` holds a secret value seen in this invocation that {@link redact} would mask
   * inside text ({@link MIN_REDACTED_SECRET_LENGTH}+ characters) or matches a redaction pattern.
   */
  containsKnown(text: string): boolean {
    for (const secret of this.values) if (secret.length >= MIN_REDACTED_SECRET_LENGTH && text.includes(secret)) return true;
    for (const p of this.patterns.values()) if (new RegExp(p.source, p.flags.replace("g", "")).test(text)) return true;
    return false;
  }
  redact(value: unknown): unknown {
    const seen = new WeakMap<object, unknown>();
    const text = (input: string): string => {
      let out = input;
      for (const secret of [...this.values].sort((a, b) => b.length - a.length))
        out =
          secret.length >= MIN_REDACTED_SECRET_LENGTH
            ? out.replaceAll(secret, REDACTED)
            : out === secret
              ? REDACTED
              : out;
      for (const p of this.patterns.values()) out = out.replace(p, REDACTED);
      return out;
    };
    const walk = (input: unknown): unknown => {
      if (typeof input === "string") return text(input);
      if (input == null || typeof input !== "object") return input;
      if (
        input instanceof Date ||
        input instanceof RegExp ||
        ArrayBuffer.isView(input) ||
        input instanceof ArrayBuffer
      )
        return input;
      if (seen.has(input)) return seen.get(input);
      const out = Array.isArray(input)
        ? []
        : (Object.create(Object.getPrototypeOf(input)) as object);
      seen.set(input, out);
      for (const key of Reflect.ownKeys(input)) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
        const targetKey =
          typeof key === "string" &&
          key.length >= MIN_REDACTED_SECRET_LENGTH &&
          !Array.isArray(input) &&
          this.values.has(key)
            ? REDACTED
            : key;
        if ("value" in descriptor) descriptor.value = walk(descriptor.value);
        Object.defineProperty(out, targetKey, descriptor);
      }
      return out;
    };
    return walk(value);
  }
}
const active = new AsyncLocalStorage<SecretRedaction>();
export const SECRET_REDACTION = Symbol("flowgraph.secretRedaction");
export function observeSensitiveHeaders(headers: Record<string, unknown> | undefined): void {
  active.getStore()?.observeHeaders(headers);
}
/** Replace sensitive header values, including names in `runtime.secrets.redact.headers`, with {@link REDACTED}. */
export function maskSensitiveHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const policy = active.getStore();
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {}))
    out[key] = (policy ? policy.isSensitiveHeader(key) : DEFAULT_SENSITIVE_HEADERS.includes(key.toLowerCase()))
      ? REDACTED
      : value;
  return out;
}
export function observeSecret(value: string | undefined): void {
  active.getStore()?.observe(value);
}
/** True when `text` holds a secret the current invocation knows about (resolved secrets, sensitive headers, redact patterns). */
export function containsKnownSecret(text: string): boolean {
  return active.getStore()?.containsKnown(text) ?? false;
}
export function redactSecrets(value: unknown, policy: SecretRedaction): unknown {
  return (active.getStore() ?? policy).redact(value);
}
export function withSecretRedaction<T>(policy: SecretRedaction, invoke: () => T): T {
  const parent = active.getStore();
  if (parent) {
    parent.absorb(policy);
    return invoke();
  }
  return active.run(policy.fork(), invoke);
}
