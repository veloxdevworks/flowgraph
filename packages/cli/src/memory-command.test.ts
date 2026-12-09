import { describe, it, expect } from "vitest";
import { consolidateMemory, createInMemoryMemoryBackend, createScopedMemory, defaultMemoryPolicy, tupleForScope } from "@flowgraph/core";
import { migrateUserMemory, unconsolidateMemory } from "./memory-command.js";

describe("flowgraph memory migrate-user", () => {
  const identity = { org: "acme", project: "acme/web", user: "dev@acme.test" };
  const binding = { ...identity, graph: "triage" };
  const limits = defaultMemoryPolicy().limits;

  it("moves this user's items into graph scope, keeping graph items it would overwrite", async () => {
    const be = createInMemoryMemoryBackend();
    const user = tupleForScope(binding, "user");
    const graph = tupleForScope(binding, "graph");
    await be.write({ kind: "put", tuple: user, key: "style", value: "terse", attrs: { kind: "pref" }, limits });
    await be.write({ kind: "put", tuple: user, key: "shared", value: "mine", limits });
    await be.write({ kind: "put", tuple: graph, key: "shared", value: "team", limits });
    const other = tupleForScope({ ...binding, user: "someone@else" }, "user");
    await be.write({ kind: "put", tuple: other, key: "style", value: "verbose", limits });

    const dry = await migrateUserMemory(be, identity, "triage", limits, { dryRun: true });
    expect(dry).toMatchObject({ moved: ["style"], skipped: ["shared"], dryRun: true });
    expect(await be.get(graph, "style")).toBeNull();

    const r = await migrateUserMemory(be, identity, "triage", limits);
    expect(r).toMatchObject({ moved: ["style"], skipped: ["shared"], dryRun: false });
    expect(await be.get(graph, "style")).toMatchObject({ value: "terse", attrs: { kind: "pref" } });
    expect(await be.get(user, "style")).toBeNull();
    expect((await be.get(graph, "shared"))?.value).toBe("team");
    expect((await be.get(user, "shared"))?.value).toBe("mine");
    // Another user's items are not touched.
    expect((await be.get(other, "style"))?.value).toBe("verbose");

    const forced = await migrateUserMemory(be, identity, "triage", limits, { overwrite: true });
    expect(forced.moved).toEqual(["shared"]);
    expect((await be.get(graph, "shared"))?.value).toBe("mine");
  });

  it("needs a user identity", async () => {
    await expect(migrateUserMemory(createInMemoryMemoryBackend(), { org: "a", project: "p" }, "g", limits)).rejects.toThrow(/No user identity/);
  });
});

describe("flowgraph memory unconsolidate", () => {
  it("puts a flow's consolidated items back and removes the summary", async () => {
    const be = createInMemoryMemoryBackend();
    const identity = { org: "acme", project: "acme/web" };
    const flow = createScopedMemory(be, { ...identity, graph: "triage", user: "" }, defaultMemoryPolicy(), {});
    await flow.put("graph", "lesson/a", "a");
    await flow.put("graph", "lesson/b", "b");
    await consolidateMemory(flow, { scope: "graph", prefix: "lesson/", summaryKey: "summary", summary: "ab" });
    const r = await unconsolidateMemory(be, identity, "triage", "summary");
    expect(r).toEqual({ key: "summary", scope: "graph", restored: ["lesson/a", "lesson/b"], summaryRemoved: true });
    const t = tupleForScope({ ...identity, graph: "triage", user: "" }, "graph");
    expect((await be.get(t, "lesson/a"))?.expiresAt).toBeNull();
    expect(await be.get(t, "summary")).toBeNull();
  });
});
