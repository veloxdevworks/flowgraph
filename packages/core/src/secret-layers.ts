/**
 * Layered secret resolution for hosts.
 *
 * A graph declares secret names (and optional metadata) under `secrets:`. The
 * host supplies values from scopes, narrowest first:
 *
 *   run → graph → user → org → environment
 *
 * The first scope with a value wins. {@link resolveSecretLayers} reports, for
 * each declared secret, whether it resolves and from which scope, without
 * putting any value in the report. Its `values` map is meant to be handed to
 * {@link withEnvironment} for the run, so values never enter the graph YAML,
 * checkpoints or run history, and every read goes through the run's redaction.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { secretDeclarations, type GraphSpec, type SecretDeclaration } from "@flowgraph/spec";
import { currentEnvironment, markSecretValues } from "./environment.js";
import { loadGraph } from "./loader.js";
import { subgraphOutputSites } from "./runtime/validate-graph.js";
import { subgraphAliases } from "./runtime/graph-files.js";

export type { SecretDeclaration } from "@flowgraph/spec";

/** Where a value came from. Ordered narrowest first in {@link SECRET_SCOPE_ORDER}. */
export type SecretScope = "run" | "graph" | "user" | "org" | "environment";

/** Narrowest first: a run override beats a graph value, which beats a user value, and so on. */
export const SECRET_SCOPE_ORDER: readonly SecretScope[] = ["run", "graph", "user", "org", "environment"];

/** A value found in a layer, with a description of where it lives (never the value). */
export interface SecretLookup {
  value: string;
  /** Human-readable origin, such as "keychain" or "1Password: op://Eng/teams/url". Never the value. */
  source?: string;
}

/** One scope's values. `lookup` returns undefined when the scope has no value, and throws to report a failure. */
export interface SecretLayer {
  scope: SecretScope;
  lookup(declaration: SecretDeclaration): SecretLookup | string | undefined | Promise<SecretLookup | string | undefined>;
}

/** Resolution of one declared secret. Never carries the value. */
export interface SecretStatus {
  name: string;
  description?: string;
  required: boolean;
  /** Org secret name this maps to. */
  org: string;
  resolved: boolean;
  /** The scope that supplied the value. */
  scope?: SecretScope;
  source?: string;
  /** Layers that failed while looking this name up. A wider layer may still have supplied it. */
  errors?: Array<{ scope: SecretScope; message: string }>;
}

export interface SecretCheck {
  /** True when every required secret resolves. */
  ok: boolean;
  secrets: SecretStatus[];
  /** Required names with no value. */
  missing: string[];
}

export interface SecretResolution extends SecretCheck {
  /**
   * Resolved values by name, for {@link withEnvironment}. Never persist or log this. Pass this object
   * itself (not a copy): it is marked so shell nodes that inherit one of these names redact its value.
   */
  values: Record<string, string>;
}

/** Thrown when a run would start without a required secret. */
export class SecretsUnresolvedError extends Error {
  readonly code = "SECRETS_UNRESOLVED";
  constructor(readonly check: SecretCheck) {
    super(secretsUnresolvedMessage(check));
    this.name = "SecretsUnresolvedError";
  }
}

export function secretsUnresolvedMessage(check: SecretCheck): string {
  const lines = check.secrets
    .filter((s) => s.required && !s.resolved)
    .map((s) => {
      const why = s.errors?.length ? ` (${s.errors.map((e) => `${e.scope}: ${e.message}`).join("; ")})` : "";
      return `${s.name}${why}`;
    });
  return `The run needs secrets that have no value: ${lines.join(", ")}. Set them in Secrets (user, graph or org scope) or enter a value for this run.`;
}

function sortLayers(layers: readonly SecretLayer[]): SecretLayer[] {
  return [...layers].sort((a, b) => SECRET_SCOPE_ORDER.indexOf(a.scope) - SECRET_SCOPE_ORDER.indexOf(b.scope));
}

/**
 * Resolve each declaration through the layers, narrowest scope first. A layer
 * that throws is recorded under `errors` and the next layer is tried. An empty
 * string counts as no value.
 */
