---
"@flowgraph/core": minor
"@flowgraph/cli": minor
"@flowgraph/server": patch
---

Dry runs can run real graphs. `compileGraph(spec, { dryRun })` answers every provider name (graph `providers:`, aliases such as `opus`, imported and plugin providers, router and summary providers, in subgraphs too) with one stand-in that ignores `with.thinking`, calls no tools, and fills `with.schema` at every level. A fixture (`dryRun: { fixture }` or `{ fixturePath }`) scripts per-node outputs and answers human gates so the run continues past them. The CLI adds `flowgraph run --dry-run [--dry-run-fixture <file>]`, and `RunService` dry runs use the same stand-in.

The `mock` provider's schema stubs now fill nested objects and arrays too (`stubFromSchema`), so nested required fields validate.
