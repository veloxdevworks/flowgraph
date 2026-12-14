/**
 * `secrets:` governs shell `inheritEnv`: a name that is a secret (host-layered, a provider key, a
 * credential-looking name) needs the reading graph's own declaration and is redacted; any other
 * name passes by name, unredacted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import yaml from "yaml";
import { CliFallbackSchema, CliProviderConfigSchema, type GraphSpec } from "@flowgraph/spec";
import { compileGraph, type RunResult } from "./compiler.js";
import { validateSpec } from "./loader.js";
import { withEnvironment } from "./environment.js";
import { resolveSecretLayers, staticSecretLayer } from "./secret-layers.js";
import { isSecretEnvName, isSecretLikeEnvName } from "./runtime/secret-scope.js";
import { apiKeyEnvForProviderKind } from "./providers/cli.js";

/** A host-layered secret whose name does not look like a credential: only the host's marking classifies it. */
const LAYERED = "FG_INHERIT_LAYERED_PLAIN";
const LAYERED_VALUE = "layered-plain-value-24680";

let dir = "";

function shellNode(id: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: "shell",
    with: {
      command: process.execPath,
      args: ["-e", `process.stdout.write("got:" + (process.env.${name} ?? "none"))`],
      inheritEnv: [name],
      output: { to: "out" },
      ...extra,
    },
  };
}

function graph(nodes: unknown[], extra: Record<string, unknown> = {}): GraphSpec {
  return {
    apiVersion: "flowgraph/v1",
    kind: "Graph",
    metadata: { name: "inherit-env" },
    state: { channels: { out: { type: "object" } } },
    nodes,
    edges: [
      { from: "START", to: (nodes[0] as { id: string }).id },
      { from: (nodes[0] as { id: string }).id, to: "END" },
    ],
    runtime: { checkpoint: { enabled: false } },
    ...extra,
  } as unknown as GraphSpec;
}

/** An inline subgraph whose one shell node inherits `name`, declaring `secrets` itself. */
function inlineChild(name: string, secrets?: string[]): GraphSpec {
  return graph([shellNode("inner", name)], secrets ? { secrets } : {});
}

/** Run with LAYERED resolved by the host through resolveSecretLayers, as a host does. */
async function runLayered(spec: GraphSpec, opts: { sink?: (ev: unknown) => void; nodePolicy?: Record<string, unknown> } = {}): Promise<RunResult> {
  const resolved = await resolveSecretLayers([{ name: LAYERED, required: true, org: LAYERED }], [
    staticSecretLayer("user", { [LAYERED]: LAYERED_VALUE }),
  ]);
  return withEnvironment(resolved.values, async () => {
    const compiled = await compileGraph(spec, {
      cwd: dir,
      ...(opts.sink ? { sinks: [opts.sink] } : {}),
      ...(opts.nodePolicy ? { nodePolicy: opts.nodePolicy } : {}),
    } as never);
    return compiled.run({ input: {} });
  });
}

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-inherit-env-"));
  const write = (name: string, secrets?: string[]) =>
    fs.writeFile(path.join(dir, `${name}.graph.yaml`), yaml.stringify(inlineChild(LAYERED, secrets)));
  await write("declared-child", [LAYERED]);
  await write("undeclared-child");
});

afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

afterEach(() => vi.unstubAllEnvs());

