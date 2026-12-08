import { describe, it, expect } from "vitest";
import * as os from "node:os";
import type { GraphSpec } from "@flowgraph/spec";
import { GraphSpecSchema } from "@flowgraph/spec";
import { compileGraph } from "./compiler.js";
import { validateSpec } from "./loader.js";
import type { McpHub } from "./mcp/types.js";
import type { ProviderAdapter } from "./providers/types.js";
import { mcpHostDiagnostics, resolveMcpConnectors, unresolvedMcpConnectors } from "./runtime/mcp-host.js";
import { assertSandboxMcp, mcpGrantMatches, resolveSandboxProfile, SandboxDeniedError } from "./sandbox/profile.js";

function graph(nodes: unknown[], extra: Record<string, unknown> = {}): GraphSpec {
  const ids = (nodes as Array<{ id: string }>).map((n) => n.id);
  const edges = [{ from: "START", to: ids[0] }, ...ids.slice(1).map((id, i) => ({ from: ids[i], to: id })), { from: ids.at(-1), to: "END" }];
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "mcp" },
    runtime: { checkpoint: { enabled: false }, workspace: os.tmpdir() },
    nodes,
    edges,
    ...extra,
  } as unknown as GraphSpec;
}

const codes = (diags: Array<{ code: string }>) => diags.map((d) => d.code);

describe("connector references in mcpServers", () => {
  it("parse { connector } entries and reject extra keys", () => {
    expect(GraphSpecSchema.safeParse(graph([{ id: "a", type: "mcp", with: { server: "jira", tool: "x" } }], { mcpServers: { jira: { connector: "atlassian" } } })).success).toBe(true);
    expect(GraphSpecSchema.safeParse(graph([{ id: "a", type: "mcp", with: { server: "jira", tool: "x" } }], { mcpServers: { jira: { connector: "atlassian", url: "https://x" } } })).success).toBe(false);
  });

  it("warn when a graph server shadows a connector, and accept an explicit reference", () => {
    const shadow = graph([{ id: "a", type: "mcp", with: { server: "atlassian", tool: "x" } }], {
      mcpServers: { atlassian: { transport: "http", url: "https://mcp.example.com" } },
    });
    const d = mcpHostDiagnostics(shadow, { connectors: ["atlassian"], hostName: "Flowgraph Desktop" });
    expect(d).toEqual([expect.objectContaining({ severity: "warning", code: "MCP_SERVER_SHADOWS_CONNECTOR", path: "mcpServers.atlassian" })]);
    expect(d[0]!.message).toContain("atlassian: { connector: atlassian }");

    const explicit = graph([{ id: "a", type: "mcp", with: { server: "jira", tool: "x" } }], { mcpServers: { jira: { connector: "atlassian" } } });
    expect(mcpHostDiagnostics(explicit, { connectors: ["atlassian"], hostName: "Flowgraph Desktop" })).toEqual([]);
  });

  it("flag a connector the host does not have", () => {
    const spec = graph([{ id: "a", type: "mcp", with: { server: "jira", tool: "x" } }], { mcpServers: { jira: { connector: "atlassian" } } });
    expect(codes(mcpHostDiagnostics(spec, { hostName: "flowgraph CLI" }))).toEqual(["MCP_CONNECTOR_UNKNOWN"]);
    expect(codes(mcpHostDiagnostics(spec, { connectors: ["github"], hostName: "Flowgraph Desktop" }))).toEqual(["MCP_CONNECTOR_UNKNOWN"]);
  });

  it("flag an mcp reference that names neither a graph server nor a connector", () => {
    const spec = graph([
      { id: "agent", type: "agent", with: { prompt: "hi", tools: [{ mcp: "atlassian" }] } },
      { id: "call", type: "mcp", with: { server: "browser", tool: "open" } },
      { id: "m", type: "map", with: { over: "{{ [1] }}", as: "it", node: { type: "mcp", with: { server: "nope", tool: "x" } } } },
    ]);
    const cli = mcpHostDiagnostics(spec, { hostName: "flowgraph CLI" });
    expect(cli.map((d) => [d.code, d.path])).toEqual([
      ["MCP_SERVER_UNKNOWN", "nodes.agent.with.tools.0.mcp"],
      ["MCP_SERVER_UNKNOWN", "nodes.call.with.server"],
      ["MCP_SERVER_UNKNOWN", "nodes.m.with.node.with.server"],
    ]);
    // On a host with those connectors, only the unknown one is left.
    const desktop = mcpHostDiagnostics(spec, { connectors: ["atlassian", "browser"], hostName: "Flowgraph Desktop" });
    expect(desktop.map((d) => d.path)).toEqual(["nodes.m.with.node.with.server"]);
  });

  it("warn on a sandbox grant for an unknown server", () => {
    const spec = graph([{ id: "a", type: "mcp", sandbox: { mcp: ["atlassian", "ghost:read*"] }, with: { server: "atlassian", tool: "x" } }]);
    const d = mcpHostDiagnostics(spec, { connectors: ["atlassian"], hostName: "Flowgraph Desktop" });
    expect(d.map((x) => [x.code, x.path])).toEqual([["SANDBOX_MCP_UNKNOWN", "nodes.a.sandbox.mcp.1"]]);
  });

  it("resolve connector references, keeping graph definitions first", () => {
    const connectors = {
      atlassian: { transport: "http", url: "https://connector.example.com" },
      github: { transport: "stdio", command: "gh-mcp" },
    };
    const spec = {
      mcpServers: {
        jira: { connector: "atlassian" },
        github: { transport: "http", url: "https://graph.example.com" },
        missing: { connector: "nope" },
      },
    };
    const out = resolveMcpConnectors(spec, connectors);
    expect(out.mcpServers).toEqual({
      atlassian: connectors.atlassian,
      jira: connectors.atlassian,
      github: { transport: "http", url: "https://graph.example.com" },
      missing: { connector: "nope" },
    });
    expect(unresolvedMcpConnectors(out)).toEqual([{ name: "missing", connector: "nope" }]);
  });
});

