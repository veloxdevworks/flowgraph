---
"@flowgraph/core": minor
"@flowgraph/cli": patch
---

Events now carry an `invocationId` (`inv-<uuid>`) naming the one start, resume or continue call that emitted them. It is on every event envelope (embedded subgraph events carry the parent's), in the `data` of `run.start`, and on `RunResult.invocationId`; `--json` output includes it because it prints the events. `runId` is stable per thread and `seq` restarts in each process, so `(runId, invocationId, seq)` is now unique where `(runId, seq)` was not.

A start given a thread id of the form `thread-run-<uuid>` now reports the embedded `run-<uuid>` as its `runId`, as `resume` and `continueRun` already did. Before, the start reported a different run id than its resumes.
