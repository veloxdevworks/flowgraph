---
"@flowgraph/core": patch
---

Resume a thread on the bundled copy of the graph it started with (as Desktop does after the graph file is edited, renamed or broken) when the graph uses subgraph files. The workspace check no longer fails with `THREAD_WORKSPACE_MISMATCH` because an inlined child has no file path; workspace declarations inside the inlined child are still compared.