export async function resolveSecretLayers(
  declarations: readonly SecretDeclaration[],
  layers: readonly SecretLayer[],
): Promise<SecretResolution> {
  const ordered = sortLayers(layers);
  // Marked so names entered from it count as host secrets (see isHostSecretName): a shell node that
  // inherits one by name registers its value for redaction. Pass this object to withEnvironment as is.
  const values: Record<string, string> = markSecretValues({});
  const secrets: SecretStatus[] = [];
  for (const declaration of declarations) {
    const status: SecretStatus = {
      name: declaration.name,
      ...(declaration.description ? { description: declaration.description } : {}),
      required: declaration.required,
      org: declaration.org,
      resolved: false,
    };
    for (const layer of ordered) {
      let found: SecretLookup | string | undefined;
      try {
        found = await layer.lookup(declaration);
      } catch (err) {
        (status.errors ??= []).push({ scope: layer.scope, message: err instanceof Error ? err.message : String(err) });
        continue;
      }
      const lookup = typeof found === "string" ? { value: found } : found;
      if (!lookup || typeof lookup.value !== "string" || lookup.value === "") continue;
      values[declaration.name] = lookup.value;
      status.resolved = true;
      status.scope = layer.scope;
      if (lookup.source) status.source = lookup.source;
      break;
    }
    secrets.push(status);
  }
  const missing = secrets.filter((s) => s.required && !s.resolved).map((s) => s.name);
  return { ok: missing.length === 0, secrets, missing, values };
}

/** Like {@link resolveSecretLayers}, without the values. */
export async function checkSecretLayers(
  declarations: readonly SecretDeclaration[],
  layers: readonly SecretLayer[],
): Promise<SecretCheck> {
  const { values: _values, ...check } = await resolveSecretLayers(declarations, layers);
  return check;
}

/** A layer over a fixed map of values, such as run overrides or values a host read from its keychain. */
export function staticSecretLayer(scope: SecretScope, values: Readonly<Record<string, string | undefined>>, source?: string): SecretLayer {
  return {
    scope,
    lookup: ({ name }) => {
      const value = Object.hasOwn(values, name) ? values[name] : undefined;
      return value ? { value, ...(source ? { source } : {}) } : undefined;
    },
  };
}

/** The host process environment: the lowest scope, kept so existing env-based setups still resolve. */
export function environmentSecretLayer(env: NodeJS.ProcessEnv = currentEnvironment()): SecretLayer {
  return staticSecretLayer("environment", env, "environment variable");
}

// ---------------------------------------------------------------------------
// Declarations across a graph and its subgraphs
// ---------------------------------------------------------------------------

