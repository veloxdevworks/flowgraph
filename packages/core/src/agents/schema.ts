import { z } from "zod";
import { AgentMemorySchema } from "@flowgraph/spec";

/**
 * Front-matter for a reusable agent definition (AGENT.md).
 * The markdown body is the system prompt; `memory` sets memory defaults.
 */
export const AgentFrontMatterSchema = z.object({
  apiVersion: z.literal("flowgraph/v1").optional(),
  kind: z.literal("Agent").optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  /**
   * Memory defaults for every agent node that uses this definition (recall,
   * remember, tools). A node's own `with.memory` fields override these.
   */
  memory: AgentMemorySchema.optional(),
});

export type AgentFrontMatter = z.infer<typeof AgentFrontMatterSchema>;

export interface AgentDef {
  path: string;
  frontMatter: AgentFrontMatter;
  /** Markdown body — used as the agent's system prompt. */
  body: string;
}
