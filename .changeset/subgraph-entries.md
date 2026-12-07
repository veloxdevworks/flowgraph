---
"@flowgraph/core": minor
"@flowgraph/spec": minor
---

A subgraph can start at a named entry. A child graph lists the nodes a caller may start it at in top-level `entries`, and a `subgraph` node picks one with `with.entry`. The entry replaces the child's `START` edges for a fresh call only; a child parked on an interrupt resumes where it stopped. `flowgraph validate` and `compileGraph` reject an undeclared or unknown entry, `START` and `END` (`SUBGRAPH_ENTRY_INVALID`, `GRAPH_ENTRY_INVALID`), and `entry` on a placed subgraph (`SUBGRAPH_ENTRY_PLACED`).

**What to change:** nothing for existing graphs.
