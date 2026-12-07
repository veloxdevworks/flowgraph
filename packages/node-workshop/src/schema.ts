import { z } from "zod";
import { soleTemplateExpr } from "@flowgraph/expr";
import { BaseWithSchema, ContractSchemaSchema, DurationSchema, FormUiSchema, HitlRouteSchema } from "@flowgraph/spec";

export const WorkshopAgendaItemSchema = z.union([
  z.string(),
  z.object({
    id: z.string().optional(),
    title: z.string(),
    description: z.string().optional(),
  }),
]);

/** A string that is exactly one `{{ expr }}` (whitespace around it is fine). */
export const WorkshopAgendaTemplateSchema = z.string().refine((v) => soleTemplateExpr(v) !== undefined, {
  message:
    'agenda given as a string must be exactly one template such as "{{ state.questions }}", with no text around the {{ }}',
});

export const WorkshopVoiceSchema = z.object({
  /** Voice provider key: xai | openai */
  provider: z.string().optional(),
  model: z.string().optional(),
  voice: z.string().optional(),
});

export const WorkshopFacilitatorModelSchema = z
  .object({
    /** Text model vendor the client should use to facilitate: anthropic | openai | xai. Not the voice provider. */
    provider: z.string().min(1),
    /** Model id at that vendor. */
    model: z.string().min(1),
  })
  .strict();

export const WorkshopLimitsSchema = z.object({
  maxMinutes: z.number().positive().optional(),
  maxTurns: z.number().int().positive().optional(),
});

export const WorkshopWithSchema = BaseWithSchema.extend({
  /** Interrupt reason / opening recap shown to the human. */
  message: z.string().optional(),
  /**
   * Re-prompt budget for answers that fail validation (schema / decision / choice).
   * The interrupt is re-issued with `validationError` until this many answers were
   * rejected; then the run fails but the interrupt stays pending. Default 3.
   */
  maxResumeAttempts: z.number().int().positive().optional(),
  /**
   * Agenda items the facilitator must cover. Strings or { id, title, description }, or a
   * single whole-value template (`"{{ state.questions }}"`) that must render to such an
   * array. Text around the `{{ }}` is rejected, since that renders a string.
   */
  agenda: z.union([z.array(WorkshopAgendaItemSchema), WorkshopAgendaTemplateSchema]).optional(),
  /** JSON Schema (draft-07) for the structured output the session must produce. */
  schema: ContractSchemaSchema.optional(),
  /** Form presentation hints for the fallback form; not part of the schema. */
  ui: FormUiSchema.optional(),
  /** Primed research / packet from a prior prepare node (string or object). */
  context: z.union([z.string(), z.record(z.unknown())]).optional(),
  /** System prompt for the facilitator (voice or text). */
  facilitator: z.string().optional(),
  /**
   * Which text model a client should use to run the facilitator chat. A hint copied onto
   * the interrupt: the engine never calls it, and API keys stay with the host (the CLI reads
   * `ANTHROPIC_API_KEY` etc.; `FLOWGRAPH_WORKSHOP_MODEL` overrides this). Distinct from
   * `voice`, which only hints at speech.
   */
  facilitatorModel: WorkshopFacilitatorModelSchema.optional(),
  voice: WorkshopVoiceSchema.optional(),
  /** Optional git diff at interrupt time (same shape as hitl). */
  diff: z
    .object({
      cwd: z.string().optional(),
      base: z.string().optional(),
      paths: z.array(z.string()).optional(),
      before: z.string().optional(),
      after: z.string().optional(),
    })
    .optional(),
  artifacts: z.array(z.string()).optional(),
  limits: WorkshopLimitsSchema.optional(),
  /** Headless / no-mic fallback: form | text | json. Default form. */
  fallback: z.union([z.literal("form"), z.literal("text"), z.literal("json")]).optional().default("form"),
  /**
   * Accept an unfinished output when the session ends early (`endedReason` of
   * human_ended, timeout or skipped). The node then writes `complete: false`, so
   * later nodes can route on it. Property types are still checked. Default false.
   */
  allowPartial: z.boolean().optional(),
  /**
   * A session that ends `completed` must have covered every agenda item (`coverage[id]`
   * truthy). Early ends (`allowPartial`) are exempt. Default false.
   */
  requireCoverage: z.boolean().optional(),
  /**
   * Keep the transcript in the node result (`keep`, default) or drop it (`omit`) so long
   * sessions do not bloat checkpointed state.
   */
  transcript: z.union([z.literal("keep"), z.literal("omit")]).optional(),
  /**
   * How long the gate may wait for a session. Unlike `limits.maxMinutes` (a client-side
   * session timer), this is stored on the interrupt as `deadlineAt` and enforced by the
   * host through `sweepGates()` / `getState()` / `resume()`. A timed-out workshop ends
   * with `endedReason: "timeout"`, `complete: false`; it needs `allowPartial` or
   * `routes.timeout`, otherwise the node fails with `WORKSHOP_TIMED_OUT`.
   */
  timeout: DurationSchema.optional(),
  /** Reminder offsets from when the gate opened (each before `timeout`); see hitl `remind`. */
  remind: z.array(DurationSchema).optional(),
  /** `timeout`: the node to go to when the gate expires. Other endings follow ordinary edges. */
  routes: z.object({ timeout: HitlRouteSchema }).strict().optional(),
});

export type WorkshopWith = z.infer<typeof WorkshopWithSchema>;
