---
"@flowgraph/provider-claude": patch
"@flowgraph/core": patch
---

The Claude provider and the Claude CLI provider now offer a node only the builtin tools it declares. Before, `allowedTools` only pre-approved them, so a node with `tools: [{ builtin: [Read, Grep, Glob] }]` was still offered `Bash`, and the model's calls were refused by the sandbox hook (a `SANDBOX_DENIED` issue and a wasted turn). The SDK now gets `tools` and the CLI gets `--tools`. A node that lists no builtins is offered none; flowgraph and MCP tools are unaffected.

**What to change:** nothing, unless a node relied on a builtin it did not list; add it to the node's `builtin` list.
