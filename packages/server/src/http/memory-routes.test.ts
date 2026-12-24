import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertNodeNotesSupported,
  createHttpMemoryClient,
  createScopedMemory,
  defaultMemoryPolicy,
  MEMORY_DEFAULT_LIMITS,
  nodeTuple,
  tupleForScope,
  type MemoryWriteNotice,
} from "@flowgraph/core";
import { describeNodeNotesConformance, withoutNodeNotes } from "@flowgraph/testing/node-notes-conformance";
import { createHttpServer } from "./app.js";
import { RunService } from "../run-service.js";
import type { ServerConfig } from "../types.js";

const dirs: string[] = [];
const services: RunService[] = [];
const servers: import("node:http").Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
  for (const s of services.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

const identity = { org: "acme", project: "acme/web", user: "dev@acme.test" };
const binding = { org: "acme", project: "acme/web", graph: "g", user: "dev@acme.test" };

async function boot(memory: ServerConfig["memory"]) {
  const graphStoreDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fg-memroutes-")));
  dirs.push(graphStoreDir);
  const config: ServerConfig = { host: "127.0.0.1", port: 0, graphStoreDir, eventBufferSize: 100, authDisabled: true, ...(memory ? { memory } : {}) };
  const service = new RunService(config);
  await service.init();
  services.push(service);
  const server = createHttpServer(service, config);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return createHttpMemoryClient({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
}

describe("/v1/memory routes", () => {
  it("reads and writes through the HTTP client, with server-side undo", async () => {
    const client = await boot({ backend: "sqlite", identity });
    const notices: MemoryWriteNotice[] = [];
    const memory = createScopedMemory(client.backend, binding, defaultMemoryPolicy(), {
      threadId: "t1", taskId: "task", nodeId: "n", onWrite: (w) => notices.push(w),
    });
    await memory.put("project", "style", "plain", { attrs: { topic: "writing" } });
    await memory.increment("graph", "runs", "n");
    await memory.increment("graph", "runs", "n");
    expect((await memory.get("runs"))?.value).toEqual({ n: 2 });
    expect((await memory.search({ scopes: ["project"] })).map((r) => r.key)).toEqual(["style"]);
    const row = await client.backend.get(tupleForScope(binding, "project"), "style");
    expect(row).toMatchObject({ value: "plain", writtenBy: "dev@acme.test" });

    // Every write came back with an undo id recorded on the server.
    expect(notices.every((n) => typeof n.undoId === "string")).toBe(true);
    expect(await client.undo(notices[2]!.undoId!)).toMatchObject({ outcome: "restored" });
    expect((await memory.get("runs"))?.value).toEqual({ n: 1 });
    await expect(client.undo(notices[2]!.undoId!)).rejects.toMatchObject({ code: "MEMORY_UNDO_NOT_FOUND" });
  });

  it("refuses tuples outside the caller's org or another user's rows", async () => {
    const client = await boot({ backend: "sqlite", identity });
    const other = tupleForScope({ ...binding, org: "globex" }, "org");
    await expect(client.backend.get(other, "k")).rejects.toMatchObject({ code: "MEMORY_SCOPE_FORBIDDEN" });
    const memory = createScopedMemory(client.backend, { ...binding, org: "globex" }, defaultMemoryPolicy(), {});
    await expect(memory.put("org", "k", 1)).rejects.toMatchObject({ code: "MEMORY_SCOPE_FORBIDDEN" });
    const someoneElse = tupleForScope({ ...binding, user: "other@acme.test" }, "user");
    await expect(client.backend.list(someoneElse)).rejects.toMatchObject({ code: "MEMORY_SCOPE_FORBIDDEN" });
  });

  it("queues, lists and approves org proposals", async () => {
    const client = await boot({ backend: "sqlite", identity });
    const memory = createScopedMemory(client.backend, binding, defaultMemoryPolicy(), {
      threadId: "t1", taskId: "task", nodeId: "n", runId: "run-1", review: client.review, agent: "writer",
    });
    const a = await memory.propose!("org", "put", "tone", "friendly");
    const again = await memory.propose!("org", "put", "tone", "friendly");
    // The same proposal from the same attempt (a retried tool call) is stored once.
    expect(again.id).toBe(a.id);
    const b = await memory.propose!("org", "delete", "old");
    const pending = await client.listProposals("pending");
    expect(pending.map((p) => p.key).sort()).toEqual(["old", "tone"]);
    expect(pending.find((p) => p.id === a.id)).toMatchObject({ agent: "writer", runId: "run-1", value: "friendly" });

    expect(await client.approve(a.id)).toMatchObject({ status: "approved", resolvedBy: "dev@acme.test" });
    expect((await client.backend.get(tupleForScope(binding, "org"), "tone"))?.value).toBe("friendly");
    expect(await client.reject(b.id)).toMatchObject({ status: "rejected" });
    await expect(client.approve(b.id)).rejects.toMatchObject({ code: "MEMORY_PROPOSAL_NOT_FOUND" });
    expect(await client.listProposals("pending")).toEqual([]);
    await expect(memory.propose!("org", "put", "key", "ghp_" + "a".repeat(36))).rejects.toMatchObject({ code: "MEMORY_SECRET_DETECTED" });
  });

  it("answers 404 when the server keeps no durable memory", async () => {
    const client = await boot(undefined);
    await expect(client.backend.get(tupleForScope(binding, "org"), "k")).rejects.toMatchObject({ code: "MEMORY_NOT_CONFIGURED" });
  });
});

describeNodeNotesConformance("over HTTP", async () => ({ backend: (await boot({ backend: "sqlite", identity })).backend }));

describe("node notes on a server", () => {
  const node = { org: "acme", project: "acme/web", graph: "g", key: "hair" };

  it("undoes a note on the server", async () => {
    const client = await boot({ backend: "sqlite", identity });
    const r = await client.backend.write({ kind: "put", tuple: nodeTuple(node), key: "usage@any", value: "v1", capturePrevious: true, limits: MEMORY_DEFAULT_LIMITS });
    expect(await client.undo(r.undoId!)).toMatchObject({ outcome: "deleted", scope: "node" });
  });

  it("refuses a server from before node notes, and does not mistake a failure for one", async () => {
    const answer = (status: number) => createHttpMemoryClient({ baseUrl: "http://old.test", fetch: async () => new Response(JSON.stringify({ error: "x" }), { status }) }).backend;
    await expect(assertNodeNotesSupported(answer(404))).rejects.toMatchObject({ code: "MEMORY_NODE_UNSUPPORTED" });
    await expect(assertNodeNotesSupported(answer(500))).rejects.toMatchObject({ code: "MEMORY_BACKEND_UNAVAILABLE" });
    const client = await boot({ backend: "sqlite", identity });
    await expect(assertNodeNotesSupported(withoutNodeNotes(client.backend))).rejects.toMatchObject({ code: "MEMORY_NODE_UNSUPPORTED" });
    await expect(assertNodeNotesSupported(client.backend)).resolves.toBeUndefined();
  });
});
