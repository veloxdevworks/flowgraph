/**
 * Upfront skill/agent preflight: resolve SKILL.md / AGENT.md refs and check readiness.
 */

import { loadSkill, preflightSkill, formatPreflightReport } from "@flowgraph/skills";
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
import { loadGraph } from "./loader.js";
import { subgraphAliases } from "./runtime/graph-files.js";
import { checkBinOnPath } from "./runtime/which.js";
import { registry } from "./registry.js";
import type { NodeSpec } from "@flowgraph/spec";

export interface PreflightGraphOptions {
  cwd: string;
  skillAliases?: Record<string, string>;
  agentAliases?: Record<string, string>;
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

      const result = await preflightSkill(skill);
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
    diagnostics.push(...agentDefaultDiagnostics(graph, defs));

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
export function agentDefaultDiagnostics(graph: GraphSpec, defs: Map<string, AgentDef>): Diagnostic[] {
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
    if (fm.provider !== undefined && provider === undefined && fm.provider !== "mock" && !graph.providers?.[fm.provider]) {
      out.push({ severity: "warning", code: "AGENT_PROVIDER_UNKNOWN", path: where, file: def.path,
        message: `agent "${fm.name}" defaults to provider "${fm.provider}", which this graph does not declare under providers:; set provider on the node or add it` });
    }
  });
  return out;
}
