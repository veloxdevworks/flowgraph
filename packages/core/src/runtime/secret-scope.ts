import { currentEnvironment, isHostSecretName } from "../environment.js";
import { observeSecret } from "./secret-redaction.js";
import type { NodeRunContext } from "../context.js";
import { assertSecretAllowed, nodePolicyOf } from "../node-policy.js";

/** The graph's top-level `secrets:` names, set by the compiler on each graph's base context. */
export const DECLARED_SECRETS: unique symbol = Symbol.for("flowgraph.declaredSecrets");

const NONE: ReadonlySet<string> = new Set();

/** Names the running graph declared. A context the compiler did not build declares none. */
export function declaredSecretsOf(ctx: object): ReadonlySet<string> {
  return ((ctx as Record<symbol, unknown>)[DECLARED_SECRETS] as ReadonlySet<string> | undefined) ?? NONE;
}

export function undeclaredSecretMessage(name: string, where: string): string {
  return `${where} reads secret "${name}", which the graph does not declare. Add ${name} to the top-level secrets: list.`;
}

export function undeclaredBaseUrlKeyMessage(provider: string, key: string): string {
  return `Provider "${provider}" sends its default API key ${key} to baseUrl, which the graph does not declare. Add ${key} to the top-level secrets: list, or set apiKeyEnv to a declared secret.`;
}

export class UndeclaredSecretError extends Error {
  readonly code = "SECRET_UNDECLARED";
  constructor(message: string) {
    super(message);
    this.name = "UndeclaredSecretError";
  }
}

export function assertSecretDeclared(declared: ReadonlySet<string>, name: string, where: string): void {
  if (!declared.has(name)) throw new UndeclaredSecretError(undeclaredSecretMessage(name, where));
}

/**
 * Lazy, non-enumerable host secrets limited to the graph's declared names;
 * compatible with own-property expression lookup.
 */
export function secretScope(ctx: NodeRunContext): Record<string, string> {
  const declared = declaredSecretsOf(ctx);
  const check = (name: string) => {
    const where = `${ctx.nodeType} node "${ctx.nodeId}"`;
    assertSecretAllowed(nodePolicyOf(ctx), name, where);
    assertSecretDeclared(declared, name, where);
  };
  return new Proxy(Object.create(null) as Record<string, string>, {
    getOwnPropertyDescriptor: (_target, name) => {
      if (typeof name !== "string") return undefined;
      check(name);
      // Every declared name resolves (unset -> ""), so a missing secret never renders as null.
      return { configurable: true, enumerable: false };
    },
    get: (_target, name) => {
      if (typeof name !== "string") return undefined;
      check(name);
      const value = Object.hasOwn(currentEnvironment(), name) ? currentEnvironment()[name] : "";
      observeSecret(value);
      return value;
    },
  });
}

/**
 * Provider keys the built-in providers read by default (see apiKeyEnvForProviderKind and the
 * langchain factory), plus GROK_API_KEY, the xai fallback.
 */
export const BUILTIN_PROVIDER_KEY_ENVS: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "CURSOR_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "GROK_API_KEY",
]);

/** Names that look like credentials: *_KEY, *_TOKEN, *_SECRET, or containing PASSWORD or CREDENTIAL. */
const SECRET_LOOKING_NAME = /(?:_KEY|_TOKEN|_SECRET)$|PASSWORD|CREDENTIAL/i;

/**
 * True when an environment variable name is a credential by its name alone: a built-in provider
 * key, one of `providerKeyEnvs` (the graph's `providers.*.apiKeyEnv`), or a credential-looking
 * name. This is the part of {@link isSecretEnvName} that validate can check without a run.
 */
export function isSecretLikeEnvName(name: string, providerKeyEnvs: Iterable<string> = []): boolean {
  if (BUILTIN_PROVIDER_KEY_ENVS.has(name) || SECRET_LOOKING_NAME.test(name)) return true;
  for (const key of providerKeyEnvs) if (key === name) return true;
  return false;
}

/**
 * True when a host environment variable a node reads by name is a secret: the host resolved it
 * into this run's environment with resolveSecretLayers, or {@link isSecretLikeEnvName} says so.
 * A graph's `providers.*.apiKeyEnv` names need no run-time check: validate already requires
 * the graph to declare them.
 */
export function isSecretEnvName(name: string, _ctx?: object): boolean {
  return isHostSecretName(name) || isSecretLikeEnvName(name);
}

/**
 * Check that a node may read host variable `name` by name (shell `inheritEnv`, a skill's
 * `env.vars`): node policy (`blockSecrets`) first, then, when the name is a secret, the graph's own
 * `secrets:` list. Returns true when the value must be redacted (a secret or a declared name).
 * Non-secret names pass undeclared and unredacted.
 */
export function assertEnvNameReadable(ctx: NodeRunContext, name: string, where: string): boolean {
  assertSecretAllowed(nodePolicyOf(ctx), name, where);
  const declared = declaredSecretsOf(ctx);
  if (isSecretEnvName(name, ctx)) {
    assertSecretDeclared(declared, name, where);
    return true;
  }
  return declared.has(name);
}
