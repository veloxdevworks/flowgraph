/**
 * Upfront skill/agent preflight: resolve SKILL.md / AGENT.md refs and check readiness.
 */

import { loadSkill, preflightSkill, formatPreflightReport } from "@flowgraph/skills";
import { currentEnvironment } from "./environment.js";
import type { Diagnostic } from "@flowgraph/spec";
import type { GraphSpec } from "@flowgraph/spec";
import * as path from "node:path";
import { resolveSkillPath } from "./skill-resolver.js";
import { resolveAgentPath } from "./agent-resolver.js";
import { discoverSkillUses, discoverSubgraphFileUses } from "./discover-skills.js";
import { discoverAgentUses } from "./discover-agents.js";
import { loadAgentDef } from "./agents/loader.js";
import type { AgentDef } from "./agents/schema.js";
import { walkNodes } from "./discover-skills.js";
import { loadGraph, validateSpec } from "./loader.js";
import { subgraphAliases } from "./runtime/graph-files.js";
import { checkBinOnPath } from "./runtime/which.js";
import { registry } from "./registry.js";
import type { NodeSpec } from "@flowgraph/spec";

export interface PreflightGraphOptions {
  cwd: string;
  skillAliases?: Record<string, string>;
  agentAliases?: Record<string, string>;
  /** Provider names the host registers beyond the graph's `providers:` (quiets AGENT_PROVIDER_UNKNOWN). */
  providerNames?: readonly string[];
}

export interface PreflightGraphResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  report: string;
}

/**
 * Preflight all skill nodes referenced by a graph before execution.
 */
export async function preflightGraphSkills(
  spec: GraphSpec,
  opts: PreflightGraphOptions,
): Promise<PreflightGraphResult> {
  const aliases = opts.skillAliases ?? {};
  const diagnostics: Diagnostic[] = [];
  const reportRows: Parameters<typeof formatPreflightReport>[0] = [];
  const visited = new Set<string>();

  const walk = async (graph: GraphSpec, cwd: string): Promise<void> => {
    const graphAliases = { ...(graph === spec ? aliases : {}), ...Object.fromEntries((graph.imports ?? []).flatMap((imp) => "skill" in imp ? [[imp.as ?? imp.skill, imp.skill]] : [])) };
    for (const ref of discoverSkillUses(graph)) {
      let skillDir: string;
      try {
        skillDir = await resolveSkillPath(ref, { cwd, aliases: graphAliases });
      } catch (err) {
        diagnostics.push({
          severity: "error",
          code: "SKILL_NOT_FOUND",
          message: `skill "${ref}": ${String(err)}`,
        });
        continue;
      }

      const { skill, diagnostics: loadDiags } = await loadSkill(skillDir);
      diagnostics.push(...loadDiags);
      if (!skill) continue;

      const result = await preflightSkill(skill, currentEnvironment());
      diagnostics.push(...result.diagnostics);
      reportRows.push({ skill, result });
    }

    const childAliases = subgraphAliases(graph);
    for (const ref of discoverSubgraphFileUses(graph)) {
      const file = childAliases[ref] ?? ref;
      const resolved = path.resolve(cwd, file);
      if (visited.has(resolved)) continue;
      visited.add(resolved);
      const loaded = await loadGraph(file, { cwd });
      if (!loaded.spec) {
        diagnostics.push(...loaded.diagnostics);
        continue;
      }
      await walk(loaded.spec, path.dirname(resolved));
    }
  };

  await walk(spec, opts.cwd);

  const ok = diagnostics.every((d) => d.severity !== "error");
  const report = reportRows.length > 0 ? formatPreflightReport(reportRows) : "";
  return { ok, diagnostics, report };
}

/**
 * Preflight all agent-definition refs (`with.agent`) before execution.
 */
