import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultMemoryPolicy, nodeTuple, type MemoryTuple } from "@flowgraph/core";
import { openSqliteBackend, browseMemoryItems, type SqliteBackend } from "./index.js";

const dirs: string[] = [];
const open: SqliteBackend[] = [];
afterEach(() => {
  for (const b of open.splice(0)) b.close();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function fresh(): Promise<SqliteBackend> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fg-browse-"));
  dirs.push(dir);
  const b = await openSqliteBackend(path.join(dir, "checkpoints.db"));
  open.push(b);
  return b;
}

const base = { org: "acme", project: "", graph: "", usr: "", subjectType: "", subjectKey: "" };
const tuples: Record<string, MemoryTuple> = {
  org: base,
  project: { ...base, project: "web" },
  graph: { ...base, project: "web", graph: "triage" },
  user: { ...base, project: "web", graph: "triage", usr: "dev@acme.test" },
  subject: { ...base, project: "web", subjectType: "incident", subjectKey: "inc-1" },
};

async function seed(b: SqliteBackend, now: number) {
  let t = now;
  for (const [name, tuple] of Object.entries(tuples)) {
    await b.memory.write({ kind: "put", tuple, key: `k/${name}`, value: { name }, limits: defaultMemoryPolicy().limits, now: t++ });
  }
  await b.memory.write({ kind: "put", tuple: { ...base, org: "other" }, key: "k/elsewhere", value: 1, limits: defaultMemoryPolicy().limits, now: t++ });
  await b.memory.write({ kind: "put", tuple: tuples.graph!, key: "old", value: 1, ttlMs: 10, limits: defaultMemoryPolicy().limits, now: now - 1000 });
}

describe("browseMemoryItems", () => {
  it("lists every scope of an org, newest first, with the derived scope", async () => {
    const b = await fresh();
    const now = Date.now();
    await seed(b, now);
    const { items, total } = browseMemoryItems(b.db, { org: "acme", now: now + 100 });
    expect(total).toBe(5);
    expect(items.map((i) => [i.scope, i.key])).toEqual([
      ["subject", "k/subject"],
      ["user", "k/user"],
      ["graph", "k/graph"],
      ["project", "k/project"],
      ["org", "k/org"],
    ]);
    expect(items[2]).toMatchObject({ org: "acme", project: "web", graph: "triage", value: { name: "graph" }, version: 1 });
  });

  it("filters by scope, graph and prefix, pages, and can include expired rows", async () => {
    const b = await fresh();
    const now = Date.now();
    await seed(b, now);
    expect(browseMemoryItems(b.db, { org: "acme", scopes: ["org", "project"], now }).items.map((i) => i.scope)).toEqual(["project", "org"]);
    expect(browseMemoryItems(b.db, { org: "acme", graph: "triage", now }).items.map((i) => i.scope)).toEqual(["user", "graph"]);
    expect(browseMemoryItems(b.db, { prefix: "k/else", now }).items.map((i) => i.org)).toEqual(["other"]);
    const page = browseMemoryItems(b.db, { org: "acme", limit: 2, offset: 2, now });
    expect(page.total).toBe(5);
    expect(page.items.map((i) => i.key)).toEqual(["k/graph", "k/project"]);
    expect(browseMemoryItems(b.db, { org: "acme", includeExpired: true, now }).total).toBe(6);
  });
});

describe("browseMemoryItems agent scope", () => {
  it("tells agent rows apart from org and graph rows and filters by agent name", async () => {
    const b = await fresh();
    await seed(b, Date.now());
    const tuple = { ...base, project: "@agent", graph: "triager" };
    await b.memory.write({ kind: "put", tuple, key: "k/agent", value: 1, limits: defaultMemoryPolicy().limits });
    const agent = browseMemoryItems(b.db, { scopes: ["agent"] });
    expect(agent.items.map((i) => [i.key, i.scope])).toEqual([["k/agent", "agent"]]);
    expect(browseMemoryItems(b.db, { scopes: ["org"], org: "acme" }).items.map((i) => i.key)).toEqual(["k/org"]);
    expect(browseMemoryItems(b.db, { scopes: ["graph"] }).items.map((i) => i.key)).toEqual(["k/graph"]);
    expect(browseMemoryItems(b.db, { agent: "triager" }).items.map((i) => i.key)).toEqual(["k/agent"]);
    expect(browseMemoryItems(b.db, { agent: "other" }).total).toBe(0);
  });
});

describe("browseMemoryItems node notes", () => {
  it("shows node notes as their own scope, not as flow memory", async () => {
    const b = await fresh();
    const now = Date.now();
    await seed(b, now);
    const tuple = nodeTuple({ org: "acme", project: "web", graph: "triage", key: "hair" });
    await b.memory.write({ kind: "put", tuple, key: "usage@any", value: "note", limits: defaultMemoryPolicy().limits, now: now + 50 });
    const keys = (scope: "node" | "graph") => browseMemoryItems(b.db, { org: "acme", scopes: [scope], now: now + 100 }).items.map((i) => [i.scope, i.key]);
    expect(keys("node")).toEqual([["node", "usage@any"]]);
    expect(keys("graph")).toEqual([["graph", "k/graph"]]);
    expect(browseMemoryItems(b.db, { org: "acme", graph: "triage", now: now + 100 }).items.map((i) => i.scope)).toEqual(["node", "user", "graph"]);
    expect(browseMemoryItems(b.db, { org: "acme", graph: "tri", now: now + 100 }).total).toBe(0);
  });
});
