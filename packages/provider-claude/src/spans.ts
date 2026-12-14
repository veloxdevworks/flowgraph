/**
 * Turns the Claude Agent SDK's `query()` message stream into normalized agent
 * spans: a turn per assistant message cycle, a tool span per `tool_use` closed
 * by its `tool_result`, thinking blocks, and subagents nested under the tool
 * call that started them (`parent_tool_use_id`).
 */

import type { AgentSpanRecorder, AgentSpanUsage } from "@flowgraph/core";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** Span usage from an Anthropic `usage` block. */
export function claudeSpanUsage(u: unknown): AgentSpanUsage | undefined {
  if (!isRecord(u)) return undefined;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : undefined);
  const input = n("input_tokens");
  const output = n("output_tokens");
  if (input === undefined && output === undefined) return undefined;
  const cacheRead = n("cache_read_input_tokens");
  const cacheWrite = n("cache_creation_input_tokens");
  return {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    totalTokens: (input ?? 0) + (output ?? 0),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

/** Text of a `tool_result` block's content (a string or text blocks). */
function toolResultContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  const texts = content.filter((b) => isRecord(b) && b["type"] === "text" && typeof b["text"] === "string");
  if (texts.length === content.length) return texts.map((b) => (b as { text: string }).text).join("\n");
  return content;
}

/** The tools that start a subagent. */
const SUBAGENT_TOOLS = new Set(["Task", "Agent"]);

/** Top-level message types that are not worth a marker of their own. */
const QUIET_TYPES = new Set([
  "assistant", "user", "result", "stream_event", "system", "tool_progress", "auth_status",
  "rate_limit_event", "prompt_suggestion", "tool_use_summary", "files_persisted",
]);

interface Scope {
  /** The span turns of this agent hang under: the root, or a subagent span. */
  parent: string;
  /** The open turn, and the Anthropic message id it belongs to. */
  turn?: string | undefined;
  messageId?: string | undefined;
  turnUsage?: AgentSpanUsage | undefined;
  turns: number;
}

export interface ClaudeToolUse {
  id: string;
  name: string;
  input: unknown;
}

export class ClaudeSpanTracker {
  private readonly scopes = new Map<string, Scope>();
  private readonly tools = new Map<string, { span: string; name: string; input: unknown }>();
  private readonly subagents = new Map<string, string>();
  /** Tool names by `tool_use_id`, so results can be named. */
  readonly toolNames = new Map<string, string>();
  turns = 0;

  constructor(private readonly spans: AgentSpanRecorder) {}

  private scope(parentToolUseId: string | null | undefined): Scope {
    const key = parentToolUseId ?? "";
    let scope = this.scopes.get(key);
    if (scope) return scope;
    let parent = this.spans.rootId;
    if (parentToolUseId) {
      // First message from a subagent: open its span under the tool call that started it.
      const tool = this.tools.get(parentToolUseId);
      const span = this.spans.start("subagent", `subagent ${tool?.name ?? "agent"}`, tool?.span, {
        attrs: { "gen_ai.tool.call.id": parentToolUseId },
      });
      this.subagents.set(parentToolUseId, span);
      parent = span;
    }
    scope = { parent, turns: 0 };
    this.scopes.set(key, scope);
    return scope;
  }

  private endTurn(scope: Scope, status: "ok" | "error" | "incomplete" = "ok"): void {
    if (!scope.turn) return;
    this.spans.end(scope.turn, { status, ...(scope.turnUsage ? { usage: scope.turnUsage } : {}) });
    scope.turn = undefined;
    scope.messageId = undefined;
    scope.turnUsage = undefined;
  }

