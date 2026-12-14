# 15 — MCP operations

Operational guide for Model Context Protocol integrations in flowgraph. MCP is the primary way to connect external tools and APIs; see [08 — Providers §MCP](./08-providers.md#mcp-first-integrations-v1) for schema and configuration details.

> **Install:** MCP support is provided by the optional `@flowgraph/mcp` package (`pnpm add @flowgraph/mcp`). It is not bundled in the default `@flowgraph/cli` install — see [09 — CLI §1.1](./09-cli.md#11-optional-cli-packages).

## Declaring MCP servers

Add a top-level `mcpServers` block to your graph:

```yaml
mcpServers:
  mock:
    transport: stdio
    command: node
    args: ["./server/mock-mcp-server.js"]

  atlassian:
    transport: http
    url: "https://mcp.atlassian.com/v1/mcp/authv2"
    auth:
      type: oauth2
      clientName: flowgraph
```

## Host connectors and which definition wins

A host can add MCP servers of its own to every run. Flowgraph Desktop does this with the servers set up in **Settings → Connectors**; the CLI has none. A graph uses them in one of two ways:

```yaml
mcpServers:
  atlassian: { connector: atlassian }   # use Desktop's "atlassian" connector, explicitly
  jira: { connector: atlassian }        # the same connector, under the name "jira"

nodes:
  - id: research
    type: agent
    with:
      prompt: …
      tools: [{ mcp: atlassian }]       # or a connector name the graph does not mention at all
```

- **`{ connector: name }`** names a connector instead of defining a server. Its key is the name nodes use. A host that has no connector of that name refuses it at lint with `MCP_CONNECTOR_UNKNOWN` (the CLI always does), so define the server in the graph when it must run outside Desktop.
- **A server the graph defines wins over a connector of the same name.** The run uses the graph's `transport`, `url`, `headers` and so on, and the connector is ignored. Desktop's lint warns with `MCP_SERVER_SHADOWS_CONNECTOR`; replace the entry with `{ connector: name }`, or remove it, to use the connector.
- **A connector the graph does not mention** is still available under its own name, so `tools: [{ mcp: atlassian }]` works in Desktop with no `mcpServers` entry. Writing `{ connector: … }` makes the dependency visible to readers and to other hosts.
- **An MCP reference that names neither** a graph server nor a connector (`tools: [{ mcp: x }]` or an `mcp` node's `server`) is an error at lint, `MCP_SERVER_UNKNOWN`, rather than a failure mid-run. The CLI reports it in `flowgraph validate` and before `flowgraph run`.

Hosts embedding the engine report these with `mcpHostDiagnostics(spec, { connectors, hostName })` and replace `{ connector }` entries with their own definitions with `resolveMcpConnectors(spec, defs)` before building the MCP hub. Run the diagnostics on the graph a run starts from: a `uses` subgraph file shares its caller's servers.

## MCP under a sandbox profile

A node with a `sandbox` profile may call only the MCP servers and tools the profile lists under `mcp`:

```yaml
sandboxes:
  research:
    read: [.]
    mcp:
      - atlassian:get*          # read-only Jira / Confluence tools
      - atlassian:search*
      - browser                 # every tool of the browser server
```

See [11 — Local tools §3](./11-local-tools.md#mcp-servers-under-a-profile) for how grants match and what a grant does not cover.

## Consumption modes

| Mode | YAML | Use case |
|------|------|----------|
| **Deterministic** | `type: mcp` node | Call a specific tool with mapped args |
| **Agentic** | `tools: [{ mcp: atlassian }]` on `intelligent` | Expand server tools into the agent loop |

Both modes share one MCP client hub (`@flowgraph/mcp`). Tool invocations route through flowgraph's runtime (events, hooks, HITL).

## Stdio vs HTTP transport

| Transport | Config | Auth |
|-----------|--------|------|
| **stdio** | `command`, `args`, optional `env` | Usually none (local process) |
| **http** | `url`, optional `headers` | Bearer header, env token, or OAuth 2.1 |

Stdio is ideal for local mock servers and CI. HTTP is required for remote services (Atlassian, etc.).

## OAuth flow

For servers with `auth.type: oauth2`:

```bash
# One-time browser consent
flowgraph mcp auth login ./atlassian.graph.yaml atlassian

# Check token status
flowgraph mcp auth status ./atlassian.graph.yaml

# Clear tokens
flowgraph mcp auth logout ./atlassian.graph.yaml atlassian
```

Tokens are stored per user, outside the workspace, in one folder per working directory: `~/.local/state/flowgraph/mcp-oauth/<hash>/<server>.json` on Linux (`$XDG_STATE_HOME` when set), `~/Library/Application Support/Flowgraph/mcp-oauth/<hash>/` on macOS and `%LOCALAPPDATA%\Flowgraph\mcp-oauth\<hash>\` on Windows. `FLOWGRAPH_MCP_OAUTH_DIR` overrides the base folder. Agents read, search and commit files in the workspace, so tokens are kept out of it; tokens left in the old `.flowgraph/mcp-oauth/` folder are moved on first use. Refresh tokens enable silent re-auth on subsequent runs.

## Listing tools

```bash
flowgraph mcp tools ./atlassian.graph.yaml
```

Prints each server's tool names and descriptions (requires a live connection).

## CI-safe runs

In CI, disable interactive OAuth prompts:

```bash
flowgraph run ./atlassian.graph.yaml \
  --on-interrupt fail \
  --no-mcp-oauth
```

Pre-authenticate tokens in a setup step, or use stdio mock servers for integration tests. See [examples/mcp](../examples/mcp/README.md) for mock server + audit graph patterns.

## Provider environment variables

MCP OAuth tokens are **independent** of LLM API keys. Agent nodes reuse the same MCP hub as deterministic `mcp` nodes.

### LLM providers

| Provider | Package | Environment variable | Notes |
|----------|---------|---------------------|-------|
| LangChain / OpenAI | `@flowgraph/core` + `@langchain/openai` | `OPENAI_API_KEY` | Also supports Anthropic, xAI, Ollama, Google via `providers` block |
| LangChain / Anthropic | `@flowgraph/core` + `@langchain/anthropic` | `ANTHROPIC_API_KEY` | `vendor: anthropic` in `providers` |
| Claude Agent SDK | `@flowgraph/provider-claude` | `ANTHROPIC_API_KEY` | Optional `apiKeyEnv` override in YAML |
| Cursor SDK | `@flowgraph/provider-cursor` | `CURSOR_API_KEY` | `runtime: local` or `cloud` |

### MCP auth (non-OAuth)

For HTTP servers using bearer tokens:

```yaml
secrets: [MY_API_TOKEN]

mcpServers:
  my-api:
    transport: http
    url: "https://api.example.com/mcp"
    headers:
      Authorization: "Bearer {{ secret.MY_API_TOKEN }}"
```

Declare `MY_API_TOKEN` under `secrets:` and set it in `.env` (loaded automatically by the CLI from cwd).

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| OAuth prompt in CI | Use `--no-mcp-oauth`; run `mcp auth login` locally first or use mock stdio server |
| "No checkpoint found" on resume | Enable `runtime.checkpoint.backend: sqlite` with a persistent path |
| Empty tool list | Verify server is running (stdio) or tokens are valid (HTTP/OAuth) |
| Tool call blocked | Check `permission: ask`, `runtime.hooks`, or `--on-interrupt fail` |
| `SANDBOX_DENIED` on an MCP tool | Add the server, or `server:tool`, to the node's sandbox `mcp` list |
| `MCP_SERVER_UNKNOWN` | Declare the server under `mcpServers`, or (Desktop) add a connector with that name |
| Desktop ignores a working connector | The graph defines a server with the same name (`MCP_SERVER_SHADOWS_CONNECTOR`); use `{ connector: name }` |

## Examples

- [examples/mcp/](../examples/mcp/) — Mock stdio server, OAuth Atlassian agent, integration audit graphs
- [examples/mcp/atlassian-agent.graph.yaml](../examples/mcp/atlassian-agent.graph.yaml) — Intelligent agent with MCP tools
