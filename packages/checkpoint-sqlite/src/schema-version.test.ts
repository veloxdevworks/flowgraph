import { expect, it } from "vitest";
import { openSqliteBackend, SQLITE_CHECKPOINT_SCHEMA_VERSION } from "./index.js";

it("advertises the schema actually installed by the public SQLite backend", async () => {
  const backend = await openSqliteBackend(":memory:");
  try {
    const row = backend.db
      .prepare(
        "SELECT MAX(version) AS version FROM fg_schema_migrations WHERE component = 'checkpoint'",
      )
      .get() as { version: number };
    expect(SQLITE_CHECKPOINT_SCHEMA_VERSION).toBeGreaterThanOrEqual(8);
    expect(row.version).toBe(SQLITE_CHECKPOINT_SCHEMA_VERSION);
  } finally {
    backend.close();
  }
});
