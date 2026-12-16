---
"@flowgraph/core": patch
"@flowgraph/cli": patch
"@flowgraph/expr": patch
"@flowgraph/server": patch
---

Engine fixes from a live-run audit.

- A failed run now records its error as an error-severity issue (code from the error, the failing node, its message) in `issues.jsonl`, as a `run.issue` event and in the run's issue counts, which `run.error` now carries as `issues` (`run.end` is only emitted on success). An error a node already raised an issue for is not reported twice.
- `GRAPH_CHANGED_SINCE_START` on resume is recorded inside the invocation: `custom.graph.changed` is emitted after `run.start` with the thread's run id, the invocation id and the stream's sequence, and the change is also a warning issue in the issue log, `run.issue` and the run's counts. The CLI passes it through the new `ResumeOptions.graphChanged`. The check compares against the previous segment's graph (every resume re-records), so each change is reported once; the event also names the thread's `originalHash`.
- `flowgraph validate` reports `SUBGRAPH_INPUT_TYPE` (error) when a subgraph call passes a value whose type is statically certain (a literal, `len()` and the other fixed-type stdlib calls, arithmetic, comparisons, `!`, string concatenation, interpolated text) to a child input declared as another primitive type, and suggests the conversion (`string(...)`, `number(...)`). Unknown types stay silent. At run time nothing is coerced; the rejection now names the received type and the conversion.
- `@flowgraph/expr` exports `staticExprType` and `templateStaticType`.
