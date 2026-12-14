/**
 * Validate-time checks that a graph reads only the host environment variables
 * it declares under the top-level `secrets:` list.
 */

import { declaredSecretNames, type Diagnostic, type GraphSpec } from "@flowgraph/spec";
import { templateRootRefs } from "../node-policy.js";
import { registry } from "../registry.js";
import { defaultLangChainApiKeyEnv } from "../providers/langchain/factory.js";
import { isSecretLikeEnvName, undeclaredBaseUrlKeyMessage, undeclaredEnvNameMessage, undeclaredSecretMessage } from "./secret-scope.js";

const SECRET_ROOT = new Set(["secret"]);
const NAMED_SECRET = /^secret(?:\.([A-Za-z_$][\w$]*)|\[("(?:[^"\\]|\\.)*")\])/;

/** The literal names `{{ secret.X }}` / `{{ secret["X"] }}` read in `text`. Computed names are checked at run time. */
export function secretNamesIn(text: string): string[] {
  const names: string[] = [];
  for (const ref of templateRootRefs(text, SECRET_ROOT)) {
    const match = NAMED_SECRET.exec(ref);
    if (!match) continue;
    names.push(match[1] ?? (JSON.parse(match[2]!) as string));
  }
  return names;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The graph's `providers.*.apiKeyEnv` names. */
function providerKeyEnvs(spec: GraphSpec): string[] {
  const out: string[] = [];
  for (const cfg of Object.values(spec.providers ?? {}) as unknown[]) {
    if (isRecord(cfg) && typeof cfg["apiKeyEnv"] === "string") out.push(cfg["apiKeyEnv"]);
  }
  return out;
}

function graphDiagnostics(spec: GraphSpec, prefix: string, out: Diagnostic[]): void {
  const declared = new Set(declaredSecretNames(spec.secrets));
  const keyEnvs = providerKeyEnvs(spec);
  const visit = (value: unknown, path: string, where: string, depth: number): void => {
    if (depth > 64) return;
    if (typeof value === "string") {
      for (const name of new Set(secretNamesIn(value))) {
        if (!declared.has(name)) out.push({ severity: "error", code: "SECRET_UNDECLARED", path, message: undeclaredSecretMessage(name, where) });
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${path}.${index}`, where, depth + 1));
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        // An inline subgraph is checked against its own list (below), not this graph's.
        if (key === "spec" && (value as Record<string, unknown>)["type"] === "subgraph" && isRecord(child)) continue;
        visit(child, `${path}.${key}`, where, depth + 1);
      }
    }
  };
  // A shell node that inherits a name that is a secret by its name alone (a provider key, this
  // graph's apiKeyEnv, a credential-looking name) must declare it. Names a host resolves as
  // secrets are checked at run time.
  const inheritEnv = (node: Record<string, unknown>, at: string): void => {
    if (node["type"] !== "shell" || !isRecord(node["with"]) || !Array.isArray(node["with"]["inheritEnv"])) return;
    node["with"]["inheritEnv"].forEach((name: unknown, index: number) => {
      if (typeof name !== "string" || declared.has(name) || !isSecretLikeEnvName(name, keyEnvs)) return;
      out.push({
        severity: "error",
        code: "SECRET_UNDECLARED",
        path: `${at}.with.inheritEnv.${index}`,
        message: undeclaredEnvNameMessage(name, `Shell node "${String(node["id"])}" inheritEnv`),
      });
    });
  };
  // A map body runs in this graph (a node, maybe another map) or as its own graph (an inline subgraph).
  const mapBody = (node: Record<string, unknown>, at: string, depth: number): void => {
    if (depth > 64 || node["type"] !== "map" || !isRecord(node["with"])) return;
    const body = node["with"]["node"];
    if (!isRecord(body)) return;
    const bodyAt = `${at}.with.node`;
    inheritEnv(body, bodyAt);
    if (body["type"] === "subgraph" && isRecord(body["spec"])) {
      graphDiagnostics(body["spec"] as unknown as GraphSpec, `${bodyAt}.spec.`, out);
    }
    mapBody(body, bodyAt, depth + 1);
  };
  for (const [name, server] of Object.entries(spec.mcpServers ?? {})) {
    visit(server, `${prefix}mcpServers.${name}`, `MCP server "${name}"`, 0);
  }
  for (const node of Array.isArray(spec.nodes) ? spec.nodes : []) {
    if (!node || typeof node !== "object") continue;
    const at = `${prefix}nodes.${node.id}`;
    for (const [key, value] of Object.entries(node)) {
      if (key !== "spec") visit(value, `${at}.${key}`, `Node "${node.id}"`, 0);
    }
    inheritEnv(node as unknown as Record<string, unknown>, at);
    if (node.spec && typeof node.spec === "object") graphDiagnostics(node.spec, `${at}.spec.`, out);
    mapBody(node as unknown as Record<string, unknown>, at, 0);
  }
}

/**
 * `SECRET_UNDECLARED` for every `{{ secret.X }}` in nodes and `mcpServers`,
 * and every shell `with.inheritEnv` name that is a secret by its name, whose
 * name the graph (or inline subgraph, including a map body's) does not declare.
 */
export function secretReferenceDiagnostics(spec: GraphSpec): Diagnostic[] {
  const out: Diagnostic[] = [];
  graphDiagnostics(spec, "", out);
  return out;
}

/**
 * `SECRET_UNDECLARED` for a provider `apiKeyEnv` the graph does not declare,
 * for a CLI provider `inheritEnv` name that is a secret by its name, and for
 * a provider with a `baseUrl` whose default key the graph does not declare,
 * since that key is sent to the graph's chosen endpoint.
 */
export function providerSecretDiagnostics(spec: GraphSpec): Diagnostic[] {
  const declared = new Set(declaredSecretNames(spec.secrets));
  const out: Diagnostic[] = [];
  const keyEnvs = providerKeyEnvs(spec);
  for (const [name, cfg] of Object.entries(spec.providers ?? {})) {
    if (!cfg || typeof cfg !== "object") continue;
    // A CLI provider's inheritEnv (top-level on kind: cli, under cliFallback otherwise).
    const raw = cfg as Record<string, unknown>;
    const cli = raw["kind"] === "cli" ? raw : isRecord(raw["cliFallback"]) ? raw["cliFallback"] : undefined;
    const cliAt = raw["kind"] === "cli" ? `providers.${name}` : `providers.${name}.cliFallback`;
    if (cli && Array.isArray(cli["inheritEnv"])) {
      cli["inheritEnv"].forEach((envName: unknown, index: number) => {
        if (typeof envName !== "string" || declared.has(envName) || !isSecretLikeEnvName(envName, keyEnvs)) return;
        out.push({
          severity: "error",
          code: "SECRET_UNDECLARED",
          path: `${cliAt}.inheritEnv.${index}`,
          message: undeclaredEnvNameMessage(envName, `Provider "${name}" inheritEnv`),
        });
      });
    }
    const apiKeyEnv = "apiKeyEnv" in cfg ? cfg.apiKeyEnv : undefined;
    if (apiKeyEnv !== undefined) {
      if (!declared.has(apiKeyEnv)) {
        out.push({ severity: "error", code: "SECRET_UNDECLARED", path: `providers.${name}.apiKeyEnv`, message: undeclaredSecretMessage(apiKeyEnv, `Provider "${name}" apiKeyEnv`) });
      }
      continue;
    }
    if (!("baseUrl" in cfg) || cfg.baseUrl === undefined) continue;
    const key = cfg.kind === "langchain"
      ? defaultLangChainApiKeyEnv(cfg.vendor)
      : registry.resolveProviderDefaultSecret(cfg as unknown as Record<string, unknown>);
    if (key && !declared.has(key)) {
      out.push({ severity: "error", code: "SECRET_UNDECLARED", path: `providers.${name}.baseUrl`, message: undeclaredBaseUrlKeyMessage(name, key) });
    }
  }
  return out;
}
