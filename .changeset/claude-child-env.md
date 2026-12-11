---
"@flowgraph/provider-claude": minor
---

`createClaudeProvider({ env })` (and the `env` option of `createClaudeProviderFromConfig`, for hosts) adds environment variables for the Claude Code child process, read at every call. Hosts use it to point the CLI's own OTel export at a local receiver. The configured API key and the adapter's `TRACEPARENT` still win.