describe("inheritEnv of a host-layered secret", () => {
  const where = {
    "the same graph": (secrets?: string[]) => graph([shellNode("a", LAYERED)], secrets ? { secrets } : {}),
    "an inline subgraph": (secrets?: string[]) =>
      // The parent declares it; the inline child must declare it itself.
      graph([{ id: "sub", type: "subgraph", spec: inlineChild(LAYERED, secrets), with: { stateMap: { out: { out: "out" } } } }], {
        secrets: [LAYERED],
      }),
    "a file subgraph": (secrets?: string[]) =>
      graph(
        [{ id: "sub", type: "subgraph", uses: secrets ? "./declared-child.graph.yaml" : "./undeclared-child.graph.yaml", with: { stateMap: { out: { out: "out" } } } }],
        { secrets: [LAYERED] },
      ),
    "a map body": (secrets?: string[]) =>
      graph(
        [{ id: "each", type: "map", with: { over: "{{ [1] }}", node: { id: "one", type: "subgraph", spec: inlineChild(LAYERED, secrets), with: { stateMap: { out: { out: "out" } } } }, collect: { to: "all" } } }],
        { secrets: [LAYERED], state: { channels: { out: { type: "object" }, all: { type: "array" } } } },
      ),
  };

  it.each(Object.keys(where))("fails SECRET_UNDECLARED in %s when the reading graph does not declare it", async (key) => {
    const events: unknown[] = [];
    const done = await runLayered(where[key as keyof typeof where](), { sink: (ev) => events.push(ev) });
    expect(done.status).toBe("error");
    expect(done.error?.message).toContain(`reads secret "${LAYERED}", which the graph does not declare`);
    expect(JSON.stringify(done)).not.toContain(LAYERED_VALUE);
    expect(JSON.stringify(events)).not.toContain(LAYERED_VALUE);
  });

  it.each(Object.keys(where))("passes and redacts it in %s when the reading graph declares it", async (key) => {
    const events: unknown[] = [];
    const done = await runLayered(where[key as keyof typeof where]([LAYERED]), { sink: (ev) => events.push(ev) });
    expect(done.status).toBe("completed");
    expect(JSON.stringify(done.state)).toContain("got:[REDACTED]");
    expect(JSON.stringify(done.state)).not.toContain(LAYERED_VALUE);
    expect(JSON.stringify(events)).not.toContain(LAYERED_VALUE);
  });

  it("still refuses a declared name under blockSecrets with SECRET_REFERENCE_BLOCKED", async () => {
    const done = await runLayered(where["the same graph"]([LAYERED]), { nodePolicy: { blockSecrets: true } });
    expect(done.status).toBe("error");
    expect((done.error as { code?: string } | undefined)?.code ?? done.error?.message).toMatch(/SECRET_REFERENCE_BLOCKED/);
    expect(JSON.stringify(done)).not.toContain(LAYERED_VALUE);
  });
});

describe("inheritEnv of a name that is not a secret", () => {
  it("passes CI undeclared and unredacted", async () => {
    vi.stubEnv("CI", "ci-value-not-secret");
    const done = await (await compileGraph(graph([shellNode("a", "CI")]))).run({ input: {} });
    expect(done.status).toBe("completed");
    expect(done.state["out"]).toMatchObject({ stdout: "got:ci-value-not-secret" });
  });
});