function mergeDeclaration(into: Map<string, SecretDeclaration>, next: SecretDeclaration): void {
  const prev = into.get(next.name);
  if (!prev) {
    into.set(next.name, { ...next });
    return;
  }
  // A name is required if any graph requires it; keep the first description and org mapping.
  prev.required = prev.required || next.required;
  if (!prev.description && next.description) prev.description = next.description;
  if (prev.org === prev.name && next.org !== next.name) prev.org = next.org;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * `spawn` nodes in a graph and in every inline subgraph below it (map bodies at any depth included), each with
 * the graph that holds it (whose `subgraphs:` aliases resolve its `uses`).
 */
function spawnSites(spec: GraphSpec): Array<{ graph: GraphSpec; uses: string }> {
  const out: Array<{ graph: GraphSpec; uses: string }> = [];
  const walk = (graph: GraphSpec, depth: number): void => {
    if (depth > 64 || !Array.isArray(graph?.nodes)) return;
    const node = (value: unknown): void => {
      if (!isRecord(value)) return;
      if (value["type"] === "spawn" && typeof value["uses"] === "string" && value["uses"].trim()) {
        out.push({ graph, uses: value["uses"].trim() });
      }
      if (value["type"] === "subgraph" && isRecord(value["spec"])) walk(value["spec"] as unknown as GraphSpec, depth + 1);
      if (value["type"] === "map" && isRecord(value["with"])) node(value["with"]["node"]);
    };
    for (const entry of graph.nodes) node(entry);
  };
  walk(spec, 0);
  return out;
}

/**
 * Every secret declared by a graph, its inline subgraphs and, when `graphDir`
 * is given, the file subgraphs it `uses` and the child graphs its `spawn`
 * nodes start, merged by name. Each of those graphs reads only the names it
 * declares itself; a host resolves them all before the run because embedded
 * and spawned children run in the parent's environment. A file that cannot be
 * read is skipped: loading and lint report it.
 *
 * Only a literal `uses` naming a `.yaml`/`.yml` file (directly or through
 * `subgraphs:`) is followed. A templated target (`{{ … }}`) or a saved-flow
 * reference is not known before the run, so its declarations are not
 * collected: the host must resolve that child's secrets itself. (There is no
 * diagnostics channel here; validate/lint own reporting.)
 */
export async function collectSecretDeclarations(
  spec: GraphSpec,
  opts: { graphDir?: string } = {},
): Promise<SecretDeclaration[]> {
  const out = new Map<string, SecretDeclaration>();
  const seenFiles = new Set<string>();
  const follow = async (graph: GraphSpec, uses: string, dir: string): Promise<void> => {
    const ref = subgraphAliases(graph)[uses] ?? uses;
    if (!/\.ya?ml$/i.test(ref)) return;
    const file = path.resolve(dir, ref);
    const real = await fs.realpath(file).catch(() => file);
    if (seenFiles.has(real)) return;
    seenFiles.add(real);
    const loaded = await loadGraph(real).catch(() => null);
    if (loaded?.spec) await visit(loaded.spec, path.dirname(real));
  };
  const visit = async (graph: GraphSpec, dir: string | undefined): Promise<void> => {
    for (const d of secretDeclarations(graph.secrets)) mergeDeclaration(out, d);
    for (const site of subgraphOutputSites(graph)) {
      if (site.inline) {
        // subgraphOutputSites already walks nested inline specs; take only their own lists here.
        for (const d of secretDeclarations(site.inline.secrets)) mergeDeclaration(out, d);
        continue;
      }
      if (!site.uses || !dir) continue;
      await follow(site.graph, site.uses, dir);
    }
    if (!dir) return;
    for (const site of spawnSites(graph)) await follow(site.graph, site.uses, dir);
  };
  await visit(spec, opts.graphDir);
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// Org scope: admin-managed references into an existing secret store
// ---------------------------------------------------------------------------

/**
 * An org secret: a reference into a store the org already runs. The value is
 * read on the machine that runs the graph, at run start, and never shown.
 *
 *   env:NAME                         an environment variable set by device management
 *   op://vault/item/field            1Password, through the `op` CLI
 *   vault://mount/path#key           HashiCorp Vault KV v2 (VAULT_ADDR, VAULT_TOKEN or ~/.vault-token)
 */
export interface OrgSecretEntry {
  ref: string;
  description?: string;
}

/** The org secrets file an admin deploys, for example through device management. */
export interface OrgSecretsConfig {
  version: 1;
  /** Shown in hosts as the org's name. */
  name?: string;
  secrets: Record<string, OrgSecretEntry>;
}

/** Resolves one reference scheme. Add one to support another store. */
export interface OrgSecretBackend {
  /** URI scheme without the colon, such as "op" or "vault". */
  scheme: string;
  /** Shown as the source, such as "1Password". */
  label: string;
  resolve(ref: string): Promise<string | undefined>;
}

export class OrgSecretsConfigError extends Error {
  readonly code = "ORG_SECRETS_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "OrgSecretsConfigError";
  }
}

const ORG_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Validate a parsed org secrets file. Accepts `{ NAME: "ref" }` shorthand per entry. */
export function parseOrgSecretsConfig(raw: unknown): OrgSecretsConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OrgSecretsConfigError("Org secrets file must be a JSON object.");
  const obj = raw as Record<string, unknown>;
  if (obj.version !== undefined && obj.version !== 1) throw new OrgSecretsConfigError(`Unsupported org secrets version ${String(obj.version)}; expected 1.`);
  const secretsRaw = obj.secrets;
  if (!secretsRaw || typeof secretsRaw !== "object" || Array.isArray(secretsRaw)) throw new OrgSecretsConfigError('Org secrets file needs a "secrets" object.');
  const secrets: Record<string, OrgSecretEntry> = {};
  for (const [name, entry] of Object.entries(secretsRaw as Record<string, unknown>)) {
    if (!ORG_NAME.test(name)) throw new OrgSecretsConfigError(`Invalid org secret name "${name}".`);
    const ref = typeof entry === "string" ? entry : entry && typeof entry === "object" ? (entry as { ref?: unknown }).ref : undefined;
    if (typeof ref !== "string" || !/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
      throw new OrgSecretsConfigError(`Org secret "${name}" needs a ref such as op://vault/item/field, vault://secret/path#key or env:NAME.`);
    }
    const description = entry && typeof entry === "object" ? (entry as { description?: unknown }).description : undefined;
    secrets[name] = { ref, ...(typeof description === "string" ? { description } : {}) };
  }
  return { version: 1, ...(typeof obj.name === "string" ? { name: obj.name } : {}), secrets };
}

