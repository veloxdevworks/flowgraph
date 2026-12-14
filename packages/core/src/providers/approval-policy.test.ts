import { describe, expect, it } from "vitest";
import {
  agentApprovals,
  approvalModeFor,
  approvalPreview,
  expandApprovalPolicy,
  mcpServerCategories,
  mergeApprovalPolicies,
  parseApprovalAnswer,
  restrictedCategories,
} from "./approval-policy.js";
import { nativeToolCategory } from "../sandbox/profile.js";
import { toolApprovalClass } from "./tools.js";
import { registerTool } from "./registry.js";
import { resolveMcpConnectors } from "../runtime/mcp-host.js";
import "./ask-human.js";

describe("approval policies", () => {
  it("expands a blanket mode to every category and a map to allow elsewhere", () => {
    expect(expandApprovalPolicy("ask")).toEqual({ shell: "ask", write: "ask", read: "ask", network: "ask", computer: "ask", mcp: "ask", delegate: "ask", other: "ask" });
    const map = expandApprovalPolicy({ shell: "ask", write: "deny" });
    expect(map.shell).toBe("ask");
    expect(map.write).toBe("deny");
    expect(map.read).toBe("allow");
    expect(map.other).toBe("allow");
    expect(expandApprovalPolicy(undefined).shell).toBe("allow");
  });

  it("refuses an invalid policy", () => {
    expect(() => expandApprovalPolicy({ files: "ask" } as never)).toThrow(/invalid approval policy/);
    expect(() => mergeApprovalPolicies("maybe" as never)).toThrow(expect.objectContaining({ code: "APPROVALS_INVALID" }));
  });

  it("merges host, graph default and node per category, strictest first", () => {
    const merged = mergeApprovalPolicies({ shell: "ask", read: "deny" }, { shell: "deny", network: "ask" }, { network: "allow", write: "ask" });
    expect(restrictedCategories(merged)).toEqual(["shell", "write", "read", "network"]);
    expect(merged).toMatchObject({ shell: "deny", write: "ask", read: "deny", network: "ask", other: "allow" });
  });

  it("never lets a node loosen what the host or graph set", () => {
    expect(agentApprovals({ host: "ask", node: "allow" }).shell).toBe("ask");
    expect(agentApprovals({ graph: { shell: "deny" }, node: { shell: "allow" } }).shell).toBe("deny");
    // A blanket form expands before merging: the node's map cannot open a category.
    expect(agentApprovals({ graph: "ask", node: { read: "allow", write: "deny" } })).toMatchObject({ read: "ask", write: "deny", shell: "ask" });
  });

  it("treats the legacy with.permission: ask as a blanket ask", () => {
    expect(restrictedCategories(agentApprovals({ permission: "ask" }))).toHaveLength(8);
    expect(agentApprovals({ permission: "ask", node: { shell: "deny" } })).toMatchObject({ shell: "deny", read: "ask" });
    expect(restrictedCategories(agentApprovals({ permission: "auto" }))).toEqual([]);
    expect(restrictedCategories(agentApprovals({ permission: "deny" }))).toEqual([]);
  });

  it("gives an unknown tool the policy's mode only when every category has the same one", () => {
    expect(approvalModeFor(expandApprovalPolicy("ask"), undefined)).toBe("ask");
    expect(approvalModeFor(expandApprovalPolicy("deny"), undefined)).toBe("deny");
    expect(approvalModeFor(expandApprovalPolicy("allow"), undefined)).toBe("allow");
    expect(approvalModeFor(expandApprovalPolicy({ shell: "ask" }), undefined)).toBe("unknown");
    expect(approvalModeFor(expandApprovalPolicy("deny"), "neutral")).toBe("allow");
    expect(approvalModeFor(expandApprovalPolicy({ shell: "ask" }), "shell")).toBe("ask");
    expect(approvalModeFor(expandApprovalPolicy({ shell: "ask" }), "read")).toBe("allow");
  });

  it("previews the command, path or host a reviewer needs", () => {
    expect(approvalPreview("shell", { command: "rm -rf build" })).toEqual({ command: "rm -rf build" });
    expect(approvalPreview("write", { file_path: "/w/a.txt", content: "x" })).toEqual({ path: "/w/a.txt" });
    expect(approvalPreview("read", { path: "notes.md" })).toEqual({ path: "notes.md" });
    expect(approvalPreview("network", { url: "https://api.example.com/v1?q=1" })).toEqual({ url: "https://api.example.com/v1?q=1", host: "api.example.com" });
    expect(approvalPreview("other", { command: "x" })).toBeUndefined();
    expect(approvalPreview("shell", "ls")).toBeUndefined();
    expect(approvalPreview("shell", { command: "x".repeat(600) })!.command).toHaveLength(501);
  });

  it("approves only on true or { approved: true }, keeping a reviewer's reason", () => {
    expect(parseApprovalAnswer(true)).toEqual({ approved: true });
    expect(parseApprovalAnswer({ approved: true })).toEqual({ approved: true });
    expect(parseApprovalAnswer({ approved: false, reason: " not on prod " })).toEqual({ approved: false, reason: "not on prod" });
    for (const garbage of [false, {}, "yes", 1, null, undefined, { approved: "true" }, { ok: 1 }]) {
      expect(parseApprovalAnswer(garbage).approved).toBe(false);
    }
  });

  it("reads mcpServers categories, also from a connector reference", () => {
    expect(mcpServerCategories({ screen: { transport: "stdio", command: "x", category: "computer" }, docs: { transport: "http", url: "u" }, bad: { category: "files" } })).toEqual({ screen: "computer" });
    const resolved = resolveMcpConnectors({ mcpServers: { screen: { connector: "desk", category: "computer" } } }, { desk: { transport: "stdio", command: "desk-mcp" } });
    expect(resolved.mcpServers).toMatchObject({ screen: { transport: "stdio", command: "desk-mcp", category: "computer" } });
    expect(mcpServerCategories(resolved.mcpServers as Record<string, unknown>)).toEqual({ screen: "computer" });
  });
});