export async function preflightGraphAgents(
  spec: GraphSpec,
  opts: PreflightGraphOptions,
): Promise<PreflightGraphResult> {
  const aliases = opts.agentAliases ?? {};
  const diagnostics: Diagnostic[] = [];
  const visited = new Set<string>();

  const walk = async (graph: GraphSpec, cwd: string): Promise<void> => {
    const graphAliases = { ...(graph === spec ? aliases : {}), ...Object.fromEntries((graph.imports ?? []).flatMap((imp) => "agent" in imp ? [[imp.as ?? imp.agent, imp.agent]] : [])) };
    const defs = new Map<string, AgentDef>();
    for (const ref of discoverAgentUses(graph)) {
      let agentDir: string;
      try {
        agentDir = await resolveAgentPath(ref, { cwd, aliases: graphAliases });
      } catch (err) {
        diagnostics.push({
          severity: "error",
          code: "AGENT_NOT_FOUND",
          message: `agent "${ref}": ${String(err)}`,
        });
        continue;
      }

      const { agent, diagnostics: loadDiags } = await loadAgentDef(agentDir);
      diagnostics.push(...loadDiags);
      if (agent) defs.set(ref, agent);
    }
    diagnostics.push(...agentDefaultDiagnostics(graph, defs, opts.providerNames));
    diagnostics.push(...mergedViewDiagnostics(graph, defs));

    const childAliases = subgraphAliases(graph);
    for (const ref of discoverSubgraphFileUses(graph)) {
      const file = childAliases[ref] ?? ref;
      const resolved = path.resolve(cwd, file);
      if (visited.has(resolved)) continue;
      visited.add(resolved);
      const loaded = await loadGraph(file, { cwd });
      if (!loaded.spec) {
        diagnostics.push(...loaded.diagnostics);
        continue;
      }
      await walk(loaded.spec, path.dirname(resolved));
    }
  };

  await walk(spec, opts.cwd);

  const ok = diagnostics.every((d) => d.severity !== "error");
  return { ok, diagnostics, report: "" };
}

function walkRequireNodes(graph: GraphSpec, visit: (node: NodeSpec, path: string) => void, prefix = ""): void {
  for (const [i, node] of graph.nodes.entries()) {
    const p = `${prefix}nodes[${i}]`;
    visit(node, p);
    if (node.type === "map") {
      const inner = (node.with as { node?: NodeSpec } | undefined)?.node;
      if (inner && typeof inner === "object" && "type" in inner) {
        visit(inner as NodeSpec, `${p}.with.node`);
      }
    }
  }
}

/**
 * Preflight `requires` on shell/script nodes, and the tools `demo` nodes capture with.
 */
export async function preflightGraphRequires(
  spec: GraphSpec,
  opts: PreflightGraphOptions,
): Promise<PreflightGraphResult> {
  const diagnostics: Diagnostic[] = [];
  const visited = new Set<string>();

  const walk = async (graph: GraphSpec, cwd: string, prefix = ""): Promise<void> => {
    const jobs: Promise<void>[] = [];
    walkRequireNodes(graph, (node, p) => {
      jobs.push(checkNodeRequires(node, p, diagnostics, cwd));
    }, prefix);
    await Promise.all(jobs);

    const childAliases = subgraphAliases(graph);
    for (const ref of discoverSubgraphFileUses(graph)) {
      const file = childAliases[ref] ?? ref;
      const resolved = path.resolve(cwd, file);
      if (visited.has(resolved)) continue;
      visited.add(resolved);
      const loaded = await loadGraph(file, { cwd });
      if (!loaded.spec) {
        diagnostics.push(...loaded.diagnostics);
        continue;
      }
      await walk(loaded.spec, path.dirname(resolved), `${prefix}${ref}.`);
    }
  };

  await walk(spec, opts.cwd);
  const ok = diagnostics.every((d) => d.severity !== "error");
  return { ok, diagnostics, report: diagnostics.map((d) => `${d.severity}: ${d.message}`).join("\n") };
}

