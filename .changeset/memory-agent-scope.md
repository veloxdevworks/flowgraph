---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/checkpoint-sqlite": minor
"@flowgraph/cli": minor
---

Agent memory, memory tools, AGENT.md memory defaults and sandbox limits on memory; user scope is deprecated.

- New `agent` scope: an agent definition's own long-term memory, keyed by its `AGENT.md` `name` and shared org-wide by every flow that uses it. Available on agent nodes with `with.agent` and their tool calls. Stored under the reserved project `@agent`, so no table changes. Read precedence is now run → user → subject → graph → agent → project → org.
- `AGENT.md` front-matter takes `memory:` (recall, agentWrites, tools, maxTokens, maxItems) as defaults for nodes that use the agent; a node's own `with.memory` fields win.
- `with.memory.tools.search` gives the model a `search_memory` tool (prefix and attr lookups, limited scopes, fixed prefix, results labelled as data). `agentWrites.forget: true` adds a `forget` tool for the agent's own notes.
- Sandbox profiles take `memory: { read, write }` with the long-term scopes a node may use. A profile without it allows run memory only; other scopes fail with `MEMORY_SCOPE_FORBIDDEN`.
- User scope is deprecated (`MEMORY_USER_SCOPE_DEPRECATED`), and an unscoped `memory` node write now goes to graph scope. `flowgraph memory migrate-user <graph>` moves your user-scope items into graph scope (`--dry-run`, `--overwrite`).
- `browseMemoryItems` reports agent rows as scope `agent` and filters by `agent`.
