---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/cli": minor
---

Let local CLI providers run real graphs. A `kind: cli` provider (and a host's
CLI fallback) now runs a node whose sandbox profile or `with.thinking` fields
it cannot honor, without them, instead of refusing the graph; lint warns on
each such node (`SANDBOX_NOT_ENFORCED`, `PROVIDER_SETTING_IGNORED`). `strict:
true` (or `cliFallback.strict` on `claude`, `cursor` and `langchain` entries)
keeps the refusal. The CLI now gets `--effort` (Claude, Grok Build; Codex via
`model_reasoning_effort`), the node's builtin tools as `--allowedTools` and
its MCP servers as `--mcp-config` (Claude), and the per-call timeout is
configurable with `timeoutMs` (0 = only the node's timeout).

Providers declare `capabilities.path` (`sdk`, `api`, `cli`) and `bestEffort`,
and lint checks agent nodes against what their provider declares: images on a
provider without image input fail at lint (`PROVIDER_IMAGE_INPUT_UNSUPPORTED`),
and tools the provider cannot take warn (`PROVIDER_TOOLS_UNSUPPORTED`).
`McpHub.launchConfig` and `withLaunchConfigs` let a host hand resolved MCP
server configs to a CLI.
