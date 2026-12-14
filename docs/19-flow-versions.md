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
`versions/`, `flow.yaml`, `.flowgraph/`, `.git/`, `node_modules/` and secret files (below) are left out. Relative references inside the
folder (`./agents/…`, `./scripts/…`, `./subgraphs/…`) therefore resolve to the copies, and a version never changes
after it is saved.

### Secrets and `.flowignore`

Versions are meant to be run side by side, reverted, upgraded and shared, so secrets are never frozen into them. A save
leaves out, at any depth:

- dotenv files: `.env`, `.env.*`, `*.env` and `.envrc` (templates `.env.example`, `.env.sample` and
  `.env.template` are kept);
- private keys and keystores: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa`, `id_dsa`,
  `id_ecdsa`, `id_ed25519`;
- credential files: `.netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.git-credentials`, `credentials.json`,
  `service-account*.json`, `secrets.json`, `secrets.yaml`, `secrets.yml`, `secrets.toml`;
- credential folders: `.aws/`, `.ssh/`, `.gnupg/`, `.kube/`, `.docker/`, `.secrets/`.

Matching ignores case (`.ENV` and `server.PEM` are left out too, as macOS and Windows treat them as the same files). A
symbolic link is left out when what it points at would be, inside the flow folder or outside it, so a version never
holds a link back to the live `.env`.

This is a list of file names, not a secret scanner. It cannot name every secret file, and a secret written inline in a
graph, agent or script file is not detected. Add anything else that must not be frozen to `.flowignore`, and keep
secrets in the environment (`secrets:` in the graph) rather than in the flow's files.

The draft's own files are not touched, and each save lists what it left out in its notes. Runs read secrets from the
environment (the CLI loads `.env` from the working directory, not from the graph's folder), so a version still runs
with the same keys.

A `.flowignore` file in the flow folder adds patterns in gitignore syntax: `#` comments, a trailing `/` for folders
only, a leading or inner `/` to anchor to the flow folder, `*`, `?`, `**` and `[abc]` / `[!abc]`. Its lines come after the defaults, so
`!` brings a default back (`!.env.shared`). The saved draft's graph file is always copied.

Versions saved before this existed may still hold a `.env`. `flowgraph flow scrub [flow] [--dry-run]` (or
`scrubFlowVersions(flowDir)`) removes from every saved version whatever a save would now leave out, keeping each
version's graph file and `version.yaml`; a save warns when an older version needs it. It applies the *current*
defaults and `.flowignore` to every old version, so a later `.flowignore` line such as `data/` removes that folder from
old versions too, subgraph files included: run `--dry-run` first. Scrubbing changes the files on
disk only: rotate any secret that was committed or shared.

References that leave the flow folder are not copied. Saving rewrites them in the copy so they still point at the
same place from `versions/v<N>/` (`../shared/child.graph.yaml` becomes `../../../shared/child.graph.yaml`), and lists
each rewrite under `refs` in `version.yaml`. A reference to a file that does not exist is left as written, with a
warning. Starting a draft from that version puts the original text back.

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

## Flows that use other flows

A subgraph's `uses:` (and the other file keys) may name another flow the same way:

```yaml
nodes:
  - id: research
    type: subgraph
    uses: ../research        # follows research's current version
  - id: summarize
    type: subgraph
    uses: ../summarize@2     # always version 2
```

In a draft, a bare flow reference follows the child's `current` version, so promoting the child changes what the
parent's draft runs. Saving the parent **pins** every bare child flow reference to the child's current version
(`../research` becomes `../../../research@4` in the copy, with a `Pinned ../research to v4.` note), so a saved parent
version keeps running the children it was saved with. An explicit `@<n>` is kept. A saved version cannot depend on a
draft: saving a parent that uses `../research@draft/x` fails with `FLOW_GRAPH_INVALID`, and so does pinning a child
that has no saved version yet. Nothing is written when saving fails.

A child reference that cannot be resolved is a load error with the flow error code (`FLOW_VERSION_MISSING`,
`FLOW_DRAFT_MISSING`, `FLOW_NOT_FOUND`, `FLOW_EMPTY`).

## CLI

| Command | Does |
|---------|------|
| `flowgraph flow init <graph> [--name] [--draft main] [--no-save] [--note]` | Make the graph's folder a flow and save v1 (unless `--no-save`). |
| `flowgraph flow save [flow] [--draft <name>] [--note] [--current]` | Freeze a draft as the next version; `--current` also promotes it. |
| `flowgraph flow list [flow] [--json]` | Drafts and versions; `●` marks the current version. |
| `flowgraph flow promote <flow> <version>` | Make a version current. |
| `flowgraph flow draft <flow> <name> [--from 3\|draft/<name>] [--note]` | Start a draft from the current version, another version or a draft. |
| `flowgraph flow diff <a> <b>` | Line diff of two references' graph files, e.g. `notes@2 notes@draft/main`. |
| `flowgraph flow scrub [flow] [--dry-run]` | Remove secret files and `.flowignore` matches from saved versions. |

`[flow]` defaults to the current directory. The group is `flow`, not `version`, so it does not collide with
`flowgraph --version`.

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
| `saveFlowVersion(flowDir, { draft?, note? })` | Freeze a draft as the next version, re-pointing outside references and pinning child flows. Returns the version, the new manifest, the version's graph path and notes (`warnings`). |
| `createFlowDraft(flowDir, { name, from?, note? })` | Start a draft from a version (`{ kind: "version", id }`) or a draft (`{ kind: "draft", name }`). |
| `setCurrentFlowVersion(flowDir, id)` | Promote a version. |
| `scrubFlowVersions(flowDir, { dryRun? })` | Remove secret files and `.flowignore` matches from saved versions; returns `{ version, path }[]`. |
| `resolveFlowRef(ref, { cwd })` / `resolveGraphRef(ref, { cwd })` | Resolve a reference; `resolveGraphRef` passes plain graph paths through. |
| `flowOfGraphFile(path)` | Which flow, draft or version a graph file belongs to. |
| `readFlowManifest(dir)` / `writeFlowManifest(dir, m)` | Read and write `flow.yaml` (validated by `FlowManifestSchema` from `@flowgraph/spec`). |
| `fingerprintGraphSource(spec, { graphDir })` | The run-pinning fingerprint. |

## Triggers

Triggers are host-interpreted ([02 §2a](./02-graph-spec.md#2a-triggers-auto-start-conditions)). A host that understands
flows runs only the `current` version's triggers: drafts and older versions never fire on a schedule, webhook or file
watch. Promoting a version is what moves the live triggers.
