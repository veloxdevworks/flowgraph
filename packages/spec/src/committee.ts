import { z } from "zod";
import type { GraphSpec, NodeSpec } from "./schema.js";

const model = z.object({ provider: z.string().trim().min(1), model: z.string().trim().min(1) });
const candidate = model.extend({
  role: z.string().optional(),
  family: z.string().trim().min(1).optional(),
  pinned: z.boolean().optional(),
});

const configSchema = z.object({
  prompt: z.string().trim().min(1),
  context: z.string().optional(),
  rubric: z.string().optional(),
  selection: z.enum(["auto", "supervisor", "manual"]).optional(),
  candidates: z.array(candidate).min(2),
  supervisor: model,
  size: z.number().int().min(2).optional(),
  minimumResponses: z.number().int().min(2).optional(),
}).superRefine((config, ctx) => {
  const pinned = config.candidates.filter(c => c.pinned).length;
  const size = panelSize(config);
  const pairs = config.candidates.map(c => JSON.stringify([c.provider, c.model]));
  const error = (message: string) => ctx.addIssue({ code: "custom", message });
  if (new Set(pairs).size !== pairs.length) error("Each Committee candidate needs a distinct provider/model pair.");
  if (config.selection === "manual" && config.size !== undefined && size !== config.size)
    error("Manual selection uses every listed member. Set size to the member count or omit it.");
  if (size > config.candidates.length) error("Committee size exceeds the eligible model count.");
  if (pinned > size) error("More members are pinned than the configured Committee size.");
  if ((config.minimumResponses ?? size) > size) error("Minimum responses exceeds the Committee size.");
});

function panelSize(config: { selection?: string | undefined; size?: number | undefined; candidates: { pinned?: boolean | undefined }[] }): number {
  if (config.selection === "manual") return config.candidates.length;
  return config.size ?? Math.min(config.candidates.length, Math.max(3, config.candidates.filter(c => c.pinned).length));
}

export type CommitteeConfig = z.infer<typeof configSchema>;
export type CommitteeMember = z.infer<typeof candidate>;

/** Returns the saved authoring settings for a generated Committee child. */
export function readCommitteeConfig(graph: GraphSpec | undefined): CommitteeConfig | undefined {
  if (graph?.metadata.labels?.preset !== "committee") return undefined;
  const parsed = configSchema.safeParse(graph.config?.vars?.committee);
  return parsed.success ? parsed.data : undefined;
}

interface Seat extends CommitteeMember { id: string; }

function autoPanel(roster: Seat[], size: number): Seat[] {
  const selected = roster.filter(seat => seat.pinned);
  const remaining = roster.filter(seat => !seat.pinned);
  const family = (seat: Seat) => seat.family ?? seat.provider;
  const represented = new Set(selected.map(family));
  // The author orders candidates by preference. Give each family a seat first.
  for (const seat of remaining) {
    if (selected.length === size) break;
    if (represented.has(family(seat))) continue;
    selected.push(seat);
    represented.add(family(seat));
  }
  return [...selected, ...remaining.filter(seat => !selected.includes(seat))].slice(0, size);
}

