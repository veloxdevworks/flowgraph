---
"@flowgraph/core": minor
---

A sandbox refusal of an agent's tool call is now recorded as a `SANDBOX_DENIED` run issue (node, tool, reason, and the refused command or path cut to 200 characters). It appears in `RunResult.issues`, the `__issues` channel and the `run.issue` event (so `--json` shows it). The refusal is still handed back to the model and does not fail the run.
