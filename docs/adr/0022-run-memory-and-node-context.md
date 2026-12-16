# ADR-0022 — Memory lifetime and per-node context

- **Status:** Proposed
- **Date:** 2026-12-03

## Context

A Committee may ask several models to evaluate the same evidence independently, then ask a supervisor to choose an option in light of the user's priorities. A reviewer should be able to finish without seeing a prior recommendation. Another reviewer might deliberately receive a cost-focused rubric. Both should run against the same underlying graph state. This requires separate answers to three questions. Who owns a fact? How long can it be retrieved? Which model calls may use it?

Flowgraph already has several pieces of this design.

| Today | Implication |
|---|---|
| Typed state channels carry values between nodes. Reducers merge updates and checkpoints retain thread state. Node inputs and agent templates can both reference state. | An input mapping expresses a dependency. In a two-node scripted-provider run, both nodes mapped only the question. The second could still put a preference in its request by referencing it directly in the prompt. [State and data](../05-state-and-data.md) |
| Durable memory supports scoped records, bounded recall, explicit writes, versions and replay-safe operations. SQLite and Postgres implement the store. Current scopes include org, project, graph, user and subject. | We can reuse the store. Today's `user` key includes org, project, root graph and user. A preference shared across templates needs a new, explicitly authorized namespace. [Scope bindings](../../packages/core/src/memory/scope.ts) |
| Agent context settings control token budgets, history and compaction. Shared issues, selected memories, conversation summaries, tool results and prompt templates can all contribute to a request. | Omitting a field from a prompt leaves other routes for it to reach a model. A summary can carry the same preference as the original field. [Agent context](../17-context.md) · [Request assembly](../../packages/core/src/nodes/agent.ts) |
| A checkpoint thread can serve successive starts. With an explicit thread ID, invocation setup can reuse the compiled run ID. | Run memory needs an identity for one accepted start that survives a resume and changes on a fresh start. [Runtime](../07-runtime-and-execution.md) · [Invocation setup](../../packages/core/src/compiler.ts) |
| A reusable `AGENT.md` supplies a system prompt. The same file can be loaded through a path, package or alias. Remote bundling inlines its body into `with.system` and drops the reference. | An agent needs a host-bound identity and an explicit memory contract to recognize its own records across graphs and placements. [Agent definitions](../16-agents.md) · [Graph bundler](../../packages/core/src/runtime/bundle-graph.ts) |

## Proposed decision

Keep graph state as the contract for inputs, outputs, routing and reducers. Classify context using **facets**, named categories such as `evidence`, `preference` and `lens.cost`. A **context view** specifies which facets a node may receive and which values to add to its prompt. A facet can span state, run memory and long-term memory. Each source keeps its own owner, lifetime and permissions. Committee and other presets can supply views alongside their ordinary subgraphs.

### Ownership and lifetime

| Source | Owner and lifetime | Example |
|---|---|---|
| State | Existing graph channels and checkpoint rules | The question, submitted assessments and final decision |
| Run memory | One logical root run, shared with authorized child invocations while that run is live | Evidence collected by a fact-finding step before independent reviews |
| Template memory | Org, project and stable template ID across revisions and authorized runs | A maintained review rubric |
| User memory | Org and identified user, across authorized templates | A preference for low ongoing maintenance |
| Org memory | Organization, with host-managed grants | A procurement policy shared across teams |

The host binds owner IDs. A template rename or compatible revision keeps its ID. A fork gets a new ID by default. Template reads require a bound template ID. Personal reads require an identified user, including on hosts that otherwise use a shared service credential. Preserve current graph-local user records and project/subject scopes. Copying records to a broader audience requires an explicit migration. Existing org records can use the existing org namespace under the same grants.

Reading a scope, seeing a particular record, and publishing changes to that scope are separate permissions. Extend the existing `memory` node with an explicit destination. For example, a fact-checking step could put the key `verified-evidence` in run memory. An agent could receive a write grant for a bounded prefix such as `research/`. A separate authorized step could publish a reviewed note to template memory. Publication is always explicit. Reuse the store's version and operation-ID machinery.

Mint and persist a logical run ID when admitting a fresh start. A retry of the same admitted start, a loop, a child graph, a human interrupt and a resume after process restart all keep that ID. A new start on the same thread or a fork gets a fresh one. A recoverable error keeps notes available for repair and resume. Success, confirmed terminal failure, cancellation or host expiry atomically close the namespace and fence in-flight writers. Closing makes run notes immediately unavailable to future execution. A sweeper can reclaim storage later. A value explicitly copied into a state output, a transcript or an external system follows that destination's retention policy.

