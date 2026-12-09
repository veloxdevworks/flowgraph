---
"@flowgraph/spec": minor
"@flowgraph/core": minor
---

Add `with.outputRepairs` (0–5, default 0) to agent nodes: when a reply fails
`with.schema`, the node re-prompts with the task, the rejected reply and the
validation errors before failing with `AGENT_OUTPUT_INVALID`. Works with every
provider, including one that throws `AGENT_OUTPUT_INVALID` itself.
