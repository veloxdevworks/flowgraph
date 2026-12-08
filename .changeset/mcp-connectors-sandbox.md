---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

MCP connectors and MCP under sandbox profiles.

- `mcpServers.<name>: { connector: <connector> }` uses a host connector (such as one set up in Flowgraph Desktop's Connectors) instead of defining the server in the graph.
- New `mcpHostDiagnostics(spec, { connectors, hostName })`: `MCP_SERVER_SHADOWS_CONNECTOR` (warning) when a graph server hides a connector of the same name, `MCP_CONNECTOR_UNKNOWN` for a `{ connector }` the host does not have, `MCP_SERVER_UNKNOWN` for a `tools: [{ mcp }]` or `mcp` node that names neither a graph server nor a connector, and `SANDBOX_MCP_UNKNOWN` for a grant to an unknown server. The CLI reports them in `validate` and before `run`. `resolveMcpConnectors` replaces `{ connector }` entries with a host's definitions.
- Sandbox profiles take an `mcp` list of servers or `server:tool` grants (`*` in the tool part matches any characters). An agent under a profile is offered only the granted MCP tools, each call is checked, and `mcp` nodes can now run under a profile. `SANDBOX_MCP_UNSUPPORTED` is replaced by `SANDBOX_MCP_DENIED`, reported only for servers or tools the node's profile does not grant.