Use named, versioned notes with declared writers. Parallel nodes read the snapshot visible at the start of their graph step. Publish successful writes at its completion, deduplicating retries. Reject conflicting writes to the same key in one step unless the graph declares a merge rule. This lets reviewers share upstream research without accidentally observing a peer that happened to finish first.

### How facet inclusion and exclusion work

The graph declares the context sources that it makes available. It gives each one a stable binding name, an exact source and one or more facet IDs. The following proposed YAML gives a blind reviewer the question, verified evidence and a rubric. A cost reviewer uses the same prompt with one extra lens. The supervisor can use prior assessments and the user's preference.

```yaml
runtime:
  contextSources:
    question:    { from: state, path: question, facets: [task] }
    facts:       { from: runMemory, key: verified-evidence, facets: [evidence] }
    rubric:      { from: longTerm, scope: template, key: review.criteria, facets: [criteria] }
    costLens:    { from: longTerm, scope: template, key: review.cost, facets: [lens.cost] }
    assessments: { from: state, path: assessments, facets: [assessment] }
    preference:  { from: longTerm, scope: user, key: decision.priority, facets: [preference], required: false }
  contextViews:
    basis:
      include: [task, evidence, criteria]
    independent:
      extends: basis
      exclude: [preference, assessment]
    costReview:
      extends: independent
      include: [lens.cost]
      append: [costLens]
    decision:
      extends: basis
      include: [assessment, preference, lens.cost]
      append: [assessments, preference]
    personalized:
      include: [task, evidence, preference]

nodes:
  - id: reviewer
    type: agent
    contextView: independent
    with:
      prompt: "Evaluate {{ context.question }} against {{ context.rubric }}. Cite {{ context.facts }}."
  - id: cost-reviewer
    type: agent
    contextView: costReview
    with:
      prompt: "Evaluate {{ context.question }} against {{ context.rubric }}. Cite {{ context.facts }}."
  - id: supervisor
    type: agent
    contextView: decision
    with:
      prompt: "Decide {{ context.question }} using {{ context.rubric }} and {{ context.facts }}."
```

**Classify at the source.** Bind facets to canonical state paths and memory collections in the graph or host's trusted source declarations. Store a record's effective facets, origin references and audience with its version. Writers may add facets within their contract. Aliases, prompts and model-supplied memory attributes cannot remove them. For a derived note, assessment or summary, use the union of its declared facets and those of the inputs that contributed to it. For an opaque model call, conservatively count everything delivered to that call. Preserve the intersection of its input audiences. A trusted release step with a separate grant can publish a reviewed extract to a broader audience. [Current memory attributes](../../packages/core/src/nodes/agent-memory.ts)

Use the same registered facet IDs across templates and agent slots that exchange records. The examples use short names from one registered vocabulary. The host resolves them to a namespace and stable ID before comparing them. Unregistered graph-local names are qualified by the template identity. A local declaration can add to the host's classification of an existing source. A graph cannot redefine a stored facet when mounting someone else's collection. An unknown stored ID makes the item ineligible.

**Resolve the view.** Facet IDs match exactly. In this proposal `lens.cost` is one ID. A view starts empty. Inheritance unions the includes and unions the excludes. Subtract all excluded IDs after resolving inheritance and intersect with the caller's effective facets. At the root the host supplies that ceiling. Denials survive re-inclusion, aliases, and delegated calls. An exclude-only view exposes nothing unless it extends a view with includes. Unknown facet IDs, cycles, conflicting declarations for the same origin and overlapping state paths that cannot be projected safely fail validation.

For each candidate item, evaluate eligibility from metadata **before fetching its value, ranking recall results or spending the token budget**.

```text
eligible(item, call) =
    its source is bound for this call and the host grants this use
    AND the caller's delegation covers the source and its audience
    AND its origin and facets are known and its facet set is nonempty
    AND every effective facet is included
    AND no effective facet is excluded
```

The all-facets rule matters for mixed material. A note tagged both `evidence` and `preference` is unavailable to the blind reviewer, even if the note is filed under `verified-evidence`. Split mixed objects into declared, independently classified fields when a reviewer needs just the evidence. Otherwise treat the whole value as one item. A derived cost assessment also carries `lens.cost`, which explains that facet in the supervisor's view.

