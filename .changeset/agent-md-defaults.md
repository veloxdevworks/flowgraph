---
"@flowgraph/core": minor
---

AGENT.md front matter can set defaults for the nodes that use it: `provider`, `model`, `thinking`, `tools` and `schema` (output), plus `input` (a description shown in libraries, never sent to the model) and `sandbox` (a sandbox the node must run under). A node's own fields win; `model` and `thinking` apply only on the agent's own provider. The node's output is validated against the agent's `schema`.

Preflight checks nodes against their agents: `AGENT_SANDBOX_REQUIRED`, `AGENT_SANDBOX_UNKNOWN`, `AGENT_PROVIDER_UNKNOWN`, and the graph checks run again with default `tools` and `schema` applied.

**What to change:** nothing for existing agents. A value in one of these fields that is not in flowgraph's shape (for example Claude Code's `tools: Read, Grep`) is now ignored with an `AGENT_FIELD_IGNORED` warning. An AGENT.md that already had `model:`, `provider:` or a flowgraph-shaped `tools:` list now applies it to nodes that set none; set the field on the node to keep the old behavior.
