import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { secretDeclarations, type GraphSpec } from "@flowgraph/spec";
import {
  checkSecretLayers,
  collectSecretDeclarations,
  environmentSecretLayer,
  hashicorpVaultOrgSecretBackend,
  loadOrgSecretsConfig,
  onePasswordOrgSecretBackend,
  orgSecretLayer,
  parseOrgSecretsConfig,
  resolveSecretLayers,
  SecretsUnresolvedError,
  staticSecretLayer,
  type OrgSecretBackend,
  type SecretLayer,
} from "./secret-layers.js";
import { compileGraph } from "./compiler.js";
import { withEnvironment } from "./environment.js";

const decls = secretDeclarations([
  "A",
  { name: "B", description: "webhook", org: "ORG_B" },
  { name: "C", required: false },
  "D",
]);

describe("resolveSecretLayers", () => {
  it("takes the narrowest scope that has a value, whatever order the layers come in", async () => {
    const layers: SecretLayer[] = [
      staticSecretLayer("environment", { A: "env-a", D: "env-d" }),
      staticSecretLayer("user", { A: "user-a" }, "keychain"),
      staticSecretLayer("run", { A: "run-a" }, "entered for this run"),
      staticSecretLayer("graph", { B: "graph-b" }, "keychain"),
    ];
    const r = await resolveSecretLayers(decls, layers);
    expect(r.values).toEqual({ A: "run-a", B: "graph-b", D: "env-d" });
    expect(r.ok).toBe(true);
    expect(r.missing).toEqual([]);
    const by = Object.fromEntries(r.secrets.map((s) => [s.name, s]));
    expect(by.A).toMatchObject({ resolved: true, scope: "run", source: "entered for this run" });
    expect(by.B).toMatchObject({ resolved: true, scope: "graph", description: "webhook", org: "ORG_B" });
    expect(by.C).toMatchObject({ resolved: false, required: false });
    expect(by.D).toMatchObject({ resolved: true, scope: "environment" });
  });

  it("reports required names with no value, and never puts a value in the check", async () => {
    const check = await checkSecretLayers(decls, [staticSecretLayer("user", { A: "user-a" })]);
    expect(check.ok).toBe(false);
    expect(check.missing).toEqual(["B", "D"]);
    expect(JSON.stringify(check)).not.toContain("user-a");
    expect(new SecretsUnresolvedError(check).message).toContain("B, D");
  });

  it("treats an empty string as no value", async () => {
    const r = await resolveSecretLayers(secretDeclarations(["A"]), [staticSecretLayer("run", { A: "" }), staticSecretLayer("user", { A: "u" })]);
    expect(r.secrets[0]).toMatchObject({ scope: "user" });
  });

  it("records a failing layer and falls through to the next", async () => {
    const broken: SecretLayer = { scope: "graph", lookup: () => { throw new Error("keychain locked"); } };
    const r = await resolveSecretLayers(secretDeclarations(["A"]), [broken, staticSecretLayer("user", { A: "u" })]);
    expect(r.secrets[0]).toMatchObject({ resolved: true, scope: "user", errors: [{ scope: "graph", message: "keychain locked" }] });
  });

  it("reads the environment as the widest scope", async () => {
    const r = await resolveSecretLayers(secretDeclarations(["A"]), [environmentSecretLayer({ A: "e" })]);
    expect(r.secrets[0]).toMatchObject({ scope: "environment", source: "environment variable" });
  });
});

