import { isMcpConnectorRef, type Diagnostic, type GraphSpec } from "@flowgraph/spec";

/**
 * MCP servers a graph can reach on one host. A run gets the graph's own
 * `mcpServers` and, on a host that has them, the host's connectors (such as
 * Flowgraph Desktop's Connectors). When a graph defines a server under the
 * same name as a connector, the graph's definition wins; `{ connector: name }`
 * uses the connector explicitly.
 */
export interface McpHostOptions {
  /** Names of the MCP connectors this host adds to every run. Omit (or empty) for a host with none, such as the CLI. */
  connectors?: readonly string[];
  /** Name used in messages, e.g. "flowgraph CLI" or "Flowgraph Desktop". */
  hostName: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

interface McpUse {
  server: string;
  path: string;
  nodeId: string;
  kind: "tools" | "node" | "sandbox";
}

/** Every place a graph names an MCP server: agent `tools`, `mcp` nodes, and sandbox `mcp` grants. */
function mcpUses(spec: GraphSpec): McpUse[] {
  const out: McpUse[] = [];
  const grantUses = (profile: unknown, path: string, nodeId: string) => {
    if (!isRecord(profile) || !Array.isArray(profile.mcp)) return;
    profile.mcp.forEach((g, i) => {
      if (typeof g !== "string") return;
      const idx = g.indexOf(":");
      out.push({ server: idx < 0 ? g : g.slice(0, idx), path: `${path}.mcp.${i}`, nodeId, kind: "sandbox" });
    });
  };
  const visitGraph = (graph: unknown, prefix: string) => {
    if (!isRecord(graph)) return;
    if (isRecord(graph.sandboxes)) {
      for (const [name, profile] of Object.entries(graph.sandboxes)) grantUses(profile, `${prefix}sandboxes.${name}`, "");
    }
    if (!Array.isArray(graph.nodes)) return;
    for (const node of graph.nodes) {
      if (isRecord(node)) visitNode(node, `${prefix}nodes.${String(node.id)}`);
    }
  };
  const visitNode = (node: Record<string, unknown>, path: string) => {
    const id = String(node.id ?? "?");
    const w = isRecord(node.with) ? node.with : {};
    if (Array.isArray(w.tools)) {
      w.tools.forEach((t, i) => {
        if (isRecord(t) && typeof t.mcp === "string") out.push({ server: t.mcp, path: `${path}.with.tools.${i}.mcp`, nodeId: id, kind: "tools" });
      });
    }
    if (node.type === "mcp" && typeof w.server === "string") {
      out.push({ server: w.server, path: `${path}.with.server`, nodeId: id, kind: "node" });
    }
    if (isRecord(node.sandbox)) grantUses(node.sandbox, `${path}.sandbox`, id);
    if (node.type === "map" && isRecord(w.node)) visitNode({ id: `${id}[]`, ...w.node }, `${path}.with.node`);
    if (node.type === "subgraph" && isRecord(node.spec)) visitGraph(node.spec, `${path}.spec.`);
  };
  visitGraph(spec, "");
  return out;
}

/**
 * How a graph's MCP servers line up with this host's connectors:
 *
 * - `MCP_CONNECTOR_UNKNOWN` (error): `mcpServers.x: { connector: y }` names a
 *   connector this host does not have.
 * - `MCP_SERVER_SHADOWS_CONNECTOR` (warning): the graph defines a server under
 *   the name of a connector, so the run uses the graph's definition and not
 *   the connector.
 * - `MCP_SERVER_UNKNOWN` (error): a node's `tools: [{ mcp }]` or an `mcp` node
 *   names a server that is neither in `mcpServers` nor a connector, which would
 *   otherwise fail mid-run.
 * - `SANDBOX_MCP_UNKNOWN` (warning): a sandbox profile grants a server that is
 *   neither, so the grant has no effect.
 *
 * Run it on the graph a run starts from: a `uses` file shares its caller's
 * servers, so on its own it may name servers it does not define.
 */
export function mcpHostDiagnostics(spec: GraphSpec, host: McpHostOptions): Diagnostic[] {
  const out: Diagnostic[] = [];
  const connectors = new Set((host.connectors ?? []).map((c) => c.trim()).filter(Boolean));
  const servers = isRecord(spec.mcpServers) ? spec.mcpServers : {};
  const noConnectors = connectors.size === 0;
  const connectorList = () => (noConnectors ? `${host.hostName} has no MCP connectors` : `${host.hostName}'s connectors are ${[...connectors].map((c) => `"${c}"`).join(", ")}`);

  for (const [name, def] of Object.entries(servers)) {
    if (isMcpConnectorRef(def)) {
      if (!connectors.has(def.connector)) {
        out.push({
          severity: "error",
          code: "MCP_CONNECTOR_UNKNOWN",
          path: `mcpServers.${name}.connector`,
          message: `MCP server "${name}" uses connector "${def.connector}", but ${connectorList()}. ` +
            (noConnectors ? "Define the server here (transport, url or command) to run on this host." : "Add the connector, or fix the name."),
        });
      }
    } else if (connectors.has(name)) {
      out.push({
        severity: "warning",
        code: "MCP_SERVER_SHADOWS_CONNECTOR",
        path: `mcpServers.${name}`,
        message: `MCP server "${name}" is defined in the graph and also set up as a ${host.hostName} connector. The graph's definition is used and the connector is ignored. ` +
          `To use the connector, replace the entry with "${name}: { connector: ${name} }" or remove it.`,
      });
    }
  }

  const known = (server: string) => server in servers || connectors.has(server);
  const where = noConnectors ? "is not declared under mcpServers" : `is not declared under mcpServers and is not a ${host.hostName} connector`;
  for (const use of mcpUses(spec)) {
    if (known(use.server)) continue;
    if (use.kind === "sandbox") {
      out.push({
        severity: "warning",
        code: "SANDBOX_MCP_UNKNOWN",
        path: use.path,
        message: `Sandbox profile grants MCP server "${use.server}", which ${where}; the grant has no effect`,
      });
      continue;
    }
    out.push({
      severity: "error",
      code: "MCP_SERVER_UNKNOWN",
      path: use.path,
      message: `Node "${use.nodeId}" uses MCP server "${use.server}", which ${where}. ` +
        (noConnectors
          ? `Declare it under mcpServers to run on ${host.hostName}.`
          : `Declare it under mcpServers, or add a connector named "${use.server}".`),
    });
  }
  return out;
}

/** A connector's server definition, as the host would put it under `mcpServers`. */
export type McpConnectorDefs = Record<string, Record<string, unknown>>;

/**
 * Replace each `{ connector: name }` entry of `mcpServers` with the host's
 * definition of that connector, and add every connector the graph does not
 * define under its own name. A server the graph defines keeps its definition
 * (see `MCP_SERVER_SHADOWS_CONNECTOR`). A `{ connector }` entry naming a
 * connector the host does not have is left as it is; `mcpHostDiagnostics`
 * reports it and the host's MCP hub refuses it.
 */
export function resolveMcpConnectors<T extends { mcpServers?: unknown }>(spec: T, connectors: McpConnectorDefs): T {
  const graphServers = isRecord(spec.mcpServers) ? spec.mcpServers : {};
  if (Object.keys(graphServers).length === 0 && Object.keys(connectors).length === 0) return spec;
  const resolved: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(graphServers)) {
    // The graph's approval category for the server stays with the connector it names.
    resolved[name] = isMcpConnectorRef(def) && connectors[def.connector]
      ? { ...connectors[def.connector], ...(def.category ? { category: def.category } : {}) }
      : def;
  }
  return { ...spec, mcpServers: { ...connectors, ...resolved } };
}

/** Names of `mcpServers` entries still written as `{ connector }`, which no MCP hub can start. */
export function unresolvedMcpConnectors(spec: { mcpServers?: unknown }): Array<{ name: string; connector: string }> {
  const servers = isRecord(spec.mcpServers) ? spec.mcpServers : {};
  return Object.entries(servers)
    .filter(([, def]) => isMcpConnectorRef(def))
    .map(([name, def]) => ({ name, connector: (def as { connector: string }).connector }));
}