**Deliver the selected values.** `include` makes an eligible binding available as `context.<name>`. `append` adds bindings as labeled context blocks, so a graph can apply a lens to an unchanged agent prompt. Process inherited appends first, then the child's list in order, once per canonical source. Check each against the final view. A statically excluded required reference or append fails validation, and a required value unavailable at execution stops the call. An unavailable optional binding renders empty in a template and contributes no appended block. Source declarations unused by the call create no required reads. Keep graph-authored instructions distinct from recalled text.

**Enforce the same rule at every entry point.** Project node inputs before template evaluation. Apply the view to agent instructions, images, model routers, issues, history, summaries, tool calls and their results. A tool or child graph can only narrow the caller's effective facets and delegated resources. Existing deterministic routing may use operational state. Outputs need classified origins before entering a restricted view. Reject unsupported host hooks, native tools and remote paths when their data access cannot honor the view. Restricted views omit legacy records of unknown origin until an authorized owner classifies them.

**Budget and explain.** Budget eligible values in stable order. Pin their revisions for retries or resumes of the same invocation and recheck grants before reuse. Required data that cannot fit stops the call. Record selected binding names, revisions, facets and omission reasons in an access-controlled manifest, without values. Use the same resolver for the graph viewer's context preview. An authorized author can see that a preference was excluded without sending its name, value or existence to the reviewer.

### Memory for a reusable agent

Give the reusable **definition** a stable host-registered agent ID, and give each **instance** run-local notes. Agent identity partitions memory within the user's chosen lifetime and scope. A graph can still share a note with different agents through an ordinary graph-owned memory source.

| Requested collection | Storage identity | What reuse means |
|---|---|---|
| Agent run memory | Org + logical run ID + agent ID + instance ID + slot | A reviewer can resume its own checklist after a pause. Two Committee seats using the same definition get different checklists. |
| Agent long-term memory | Template, user or org owner tuple + agent ID + slot and schema version | A reviewer can remember a user's preferred report format across authorized templates. Another agent serving that user has its own collection. An org-scoped slot can hold a maintained practice for that agent. |

The default instance is the logical call site within the root run, including subgraph path and stable branch or map-item identity. A loop revisiting the site and a replay of that work keep the instance. A graph can explicitly bind two sites to a named instance within the same run for a handoff. A new run gets fresh instances. Independent seats also pin their durable reads at the start of the round, so a write by a faster seat cannot steer a sibling mid-round.

The proposed `AGENT.md` front matter declares named slots and the maximum access the definition requests. Here the same reviewer can keep a run checklist and remember an individual user's reporting preference.

```yaml
name: evidence-reviewer
memorySlots:
  checks: { lifetime: run, operations: [read, write], facets: [evidence] }
  style:  { lifetime: longTerm, scope: user, schemaVersion: 1, operations: [read, write], facets: [preference] }
```

The calling node binds only the keys and operations needed for the job. This proposed invocation admits user preferences and grants read-only access to the saved report format.

```yaml
id: personalized-report
type: agent
contextView: personalized
with:
  agent: ./agents/evidence-reviewer
  memoryBindings:
    checks: { read: [checklist], write: [checklist] }
    style:  { read: [report-format] }
  prompt: "Report on {{ context.question }}. Use my saved report format when available."
```

At admission, intersect the requested slots with the node's bindings, host grants and caller delegation. Resolve the agent, run, instance and owner IDs on the host. In this example the engine exposes a bounded recall tool. When the agent calls `recall("style", "report-format")`, an eligible value appears in the tool result. Missing and filtered records both yield the same empty result. A separate preference-capture invocation could receive `write: [report-format]`. With the `independent` view a preference read stays unavailable even if a caller mistakenly binds the slot. An agent calling another agent needs an explicit delegation to let the callee use its private slot. That grant gives the caller no direct read access to the callee's records.

Apply the write-side rules to agent memory too. A checklist written after seeing a preference inherits `preference` as well as `evidence`. A blind invocation cannot recall it through its own `checks` handle. A grant to write an org-scoped slot cannot widen the audience of a user-scoped input. Ordinary outputs and returned tool results also retain their source restrictions. For a run that needs to share a reviewed conclusion, declare the publication step and its audience explicitly.

Bind the stable ID to a registered installation. A rename, alias change or compatible revision can keep the ID. A fork gets a fresh ID unless the host explicitly migrates it. Two files with identical contents, names or model choices acquire no shared authority from that coincidence. Pin the definition revision and slot schema for replay. A remote bundle must carry a host-verifiable binding to that same identity and contract, or fail admission for memory-enabled use. Existing prompt-only definitions require no slots or registration.

### Committee as an acceptance test

