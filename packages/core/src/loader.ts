/**
 * Stage 1 of compilation: load a YAML file and return a validated GraphSpec.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { GraphSpecSchema, diagnosticsFromZodIssues, isNamespacedPluginType, type GraphSpec, type Diagnostic } from "@flowgraph/spec";
import {
  envExpansionCollisionDiagnostics,
} from "./runtime/env-expansion-lint.js";
import {
  graphLintDiagnostics,
  GRAPH_SHAPE_CODES,
  graphStructureDiagnostics,
  graphHasPlacement,
  placementNestedMessage,
  subgraphOutputSites,
  subgraphInputDiagnostics,
  subgraphEntryProblem,
  unknownSubgraphOutputDiagnostics,
} from "./runtime/validate-graph.js";
import { walkNodes } from "./discover-skills.js";
import { withUnresolvedImports } from "./runtime/load-imports.js";
import { registry, type NodeRegistry } from "./registry.js";
import { setGraphFile, subgraphAliases } from "./runtime/graph-files.js";
import { FlowError, resolveFlowRef } from "./flows/refs.js";
import "./nodes/index.js";
import { offlineProviderValidations, providerConfigDiagnostics } from "./providers/diagnostics.js";
import { secretReferenceDiagnostics } from "./runtime/secret-declarations.js";
import { expandGraphEnv, recordGraphEnvExpansion, unexpandedEnvDiagnostics, type GraphEnvExpansion } from "./runtime/config-env.js";

export {
  envExpansionCollisionDiagnostics,
  NODE_BODY_ENV_EXPANSION,
} from "./runtime/env-expansion-lint.js";

type LoadResult = { spec: GraphSpec | null; diagnostics: Diagnostic[] };
const filePlacement = new WeakSet<GraphSpec>();

/** Type names can be checked even when strict graph parsing rejects another field. */
function rawNodeTypeDiagnostics(parsed: unknown): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const graph = (value: unknown, prefix = ""): void => {
    if (!value || typeof value !== "object") return;
    const raw = value as { nodes?: unknown; imports?: Array<{ nodes?: unknown }> };
    const hasNodesImport =
      Array.isArray(raw.imports) && raw.imports.some((imp) => imp && typeof imp.nodes === "string");
    if (!Array.isArray(raw.nodes)) return;
    const node = (value: unknown, base: string): void => {
      if (!value || typeof value !== "object") return;
      const rawNode = value as { id?: unknown; type?: unknown; with?: { node?: unknown }; spec?: unknown };
      if (typeof rawNode.type === "string" && !registry.has(rawNode.type)) {
        if (rawNode.type === "webhook") {
          diagnostics.push({
            severity: "error",
            code: "WEBHOOK_NODE_REMOVED",
            path: `${base}.type`,
            message: `Node "${String(rawNode.id)}" uses removed type "webhook". Use type "http" with once: true (and method: POST), or run "flowgraph migrate" to rewrite this graph.`,
          });
        } else if (!(hasNodesImport && isNamespacedPluginType(rawNode.type))) {
          // Plugin types are namespaced and loaded later; bare unknown types stay errors.
          diagnostics.push({ severity: "error", code: "UNKNOWN_NODE_TYPE", path: `${base}.type`, message: `Node "${String(rawNode.id)}" has unregistered type "${rawNode.type}"` });
        }
      }
      if (rawNode.type === "map") node(rawNode.with?.node, `${base}.with.node`);
      if (rawNode.type === "subgraph") graph(rawNode.spec, `${base}.spec.`);
    };
    raw.nodes.forEach((entry, index) => node(entry, `${prefix}nodes.${typeof entry?.id === "string" ? entry.id : index}`));
  };
  graph(parsed);
  return diagnostics;
}

export async function loadGraph(
  filePath: string,
  opts: { cwd?: string; seen?: Set<string> } = {},
): Promise<LoadResult> {
  return loadGraphFile(filePath, opts, new Map());
}

/** A `uses` file read for a parent graph, with the plugin and reducer imports of the graphs above it. */
interface ParentContext {
  moduleImports: NonNullable<GraphSpec["imports"]>;
}

