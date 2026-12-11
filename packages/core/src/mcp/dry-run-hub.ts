/**
 * The MCP hub a dry run uses in place of the host's (D1).
 *
 * A dry run's stand-in never calls tools, so it has no reason to start or reach
 * an MCP server. This hub connects to nothing: it lists, for each server, the
 * tool names the graph itself names (`tools: [{ mcp: jira, tools: [search] }]`,
 * and `mcp` nodes' `tool`), and answers a call with a placeholder that says it
 * was not made. A server the graph names without a tool list offers no tools.
 * Tools a ref asks for that the graph does not name (an AGENT.md's default
 * `tools`, which the graph never spells out) are listed too.
 */
import type { McpHub, McpToolInfo } from "./types.js";

const DRY_RUN_NOTE = "dry run: MCP is not connected; tool listed from the graph";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Tool names per MCP server, read from every tool ref and `mcp` node in the spec. */
export function mcpToolNamesInSpec(spec: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (server: string, tool?: unknown) => {
    const names = out.get(server) ?? new Set<string>();
    out.set(server, names);
    if (typeof tool === "string" && tool.trim()) names.add(tool.trim());
  };
  const visit = (value: unknown, depth: number): void => {
    if (depth > 40) return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    // Agent tool ref: { mcp: server, tools?: [names] }.
    if (typeof value["mcp"] === "string" && value["mcp"].trim()) {
      const server = value["mcp"].trim();
      add(server);
      if (Array.isArray(value["tools"])) for (const t of value["tools"]) add(server, t);
    }
    // `type: mcp` node: with: { server, tool }.
    if (value["type"] === "mcp" && isRecord(value["with"]) && typeof value["with"]["server"] === "string") {
      add(value["with"]["server"], value["with"]["tool"]);
    }
    for (const child of Object.values(value)) visit(child, depth + 1);
  };
  visit(spec, 0);
  return out;
}

export function dryRunMcpHub(spec: unknown): McpHub {
  const names = mcpToolNamesInSpec(spec);
  return {
    async listTools(server: string, requested?: readonly string[]): Promise<McpToolInfo[]> {
      const listed = new Set(names.get(server) ?? []);
      for (const name of requested ?? []) if (typeof name === "string" && name.trim()) listed.add(name.trim());
      return [...listed].map((name) => ({ name, description: DRY_RUN_NOTE }));
    },
    async callTool(server: string, name: string): Promise<unknown> {
      return { dryRun: true, server, tool: name, note: "dry run: this MCP tool was not called" };
    },
    async readResource(server: string, uri: string): Promise<unknown> {
      return { dryRun: true, server, uri, note: "dry run: this MCP resource was not read" };
    },
    async close(): Promise<void> {},
  };
}
