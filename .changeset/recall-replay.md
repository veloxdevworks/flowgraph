---
"@flowgraph/core": patch
---

An agent that recalls memory can now be retried or resumed after memory changed. Recall used to be read again on every attempt, so an agent that called `remember` and then paused for a person, or retried after a provider error, failed with `REPLAY_MISMATCH` ("request changed while recovering completed steps"). A retry or resume now reuses what the node's first attempt recalled.

The recalled text is kept, redacted, with the node's replay entries in the checkpointer, and is removed with the thread. Before this release it was not stored there. Threads paused by an earlier release have no saved recall and read memory again, as before.