const task = "Task\n{{ state.prompt }}\n\nContext\n{{ state.context }}\n\nCriteria\n{{ state.rubric }}";
const text = { type: "string", minLength: 1, pattern: "\\S" };
function objectSchema(properties: Record<string, unknown>) {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

const expr = (expression: string) => `{{ ${expression} }}`;
const rosterRef = (seat: Seat) => `config.vars.committeeRoster.${seat.id}`;
const replyChannel = (seat: Seat) => `reply_${seat.id}`;

/** Create an ordinary, editable graph using only the built-in agent, router and fail nodes. */
export function createCommitteeGraph(input: CommitteeConfig): GraphSpec {
  const config = configSchema.parse(input);
  const mode = config.selection ?? "auto";
  const size = panelSize(config);
  const minimum = config.minimumResponses ?? size;
  const roster = config.candidates.map((c, i) => ({ ...c, id: `member${i + 1}` }));
  const pinned = roster.filter(c => c.pinned);
  const selector = mode === "supervisor" && pinned.length < size;
  const members = mode === "manual" || selector ? roster : autoPanel(roster, size);
  const available = roster.filter(c => !c.pinned);
  const openings = size - pinned.length;
  const nodes: NodeSpec[] = [];
  const edges: GraphSpec["edges"] = [];

  if (selector) {
    nodes.push({
      id: "select-panel", type: "agent", name: "Select the panel", ...config.supervisor,
      with: {
        system: "Select eligible committee members for the task. Explain the choice and give each member a focus in the brief.",
        prompt: `${task}\n\nCandidate IDs, models, roles and pins\n{{ config.vars.committeeRoster }}\n\nPinned members already have seats. Select exactly ${openings} additional IDs.`,
        schema: objectSchema({
          selected: { type: "array", items: { type: "string", enum: available.map(s => s.id) }, minItems: openings, maxItems: openings, uniqueItems: true },
          brief: text,
        }),
        output: { to: "selectionPlan" },
      },
    });
    edges.push({ from: "START", to: "select-panel" }, { from: "select-panel", to: "dispatch" });
  } else {
    edges.push({ from: "START", to: "dispatch" });
  }

  const reason = selector ? "state.selectionPlan.brief"
    : mode === "manual" ? "'Author-selected panel.'"
    : "'Pinned members first, then eligible members in preference order with family diversity.'";
  // Keep each per-member expression bounded even for a large eligible catalog.
  const perMember = (project: (seat: Seat) => string) =>
    Object.fromEntries(members.map(seat => [seat.id, expr(project(seat))]));
  const collected = "flatten(values(input))";
  nodes.push({
    id: "dispatch", type: "router", name: "Convene the committee",
    input: perMember(seat => selector && !seat.pinned
      ? `includes(state.selectionPlan.selected, '${seat.id}') ? [${rosterRef(seat)}] : []`
      : `[${rosterRef(seat)}]`),
    with: {
      mode: "rules", match: "allMatches",
      routes: [
        ...members.map(s => ({ name: s.id, when: expr(`len(input.${s.id}) > 0`), to: s.id })),
        { default: true, to: "empty-panel" },
      ],
      output: { map: {
        selectedIds: "{{ result == 'empty-panel' ? [] : result }}",
        panel: expr(`{ members: ${collected}, supervisor: config.vars.committee.supervisor, reason: ${reason} }`),
        // A loop, checkpoint continuation or new input must start with fresh responses.
        ...Object.fromEntries(members.map(s => [replyChannel(s), "{{ null }}"])),
      } },
    },
  }, {
    id: "empty-panel", type: "fail", name: "Empty panel",
    with: { reason: "Committee dispatch selected no members." },
  });
  for (const seat of members) {
    const ref = rosterRef(seat);
    nodes.push({
      id: seat.id, name: `${seat.model} (${seat.provider})`, type: "agent", provider: seat.provider, model: seat.model,
      ...(minimum < size ? { on: { error: "continue" as const } } : {}),
      with: {
        system: "Provide an independent assessment of the task. Use the criteria to evaluate options or review the supplied work. Explain evidence, assumptions and material objections.",
        prompt: `${task}\n\nYour seat\n${expr(ref)}${selector ? "\n\nPanel brief\n{{ state.selectionPlan.brief }}" : ""}`,
        schema: objectSchema({ assessment: text }),
        output: { map: { [replyChannel(seat)]: expr(`merge(${ref}, result)`) } },
      },
    });
    edges.push({ from: seat.id, to: "check-responses" });
  }

  nodes.push({
    id: "check-responses", type: "router", name: "Check responses",
    input: perMember(seat =>
      `includes(state.selectedIds, '${seat.id}') && !state.${replyChannel(seat)} ? [${rosterRef(seat)}] : []`),
    with: {
      mode: "rules", routes: [
        { name: "ready", when: expr(`len(state.selectedIds) - len(${collected}) >= ${minimum}`), to: "synthesize" },
        { name: "insufficient", default: true, to: "insufficient-responses" },
      ],
      output: { map: { missingMembers: expr(collected) } },
    },
  }, {
    id: "insufficient-responses", type: "fail", name: "Insufficient responses",
    with: { reason: `Committee received {{ len(state.selectedIds) - len(state.missingMembers) }} of {{ len(state.selectedIds) }} selected responses and requires ${minimum}. Missing members: {{ state.missingMembers }}` },
  }, {
    id: "synthesize", type: "agent", name: "Synthesize the decision", ...config.supervisor,
    input: perMember(seat => `state.${replyChannel(seat)} ? [state.${replyChannel(seat)}] : []`),
    with: {
      system: "Answer the original task using the committee's independent assessments as evidence. Evaluate trade-offs and preserve material minority objections. Use unresolved when a remaining disagreement or evidence gap prevents a defensible answer. Acknowledge missing responses.",
      prompt: task + `\n\nPanel\n{{ state.panel }}\n\nIndependent assessments\n${expr(collected)}\n\nMissing members\n{{ state.missingMembers }}`,
      schema: objectSchema({
        answer: text, status: { type: "string", enum: ["resolved", "unresolved"] },
        disagreements: { type: "array", items: text },
      }),
      output: { map: {
        responses: expr(collected),
        result: expr(`merge(result, { panel: state.panel, responses: ${collected}, missingMembers: state.missingMembers })`),
      } },
    },
  });
  edges.push({ from: "synthesize", to: "END" });

  return {
    apiVersion: "flowgraph/v1", kind: "Graph",
    metadata: { name: "committee", labels: { preset: "committee" } },
    config: { vars: { committee: config, committeeRoster: Object.fromEntries(roster.map(s => [s.id, s])) } },
    state: { channels: {
      prompt: { type: "string", default: config.prompt }, context: { type: "any", default: config.context ?? "" },
      rubric: { type: "string", default: config.rubric ?? "" }, result: { type: "object" },
      ...(selector ? { selectionPlan: { type: "object" as const } } : {}),
      panel: { type: "object" }, selectedIds: { type: "array" }, responses: { type: "array" }, missingMembers: { type: "array" },
      ...Object.fromEntries(members.map(s => [replyChannel(s), { type: "object" as const }])),
    } },
    nodes, edges,
  };
}
