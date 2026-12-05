import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Pool } from "pg";
import { migrate } from "../apps/api/src/db.ts";

test("migration bootstrap respects custody foreign keys and skips already-applied versions", async () => {
  const db = new PGlite({ extensions: { pg_trgm } });
  const applied: string[] = [];
  let statementCount = 0;
  const client = {
    async query(sql: string, params?: unknown[]) {
      statementCount++;
      const result = params
        ? await db.query(sql, params)
        : (await db.exec(sql)).at(-1)!;
      if (sql.startsWith("INSERT INTO schema_migrations(version)"))
        applied.push(String(params?.[0]));
      return { ...result, rowCount: result.rows.length };
    },
    release() {},
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const transfer = "20261107_administrative_custody_transfers.sql";
  const receipt = "20261107_administrative_custody_receipts.sql";
  try {
    await migrate(pool);
    assert.ok(applied.indexOf(transfer) >= 0);
    assert.equal(applied.indexOf(receipt), applied.indexOf(transfer) + 1);
    const fk = await db.query(`
      SELECT count(*)::int AS count FROM pg_constraint
      WHERE contype = 'f'
        AND conrelid = 'administrative_custody_receipts'::regclass
        AND confrelid = 'administrative_custody_transfers'::regclass
    `);
    assert.deepEqual(fk.rows, [{ count: 1 }]);

    // Pretend the unchanged original IDs were recorded by an older deployment.
    await db.query(
      "UPDATE schema_migrations SET applied_at = '2026-11-07'::timestamptz WHERE version IN ($1, $2)",
      [transfer, receipt],
    );
    const ledger =
      "SELECT version, applied_at FROM schema_migrations ORDER BY version";
    const before = await db.query(ledger);
    applied.length = 0;
    statementCount = 0;
    await migrate(pool);
    assert.deepEqual(applied, []);
    assert.equal(statementCount, before.rows.length + 4);
    assert.deepEqual((await db.query(ledger)).rows, before.rows);
  } finally {
    await db.close();
  }
});