describe("tool categories", () => {
  it("classes provider-native tools by name", () => {
    expect(["Read", "NotebookRead", "Glob", "Grep", "LS"].map(nativeToolCategory)).toEqual(Array(5).fill("read"));
    expect(["Write", "Edit", "MultiEdit", "NotebookEdit"].map(nativeToolCategory)).toEqual(Array(4).fill("write"));
    expect(["Bash", "Shell"].map(nativeToolCategory)).toEqual(["shell", "shell"]);
    expect(["WebFetch", "WebSearch"].map(nativeToolCategory)).toEqual(["network", "network"]);
    expect(["Task", "Agent", "Skill", "SlashCommand"].map(nativeToolCategory)).toEqual(Array(4).fill("delegate"));
    expect(nativeToolCategory("mcp__screen__click")).toBe("mcp");
    expect(["TodoWrite", "ExitPlanMode", "BashOutput", "KillShell"].map(nativeToolCategory)).toEqual(Array(4).fill("neutral"));
    expect(nativeToolCategory("Teleport")).toBeUndefined();
    expect(nativeToolCategory("toString")).toBeUndefined();
  });

  it("classes a node's tools from registration, mapping, MCP server and kind", () => {
    registerTool({ name: "cat_test_exec", category: "shell", handler: () => ({}) });
    registerTool({ name: "cat_test_plain", handler: () => ({}) });
    expect(toolApprovalClass({ name: "cat_test_exec", kind: "function", ref: "cat_test_exec" })).toBe("shell");
    expect(toolApprovalClass({ name: "cat_test_plain", kind: "function", ref: "cat_test_plain" })).toBe("other");
    // ask_human is the human channel: never asked about.
    expect(toolApprovalClass({ name: "ask_human", kind: "function", ref: "ask_human" })).toBe("neutral");
    expect(toolApprovalClass({ name: "report_issue", kind: "function", ref: "report_issue" }, { exempt: new Set(["report_issue"]) })).toBe("neutral");
    // A builtin mapped onto a tool without a category keeps the builtin's.
    expect(toolApprovalClass({ name: "Write", kind: "function", ref: "cat_test_plain" })).toBe("write");
    expect(toolApprovalClass({ name: "Bash", kind: "builtin", ref: "Bash" })).toBe("shell");
    expect(toolApprovalClass({ name: "Teleport", kind: "builtin", ref: "Teleport" })).toBeUndefined();
    expect(toolApprovalClass({ name: "docs:search", kind: "mcp", ref: "docs/search" })).toBe("mcp");
    expect(toolApprovalClass({ name: "screen:click", kind: "mcp", ref: "screen/click" }, { mcpCategories: { screen: "computer" } })).toBe("computer");
    expect(toolApprovalClass({ name: "helper", kind: "node", ref: "helper" })).toBe("other");
    expect(toolApprovalClass({ name: "summarize", kind: "skill", ref: "./skills/summarize" })).toBe("other");
  });
});
