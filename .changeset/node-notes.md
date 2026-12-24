---
"@flowgraph/spec": minor
"@flowgraph/core": minor
"@flowgraph/checkpoint-sqlite": minor
"@flowgraph/server": minor
"@flowgraph/cli": minor
"@flowgraph/testing": minor
---

An agent node can remember how to do its job between runs (`with.memory.node`). Each note names the tools it is about and is used only while their files are byte-identical, so changing a script outdates that script's notes and no others, and putting it back brings them back. The agent saves with `save_note`, and notes are stored only when the node succeeds. `flowgraph memory notes <graph>` lists them.

Notes are stored apart from flow memory without a schema change. A remote memory server must be on this version: `GET /v1/memory/capabilities` tells the client, which refuses an older one with `MEMORY_NODE_UNSUPPORTED`. `scopeOfTuple`, `memoryRowScope` and the `scope` of undo entries, proposals and write notices can now be `"node"` (`StoredMemoryScope`).