async function checkNodeRequires(
  node: NodeSpec,
  path: string,
  diagnostics: Diagnostic[],
  cwd: string,
): Promise<void> {
  const withBlock = (node.with ?? {}) as Record<string, unknown>;
  const requires = Array.isArray(withBlock["requires"]) ? (withBlock["requires"] as Array<{ bin?: string; version?: string }>) : [];
  const onMissing = withBlock["onMissingTool"] === "skip" ? "skip" : "fail";

  for (const req of requires) {
    const bin = typeof req?.bin === "string" ? req.bin : "";
    if (!bin) continue;
    const onPath = await checkBinOnPath(bin);
    if (onPath) continue;
    diagnostics.push({
      severity: onMissing === "skip" ? "warning" : "error",
      code: onMissing === "skip" ? "BIN_NOT_FOUND_OPTIONAL" : "BIN_NOT_FOUND",
      message: onMissing === "skip"
        ? `node "${node.id}" optional binary "${bin}" not found on PATH (onMissingTool: skip)`
        : `node "${node.id}" requires "${bin}" on PATH`,
      path,
    });
  }

  const extra = await registry.runPreflightChecks(node, path, cwd);
  diagnostics.push(...extra);
}

/**
 * Check each node that uses an AGENT.md against what the agent declares: a
 * required sandbox the node does not set, and a default provider the graph
 * does not declare.
 */
/** Provider names every host registers without a `providers:` entry. */
const BUILT_IN_PROVIDERS = new Set(["mock", "langchain", "claude", "cursor"]);

export function agentDefaultDiagnostics(graph: GraphSpec, defs: Map<string, AgentDef>, providerNames: readonly string[] = []): Diagnostic[] {
  const out: Diagnostic[] = [];
  walkNodes(graph, (node, nodePath) => {
    const type = String((node as { type?: unknown }).type ?? "");
    if (type !== "agent" && type !== "intelligent") return;
    const ref = (node as { with?: { agent?: unknown } }).with?.agent;
    const def = typeof ref === "string" ? defs.get(ref) : undefined;
    if (!def) return;
    const fm = def.frontMatter;
    const where = nodePath.replace(/^\./, "");
    const sandbox = (node as { sandbox?: unknown }).sandbox;
    if (fm.sandbox !== undefined) {
      if (sandbox === undefined) {
        out.push({ severity: "error", code: "AGENT_SANDBOX_REQUIRED", path: where, file: def.path,
          message: `agent "${fm.name}" must run under sandbox "${fm.sandbox}"; set sandbox: ${fm.sandbox} on this node` });
      } else if (typeof sandbox === "string" && sandbox !== fm.sandbox) {
        out.push({ severity: "error", code: "AGENT_SANDBOX_REQUIRED", path: where, file: def.path,
          message: `agent "${fm.name}" must run under sandbox "${fm.sandbox}", but this node uses "${sandbox}"` });
      } else if (typeof sandbox !== "string") {
        out.push({ severity: "warning", code: "AGENT_SANDBOX_REQUIRED", path: where, file: def.path,
          message: `agent "${fm.name}" asks for sandbox "${fm.sandbox}"; this node has an inline profile, which lint cannot compare` });
      }
    }
    const provider = (node as { provider?: unknown }).provider;
    if (fm.sandbox !== undefined && !graph.sandboxes?.[fm.sandbox]) {
      out.push({ severity: "error", code: "AGENT_SANDBOX_UNKNOWN", path: where, file: def.path,
        message: `agent "${fm.name}" requires sandbox "${fm.sandbox}", which this graph does not define under sandboxes:` });
    }
    if (fm.provider !== undefined && provider === undefined && !graph.providers?.[fm.provider] && !BUILT_IN_PROVIDERS.has(fm.provider) && !providerNames.includes(fm.provider)) {
      out.push({ severity: "warning", code: "AGENT_PROVIDER_UNKNOWN", path: where, file: def.path,
        message: `agent "${fm.name}" defaults to provider "${fm.provider}", which this graph does not declare under providers:; set provider on the node or add it` });
    }
  });
  return out;
}

/** The graph as it runs: each node that uses an AGENT.md gets the agent's defaults it does not set itself. */
export function applyAgentDefaults(graph: GraphSpec, defs: Map<string, AgentDef>): GraphSpec {
  const merged = JSON.parse(JSON.stringify(graph)) as GraphSpec;
  walkNodes(merged, (node) => {
    const type = String((node as { type?: unknown }).type ?? "");
    if (type !== "agent" && type !== "intelligent") return;
    const w = (node as { with?: Record<string, unknown> }).with;
    const def = typeof w?.["agent"] === "string" ? defs.get(w["agent"] as string) : undefined;
    if (!w || !def) return;
    const fm = def.frontMatter;
    if (w["tools"] === undefined && fm.tools !== undefined) w["tools"] = fm.tools;
    if (w["schema"] === undefined && fm.schema !== undefined) w["schema"] = fm.schema;
  });
  return merged;
}

