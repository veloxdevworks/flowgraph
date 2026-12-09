---
"@flowgraph/spec": patch
"@flowgraph/core": minor
---

`compileGraph` rejects a subgraph `with.entry` that a `uses:` child file does
not declare (`SUBGRAPH_ENTRY_INVALID`), as lint does. New lint warning
`SCHEMA_REQUIRED_UNTYPED` for a required `with.schema` field with no type. The
`with.input` removal error now names `flowgraph migrate`, and
`docs/18-migrating.md` lists breaking format changes.