  /** Handle an `assistant` message. Returns the tool uses it starts. */
  assistant(message: Record<string, unknown>): ClaudeToolUse[] {
    const parentToolUseId = str(message["parent_tool_use_id"]) ?? null;
    const scope = this.scope(parentToolUseId);
    const body = isRecord(message["message"]) ? message["message"] : {};
    const messageId = str(body["id"]);
    // Several assistant messages can share one Anthropic message (one per content block).
    if (!scope.turn || (messageId && messageId !== scope.messageId)) {
      this.endTurn(scope);
      scope.turns++;
      this.turns++;
      const requestId = str(message["request_id"]);
      scope.turn = this.spans.start("turn", `turn ${scope.turns}`, scope.parent, {
        attrs: {
          "flowgraph.turn.index": scope.turns - 1,
          ...(messageId ? { "gen_ai.response.id": messageId } : {}),
          ...(requestId ? { "claude.request_id": requestId } : {}),
          ...(str(body["model"]) ? { "gen_ai.response.model": str(body["model"]) } : {}),
        },
      });
      scope.messageId = messageId;
    }
    const usage = claudeSpanUsage(body["usage"]);
    if (usage) scope.turnUsage = usage;
    if (str(body["stop_reason"])) this.spans.annotate(scope.turn, { "gen_ai.response.finish_reasons": str(body["stop_reason"]) });

    const uses: ClaudeToolUse[] = [];
    const content = Array.isArray(body["content"]) ? body["content"] : [];
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block["type"] === "thinking" || block["type"] === "redacted_thinking") {
        const text = str(block["thinking"]);
        this.spans.point("thinking", "thinking", scope.turn, {
          ...(text ? { content: { text } } : {}),
          ...(block["type"] === "redacted_thinking" ? { attrs: { "claude.thinking.redacted": true } } : {}),
        });
      } else if (block["type"] === "tool_use" || block["type"] === "server_tool_use" || block["type"] === "mcp_tool_use") {
        const id = str(block["id"]);
        const name = str(block["name"]) ?? "tool";
        if (!id || this.tools.has(id)) continue;
        const span = this.spans.start("tool", `tool ${name}`, scope.turn, {
          attrs: {
            "gen_ai.tool.name": name,
            "gen_ai.tool.call.id": id,
            ...(SUBAGENT_TOOLS.has(name) ? { "flowgraph.tool.subagent": true } : {}),
          },
        });
        this.tools.set(id, { span, name, input: block["input"] });
        this.toolNames.set(id, name);
        uses.push({ id, name, input: block["input"] });
      }
    }
    return uses;
  }

  /** Handle a `tool_result` block (in a `user` message). Returns the tool's name. */
  toolResult(block: Record<string, unknown>): { name: string; result: unknown; isError: boolean } {
    const id = str(block["tool_use_id"]) ?? "";
    const tool = this.tools.get(id);
    const name = tool?.name ?? this.toolNames.get(id) ?? "tool";
    const result = toolResultContent(block["content"]);
    const isError = block["is_error"] === true;
    // A subagent's work ends with the tool call that started it.
    const subagent = this.subagents.get(id);
    if (subagent) {
      const scope = this.scopes.get(id);
      if (scope) this.endTurn(scope);
      this.spans.end(subagent, {
        status: isError ? "error" : "ok",
        attrs: { "flowgraph.turns": scope?.turns ?? 0 },
      });
      this.subagents.delete(id);
      this.scopes.delete(id);
    }
    if (tool) {
      this.spans.end(tool.span, {
        status: isError ? "error" : "ok",
        ...(isError ? { error: typeof result === "string" ? result.slice(0, 500) : "tool error" } : {}),
        content: {
          ...(tool.input !== undefined ? { args: tool.input } : {}),
          ...(result !== undefined ? { result } : {}),
        },
      });
      this.tools.delete(id);
    }
    return { name, result, isError };
  }

  /** Handle a `system` message or another non-assistant type. */
  other(message: Record<string, unknown>): void {
    const type = str(message["type"]) ?? "unknown";
    if (type === "system") {
      const subtype = str(message["subtype"]);
      const parent = this.scope(str(message["parent_tool_use_id"]) ?? null);
      if (subtype === "init") {
        this.spans.annotate(this.spans.rootId, {
          ...(str(message["session_id"]) ? { "claude.session_id": str(message["session_id"]) } : {}),
          ...(str(message["model"]) ? { "gen_ai.response.model": str(message["model"]) } : {}),
        });
      } else if (subtype === "compact_boundary") {
        const meta = isRecord(message["compact_metadata"]) ? message["compact_metadata"] : {};
        this.spans.point("compaction", "compaction", parent.turn ?? parent.parent, {
          attrs: {
            ...(str(meta["trigger"]) ? { "claude.compact.trigger": str(meta["trigger"]) } : {}),
            ...(typeof meta["pre_tokens"] === "number" ? { "claude.compact.pre_tokens": meta["pre_tokens"] } : {}),
            ...(typeof meta["post_tokens"] === "number" ? { "claude.compact.post_tokens": meta["post_tokens"] } : {}),
          },
          ...(typeof meta["duration_ms"] === "number" ? { durationMs: meta["duration_ms"] } : {}),
        });
      } else if (subtype === "task_started" || subtype === "task_notification") {
        const status = str(message["status"]);
        const text = str(message["description"]) ?? str(message["summary"]);
        this.spans.point("marker", subtype === "task_started" ? "task started" : `task ${status ?? "done"}`, parent.turn ?? parent.parent, {
          attrs: {
            "flowgraph.marker": subtype,
            ...(str(message["task_id"]) ? { "claude.task_id": str(message["task_id"]) } : {}),
            ...(str(message["tool_use_id"]) ? { "gen_ai.tool.call.id": str(message["tool_use_id"]) } : {}),
          },
          ...(text ? { content: { text } } : {}),
        });
      }
      return;
    }
    if (!QUIET_TYPES.has(type)) {
      // A message type newer than this adapter: keep it as a marker.
      this.spans.point("marker", type, undefined, { attrs: { "flowgraph.marker": type } });
    }
  }

  /** Close every open turn (the call ended). Open tools and subagents are closed by the recorder. */
  closeTurns(status: "ok" | "error" | "incomplete" = "ok"): void {
    for (const scope of this.scopes.values()) this.endTurn(scope, status);
  }
}
