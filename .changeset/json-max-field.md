---
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

`run --json` and `resume --json` cut large event fields. `--json-max-field <bytes>` (default 8192, `0` keeps everything) turns a string longer than the limit into `{ "__truncated": true, "originalBytes": n, "preview": "..." }` and keeps the first three items of a longer array, ending it with a `{ "__truncated": true, "originalBytes", "length", "kept" }` marker. It applies to `node.end`, `node.output`, `interrupt.raised` (the diff patch) and `run.end` (the full state). Checkpointed state and the run result are unchanged. `@flowgraph/core` exports `sizeLimitedSink`, `limitEventSize` and `limitFieldSize` for the same policy on other sinks. Output that was whole before is cut by default; pass `--json-max-field 0` to keep the old output.
