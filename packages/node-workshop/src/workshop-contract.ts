/**
 * Workshop session contract: the interrupt payload a `workshop` node raises
 * (`interrupt.payload.data`) and the resume value a client sends back.
 *
 * Single source of truth shared by @flowgraph/core (producer) and
 * @flowgraph/workshop-session (client). Types only; no runtime code.
 */

export type WorkshopAgendaItem = {
  id: string;
  title: string;
  description?: string | undefined;
};

export type WorkshopVoiceHints = {
  provider?: string | undefined;
  model?: string | undefined;
  voice?: string | undefined;
};

/** Text model a client should use for the facilitator chat (`with.facilitatorModel`). A hint; the engine never calls it. */
export type WorkshopFacilitatorModel = {
  provider: string;
  model: string;
};

export type WorkshopLimits = {
  maxMinutes?: number | undefined;
  maxTurns?: number | undefined;
};

/** `with.diff` resolved at interrupt time. */
export type WorkshopDiff =
  | { before: string; after: string }
  | { cwd: string; base?: string | undefined; patch: string; truncated?: boolean | undefined }
  | { cwd: string; error: string };

/** Presentation hints for a form, keyed by top-level schema property. */
export type WorkshopFormUi = {
  order?: string[] | undefined;
  fields?:
    | Record<
        string,
        {
          label?: string | undefined;
          placeholder?: string | undefined;
          help?: string | undefined;
          widget?: "text" | "textarea" | "password" | "select" | "radio" | "checkbox" | undefined;
        }
      >
    | undefined;
};

/** Interrupt payload (`payload.data`) the engine sends to a workshop client. */
export type WorkshopContract = {
  mode: "workshop";
  agenda: WorkshopAgendaItem[];
  fallback: "form" | "text" | "json";
  /** JSON Schema (draft-07) the output must satisfy. */
  schema?: Record<string, unknown> | undefined;
  /** Form presentation hints (labels, placeholders, widgets, field order); not part of the schema. */
  ui?: WorkshopFormUi | undefined;
  /** A session ended early (`human_ended` / `timeout` / `skipped`) may resume with an unfinished output. */
  allowPartial?: boolean | undefined;
  /** A `completed` session must cover every agenda item. */
  requireCoverage?: boolean | undefined;
  context?: unknown;
  facilitator?: string | undefined;
  voice?: WorkshopVoiceHints | undefined;
  /** Graph-declared facilitator model; a client uses it unless its own configuration overrides it. */
  facilitatorModel?: WorkshopFacilitatorModel | undefined;
  limits?: WorkshopLimits | undefined;
  /** `with.timeout`, and when the gate expires (ISO). Enforced by the host's sweep, not the client. */
  timeout?: string | undefined;
  deadlineAt?: string | undefined;
  /** `with.remind` as ISO times, earliest first. */
  remindAt?: string[] | undefined;
  /** Rendered `with.artifacts` references (paths / URLs). */
  artifactRefs?: string[] | undefined;
  diff?: WorkshopDiff | undefined;
  /** Human-readable diff summary (absent when the diff failed; see `diff.error`). */
  diffStat?: string | undefined;
  /** Set when the previous answer was rejected (re-prompt). */
  validationError?: string | undefined;
  attempt?: number | undefined;
  maxAttempts?: number | undefined;
  exhausted?: boolean | undefined;
};

export type WorkshopTranscriptTurn = {
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  at?: string | undefined;
};

/** Resume value a client sends (`{ output, transcript?, coverage?, endedReason? }`). */
export type WorkshopResume = {
  output: Record<string, unknown>;
  transcript: WorkshopTranscriptTurn[];
  coverage: Record<string, boolean | string>;
  endedReason: string;
};

/** What the node writes to state: the resume, plus whether `output` satisfies the schema. */
export type WorkshopResult = WorkshopResume & {
  complete: boolean;
  /** Set when the gate's `timeout` passed before a session ended (`endedReason: "timeout"`). */
  timedOut?: true;
};