async function loadGraphFile(
  filePath: string,
  opts: { cwd?: string; seen?: Set<string> },
  cache: Map<string, Promise<LoadResult>>,
  parent?: ParentContext,
): Promise<LoadResult> {
  let requested = path.resolve(opts.cwd ?? process.cwd(), filePath);
  // A versioned flow (folder, flow.yaml, `@<version>`) loads the graph file it names.
  if (mayNameFlow(requested)) {
    try {
      const flow = await resolveFlowRef(requested);
      if (flow) requested = flow.graphPath;
    } catch (err) {
      if (err instanceof FlowError) {
        return { spec: null, diagnostics: [{ severity: "error", code: err.code, message: err.message.slice(err.code.length + 2) }] };
      }
      throw err;
    }
  }
  const resolved = await fs.realpath(requested).catch(() => requested);
  const ancestors = new Set(opts.seen);
  if (ancestors.has(resolved)) {
    return { spec: null, diagnostics: [{ severity: "error", code: "SUBGRAPH_CYCLE", message: `Subgraph import cycle: ${[...ancestors, resolved].join(" → ")}` }] };
  }
  const cached = cache.get(resolved);
  if (cached) return cached;
  ancestors.add(resolved);
  const pending = readGraph(resolved, ancestors, cache, parent);
  cache.set(resolved, pending);
  return pending;
}

async function readGraph(resolved: string, seen: Set<string>, cache: Map<string, Promise<LoadResult>>, parent?: ParentContext): Promise<LoadResult> {
  let raw: string;
  try { raw = await fs.readFile(resolved, "utf-8"); }
  catch { return { spec: null, diagnostics: [{ severity: "error", code: "FILE_NOT_FOUND", message: `Cannot read: ${resolved}` }] }; }
  const envCollisionDiags = envExpansionCollisionDiagnostics(raw);
  let parsed: unknown;
  let expansion: GraphEnvExpansion;
  try {
    parsed = parseYaml(raw);
    expansion = expandGraphEnv(parsed);
  }
  catch (err) {
    return { spec: null, diagnostics: [{ severity: "error", code: "YAML_PARSE_ERROR", message: `YAML parse error: ${String(err)}` }, ...envCollisionDiags] };
  }
  const result = GraphSpecSchema.safeParse(parsed);
  if (!result.success) return { spec: null, diagnostics: [...diagnosticsFromZodIssues(result.error.issues, parsed), ...rawNodeTypeDiagnostics(parsed), ...expansion.diagnostics, ...envCollisionDiags] };
  const spec = result.data;
  setGraphFile(spec, resolved);
  recordGraphEnvExpansion(spec, expansion);
  const dir = path.dirname(resolved);
  const diagnostics = [...envCollisionDiags, ...expansion.diagnostics];
  let fatal = false;

  // Check declarations even when unused; this never imports or executes a module.
  for (const [index, imp] of (spec.imports ?? []).entries()) {
    const entry = Object.entries(imp).find(([key]) => key !== "as");
    const ref = entry?.[1];
    if (typeof ref !== "string" || !(path.isAbsolute(ref) || ref.startsWith("."))) continue;
    try { await fs.access(path.resolve(dir, ref)); }
    catch {
      fatal = true;
      diagnostics.push({ severity: "error", code: "IMPORT_NOT_FOUND", message: `Import "${ref}" in ${resolved} cannot be read`, path: `imports[${index}]` });
    }
  }

  // A `uses` file is validated like the top-level graph, which its caller validates.
  // Plugin types and reducers may come from any graph above it, and are not loaded here.
  const moduleImports = [...(parent?.moduleImports ?? []), ...(spec.imports ?? []).filter((imp) => "nodes" in imp || "reducers" in imp)];
  if (parent) diagnostics.push(...withUnresolvedImports({ ...spec, imports: moduleImports }, validateSpec(spec)));
  const childContext: ParentContext = { moduleImports };

  const sites = subgraphOutputSites(spec);
  const usedFiles = new Set<string>();
  for (const site of sites) {
    if (!site.uses || site.inline) continue;
    const aliases = subgraphAliases(site.graph);
    const ref = aliases[site.uses] ?? site.uses;
    if (!isGraphFileRef(ref)) continue;
    const childPath = path.resolve(dir, ref);
    usedFiles.add(childPath);
    const child = await loadGraphFile(childPath, { seen }, cache, childContext);
    diagnostics.push(...inFile(child.diagnostics, childPath));
    if (!child.spec) { fatal = true; continue; }
    if (site.out) diagnostics.push(...unknownSubgraphOutputDiagnostics(site, child.spec));
    diagnostics.push(...subgraphInputDiagnostics(site, child.spec));
    if (site.entry) {
      const problem = subgraphEntryProblem(site.entry, child.spec);
      if (problem) diagnostics.push({ severity: "error", code: "SUBGRAPH_ENTRY_INVALID", path: site.path.replace(/\.stateMap\.out$/, ".entry"), message: `Node "${site.id}": ${problem}` });
    }
    if (graphHasPlacement(child.spec) || filePlacement.has(child.spec)) {
      filePlacement.add(spec);
      diagnostics.push(site.placed
        ? { severity: "error", code: "PLACEMENT_NESTED", message: placementNestedMessage(site.id), path: `nodes.${site.id}.runsOn` }
        : { severity: "error", code: "PLACEMENT_NOT_TOP_LEVEL", message: `Subgraph node "${site.id}" uses a graph that sets runsOn. Only top-level nodes are placed; set runsOn on "${site.id}" instead.`, path: `nodes.${site.id}.uses` });
    }
  }
  // Unused graph declarations can contain cycles too.
  for (const imp of spec.imports ?? []) {
    if (!("subgraph" in imp) || !isGraphFileRef(imp.subgraph)) continue;
    const childPath = path.resolve(dir, imp.subgraph);
    if (usedFiles.has(childPath)) continue;
    const child = await loadGraphFile(childPath, { seen }, cache, childContext);
    diagnostics.push(...inFile(child.diagnostics, childPath));
    if (!child.spec) fatal = true;
  }
  const unique = [...new Map(diagnostics.map((d) => [`${d.file}:${d.code}:${d.path}:${d.message}`, d])).values()];
  return { spec: fatal ? null : spec, diagnostics: unique };
}