/**
 * Machine-wide locations an admin can write and a user cannot, checked in
 * order. `FLOWGRAPH_ORG_SECRETS` (a file path) comes first when set.
 */
export function defaultOrgSecretsConfigPaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const out: string[] = [];
  if (env.FLOWGRAPH_ORG_SECRETS) out.push(env.FLOWGRAPH_ORG_SECRETS);
  if (platform === "darwin") out.push("/Library/Application Support/Flowgraph/org-secrets.json");
  else if (platform === "win32") out.push(path.join(env.ProgramData ?? "C:\\ProgramData", "Flowgraph", "org-secrets.json"));
  else out.push("/etc/flowgraph/org-secrets.json");
  return out;
}

/** Read the first org secrets file that exists. Returns undefined when there is none; throws on an invalid file. */
export async function loadOrgSecretsConfig(
  paths: readonly string[] = defaultOrgSecretsConfigPaths(),
): Promise<{ path: string; config: OrgSecretsConfig } | undefined> {
  for (const file of paths) {
    let text: string;
    try {
      text = await fs.readFile(file, "utf-8");
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new OrgSecretsConfigError(`${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { path: file, config: parseOrgSecretsConfig(parsed) };
  }
  return undefined;
}

export type ExecFileLike = (file: string, args: string[], opts: { timeout: number }) => Promise<{ stdout: string }>;

async function defaultExecFile(file: string, args: string[], opts: { timeout: number }): Promise<{ stdout: string }> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: opts.timeout, encoding: "utf-8", maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || "").trim().split("\n")[0];
        reject(new Error(detail || err.message));
      } else resolve({ stdout: String(stdout) });
    });
  });
}

/** `env:NAME`: read from the resolving process's environment. */
export function envOrgSecretBackend(env: () => NodeJS.ProcessEnv = currentEnvironment): OrgSecretBackend {
  return {
    scheme: "env",
    label: "environment",
    resolve: async (ref) => {
      const name = ref.slice("env:".length);
      return env()[name] || undefined;
    },
  };
}

/** `op://vault/item/field` through the 1Password CLI (`op read`). The user must be signed in to `op`. */
export function onePasswordOrgSecretBackend(opts: { binary?: string; exec?: ExecFileLike; timeoutMs?: number } = {}): OrgSecretBackend {
  const exec = opts.exec ?? defaultExecFile;
  return {
    scheme: "op",
    label: "1Password",
    resolve: async (ref) => {
      try {
        const { stdout } = await exec(opts.binary ?? "op", ["read", "--no-newline", ref], { timeout: opts.timeoutMs ?? 15_000 });
        return stdout || undefined;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/ENOENT/.test(message)) throw new Error("1Password CLI (op) is not installed");
        throw new Error(`1Password: ${message}`);
      }
    },
  };
}

/** `vault://mount/path#key` against HashiCorp Vault KV v2. */
export function hashicorpVaultOrgSecretBackend(opts: {
  addr?: string;
  token?: string;
  fetch?: typeof fetch;
  env?: () => NodeJS.ProcessEnv;
  readTokenFile?: () => Promise<string | undefined>;
} = {}): OrgSecretBackend {
  const env = opts.env ?? currentEnvironment;
  const readTokenFile = opts.readTokenFile ?? (async () => {
    const home = env().HOME ?? env().USERPROFILE;
    if (!home) return undefined;
    return (await fs.readFile(path.join(home, ".vault-token"), "utf-8").catch(() => "")).trim() || undefined;
  });
  return {
    scheme: "vault",
    label: "Vault",
    resolve: async (ref) => {
      const match = /^vault:\/\/([^/#]+)\/([^#]+)#(.+)$/.exec(ref);
      if (!match) throw new Error(`Vault ref must look like vault://mount/path#key, got ${ref}`);
      const [, mount, secretPath, key] = match as unknown as [string, string, string, string];
      const addr = (opts.addr ?? env().VAULT_ADDR)?.replace(/\/+$/, "");
      if (!addr) throw new Error("VAULT_ADDR is not set");
      const token = opts.token ?? env().VAULT_TOKEN ?? (await readTokenFile());
      if (!token) throw new Error("No Vault token (set VAULT_TOKEN or run vault login)");
      const doFetch = opts.fetch ?? fetch;
      const url = `${addr}/v1/${encodeURIComponent(mount)}/data/${secretPath.split("/").map(encodeURIComponent).join("/")}`;
      const res = await doFetch(url, { headers: { "X-Vault-Token": token, ...(env().VAULT_NAMESPACE ? { "X-Vault-Namespace": env().VAULT_NAMESPACE! } : {}) } });
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`Vault returned ${res.status}`);
      const body = (await res.json()) as { data?: { data?: Record<string, unknown> } };
      const value = body.data?.data?.[key];
      return typeof value === "string" && value ? value : undefined;
    },
  };
}

export function defaultOrgSecretBackends(): OrgSecretBackend[] {
  return [envOrgSecretBackend(), onePasswordOrgSecretBackend(), hashicorpVaultOrgSecretBackend()];
}

/** Describe an org entry for display, without reading its value. */
export function describeOrgSecretRef(ref: string, backends: readonly OrgSecretBackend[] = defaultOrgSecretBackends()): string {
  const scheme = ref.slice(0, ref.indexOf(":")).toLowerCase();
  const backend = backends.find((b) => b.scheme === scheme);
  return backend ? `${backend.label}: ${ref}` : ref;
}

/**
 * The org scope. A declared secret maps to the org entry its declaration names
 * (`org:`), or to the same name. Values are read at lookup and cached for the
 * layer's lifetime (one check or one run).
 */
export function orgSecretLayer(
  config: OrgSecretsConfig,
  backends: readonly OrgSecretBackend[] = defaultOrgSecretBackends(),
): SecretLayer {
  const cache = new Map<string, Promise<string | undefined>>();
  return {
    scope: "org",
    lookup: async (declaration) => {
      const entry = config.secrets[declaration.org];
      if (!entry) return undefined;
      const scheme = entry.ref.slice(0, entry.ref.indexOf(":")).toLowerCase();
      const backend = backends.find((b) => b.scheme === scheme);
      if (!backend) throw new Error(`org secret ${declaration.org} uses unsupported store "${scheme}:"`);
      let pending = cache.get(entry.ref);
      if (!pending) {
        pending = backend.resolve(entry.ref);
        cache.set(entry.ref, pending);
      }
      const value = await pending;
      if (!value) throw new Error(`org secret ${declaration.org} (${describeOrgSecretRef(entry.ref, backends)}) has no value`);
      const via = declaration.org === declaration.name ? "" : ` as ${declaration.org}`;
      return { value, source: `${config.name ? `${config.name} ` : ""}org${via}, ${backend.label}` };
    },
  };
}