describe("MCP grants in sandbox profiles", () => {
  it("match a whole server, one tool, or a tool pattern", () => {
    expect(mcpGrantMatches("atlassian", "atlassian", "getJiraIssue")).toBe(true);
    expect(mcpGrantMatches("atlassian", "atlassian", undefined)).toBe(true);
    expect(mcpGrantMatches("atlassian:getJiraIssue", "atlassian", "getJiraIssue")).toBe(true);
    expect(mcpGrantMatches("atlassian:getJiraIssue", "atlassian", "editJiraIssue")).toBe(false);
    expect(mcpGrantMatches("atlassian:get*", "atlassian", "getConfluencePage")).toBe(true);
    expect(mcpGrantMatches("atlassian:get*", "atlassian", undefined)).toBe(false);
    expect(mcpGrantMatches("atlassian:*", "atlassian", undefined)).toBe(true);
    expect(mcpGrantMatches("atlassian", "atlassian-evil", "x")).toBe(false);
    expect(mcpGrantMatches("atlassian:a.b", "atlassian", "aXb")).toBe(false);
  });

  it("require every stacked profile to grant the call", () => {
    const outer = resolveSandboxProfile({ mcp: ["atlassian"] }, os.tmpdir(), "outer");
    const inner = resolveSandboxProfile({ mcp: ["atlassian:get*"] }, os.tmpdir(), "inner");
    assertSandboxMcp([outer, inner], "atlassian", "getJiraIssue", "t");
    expect(() => assertSandboxMcp([outer, inner], "atlassian", "editJiraIssue", "t")).toThrow(SandboxDeniedError);
    expect(() => assertSandboxMcp([outer, inner], "atlassian", "editJiraIssue", "t")).toThrow(/not granted by inner; add "atlassian" or "atlassian:editJiraIssue" to its mcp list/);
  });

  it("parse grants and reject malformed ones", () => {
    const ok = (mcp: string[]) => GraphSpecSchema.safeParse(graph([{ id: "a", type: "mcp", sandbox: { mcp }, with: { server: "s", tool: "t" } }])).success;
    expect(ok(["atlassian", "browser:navigate", "atlassian:get*"])).toBe(true);
    expect(ok(["*"])).toBe(false);
    expect(ok([":tool"])).toBe(false);
    expect(ok(["a b"])).toBe(false);
  });

  it("lint an agent's MCP tools and an mcp node against the node's profile", () => {
    const lint = (nodes: unknown[], extra: Record<string, unknown> = {}) =>
      validateSpec(graph(nodes, { mcpServers: { atlassian: { transport: "http", url: "https://x" }, browser: { transport: "stdio", command: "b" } }, ...extra }))
        .filter((d) => d.code.startsWith("SANDBOX_MCP"));
    expect(lint([{ id: "a", type: "agent", sandbox: { read: ["."], mcp: ["atlassian"] }, with: { prompt: "p", tools: [{ mcp: "atlassian" }] } }])).toEqual([]);
    expect(lint([{ id: "a", type: "agent", sandbox: { read: ["."], mcp: ["atlassian:get*"] }, with: { prompt: "p", tools: [{ mcp: "atlassian" }] } }])).toEqual([]);
    expect(lint([{ id: "a", type: "agent", sandbox: "research", with: { prompt: "p", tools: [{ mcp: "browser" }] } }], { sandboxes: { research: { mcp: ["atlassian"] } } }).map((d) => d.path)).toEqual(["nodes.a.with.tools.0"]);
    expect(lint([{ id: "a", type: "agent", sandbox: { mcp: ["atlassian:get*"] }, with: { prompt: "p", tools: [{ mcp: "atlassian", tools: ["getPage", "deletePage"] }] } }])[0]!.message).toContain('"atlassian:deletePage"');
    expect(lint([{ id: "a", type: "mcp", sandbox: { mcp: ["atlassian:getPage"] }, with: { server: "atlassian", tool: "getPage" } }])).toEqual([]);
    expect(lint([{ id: "a", type: "mcp", sandbox: { mcp: ["atlassian:getPage"] }, with: { server: "atlassian", resource: "x://y" } }]).map((d) => d.code)).toEqual(["SANDBOX_MCP_DENIED"]);
  });
});

