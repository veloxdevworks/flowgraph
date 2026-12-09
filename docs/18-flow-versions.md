# 18 — Flow Versions

A **versioned flow** is a folder that holds a `flow.yaml` manifest, one or more **drafts** (graph files you edit) and
numbered **versions** (frozen copies under `versions/v<N>/`). It lets you iterate on a complex flow while keeping
earlier versions runnable and knowing which version every run used. A plain `*.graph.yaml` keeps working exactly as
before; versioning is opt-in per flow.

## Layout

```
release-notes/
  flow.yaml                    # the manifest
  release-notes.graph.yaml     # draft "main"
  terse.graph.yaml             # draft "terse", a parallel experiment
  agents/  scripts/  subgraphs/   # local files the drafts use (shared by drafts)
  versions/
    v1/  release-notes.graph.yaml  agents/ …  version.yaml
    v2/  terse.graph.yaml          agents/ …  version.yaml
```

```yaml
# flow.yaml
apiVersion: flowgraph/v1
kind: Flow
name: release-notes          # kebab-case
current: 1                   # the version that runs by default
drafts:
  - { name: main, file: release-notes.graph.yaml, from: 1 }
  - { name: terse, file: terse.graph.yaml, from: 1, note: "Shorter summaries" }
versions:
  - { id: 1, createdAt: "2026-12-09T03:00:00Z", note: "First pass", draft: main, hash: "sha256:…" }
  - { id: 2, createdAt: "2026-12-09T04:10:00Z", note: "Terse summaries", draft: terse, from: 1, hash: "sha256:…" }
```

| Field | Meaning |
|-------|---------|
| `name` | Flow name (kebab-case). |
| `current` | Version used when a reference names no version, and the one whose triggers hosts run. Absent until the first version is saved. |
| `drafts[]` | `name` (kebab-case, unique), `file` (inside the flow folder, not under `versions/`), `from` (version it grew out of), `note`, `createdAt`. |
| `versions[]` | `id` (numbers only go up), `createdAt`, `note`, `draft` it was saved from, `from` (the draft's previous version), `hash` (fingerprint, see below). |

Each `versions/v<N>/version.yaml` repeats its entry and adds `file`, the graph file inside that folder.

## Saving a version

Saving a draft copies the flow folder into `versions/v<N>/`: the saved draft keeps its file name, the other drafts,
`versions/`, `flow.yaml`, `.flowgraph/`, `.git/` and `node_modules/` are left out. Relative references inside the
folder (`./agents/…`, `./scripts/…`, `./subgraphs/…`) therefore resolve to the copies, and a version never changes
after it is saved. References that leave the flow folder (`../shared/…`) are not copied; saving reports them as a
warning because they resolve differently from `versions/v<N>/`. Keep shared files inside the flow folder.

The first saved version becomes `current`. Promoting another version is an explicit step.

Drafts share the flow folder's other files. A new draft copies only the graph file of the version or draft it starts
from.

## References

Anywhere the CLI takes a graph path it also takes a flow reference:

| Reference | Resolves to |
|-----------|-------------|
| `release-notes` or `release-notes/flow.yaml` | The `current` version, or the first draft when no version exists |
| `release-notes@3` (also `@v3`) | Version 3 |
| `release-notes@current` | The `current` version |
| `release-notes@draft/terse` | Draft `terse` |

```
flowgraph run release-notes@2 --stream
flowgraph validate release-notes@draft/terse
```

Unknown versions, drafts and selectors fail with `FLOW_VERSION_MISSING`, `FLOW_DRAFT_MISSING` and `FLOW_REF_INVALID`
(exit `2`). An invalid manifest is `FLOW_MANIFEST_INVALID`.

## Run pinning

Every run records a **fingerprint** of the graph it starts on: the graph with its local subgraph files, `with.agent`
definitions and script `with.file` sources inlined (the remote-bundle inlining), hashed as canonical JSON
(`fingerprintGraphSource()`, `sha256:…`). Skills and plugin modules are not inlined and not covered.

- `flowgraph run` writes it to `<workspace>/.flowgraph/runs/<thread>/graph-source.json`. `flowgraph resume` compares it
  with the graph about to resume and warns with `GRAPH_CHANGED_SINCE_START` (or refuses with `--require-same-graph`).
- Hosts that keep the bundled spec (Flowgraph Desktop) resume a changed thread on the copy it started with, and offer
  the edited graph as an explicit choice.

Version references make pinning simple for the CLI as well: `flowgraph run release-notes@3` and a later
`flowgraph resume release-notes@3 --thread …` always load the same frozen files.

## Programmatic API

`@flowgraph/core` exports the file operations hosts build on:

| Function | Does |
|----------|------|
| `createFlow(graphPath, { name?, draft? })` | Turn an existing graph into a flow in place (its folder becomes the flow folder, the file draft `main`). `FLOW_EXISTS` when the folder already has a flow. |
| `saveFlowVersion(flowDir, { draft?, note? })` | Freeze a draft as the next version. Returns the version, the new manifest, the version's graph path and warnings. |
| `createFlowDraft(flowDir, { name, from?, note? })` | Start a draft from a version (`{ kind: "version", id }`) or a draft (`{ kind: "draft", name }`). |
| `setCurrentFlowVersion(flowDir, id)` | Promote a version. |
| `resolveFlowRef(ref, { cwd })` / `resolveGraphRef(ref, { cwd })` | Resolve a reference; `resolveGraphRef` passes plain graph paths through. |
| `flowOfGraphFile(path)` | Which flow, draft or version a graph file belongs to. |
| `readFlowManifest(dir)` / `writeFlowManifest(dir, m)` | Read and write `flow.yaml` (validated by `FlowManifestSchema` from `@flowgraph/spec`). |
| `fingerprintGraphSource(spec, { graphDir })` | The run-pinning fingerprint. |

## Triggers

Triggers are host-interpreted ([02 §2a](./02-graph-spec.md#2a-triggers-auto-start-conditions)). A host that understands
flows runs only the `current` version's triggers: drafts and older versions never fire on a schedule, webhook or file
watch. Promoting a version is what moves the live triggers.
