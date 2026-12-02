import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import type { User } from "../packages/contracts/src/index.ts";
import { transaction } from "../apps/api/src/db.ts";
import { interestTestPool, interestTestRemote } from "./helpers/interest-test-runtime.ts";
import { appendInterestEvents, interestManifest, interestTables, readInterestRows,
  type InterestEventInput } from "../apps/api/src/services/interest-store.ts";

const secret = "interest-storage-tests-private-secret-32-bytes";
const owner: User = { id: 1, name: "Owner", displayName: "Owner", email: "", phone: "", image: "",
  kind: "admin", owner: true, archived: false, suspended: false, editor: false, monitor: false, createdAt: "" };
const member: User = { ...owner, id: 2, owner: false, kind: "member" };
const adapter = interestTestPool;
function event(changes: Partial<InterestEventInput> = {}): InterestEventInput {
  return { event_uuid: randomUUID(), subject_key: "u:2", actor_id: 2, visitor_id: null,
    action: "card_open", target_type: "medicine", target_id: 7,
    dimension_text: "", label: "دواء", pathname: "/medicine-market", occurred_at: "2099-04-10T10:00:00.123456Z", ...changes };
}
async function server(pool: Pool) {
  return interestTestRemote(pool, secret, owner);
}

test("interest append is atomic, UUID-idempotent and preserves event-time first/last across delayed queues", async t => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(await readFile("apps/api/market-migrations/20261129_interest_storage.sql", "utf8"));
  await db.exec(`INSERT INTO analytics.interest_storage_state(singleton,run_id,phase)
    VALUES(TRUE,'11111111-1111-4111-8111-111111111111','active')`);
  await db.exec(await readFile("apps/api/market-migrations/20261129_zz_interest_daily.sql", "utf8"));
  await db.exec(await readFile("apps/api/market-migrations/20261202_market_browser_profiles.sql","utf8"));
  const pool = adapter(db), latest = event({ label: "الأحدث" });
  const earlier = event({ label: "الأقدم", occurred_at: "2099-04-01T01:02:03.654321Z" });
  assert.equal(await transaction(pool, conn => appendInterestEvents(conn, [latest, latest], "analytics")), 1);
  assert.equal(await transaction(pool, conn => appendInterestEvents(conn, [earlier, latest], "analytics")), 1);
  assert.equal(await transaction(pool, conn => appendInterestEvents(conn, [earlier], "analytics")), 0);
  const totals = await readInterestRows(pool, "analytics", "interest_totals", 0, 10);
  assert.equal(totals[0].total, "2");
  assert.equal(totals[0].first_at, earlier.occurred_at);
  assert.equal(totals[0].last_at, latest.occurred_at);
  assert.equal(totals[0].label, "الأحدث");
  const first = await readInterestRows(pool, "analytics", "interest_first_events", 0, 10);
  assert.equal(first[0].event_uuid, earlier.event_uuid);
  const operator = event({ action: "operator_activity", target_type: "operator_search", target_id: 2,
    label: JSON.stringify({ employeeId: 9, searchText: "صنف", detailKey: null }), pathname: "company.items" });
  await transaction(pool, conn => appendInterestEvents(conn, [operator], "analytics"));
  assert.equal((await interestManifest(pool, "analytics")).interest_totals.count, "2");
  assert.equal((await pool.query("SELECT total::text FROM analytics.interest_totals WHERE action='operator_activity'")).rows[0].total, "1");
  assert.equal((await interestManifest(pool, "analytics")).interest_events.count, "3");
  await assert.rejects(readInterestRows(pool, "analytics;DROP SCHEMA public", "interest_events", 0, 10));
});

