/**
 * Dry runs: run a real graph with no model calls.
 *
 * Compile with `dryRun` and every provider name a node can use (graph
 * `providers:` entries, aliases such as `opus`, imported providers, router and
 * summary providers, in subgraphs too) answers with one stand-in. The
 * stand-in ignores `with.thinking`, honors any sandbox profile, never calls
 * tools, and fills `with.schema` at every level (see `stubFromSchema`).
 *
 * A fixture file can script the run: per-node outputs, and answers for human
 * gates so the run continues past them without stopping.
 *
 * ```yaml
 * nodes:
 *   draft-plan:
 *     output: { title: Plan, steps: [{ id: s1, title: First }] }
 *   review:            # one output per call; the last one repeats
 *     outputs:
 *       - { verdict: revise }
 *       - { verdict: approve }
 * gates:
 *   approve-plan:
 *     answer: true
 *   pick-option:       # one answer per time the gate opens; the last one repeats
 *     answers: [a, b]
 * ```
 *
 * Nodes and gates are keyed by node id. A map item is `<map id>[<index>]`, or
 * `<map id>[<item id>]` when the map sets `with.id` (the id wins over the
 * index, so a fixture keeps working when the list is reordered). When the node
 * has `with.schema`, an object output is deep-merged over the schema stub, so
 * it only needs the fields it cares about. Schema stubs give each string its
 * own value, `stub:<path>` (`stub:items[1].id`), so ids never collide. A gate
 * the fixture does not answer stops the run as usual. Counters start over in each process that compiles
 * the graph (a Desktop resume compiles again).
 */

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { stubFromSchema } from "./schema-stub.js";
import type { AgentRequest, AgentResult, AgentThinking, ProviderAdapter, ProviderRunContext } from "./types.js";
import { defineProvider } from "./types.js";

export interface DryRunNodeFixture {
  /** The node's output on every call. */
  output?: unknown;
  /** One output per call, in order; the last one repeats. */
  outputs?: unknown[];
}

export interface DryRunGateFixture {
  /** The resume value each time the gate opens. */
  answer?: unknown;
  /** One resume value per time the gate opens, in order; the last one repeats. */
  answers?: unknown[];
}

export interface DryRunFixture {
  nodes?: Record<string, DryRunNodeFixture>;
  gates?: Record<string, DryRunGateFixture>;
}

export interface DryRunOptions {
  /** Scripted outputs and gate answers. */
  fixture?: DryRunFixture;
  /** A YAML or JSON fixture file (read at compile). Ignored when `fixture` is set. */
  fixturePath?: string;
  /** Let the stand-in call each tool once, as the `mock` provider does. Default false: no tool runs. */
  callTools?: boolean;
}

export class DryRunFixtureError extends Error {
  readonly code = "DRY_RUN_FIXTURE_INVALID";
  readonly retryable = false;
}

