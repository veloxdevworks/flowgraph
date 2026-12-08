---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/tools-fs": minor
"@flowgraph/provider-claude": minor
"@flowgraph/provider-cursor": minor
---

Add per-node sandbox profiles. A node's `sandbox` (inline, or a name from the
new top-level `sandboxes`) lists readable roots, writable roots, command
patterns and network hosts; anything not listed is refused with
`SANDBOX_DENIED`. Core checks it in one module: `checkToolCall` for
provider-native tools (before HITL and hooks), the `fs_*` tools, `shell`,
`script` and command-skill spawns, and `http` hosts including redirects.
Profiles stack through subgraphs and node-as-tool calls. The Claude adapter
enforces the profile in a `PreToolUse` hook (which runs before `allowedTools`
auto-approval) and backs it with Claude Code's sandbox. Providers that cannot
check their own tools (Cursor, local CLI agents) refuse a sandboxed node with
`SANDBOX_UNSUPPORTED`, as do MCP tools, subagents and skills. New provider
capability `sandboxProfiles`.
