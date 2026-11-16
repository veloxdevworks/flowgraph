---
"@flowgraph/core": minor
"@flowgraph/checkpoint-sqlite": minor
---

Expose compact run-activity helpers through the core public API alongside current
durable checkpoint support. Export the supported SQLite checkpoint schema version
so downstream desktop builds can reject incompatible or stale engine packages
before packaging them.