describe("org scope", () => {
  const fake = (values: Record<string, string>): OrgSecretBackend => ({
    scheme: "op",
    label: "1Password",
    resolve: async (ref) => values[ref],
  });

  it("maps a declared name to the org entry its declaration names", async () => {
    const config = parseOrgSecretsConfig({ name: "Acme", secrets: { ORG_B: { ref: "op://Eng/b/url" }, A: "op://Eng/a/key" } });
    const r = await resolveSecretLayers(decls, [orgSecretLayer(config, [fake({ "op://Eng/b/url": "org-b", "op://Eng/a/key": "org-a" })])]);
    expect(r.values).toMatchObject({ A: "org-a", B: "org-b" });
    expect(r.secrets.find((s) => s.name === "B")).toMatchObject({ scope: "org", source: "Acme org as ORG_B, 1Password" });
  });

  it("reports an unsupported store and an empty value as errors", async () => {
    const config = parseOrgSecretsConfig({ secrets: { A: "aws-sm:arn", D: "op://x/y/z" } });
    const r = await resolveSecretLayers(decls, [orgSecretLayer(config, [fake({})])]);
    const by = Object.fromEntries(r.secrets.map((s) => [s.name, s]));
    expect(by.A!.errors?.[0]?.message).toContain('unsupported store "aws-sm:"');
    expect(by.D!.errors?.[0]?.message).toContain("has no value");
  });

  it("rejects a malformed org file", () => {
    expect(() => parseOrgSecretsConfig({ secrets: { A: "no-scheme" } })).toThrow(/needs a ref/);
    expect(() => parseOrgSecretsConfig({ version: 2, secrets: {} })).toThrow(/Unsupported/);
    expect(() => parseOrgSecretsConfig([])).toThrow();
  });

  it("loads the first org file that exists", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-org-"));
    const file = path.join(dir, "org-secrets.json");
    await fs.writeFile(file, JSON.stringify({ version: 1, secrets: { A: "env:ORG_A" } }));
    const loaded = await loadOrgSecretsConfig([path.join(dir, "missing.json"), file]);
    expect(loaded?.path).toBe(file);
    expect(loaded?.config.secrets.A?.ref).toBe("env:ORG_A");
    expect(await loadOrgSecretsConfig([path.join(dir, "missing.json")])).toBeUndefined();
  });

  it("reads 1Password through op read", async () => {
    const calls: string[][] = [];
    const backend = onePasswordOrgSecretBackend({ exec: async (file, args) => { calls.push([file, ...args]); return { stdout: "tok" }; } });
    expect(await backend.resolve("op://Eng/a/key")).toBe("tok");
    expect(calls).toEqual([["op", "read", "--no-newline", "op://Eng/a/key"]]);
  });

  it("reads Vault KV v2", async () => {
    const seen: Array<{ url: string; token: string | null }> = [];
    const backend = hashicorpVaultOrgSecretBackend({
      env: () => ({ VAULT_ADDR: "https://vault.example/", VAULT_TOKEN: "vt" }),
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({ url, token: new Headers(init.headers).get("X-Vault-Token") });
        return new Response(JSON.stringify({ data: { data: { url: "https://hook" } } }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(await backend.resolve("vault://secret/teams/planning#url")).toBe("https://hook");
    expect(seen).toEqual([{ url: "https://vault.example/v1/secret/data/teams/planning", token: "vt" }]);
    await expect(backend.resolve("vault://bad")).rejects.toThrow(/vault:\/\/mount/);
  });
});

describe("collectSecretDeclarations", () => {
  it("merges the graph's, inline subgraphs' and file subgraphs' declarations", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-secrets-"));
    await fs.writeFile(
      path.join(dir, "child.graph.yaml"),
      [
        "apiVersion: flowgraph/v1",
        "kind: Graph",
        "metadata: { name: child }",
        "secrets: [{ name: CHILD_TOKEN, description: from child }, { name: SHARED, required: true }]",
        "nodes: [{ id: a, type: shell, with: { command: 'true' } }]",
        "edges: [{ from: START, to: a }, { from: a, to: END }]",
      ].join("\n"),
    );
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "parent" },
      secrets: [{ name: "SHARED", required: false }, "ROOT"],
      nodes: [
        { id: "file", type: "subgraph", uses: "./child.graph.yaml" },
        {
          id: "inline",
          type: "subgraph",
          spec: { apiVersion: "flowgraph/v1", kind: "Graph", metadata: { name: "in" }, secrets: ["INLINE"], nodes: [], edges: [] },
        },
      ],
      edges: [],
    } as unknown as GraphSpec;
    const out = await collectSecretDeclarations(spec, { graphDir: dir });
    expect(out.map((d) => d.name).sort()).toEqual(["CHILD_TOKEN", "INLINE", "ROOT", "SHARED"]);
    expect(out.find((d) => d.name === "SHARED")?.required).toBe(true);
    expect(out.find((d) => d.name === "CHILD_TOKEN")?.description).toBe("from child");
    // Without a graph directory, file subgraphs are not read.
    expect((await collectSecretDeclarations(spec)).map((d) => d.name).sort()).toEqual(["INLINE", "ROOT", "SHARED"]);
  });
});

