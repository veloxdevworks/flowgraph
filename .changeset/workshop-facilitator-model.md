---
"@flowgraph/node-workshop": minor
"@flowgraph/cli": minor
---

`workshop` nodes accept `facilitatorModel: { provider, model }`. The engine copies it onto the interrupt payload and never calls it. The CLI uses it for the chat facilitator when `FLOWGRAPH_WORKSHOP_MODEL` is unset, and that variable still overrides it. API keys stay in the host environment.