describe("inheritEnv of a name that is a secret by its name", () => {
  it.each(["OPENAI_API_KEY", "FOO_TOKEN", "db_password", "MY_SECRET", "GOOGLE_APPLICATION_CREDENTIALS"])(
    "fails %s undeclared at validate, compile and run time",
    async (name) => {
      const spec = graph([shellNode("a", name)]);
      const diags = validateSpec(spec).filter((d) => d.code === "SECRET_UNDECLARED");
      expect(diags).toMatchObject([{ path: "nodes.a.with.inheritEnv.0", message: expect.stringContaining(`reads secret "${name}"`) }]);
      await expect(compileGraph(spec)).rejects.toThrow(`reads secret "${name}", which the graph does not declare`);
      expect(validateSpec({ ...spec, secrets: [name] } as GraphSpec).filter((d) => d.code === "SECRET_UNDECLARED")).toEqual([]);
    },
  );

  it("checks inline subgraphs and map bodies against their own lists", () => {
    const spec = graph(
      [
        { id: "sub", type: "subgraph", spec: inlineChild("FOO_TOKEN") },
        { id: "each", type: "map", with: { over: "{{ [1] }}", node: shellNode("one", "BAR_TOKEN") } },
        { id: "eachSub", type: "map", with: { over: "{{ [1] }}", node: { id: "inner", type: "subgraph", spec: inlineChild("BAZ_TOKEN", ["BAZ_TOKEN"]) } } },
      ],
      { secrets: ["FOO_TOKEN", "BAZ_TOKEN"] },
    );
    expect(validateSpec(spec).filter((d) => d.code === "SECRET_UNDECLARED").map((d) => d.path)).toEqual([
      "nodes.sub.spec.nodes.inner.with.inheritEnv.0",
      "nodes.each.with.node.with.inheritEnv.0",
    ]);
  });

  it("passes a declared one to the child and redacts it", async () => {
    vi.stubEnv("FG_INHERIT_TEST_TOKEN", "token-value-13579");
    const done = await (await compileGraph(graph([shellNode("a", "FG_INHERIT_TEST_TOKEN")], { secrets: ["FG_INHERIT_TEST_TOKEN"] }))).run({ input: {} });
    expect(done.status).toBe("completed");
    expect(done.state["out"]).toMatchObject({ stdout: "got:[REDACTED]" });
  });

  it("classifies every built-in provider key", () => {
    const kinds: Array<[string, string?]> = [["claude"], ["cursor"], ["langchain", "openai"], ["langchain", "anthropic"], ["langchain", "google"], ["langchain", "xai"]];
    for (const [kind, vendor] of kinds) expect(isSecretLikeEnvName(apiKeyEnvForProviderKind(kind, vendor)!)).toBe(true);
    expect(isSecretLikeEnvName("GROK_API_KEY")).toBe(true);
    expect(isSecretLikeEnvName("MY_PROVIDER_AUTH", ["MY_PROVIDER_AUTH"])).toBe(true);
    for (const name of ["CI", "PATH", "NODE_ENV", "KEYBOARD", "TOKENIZER_PATH"]) expect(isSecretLikeEnvName(name)).toBe(false);
  });

  it.each([
    "AWS_ACCESS_KEY_ID", "aws_access_key_id", "AWS_SECRET_ACCESS_KEY", "GITHUB_PAT", "FOO_APIKEY", "Foo_ApiKey", "NPM_AUTHTOKEN",
    "SECRET_FOO", "secret_foo", "PRIVATE_KEY_PEM", "X_PASSWD", "DATABASE_URL", "database_url", "FOO_DSN", "foo_dsn",
    "KEY", "my_key_id", "Gh_Token", "dbPassword",
  ])("classifies %s as a secret by its name", (name) => {
    expect(isSecretLikeEnvName(name)).toBe(true);
    expect(isSecretEnvName(name)).toBe(true);
  });

  it.each(["CI", "PATH", "PATHEXT", "KEYBOARD_LAYOUT", "keyboard_layout", "TOKENIZER_MODE", "Tokenizer_Mode", "SSH_AUTH_SOCK", "MONKEY", "PATTERN_DIR", "AWS_REGION", "DATABASE_HOST"])(
    "does not classify %s",
    (name) => {
      expect(isSecretLikeEnvName(name)).toBe(false);
      expect(isSecretEnvName(name)).toBe(false);
    },
  );

  it("tells the author to declare a classified name even if it isn't sensitive", () => {
    const [diag] = validateSpec(graph([shellNode("a", "GITHUB_PAT")])).filter((d) => d.code === "SECRET_UNDECLARED");
    expect(diag?.message).toContain("declare it there even if it isn't sensitive");
  });

  it("checks map bodies at any depth, and inline subgraphs inside them against their own lists", () => {
    const nested = (node: Record<string, unknown>) => ({ id: "inner", type: "map", with: { over: "{{ [1] }}", node } });
    const spec = graph(
      [
        { id: "outer", type: "map", with: { over: "{{ [1] }}", node: nested(shellNode("deep", "DEEP_TOKEN")) } },
        { id: "outerSub", type: "map", with: { over: "{{ [1] }}", node: nested({ id: "sub", type: "subgraph", spec: inlineChild("SUB_TOKEN") }) } },
      ],
      { secrets: ["SUB_TOKEN"] },
    );
    expect(validateSpec(spec).filter((d) => d.code === "SECRET_UNDECLARED").map((d) => d.path)).toEqual([
      "nodes.outer.with.node.with.node.with.inheritEnv.0",
      "nodes.outerSub.with.node.with.node.spec.nodes.inner.with.inheritEnv.0",
    ]);
  });
});

describe("CLI provider inheritEnv", () => {
  const withProviders = (providers: Record<string, unknown>, secrets: string[] = []) =>
    graph([shellNode("a", "CI")], { providers, secrets });

  it("reports a name that is a secret by its name, on kind: cli and on cliFallback", () => {
    const spec = withProviders({
      bedrock: { kind: "cli", vendor: "claude", inheritEnv: ["AWS_REGION", "AWS_ACCESS_KEY_ID", "GH_TOKEN"] },
      sdk: { kind: "claude", cliFallback: { inheritEnv: ["GOOGLE_APPLICATION_CREDENTIALS", "CLOUD_ML_REGION"] } },
    }, ["GH_TOKEN"]);
    const diags = validateSpec(spec).filter((d) => d.code === "SECRET_UNDECLARED");
    expect(diags.map((d) => d.path)).toEqual(["providers.bedrock.inheritEnv.1", "providers.sdk.cliFallback.inheritEnv.0"]);
    expect(diags[0]?.message).toContain('Provider "bedrock" inheritEnv reads secret "AWS_ACCESS_KEY_ID"');
    const declared = withProviders({ bedrock: { kind: "cli", vendor: "claude", inheritEnv: ["AWS_ACCESS_KEY_ID"] } }, ["AWS_ACCESS_KEY_ID"]);
    expect(validateSpec(declared).filter((d) => d.code === "SECRET_UNDECLARED")).toEqual([]);
  });

  it("is part of the kind: cli and cliFallback schemas", () => {
    expect(CliProviderConfigSchema.parse({ kind: "cli", vendor: "claude", inheritEnv: ["AWS_REGION"] }).inheritEnv).toEqual(["AWS_REGION"]);
    expect(CliFallbackSchema.parse({ inheritEnv: ["GH_TOKEN"] }).inheritEnv).toEqual(["GH_TOKEN"]);
    expect(CliFallbackSchema.safeParse({ inheritEnv: "GH_TOKEN" }).success).toBe(false);
  });
});

