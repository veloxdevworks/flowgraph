/**
 * McpHub — abstraction for MCP server connections.
 *
 * Implemented by @flowgraph/mcp; core depends only on this interface so the
 * SDK stays out of the minimal core dependency graph.
 */

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export interface McpToolInfo {
  name: string;
  description?: string | undefined;
  schema?: Record<string, unknown> | undefined;
  annotations?: McpToolAnnotations | undefined;
}

export interface McpHub {
  /** List tools exposed by a named server from mcpServers. */
  /**
   * `requested` is the tool names the caller's ref allows, when it lists them. A
   * connected hub ignores it; the dry-run hub uses it to list tools that come from
   * outside the graph (an AGENT.md's default tools).
   */
  listTools(server: string, requested?: readonly string[]): Promise<McpToolInfo[]>;
  /**
   * Invoke a tool on a server. `options.signal` aborts when the node times out
   * or the run is cancelled. The hub should cancel the client request.
   */
  callTool(server: string, name: string, args: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
  /** Read a resource URI from a server. Honor `options.signal` the same way as `callTool`. */
  readResource(server: string, uri: string, options?: { signal?: AbortSignal }): Promise<unknown>;
  /** Tear down all server connections. */
  close(): Promise<void>;
  /**
   * The launch config of a server, with secrets already resolved, for a
   * provider that starts the server itself (a local agent CLI such as
   * `claude --mcp-config`). Return undefined for a server that cannot be
   * handed over (an OAuth server whose tokens only this hub holds).
   */
  launchConfig?(server: string): McpServerLaunch | undefined;
}

/** A resolved MCP server definition a local CLI can start on its own. */
export type McpServerLaunch =
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http"; url: string; headers?: Record<string, string> };

/** Resolved `mcpServers` entries, as a host renders them from the graph. */
export type McpServerDefsForLaunch = Record<
  string,
  | { transport: "stdio"; command: string; args?: string[] | undefined; env?: Record<string, string> | undefined; auth?: { type?: string | undefined } | undefined }
  | { transport: "http"; url: string; headers?: Record<string, string> | undefined; auth?: { type?: string | undefined } | undefined }
>;

/** The launch config for one resolved server definition; OAuth servers have none. */
export function launchConfigFromDef(def: McpServerDefsForLaunch[string] | undefined): McpServerLaunch | undefined {
  if (!def || def.auth?.type === "oauth2") return undefined;
  if (def.transport === "stdio") {
    return {
      type: "stdio",
      command: def.command,
      ...(def.args?.length ? { args: [...def.args] } : {}),
      ...(def.env && Object.keys(def.env).length ? { env: { ...def.env } } : {}),
    };
  }
  return {
    type: "http",
    url: def.url,
    ...(def.headers && Object.keys(def.headers).length ? { headers: { ...def.headers } } : {}),
  };
}

/**
 * Give a hub (in place) `launchConfig` from the resolved definitions it was built from,
 * unless it already has one. Hosts call this so a CLI provider can pass the
 * graph's MCP servers to the agent CLI.
 */
export function withLaunchConfigs(hub: McpHub, defs: McpServerDefsForLaunch): McpHub {
  if (hub.launchConfig) return hub;
  // Set on the hub itself, so its identity and method binding are unchanged.
  hub.launchConfig = (server: string) => launchConfigFromDef(defs[server]);
  return hub;
}
