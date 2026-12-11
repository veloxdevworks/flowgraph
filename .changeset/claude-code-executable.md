---
"@flowgraph/provider-claude": minor
---

Hosts can choose the Claude Code executable the SDK spawns: `pathToClaudeCodeExecutable` on `createClaudeProvider` and as a host option of `createClaudeProviderFromConfig` (not settable from graph YAML), defaulting to the `FLOWGRAPH_CLAUDE_CODE_EXECUTABLE` environment variable. Unset, the SDK finds its per-platform package as before.
