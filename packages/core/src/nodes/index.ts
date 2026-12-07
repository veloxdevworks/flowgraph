/**
 * Register all built-in core node types with the global registry.
 */
import { registry } from "../registry.js";
import { routerNode } from "./router.js";
import { httpNode } from "./http.js";
import { functionNode } from "./function.js";
import { shellNode } from "./shell.js";
import { scriptNode } from "./script.js";
import { failNode } from "./fail.js";
import { waitNode } from "./wait.js";
import { skillNode } from "./skill.js";
import { agentNode } from "./agent.js";
import { subgraphNode } from "./subgraph.js";
import { spawnNode, awaitNode, spawnAwaitDiagnostics } from "./spawn.js";
import { mapNode } from "./map.js";
import { mcpNode } from "./mcp.js";
import { hitlNode } from "./hitl.js";
import { memoryNode } from "./memory.js";
import "../providers/ask-human.js";

// Register built-ins (idempotent — guard against double-import)
const BUILT_INS = [
  routerNode,
  httpNode,
  functionNode,
  shellNode,
  scriptNode,
  failNode,
  waitNode,
  skillNode,
  agentNode,
  subgraphNode,
  spawnNode,
  awaitNode,
  mapNode,
  mcpNode,
  hitlNode,
  memoryNode,
];
for (const node of BUILT_INS) {
  if (!registry.has(node.type)) registry.register(node);
}
registry.registerValidator("spawn-await", spawnAwaitDiagnostics, { compile: true });

/** Node types core ships; every engine has these, so placement never infers `nodeType:` for them. */
export const CORE_BUILTIN_NODE_TYPES: ReadonlySet<string> = new Set(BUILT_INS.map((n) => n.type));

/** @deprecated Use functionNode */
export const codeNode = functionNode;
/** @deprecated Use agentNode */
export const intelligentNode = agentNode;

export {
  routerNode,
  httpNode,
  functionNode,
  shellNode,
  scriptNode,
  failNode,
  waitNode,
  skillNode,
  agentNode,
  subgraphNode,
  spawnNode,
  awaitNode,
  mapNode,
  mcpNode,
  hitlNode,
  memoryNode,
};
