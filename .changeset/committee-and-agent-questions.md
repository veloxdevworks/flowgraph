---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/cli": patch
---

Add a Committee preset that generates an editable subgraph for multi-model decisions and reviews. It supports automatic, supervisor-selected, and manual panels.

Require new `ask_human` calls to include a short justification. Display it with the CLI question and retain it in the interrupt payload for run inspection. Previously interrupted agent requests can still resume.