const THINKING_FIELDS: Array<keyof AgentThinking> = ["mode", "budgetTokens", "effort", "modelParams"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Check a parsed fixture's shape; throws `DRY_RUN_FIXTURE_INVALID` naming the bad path. */
export function parseDryRunFixture(raw: unknown, source = "dry-run fixture"): DryRunFixture {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw new DryRunFixtureError(`${source}: expected a mapping with "nodes" and/or "gates"`);
  const unknownTop = Object.keys(raw).filter((k) => k !== "nodes" && k !== "gates");
  if (unknownTop.length) throw new DryRunFixtureError(`${source}: unknown key ${unknownTop.map((k) => `"${k}"`).join(", ")} (expected "nodes" and/or "gates")`);
  const out: DryRunFixture = {};
  for (const [section, one, many] of [["nodes", "output", "outputs"], ["gates", "answer", "answers"]] as const) {
    const value = raw[section];
    if (value === undefined || value === null) continue;
    if (!isRecord(value)) throw new DryRunFixtureError(`${source}: "${section}" must map node ids to entries`);
    const entries: Record<string, Record<string, unknown>> = {};
    for (const [id, entry] of Object.entries(value)) {
      const path = `${source}: ${section}.${id}`;
      if (!isRecord(entry)) throw new DryRunFixtureError(`${path} must be a mapping with "${one}" or "${many}"`);
      const extra = Object.keys(entry).filter((k) => k !== one && k !== many);
      if (extra.length) throw new DryRunFixtureError(`${path}: unknown key ${extra.map((k) => `"${k}"`).join(", ")} (expected "${one}" or "${many}")`);
      const hasOne = one in entry;
      const hasMany = many in entry;
      if (hasOne === hasMany) throw new DryRunFixtureError(`${path} needs exactly one of "${one}" or "${many}"`);
      if (hasMany && (!Array.isArray(entry[many]) || (entry[many] as unknown[]).length === 0)) {
        throw new DryRunFixtureError(`${path}.${many} must be a nonempty list`);
      }
      entries[id] = entry;
    }
    (out as Record<string, unknown>)[section] = entries;
  }
  return out;
}

/** Read and check a YAML or JSON fixture file. */
export function loadDryRunFixture(path: string): DryRunFixture {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new DryRunFixtureError(`dry-run fixture ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new DryRunFixtureError(`dry-run fixture ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseDryRunFixture(raw, `dry-run fixture ${path}`);
}

function pick<T>(list: T[], n: number): T {
  return list[Math.min(n, list.length - 1)]!;
}

/**
 * One dry run's stand-in provider, fixture and counters. A compile creates it
 * from `CompileOptions.dryRun` and hands the same object to its subgraphs.
 */
export class DryRun {
  readonly fixture: DryRunFixture;
  readonly provider: ProviderAdapter;
  private readonly calls = new Map<string, number>();
  private readonly opened = new Map<string, number>();

  constructor(opts: DryRunOptions = {}) {
    this.fixture = opts.fixture
      ? parseDryRunFixture(opts.fixture)
      : opts.fixturePath
        ? loadDryRunFixture(opts.fixturePath)
        : {};
    const callTools = opts.callTools === true;
    const self = this;
    this.provider = defineProvider({
      name: "mock",
      capabilities: {
        toolCalling: true,
        structuredOutput: true,
        streaming: false,
        mcp: true,
        imageInput: true,
        sandboxProfiles: true,
        thinking: THINKING_FIELDS,
      },
      run: (req, ctx) => self.answer(req, ctx, callTools),
    });
  }

  /** True when the fixture scripts this node's output. */
  hasOutput(nodeId: string): boolean {
    return this.fixture.nodes?.[nodeId] !== undefined;
  }

  /**
   * The fixture's next output for a node, or undefined when it has none. `alias`
   * is another key for the same node (a map item's `<map>[<item id>]`); it wins.
   */
  nextOutput(nodeId: string, alias?: string): { value: unknown } | undefined {
    const key = alias !== undefined && this.fixture.nodes?.[alias] !== undefined ? alias : nodeId;
    const entry = this.fixture.nodes?.[key];
    if (!entry) return undefined;
    const n = this.calls.get(key) ?? 0;
    this.calls.set(key, n + 1);
    return { value: entry.outputs ? pick(entry.outputs, n) : entry.output };
  }

  /** The fixture's next answer for a gate, or undefined when it has none. */
  nextAnswer(nodeId: string): { value: unknown } | undefined {
    const entry = this.fixture.gates?.[nodeId];
    if (!entry) return undefined;
    const n = this.opened.get(nodeId) ?? 0;
    this.opened.set(nodeId, n + 1);
    return { value: entry.answers ? pick(entry.answers, n) : entry.answer };
  }

  private async answer(req: AgentRequest, ctx: ProviderRunContext, callTools: boolean): Promise<AgentResult> {
    const steps: AgentResult["steps"] = [];
    const toolResults: Record<string, unknown> = {};
    if (callTools) {
      for (const tool of req.tools.slice(0, req.maxSteps ?? req.tools.length)) {
        ctx.emit("tool.call", { tool: tool.name });
        const args = { prompt: req.prompt };
        const result = await ctx.invokeTool(tool.name, args);
        ctx.emit("tool.result", { tool: tool.name, result });
        steps.push({ type: "tool_call", tool: tool.name, args, result });
        toolResults[tool.name] = result;
      }
    }
    const scripted = this.nextOutput(ctx.node.nodeId, mapItemAlias(ctx.node));
    const stubbed = () => stubFromSchema(req.schema, { text: req.prompt, toolResults, distinctStrings: true });
    const output = scripted
      ? req.schema && isRecord(scripted.value)
        ? deepMerge(stubbed(), scripted.value)
        : scripted.value
      : req.schema
        ? stubbed()
        : { text: req.prompt, toolResults };
    const text = typeof output === "string" ? output : JSON.stringify(output);
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUSD: 0 };
    ctx.emit("usage", usage);
    return {
      output,
      messages: [
        ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
        { role: "user" as const, content: req.prompt },
        { role: "assistant" as const, content: text },
      ],
      steps,
      usage,
      stopReason: "done",
    };
  }
}

/** `<map id>[<item id>]` for a map item whose map sets `with.id`. */
function mapItemAlias(node: unknown): string | undefined {
  const item = (node as { mapItem?: { mapId?: unknown; key?: unknown } } | undefined)?.mapItem;
  return item && typeof item.mapId === "string" && typeof item.key === "string" ? `${item.mapId}[${item.key}]` : undefined;
}

/** `over` merged into `base`: objects merge key by key, anything else (arrays included) is replaced. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isRecord(base) || !isRecord(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) out[key] = key in base ? deepMerge(base[key], value) : value;
  return out;
}

/** The dry run a compile option asks for, or undefined when it asks for none. */
export function dryRunFrom(option: boolean | DryRunOptions | DryRun | undefined): DryRun | undefined {
  if (!option) return undefined;
  if (option instanceof DryRun) return option;
  return new DryRun(option === true ? {} : option);
}
