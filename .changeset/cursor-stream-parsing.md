---
"@flowgraph/provider-cursor": patch
---

Read Cursor's stream the way the SDK sends it: top-level `tool_call` messages (by `call_id`, with running, completed and error) and `tool_use` blocks now reach the event log with the real tool name, args, result and truncation flags. Token counts come from the SDK's `usage` messages and `RunResult.usage`, with the character estimate kept only as a fallback. `thinking`, `task`, `summary` and `status` messages, and any type the adapter does not know, are emitted as steps instead of being dropped.
