---
"@flowgraph/core": minor
"@flowgraph/provider-claude": minor
"@flowgraph/provider-cursor": minor
---

Refuse approval settings a provider cannot enforce. An agent node that asks for per-call approval (`with.permission: ask`, including the host's default, or an `agent:beforeToolCall` hook that applies to it) while its provider runs tools flowgraph's tool gate never sees now fails `flowgraph validate` and compile with `APPROVAL_UNSUPPORTED`, and the agent node refuses it with the same code before calling the provider. That covers local CLI providers always (also best-effort ones); Cursor nodes whatever tools they list, since Cursor's own shell, edits and search always run, unless the only approval is an `agent:beforeToolCall` hook scoped with `where.tool` to one of the node's flowgraph tools; and Claude nodes that list native builtins not mapped onto a registered `@flowgraph/tools-fs` tool. A Claude provider with `permissionMode: bypassPermissions` or `acceptEdits`, which run Claude's own tools without calling `canUseTool`, is treated like Cursor (the adapter and the offline stub declare `nativeTools: "always"`), and the error names the mode. New provider capabilities `nativeToolGating` (`false` on Claude, Cursor and CLI providers) and `nativeTools` (`"always"` on Cursor and CLI providers); `HookBus.scopes` lists the `where` of each hook for a phase.

The Cursor adapter no longer maps `permission: ask` onto Cursor's model-based `autoReview`, and its `validate()` warning about builtins is replaced by the core error. The `claude-agent` example now uses `@flowgraph/tools-fs` function tools.

**What to change:** a node refused with `APPROVAL_UNSUPPORTED` either drops the approval setting, on Claude replaces its builtins with flowgraph function tools (for files, `@flowgraph/tools-fs` through `localTools.fs`), on Cursor scopes its `agent:beforeToolCall` hook with `where.tool` to a flowgraph tool, or moves to a provider that routes every tool through flowgraph, such as `langchain`.