/**
 * The graph as offline host checks should see it: each node that uses an AGENT.md
 * gets the agent's default `tools` and `schema` it does not set itself. Hosts run
 * their own checks (MCP servers, skill preflight) on this view, so a default tool
 * counts as a use. Agents that do not resolve or load are left out here;
 * `preflightGraphAgents` reports them.
 */
export async function graphWithAgentDefaults(
  spec: GraphSpec,
  opts: { cwd: string; agentAliases?: Record<string, string> },
): Promise<GraphSpec> {
  const aliases = {
    ...(opts.agentAliases ?? {}),
    ...Object.fromEntries((spec.imports ?? []).flatMap((imp) => "agent" in imp ? [[imp.as ?? imp.agent, imp.agent]] : [])),
  };
  const defs = new Map<string, AgentDef>();
  for (const ref of discoverAgentUses(spec)) {
    try {
      const { agent } = await loadAgentDef(await resolveAgentPath(ref, { cwd: opts.cwd, aliases }));
      if (agent) defs.set(ref, agent);
    } catch {
      // Reported by preflightGraphAgents.
    }
  }
  return defs.size === 0 ? spec : applyAgentDefaults(spec, defs);
}

/**
 * The graph as a host's MCP checks should see it: {@link graphWithAgentDefaults},
 * with every `uses:` subgraph file loaded and embedded as the node's inline `spec`
 * (with its own AGENT.md defaults applied, resolved against its own folder). A
 * subgraph file shares its caller's MCP servers, so `mcpHostDiagnostics` on this
 * view checks what the subgraph's nodes and agents use against the servers the
 * run actually has. Files that do not load, and cycles, are left as they are;
 * the loader and `preflightGraphSkills` report them.
 *
 * Use it for MCP host checks only: skill preflight walks `uses:` files itself.
 */
export async function mcpHostView(
  spec: GraphSpec,
  opts: { cwd: string; agentAliases?: Record<string, string> },
  seen: ReadonlySet<string> = new Set(),
): Promise<GraphSpec> {
  const withDefaults = await graphWithAgentDefaults(spec, opts);
  const view = (withDefaults === spec ? JSON.parse(JSON.stringify(spec)) : withDefaults) as GraphSpec;
  const pending: Array<{ node: Record<string, unknown>; ref: string }> = [];
  walkNodes(view, (node) => {
    const n = node as Record<string, unknown>;
    if (n["type"] === "subgraph" && typeof n["uses"] === "string" && n["uses"] && n["spec"] === undefined) {
      pending.push({ node: n, ref: n["uses"] as string });
    }
  });
  const aliases = subgraphAliases(spec);
  for (const { node, ref } of pending) {
    const file = aliases[ref] ?? ref;
    const resolved = path.resolve(opts.cwd, file);
    if (seen.has(resolved)) continue;
    let loaded: Awaited<ReturnType<typeof loadGraph>>;
    try {
      loaded = await loadGraph(file, { cwd: opts.cwd });
    } catch {
      continue;
    }
    if (!loaded.spec) continue;
    node["spec"] = await mcpHostView(loaded.spec, { cwd: path.dirname(resolved) }, new Set([...seen, resolved]));
  }
  return view;
}

/**
 * Run the offline checks on the graph with agent defaults applied, and report
 * what they find that the graph alone does not show (for example an MCP
 * server a default tool needs that the node's sandbox denies).
 */
function mergedViewDiagnostics(graph: GraphSpec, defs: Map<string, AgentDef>): Diagnostic[] {
  if (defs.size === 0) return [];
  const key = (d: Diagnostic) => `${d.code}\u0000${d.path ?? ""}\u0000${d.message}`;
  const before = new Set(validateSpec(graph).map(key));
  return validateSpec(applyAgentDefaults(graph, defs))
    .filter((d) => !before.has(key(d)))
    .map((d) => ({ ...d, message: `${d.message} (from the agent's AGENT.md defaults)` }));
}