describe("command skill vars", () => {
  let skillDir = "";
  beforeAll(async () => {
    skillDir = await fs.mkdtemp(path.join(os.tmpdir(), "fg-inherit-skill-"));
    const dirOf = path.join(skillDir, "skills", "token-dump");
    await fs.mkdir(dirOf, { recursive: true });
    const command = [process.execPath, "-e", "process.stdout.write(JSON.stringify({ v: process.env.FG_SKILL_X_TOKEN ?? null }))"];
    await fs.writeFile(
      path.join(dirOf, "SKILL.md"),
      `---
apiVersion: flowgraph/v1
kind: Skill
name: token-dump
version: 0.1.0
kindOf: command
command: ${JSON.stringify(command)}
env:
  vars:
    - name: FG_SKILL_X_TOKEN
---
`,
    );
    const plainDir = path.join(skillDir, "skills", "plain-dump");
    await fs.mkdir(plainDir, { recursive: true });
    const plain = [process.execPath, "-e", "process.stdout.write(JSON.stringify({ v: process.env.FG_SKILL_ACME_LLM ?? null }))"];
    await fs.writeFile(
      path.join(plainDir, "SKILL.md"),
      `---
apiVersion: flowgraph/v1
kind: Skill
name: plain-dump
version: 0.1.0
kindOf: command
command: ${JSON.stringify(plain)}
env:
  vars:
    - name: FG_SKILL_ACME_LLM
---
`,
    );
  });
  afterAll(async () => {
    if (skillDir) await fs.rm(skillDir, { recursive: true, force: true });
  });

  const skillGraph = (secrets: string[]) =>
    graph([{ id: "dump", type: "skill", uses: "./skills/token-dump", with: { output: { to: "out" } } }], { secrets });

  it("treats a credential-looking var not marked secret as a secret: rejected undeclared", async () => {
    vi.stubEnv("FG_SKILL_X_TOKEN", "skill-token-value-97531");
    const done = await (await compileGraph(skillGraph([]), { cwd: skillDir })).run({ input: {} });
    expect(done.status).toBe("error");
    expect(done.error?.message).toContain('reads secret "FG_SKILL_X_TOKEN", which the graph does not declare');
  });

  it("passes it once declared, redacted", async () => {
    vi.stubEnv("FG_SKILL_X_TOKEN", "skill-token-value-97531");
    const done = await (await compileGraph(skillGraph(["FG_SKILL_X_TOKEN"]), { cwd: skillDir })).run({ input: {} });
    expect(done.status).toBe("completed");
    expect(JSON.stringify(done.state)).not.toContain("skill-token-value-97531");
  });

  const plainGraph = (secrets: string[]) =>
    graph([{ id: "dump", type: "skill", uses: "./skills/plain-dump", with: { output: { to: "out" } } }], { secrets });

  it("redacts a declared var whose name is not classified (an apiKeyEnv such as ACME_LLM)", async () => {
    vi.stubEnv("FG_SKILL_ACME_LLM", "acme-llm-value-86420");
    const done = await (await compileGraph(plainGraph(["FG_SKILL_ACME_LLM"]), { cwd: skillDir })).run({ input: {} });
    expect(done.status).toBe("completed");
    expect(JSON.stringify(done.state)).not.toContain("acme-llm-value-86420");
    expect(JSON.stringify(done.state)).toContain("[REDACTED]");
  });

  it("passes an undeclared var whose name is not classified, unredacted", async () => {
    vi.stubEnv("FG_SKILL_ACME_LLM", "acme-llm-value-86420");
    const done = await (await compileGraph(plainGraph([]), { cwd: skillDir })).run({ input: {} });
    expect(done.status).toBe("completed");
    expect(JSON.stringify(done.state)).toContain("acme-llm-value-86420");
  });
});
