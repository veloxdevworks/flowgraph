---
"@flowgraph/core": minor
"@flowgraph/spec": minor
"@flowgraph/provider-claude": minor
"@flowgraph/provider-cursor": minor
"@flowgraph/observability-otel": minor
---

Agent spans: the Claude and Cursor adapters now report what happens inside each call as normalized `agent.span.start` / `agent.span.end` events (`invoke_agent` → `turn` → `tool`, `thinking`, `subagent`, `compaction` and markers), with usage on turns and the call, and tool args, results and thinking text as capped content. The `invoke_agent` span keeps the prompt and system prompt the call was sent. Core exports `agentSpans()` for adapters and adds `ProviderRunContext.callId`, which every span carries. `runtime.telemetry.agentContent: false` keeps the spans but drops their content, tool args and results, and step payloads. Content is redacted by the event bus like every event. `otelSink` exports span content only with `agentContent: true`.

The OTel sink turns agent spans into child spans of the node span instead of span events. The Claude adapter now always passes `env` (the inherited environment, with the configured key when there is one) and sets `TRACEPARENT` for the `invoke_agent` span, so the CLI's native OTel joins the same trace. Claude tool results are named by tool and paired by `tool_use_id`, and built-in tool calls are reported as `tool.call`.
