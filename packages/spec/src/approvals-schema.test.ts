import { describe, expect, it } from "vitest";
import { ApprovalPolicySchema, ConfigSchema, McpServerSchema, NodeSpecSchema, TOOL_CATEGORIES, ToolCategorySchema } from "./index.js";

describe("approvals", () => {
  it("lists the tool categories", () => {
    expect(TOOL_CATEGORIES).toEqual(["shell", "write", "read", "network", "computer", "mcp", "delegate", "other"]);
    expect(ToolCategorySchema.safeParse("files").success).toBe(false);
  });

  it.each(["allow", "ask", "deny"])("accepts the blanket form %s", (mode) => {
    expect(ApprovalPolicySchema.parse(mode)).toBe(mode);
  });

  it("accepts a partial map of categories", () => {
    expect(ApprovalPolicySchema.parse({ shell: "ask", write: "deny" })).toEqual({ shell: "ask", write: "deny" });
    expect(ApprovalPolicySchema.parse({})).toEqual({});
  });

  it.each([
    "yes",
    { files: "ask" },
    { shell: "maybe" },
    { shell: { mode: "ask", except: ["ls"] } },
    ["ask"],
  ])("rejects %j", (policy) => {
    expect(ApprovalPolicySchema.safeParse(policy).success).toBe(false);
  });

  it("sits on a node beside sandbox and under config.defaults", () => {
    expect(NodeSpecSchema.safeParse({ id: "a", type: "agent", approvals: { shell: "ask" } }).success).toBe(true);
    expect(NodeSpecSchema.safeParse({ id: "a", type: "agent", approvals: { network: "never" } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ defaults: { approvals: "ask" } }).success).toBe(true);
    expect(ConfigSchema.safeParse({ defaults: { approvals: { bogus: "ask" } } }).success).toBe(false);
  });

  it("lets an mcpServers entry name the category of its tools", () => {
    expect(McpServerSchema.safeParse({ transport: "stdio", command: "x", category: "computer" }).success).toBe(true);
    expect(McpServerSchema.safeParse({ transport: "http", url: "https://x", category: "network" }).success).toBe(true);
    expect(McpServerSchema.safeParse({ connector: "screen", category: "computer" }).success).toBe(true);
    expect(McpServerSchema.safeParse({ connector: "screen", category: "screen" }).success).toBe(false);
  });
});
