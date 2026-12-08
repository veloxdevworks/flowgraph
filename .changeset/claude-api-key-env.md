---
"@flowgraph/provider-claude": patch
---

Fix the Claude adapter ignoring its API key. The Agent SDK has no `apiKey` option, so a key from `apiKeyEnv` (or `apiKey` passed to `createClaudeProvider`) was silently dropped and Claude Code used whatever `ANTHROPIC_API_KEY` was in the host environment. The adapter now starts Claude Code with the host environment plus `ANTHROPIC_API_KEY` set to the configured key, and leaves out `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` so they cannot take its place. A programmatic `createClaudeProvider({ apiKeyEnv })` now reads that variable at run time too.
