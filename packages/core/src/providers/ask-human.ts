/**
 * Built-in `ask_human` tool — lets intelligent agents ask clarifying questions.
 */

import { z } from "zod";
import { registerTool } from "./registry.js";
import type { NodeRunContext } from "../context.js";
import { interruptUntilValid } from "../runtime/resume-validation.js";

const askSchema = z.object({
  question: z.string().min(1),
  justification: z.string().trim().min(1),
  choices: z.array(z.string()).optional(),
});

const question = { type: "string", description: "The question to ask the human" };
const choices = {
  type: "array",
  items: { type: "string" },
  description: "Optional multiple-choice options",
};

// An interrupted agent replays the exact request (including its tool schema).
// Retain this descriptor for requests started before justification was required.
export const legacyAskHuman = {
  description: "Ask the human operator a clarifying question and wait for their answer. " +
    "Use when the task is ambiguous or missing required information.",
  schema: { type: "object", properties: { question, choices }, required: ["question"] },
};

export const askHumanTool = {
  name: "ask_human",
  sandbox: "none" as const,
  category: "other" as const,
  // It is the human channel: asking a reviewer to approve a question to them adds nothing.
  approval: "exempt" as const,
  description: "Check the available context first. Ask the operator only when their answer would materially change the next step. " +
    "Briefly explain the missing or conflicting information and how the answer will affect your work.",
  schema: {
    type: "object",
    properties: {
      question,
      choices,
      justification: {
        type: "string",
        minLength: 1,
        description: "In one or two sentences, identify the missing or conflicting information and explain what the answer changes.",
      },
    },
    required: ["question", "justification"],
  },
  handler: (args: unknown, ctx: NodeRunContext) => askHuman(args, ctx),
};

registerTool(askHumanTool);

export function askHuman(args: unknown, ctx: NodeRunContext, legacy = false): { answer: string } {
  const raw = (args ?? {}) as Record<string, unknown>;
  const input = {
    question: typeof raw.question === "string" ? raw.question : raw.prompt,
    choices: raw.choices,
    justification: raw.justification,
  };
  const { question, choices, justification } = legacy
    ? askSchema.partial({ justification: true }).parse({
        question: input.question,
        choices: Array.isArray(input.choices) ? input.choices : undefined,
      })
    : askSchema.parse(input);
  const hasChoices = Array.isArray(choices) && choices.length > 0;
  const answer = interruptUntilValid(ctx, {
    reason: question,
    kind: hasChoices ? "choice" : "question",
    data: { question, choices, ...(justification ? { justification } : {}) },
  }, resume => {
    const value = resume && typeof resume === "object" ? (resume as { choice?: unknown; answer?: unknown }).choice ?? (resume as { answer?: unknown }).answer : resume;
    if (hasChoices) {
      if (typeof value === "string" && choices.includes(value)) return value;
      const index = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
      if (Number.isInteger(index) && index >= 1 && index <= choices.length) return choices[index - 1]!;
      throw new Error(`Choose one of: ${choices.join(", ")}, or a one-based index.`);
    }
    if ((typeof value === "string" && value.trim()) || typeof value === "number") return String(value);
    throw new Error("A non-empty answer is required.");
  }, {});
  return { answer };
}