/** A file subgraph's diagnostics name its file; ones from deeper files keep theirs. */
function inFile(diagnostics: Diagnostic[], file: string): Diagnostic[] {
  return diagnostics.map((d) => (d.file ? d : { ...d, file }));
}

/** Cheap check before touching the disk: graph files end in .yaml/.yml; flows do not (or are flow.yaml). */
function mayNameFlow(p: string): boolean {
  return path.basename(p) === "flow.yaml" || /@(v?\d+|current|draft\/[a-z][a-z0-9-]*)$/.test(p) || !/\.ya?ml$/.test(p);
}

function isGraphFileRef(ref: string): boolean {
  return ref.endsWith(".yaml") || ref.endsWith(".yml") || ref.startsWith(".") || ref.includes("/") || ref.includes("\\");
}

/** Built-in providers that report tokens but no USD price. */
const TOKENS_ONLY_BUILT_INS = new Set(["langchain", "cursor"]);

export interface ValidateSpecOptions {
  /** Optional node/reducer registry (for example the registry returned by `loadGraphImports`). */
  registry?: NodeRegistry;
}

/**
 * Offline lint — no side effects, no network. Covers the graph, its map
 * bodies and its inline subgraph `spec` blocks at any depth (see
 * `graphStructureDiagnostics`); `loadGraph` applies it to `uses` files.
 */
export function validateSpec(spec: GraphSpec, opts: ValidateSpecOptions = {}): Diagnostic[] {
  const reg = opts.registry ?? registry;
  const diagnostics: Diagnostic[] = graphStructureDiagnostics(spec, { lints: true, registry: reg });
  // The remaining passes walk every place a nested graph is used, without a depth limit.
  if (diagnostics.some((d) => GRAPH_SHAPE_CODES.has(d.code))) return diagnostics;

  if (spec.runtime?.budget?.maxUSD !== undefined) walkNodes(spec, (node, nodePath) => {
    const provider = typeof node.provider === "string" ? node.provider : spec.config?.defaults?.provider;
    const modelNode = String(node.type) === "agent" || (node.type === "router" && (node.with as { mode?: string } | undefined)?.mode === "model");
    // A name with no `providers:` entry is a built-in or host-registered provider; built-in names keep their kind.
    const kind = provider ? spec.providers?.[provider]?.kind ?? (TOKENS_ONLY_BUILT_INS.has(provider) ? provider : undefined) : undefined;
    const tokensOnly = !provider || kind === "langchain" || kind === "cursor" || kind === "codex";
    if (!modelNode || !tokensOnly) return;
    const prices = spec.runtime?.budget?.prices ?? {};
    const nodeModel = typeof node.model === "string" ? node.model : undefined;
    const providerModel = provider ? (spec.providers?.[provider] as { model?: string } | undefined)?.model : undefined;
    const model = nodeModel ?? providerModel ?? (provider === spec.config?.defaults?.provider ? spec.config?.defaults?.model : undefined);
    if ((model !== undefined && prices[model]) || (provider !== undefined && prices[provider])) return;
    diagnostics.push({ severity: "warning", code: "BUDGET_USD_UNPRICED", path: nodePath,
      message: `${kind === "cursor" ? "Cursor" : kind === "codex" ? "Codex" : "LangChain"} reports tokens without a USD price; maxUSD cannot cap these calls. Add ${model ? `"${model}"` : `"${provider ?? "<provider>"}"`} to runtime.budget.prices, or use maxTokens.` });
  });
  diagnostics.push(...graphLintDiagnostics(spec, reg));
  diagnostics.push(...reg.runValidators(spec));

  diagnostics.push(...providerConfigDiagnostics(spec, offlineProviderValidations(spec)));
  diagnostics.push(...secretReferenceDiagnostics(spec), ...unexpandedEnvDiagnostics(spec));
  return diagnostics;
}
