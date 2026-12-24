import { z } from "zod";
import { AgentMemorySchema, AgentWithSchema } from "@flowgraph/spec";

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
  // A node's own notes belong to the node, not to every node using the agent.
  memory: AgentMemorySchema.omit({ node: true }).optional(),
  /** What the agent expects as input, in a sentence or two (shown in the library and the try-it panel). */
  input: z.string().optional(),
  /** Default provider (a `providers:` name). A node's `provider` overrides it. */
  provider: z.string().min(1).optional(),
  /** Default model. A node's `model` overrides it; it wins over the provider's model like a node model does. */
  model: z.string().min(1).optional(),
  /** Default reasoning control. A node's `with.thinking` replaces it as a whole. */
  thinking: AgentWithSchema.shape.thinking,
  /** Default tools. A node's `with.tools` replaces the list. */
  tools: AgentWithSchema.shape.tools,
  /** Default output schema. A node's `with.schema` replaces it. */
  schema: AgentWithSchema.shape.schema,
  /**
   * The sandbox profile this agent must run under (a graph `sandboxes` name).
   * Sandboxes are fixed before the agent loads, so this is a requirement lint
   * checks, not a default: a node using the agent must set `sandbox` to it.
   */
  sandbox: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]*$/, "a sandbox profile name starts with a letter").optional(),
});

export type AgentFrontMatter = z.infer<typeof AgentFrontMatterSchema>;

export interface AgentDef {
  path: string;
  frontMatter: AgentFrontMatter;
  /** Markdown body — used as the agent's system prompt. */
  body: string;
}
