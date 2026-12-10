---
"@flowgraph/core": minor
"@flowgraph/cli": minor
---

Dry runs no longer need MCP servers, and their stub output fits real graphs better.

- A dry run (`flowgraph run --dry-run`, `compileGraph(spec, { dryRun })`) never connects to MCP servers or asks for OAuth. Agents that list MCP tools, `type: mcp` nodes and subgraph files that use them run against a stand-in that offers the tool names the graph declares.
- Stub strings are distinct per path (`stub:steps[1].id`) instead of repeating the prompt, and a list of plain strings gets exactly `minItems` entries (usually none), so planner output such as `after`/`dependsOn` no longer points at items that do not exist.
- A fixture's object output is deep-merged over the schema stub, so a fixture lists only the fields it cares about. The result is still validated against the schema.
- Map items can be addressed in fixtures as `<map>[<with.id>]`, ahead of `<map>[<index>]`; a numeric id is keyed as its string form.

**What to change:** a fixture that left out required fields on purpose to test a schema failure now passes; give a wrong-typed value instead. Tests that asserted the old stub strings (the prompt text) need the `stub:<path>` values.
