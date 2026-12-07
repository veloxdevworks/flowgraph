---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/node-workshop": minor
---

Add deadlines and reminders to `hitl` and `workshop` gates. `with.timeout` and `with.remind` store `deadlineAt` and `remindAt` on the interrupt, and `routes.timeout` picks where an expired gate goes. The host keeps the clock: `compiled.sweepGates(threadId, { now, since })` emits `interrupt.remind` for due reminders and answers only the overdue gate with `{ timedOut: true }`, emitting `interrupt.expired` once. An expired workshop is a partial session (`endedReason: "timeout"`) that needs `allowPartial` or `routes.timeout`, otherwise it fails with `WORKSHOP_TIMED_OUT`. The in-process wait timer now arms only for `wait` nodes.