test("private copy verifies every value, is resumable and protects immutable source and bigint/microsecond precision", async t => {
  const source = new PGlite(), target = new PGlite();
  t.after(async () => { await source.close(); await target.close(); });
  await source.exec(await readFile("apps/api/migrations/20261114_interest_events.sql", "utf8"));
  await target.exec(await readFile("apps/api/market-migrations/20261129_interest_storage.sql", "utf8"));
  await target.exec(await readFile("apps/api/market-migrations/20261129_zz_interest_daily.sql", "utf8"));
  await target.exec(await readFile("apps/api/market-migrations/20261202_market_browser_profiles.sql","utf8"));
  const primary = adapter(source), market = adapter(target);
  const original = event();
  await transaction(primary, db => appendInterestEvents(db, [original], "public"));
  await source.exec("UPDATE interest_events SET id=9007199254740993; UPDATE interest_totals SET total=9007199254740993;");
  const manifest = await interestManifest(primary, "public");
  const remote = await server(market); t.after(remote.close);
  const runId = randomUUID();
  assert.equal((await remote.call("prepare", { runId }, owner, false)).status, 401);
  assert.equal((await remote.call("prepare", { runId }, member)).status, 403);
  assert.equal((await remote.call("append", { events: [original] }, member)).status, 503);
  assert.equal((await remote.call("prepare", { runId })).status, 200);
  assert.equal((await remote.call("prepare", { runId: randomUUID() })).status, 409);
  for (const table of interestTables) {
    const rows = await readInterestRows(primary, "public", table, 0, 1000);
    if (table === "interest_events") {
      assert.equal(rows[0].id, "9007199254740993");
      assert.equal(rows[0].occurred_at, original.occurred_at);
      assert.equal((await remote.call("copy", { runId, table, offset: 1, rows })).status, 409);
    }
    const copied = await remote.call("copy", { runId, table, offset: 0, rows });
    assert.equal(copied.status, 200, JSON.stringify(copied));
    assert.equal((await remote.call("copy", { runId, table, offset: 0, rows })).data.replayed, true);
    const changed = structuredClone(rows); changed[0].label = "تغيير غير مسموح";
    assert.equal((await remote.call("copy", { runId, table, offset: 0, rows: changed })).status, 409);
  }
  const wrong = structuredClone(manifest); wrong.interest_events.hash = "0".repeat(32);
  assert.equal((await remote.call("activate", { runId, manifest: wrong })).status, 409);
  const active = await remote.call("activate", { runId, manifest });
  assert.equal(active.status, 200, JSON.stringify(active)); assert.equal(active.data.phase, "active");
  assert.deepEqual(await interestManifest(market, "analytics"), manifest);
  assert.deepEqual(await interestManifest(primary, "public"), manifest, "source never modified by remote migration");
  assert.equal((await remote.call("activate", { runId, manifest })).status, 200, "uncertain activate replies can be retried");
  assert.equal((await remote.call("append", { events: [event({ actor_id: 1, subject_key: "u:1" })] }, member)).status, 403);
  const fresh = event({ occurred_at: "2099-04-11T10:00:00.123457Z" });
  assert.equal((await remote.call("append", { events: [fresh] }, member)).data.saved, 1);
  assert.equal((await remote.call("drain", { runId, events: [fresh] })).data.saved, 0);
  const rows = await readInterestRows(market, "analytics", "interest_events", 0, 10);
  assert.equal(rows[1].id, "9007199254740994", "new sequence follows imported bigint");
  assert.equal((await readInterestRows(market, "analytics", "interest_totals", 0, 10))[0].total, "9007199254740994");
  assert.equal((await remote.call("activate", { runId, manifest })).status, 200, "activation replay uses verified snapshot after live writes");
  assert.equal((await remote.call("report", { days: 0 }, member)).status, 403);
  const report = await remote.call("report", { days: 0 });
  assert.equal(report.status, 200, JSON.stringify(report));
  assert.equal(report.data.users[0].actorId, 2);
  assert.equal(report.data.actions[0].total, "9007199254740994");
});

test("activity applies resolved-name filters before numeric cursor pagination without requiring company tables", async t => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(await readFile("apps/api/market-migrations/20261129_interest_storage.sql", "utf8"));
  await db.exec(await readFile("apps/api/market-migrations/20261129_zz_interest_daily.sql", "utf8"));
  await db.exec(await readFile("apps/api/market-migrations/20261202_market_browser_profiles.sql","utf8"));
  const pool = adapter(db), remote = await server(pool); t.after(remote.close);
  const runId = randomUUID(), empty = await interestManifest(pool, "analytics");
  assert.equal((await remote.call("prepare", { runId })).status, 200);
  assert.equal((await remote.call("activate", { runId, manifest: empty })).status, 200);
  const events = Array.from({ length: 42 }, (_, n) => event({
    event_uuid: `00000000-0000-4000-8000-${String(n + 1).padStart(12, "0")}`,
    subject_key: n === 0 ? "u:2" : "u:3", actor_id: n === 0 ? 2 : 3,
    action: "operator_activity", target_type: "operator_search", target_id: 2,
    label: JSON.stringify({ employeeId: n === 0 ? 9 : 10, detailKey: null, searchText: "باراسيتامول" }),
    pathname: "company.items", dimension_text: "items.search",
  }));
  assert.equal((await remote.call("drain", { runId, events })).data.saved, 42);
  const page = await remote.call("activity", { query: {} });
  assert.equal(page.status, 200, JSON.stringify(page));
  assert.equal(page.data.items.length, 30);
  assert.equal(page.data.items[0].id, "42");
  assert.equal(page.data.items[29].id, "13");
  const second = await remote.call("activity", { query: { cursorAt: page.data.nextCursor.at, cursorId: page.data.nextCursor.id } });
  assert.equal(second.data.items.length, 12); assert.equal(second.data.items[0].id, "12");
  assert.equal((await remote.call("activity", { query: {}, actorIds: [] })).data.items.length, 0);
  const employee = await remote.call("activity", { query: {}, employees: [{ companyId: 2, employeeId: 9 }] });
  assert.equal(employee.data.items.length, 1); assert.equal(employee.data.items[0].id, "1");
  assert.equal(employee.data.items[0].actorId, 2);
  assert.equal((await remote.call("activity", { query: {}, actorIds: [2] })).data.items.length, 1);
  assert.equal((await remote.call("activity", { query: { cursorAt: events[0].occurred_at, cursorId: "bad" } })).status, 400);
  assert.equal((await remote.call("activity", { query: {} }, member)).status, 403);
});
