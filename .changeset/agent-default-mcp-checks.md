---
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

MCP tools from an AGENT.md's default `tools` are now seen everywhere the graph's own are:

- A dry run offers them to the stand-in (`McpHub.listTools` takes an optional list of the tool names a ref asks for; connected hubs ignore it).
- `flowgraph validate` and `run` count their MCP servers in the host checks (`MCP_SERVER_UNKNOWN`), including agents in `uses:` subgraph files (resolved from each file's folder, checked against the caller's servers), and skill preflight covers default skill tools. Hosts get the same views from the new `graphWithAgentDefaults(spec, { cwd })` and, for MCP host checks across subgraph files, `mcpHostView(spec, { cwd })`; `applyAgentDefaults` is exported too.

`flowgraph run --dry-run` no longer refuses a graph whose MCP servers or connectors this host cannot provide: nothing connects in a dry run, so `MCP_SERVER_UNKNOWN` and `MCP_CONNECTOR_UNKNOWN` (only those two codes) are printed as warnings. A real run still refuses them. `flowgraph validate --dry-run` applies the same rule, so CI can check a connector graph before dry-running it.

**What to change:** nothing. A graph whose agents' default tools name an MCP server the graph does not declare now fails `validate` instead of at run time; declare the server.