describe("collectSecretDeclarations: spawn targets", () => {
  it("includes the declarations of graphs spawn nodes start, nested ones and map bodies too", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-secrets-spawn-"));
    const file = (name: string, secrets: string[], nodes = "[{ id: a, type: shell, with: { command: 'true' } }]") =>
      fs.writeFile(
        path.join(dir, `${name}.graph.yaml`),
        [
          "apiVersion: flowgraph/v1",
          "kind: Graph",
          `metadata: { name: ${name} }`,
          `secrets: [${secrets.join(", ")}]`,
          `nodes: ${nodes}`,
          "edges: [{ from: START, to: a }, { from: a, to: END }]",
        ].join("\n"),
      );
    // The spawned child itself spawns a grandchild.
    await file("child", ["CHILD_ONLY"], "[{ id: a, type: spawn, uses: ./grandchild.graph.yaml }]");
    await file("grandchild", ["GRANDCHILD_ONLY"]);
    await file("mapped", ["MAPPED_ONLY"]);
    await file("nested", ["NESTED_ONLY"]);
    await file("mapmap", ["MAP_IN_MAP_ONLY"]);
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "parent" },
      secrets: ["ROOT"],
      nodes: [
        { id: "kick", type: "spawn", uses: "./child.graph.yaml" },
        { id: "each", type: "map", with: { over: "{{ state.items }}", node: { id: "one", type: "spawn", uses: "./mapped.graph.yaml" } } },
        {
          id: "outer",
          type: "map",
          with: { over: "{{ state.items }}", node: { id: "innerMap", type: "map", with: { over: "{{ item }}", node: { id: "two", type: "spawn", uses: "./mapmap.graph.yaml" } } } },
        },
        // A templated target is not known before the run: not collected.
        { id: "dyn", type: "spawn", uses: "{{ state.flow }}" },
        {
          id: "inline",
          type: "subgraph",
          spec: {
            apiVersion: "flowgraph/v1",
            kind: "Graph",
            metadata: { name: "in" },
            nodes: [{ id: "deep", type: "spawn", uses: "./nested.graph.yaml" }],
            edges: [],
          },
        },
      ],
      edges: [],
    } as unknown as GraphSpec;
    const out = await collectSecretDeclarations(spec, { graphDir: dir });
    expect(out.map((d) => d.name).sort()).toEqual(["CHILD_ONLY", "GRANDCHILD_ONLY", "MAPPED_ONLY", "MAP_IN_MAP_ONLY", "NESTED_ONLY", "ROOT"]);
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe("a run with resolved values", () => {
  it("reads layered values through withEnvironment and redacts them in results", async () => {
    const spec = {
      apiVersion: "flowgraph/v1",
      kind: "Graph",
      metadata: { name: "layered" },
      secrets: [{ name: "FG_LAYERED_TOKEN", description: "test token" }],
      nodes: [{ id: "a", type: "shell", with: { command: 'printf %s "$TOKEN"', shell: true, env: { TOKEN: "{{ secret.FG_LAYERED_TOKEN }}" } } }],
      edges: [
        { from: "START", to: "a" },
        { from: "a", to: "END" },
      ],
      runtime: { checkpoint: { enabled: false } },
    } as unknown as GraphSpec;
    expect(process.env.FG_LAYERED_TOKEN).toBeUndefined();
    const resolved = await resolveSecretLayers(secretDeclarations(spec.secrets), [staticSecretLayer("user", { FG_LAYERED_TOKEN: "user-value-123456" })]);
    const r = await withEnvironment(resolved.values, async () => {
      const compiled = await compileGraph(spec, {});
      return compiled.run({ input: {} });
    });
    expect(r.status).toBe("completed");
    expect(JSON.stringify(r.state)).not.toContain("user-value-123456");
    expect(JSON.stringify(r.state)).toContain("[REDACTED]");
    expect(process.env.FG_LAYERED_TOKEN).toBeUndefined();
  });
});
