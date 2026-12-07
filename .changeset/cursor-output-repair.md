---
"@flowgraph/core": minor
"@flowgraph/provider-cursor": minor
---

Repair invalid structured output on the Cursor adapter. When a reply does not
match `with.schema`, the adapter sends the validation errors back on the same
agent, up to `outputRepairs` times (0–2, default 2), before the node fails with
`AGENT_OUTPUT_INVALID`. An invalid schema still fails at once with
`AGENT_SCHEMA_INVALID`. Core exports `agentOutputProblem`, the validator the
agent node uses, so adapters check output the same way.