In a scripted run of the Committee preset, only the panel planner's prompt referenced a private preference. The planner echoed it into its free-text brief. Changing that preference changed both reviewers' requests even with the same question, evidence, rubric and panel. [Committee preset PR](https://github.com/veloxdevworks/flowgraph/pull/102)

For blind reviews, run selection against the reviewers' visible inputs or use deterministic selection, and pass only predefined perspective IDs. A planner with privileged context could otherwise signal its preference through the choice of reviewers itself. Pin the shared question, evidence and rubric versions once per review round, before dispatch. A rubric edit during the round takes effect in a later round. Give the synthesizer that same decision basis, the assessments and the authorized preference after the reviewers finish.

Run the same fixture twice, changing only a concealed preference. Capture normalized provider requests, including system text, history, summaries and tool results. Reviewer requests and panel assignment should be identical. The synthesis request should show the changed preference. In a second fixture, add the cost rubric to one reviewer and verify only that reviewer's inputs change before synthesis. These tests measure exposure directly even when models produce different answers to identical inputs.

| Additional fixture | Expected result |
|---|---|
| Insert a highly ranked note tagged `evidence` and `preference` with recall limited to one item. Repeat after aliasing or summarizing it. | Blind review still receives the eligible evidence. The excluded note consumes no recall slot or token budget. |
| Two sites invoke the same registered agent for the same user. Interrupt one site, resume it on a worker, then start another run on the same thread. | The resumed site sees its own checklist. The sibling and the new run see fresh checklists. An explicitly shared instance supports a handoff within the first run. |
| In template A, capture a preference directly from an identified user with permission to remember it across templates. Also save a different note derived from template-A-only material. Invoke the agent in template B. | The same user's authorized personalized invocation reads the first record. The second keeps its template restriction. A different user, another agent with the same display name, or a blind view cannot retrieve the preference. A verified bundled invocation gets the same result as a local one. |

### Explicit context inputs as an alternative

I would pilot **explicit context inputs** as the default authoring interface. A reusable agent declares its required and optional inputs once. Each graph binds those inputs to specific state fields, memory records, or collections the caller is allowed to search. Presets supply the common bindings. This builds on the source bindings above and removes the need to design a facet vocabulary for a straightforward review.

For Committee, the reviewer takes a question, evidence, criteria and an optional perspective. Bind the evidence to the fact-finder's verified output and pin it for the round. Leave the perspective empty for independent reviewers and bind the template's cost rubric for the cost reviewer. The supervisor has separate inputs for assessments and the user's priority. The graph viewer can answer “what can this reviewer see?” by showing the source next to each input.

For a reusable agent, the same contract can accept a bounded memory handle, such as read access to the agent's report-format key for the current user. A personalized report can bind it. A blind review leaves it unbound. When a graph binds a changing collection instead of an exact key, facets provide search filters within that collection. Host policy can still exclude a sensitive category across sources and nested calls.

Explicit wiring costs more when an author has many interchangeable sources. A collection binding pays that cost once. Typed inputs also cannot detect a private preference copied into an otherwise valid evidence string. Both designs need the runtime to track the origin and audience of derived data and enforce the boundary across prompts, history, tools and recall. A model-generated brief conservatively inherits the restrictions on the inputs that model saw. [W3C provenance model, derivation](https://www.w3.org/TR/prov-dm/#concept-derivation)

Compare the two interfaces on one graph edit. Add a retrospective labeled as evidence after publishing a blind-review preset. An exact binding to verified evidence should produce the identical reviewer request. A seat explicitly subscribed to a retrospective collection should discover the new record. The author should be able to predict both outcomes from the viewer.

## Delivery and consequences

1. Prototype explicit input bindings for static state paths on tool-free agents and compare the authoring steps with the facet views above. Run the blind and cost-review fixtures against captured provider requests. Reject unsupported sources and indirect paths at admission. Existing graphs keep their current behavior until they select a view.
2. Add checkpoint-bound run notes and exact-key durable records with facet and origin metadata. Implement definition identity, per-instance slots and caller grants on the same storage interfaces. Test independent seats, cross-template user recall, pauses, same-thread fresh starts, late writers and revoked grants on supported backends.
3. Extend the same tests to model routers, summaries, delegated tools, nested graphs and remote placement before enabling restricted views there. Expose the resolver's preview and manifest in the graph viewer so authors can inspect a preset's views or compose their own.

Storing every observation in state is simpler for a small graph, but gives temporary research the lifetime and public contract of a channel. Prompt conventions alone leave the hidden-input test unenforceable. The proposed separation adds identity, lifecycle and provenance work. Delivering the smallest enforceable view first gives us a way to test the central claim before extending every execution path.
