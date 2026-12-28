---
"@flowgraph/server": patch
---

Clients that reconnect after a server restart no longer miss events, and finished runs no longer keep their events in memory.

- A thread's event `seq` now keeps counting up across restarts. It used to start again at 0, so a client that reconnected with the last `seq` it had seen got nothing for a run that had moved on, its `run.end` included. Errors the server reports itself (`run.error`) carried `seq: -1` and were never replayed; they are numbered like any other event. Journals written by older servers are read as one sequence.
- When a run has completed, failed or been cancelled and nobody is watching it, its events and graph text are dropped from memory and read from the journal and the graph store when asked for. Runs waiting to be resumed are kept as before.
