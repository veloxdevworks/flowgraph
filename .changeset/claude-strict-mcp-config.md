---
"@flowgraph/provider-claude": patch
---

The Claude provider sets `strictMcpConfig: true`, so an agent sees only the MCP servers flowgraph passes. Before, a machine where `claude` was logged in to claude.ai also attached the user's claude.ai connectors to every call (asynchronously, after init, so no event showed them). In a real run that added about 110K tokens of tool definitions to every turn.