describe("MCP under a sandbox at run time", () => {
  function fakeHub(calls: string[]): McpHub {
    return {
      listTools: async (server) =>
        server === "atlassian"
          ? [{ name: "getJiraIssue" }, { name: "deleteJiraIssue" }]
          : [{ name: "navigate" }],
      callTool: async (server, tool) => {
        calls.push(`${server}:${tool}`);
        return { ok: true };
      },
      readResource: async () => ({}),
      close: async () => {},
    };
  }

  function toolProvider(seen: { offered?: string[]; results: string[] }, toCall: string[]): ProviderAdapter {
    return {
      name: "tooly",
      capabilities: { toolCalling: true, structuredOutput: false, streaming: false, sandboxProfiles: true },
      async run(req, ctx) {
        seen.offered = (req.tools ?? []).map((t) => t.name);
        for (const name of toCall) {
          try {
            await ctx.invokeTool(name, {});
            seen.results.push(`ok ${name}`);
          } catch (err) {
            seen.results.push(`denied ${name}: ${(err as Error).message}`);
          }
        }
        return { output: { ok: true }, stopReason: "done" };
      },
    };
  }

  it("offer an agent only the granted MCP tools, and let them run", async () => {
    const calls: string[] = [];
    const seen: { offered?: string[]; results: string[] } = { results: [] };
    const compiled = await compileGraph(
      graph([{ id: "research", type: "agent", provider: "tooly", sandbox: { read: ["."], mcp: ["atlassian:get*", "browser"] }, with: { prompt: "p", tools: [{ mcp: "atlassian" }, { mcp: "browser" }] } }]),
      { mcp: fakeHub(calls), providers: [toolProvider(seen, ["atlassian:getJiraIssue", "browser:navigate", "atlassian:deleteJiraIssue"])] },
    );
    const r = await compiled.run({ input: {} });
    expect(r.status).toBe("completed");
    expect(seen.offered).toEqual(["atlassian:getJiraIssue", "browser:navigate"]);
    expect(calls).toEqual(["atlassian:getJiraIssue", "browser:navigate"]);
    expect(seen.results[2]).toMatch(/^denied atlassian:deleteJiraIssue/);
  });

  it("run an mcp node the profile grants and refuse one it does not", async () => {
    const calls: string[] = [];
    const ok = await (await compileGraph(
      graph([{ id: "get", type: "mcp", sandbox: { mcp: ["atlassian:getJiraIssue"] }, with: { server: "atlassian", tool: "getJiraIssue" } }]),
      { mcp: fakeHub(calls) },
    )).run({ input: {} });
    expect(ok.status).toBe("completed");
    expect(calls).toEqual(["atlassian:getJiraIssue"]);

    const refused = await (await compileGraph(
      graph([{ id: "del", type: "mcp", sandbox: { mcp: ["atlassian:getJiraIssue"] }, with: { server: "atlassian", tool: "deleteJiraIssue" } }]),
      { mcp: fakeHub(calls) },
    )).run({ input: {} });
    expect(refused.status).toBe("error");
    expect(JSON.stringify(refused)).toContain("SANDBOX_DENIED");
    expect(calls).toEqual(["atlassian:getJiraIssue"]);
  });
});
