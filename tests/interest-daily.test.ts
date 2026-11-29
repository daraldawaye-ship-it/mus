import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import type { User } from "../packages/contracts/src/index.ts";
import { transaction } from "../apps/api/src/db.ts";
import { HttpError } from "../apps/api/src/errors.ts";
import { appendInterestEvents, type InterestEventInput } from "../apps/api/src/services/interest-store.ts";
import { createInterestDailyService } from "../apps/api/src/market/interest-daily.ts";
import { interestTestPool, interestTestRemote } from "./helpers/interest-test-runtime.ts";

const owner = { id: 1, name: "Owner", displayName: "Owner", email: "", phone: "", image: "",
  kind: "admin", owner: true, archived: false, suspended: false, editor: false, monitor: false, createdAt: "" } as User;
const member = { ...owner, id: 2, owner: false, kind: "member" } as User;
const secret = "daily-interest-tests-have-no-external-service-123456";
const migration = () => readFile(new URL("../apps/api/market-migrations/20261129_zz_interest_daily.sql", import.meta.url), "utf8");
const event = (id: number, changes: Partial<InterestEventInput> = {}): InterestEventInput => ({
  event_uuid: `11111111-1111-4111-8111-${String(id).padStart(12, "0")}`,
  subject_key: "u:2", actor_id: 2, visitor_id: null, action: "card_open",
  target_type: "medicine", target_id: 7, dimension_text: "", label: "دواء", pathname: "/medicine-market",
  occurred_at: "2026-01-01T20:59:59.999999Z", ...changes,
});
const operator = (id: number, term: string, at: string, employeeId = 7): InterestEventInput => event(id, {
  action: "operator_activity", target_type: "operator_search", target_id: 2,
  dimension_text: "items.search", pathname: "company.items", occurred_at: at,
  label: JSON.stringify({ employeeId, detailKey: null, searchText: term }),
});
const append = (pool: Pool, events: InterestEventInput[]) => transaction(pool,
  db => appendInterestEvents(db, events, "analytics"));

async function fixture(t: TestContext, phase: "active" | "copying" = "active") {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(await readFile(new URL("../apps/api/market-migrations/20261129_interest_storage.sql", import.meta.url), "utf8"));
  await db.query(`INSERT INTO analytics.interest_storage_state(singleton,run_id,phase)
    VALUES(TRUE,'22222222-2222-4222-8222-222222222222',$1)`, [phase]);
  const pool = interestTestPool(db);
  return { db, pool, install: async () => {
    await db.exec(await migration());
    return createInterestDailyService(pool);
  } };
}

test("daily backfill and concurrent-era live inserts count each UUID once, preserving old general lifetime totals", async t => {
  const { db, pool, install } = await fixture(t);
  const oldGeneral = event(1);
  const oldNamed = operator(2, "Paracetamol", "2026-01-01T20:30:00.123456Z");
  const oldOtherTerm = operator(3, "Amoxicillin", "2026-01-01T20:40:00.234567Z");
  const oldBroken = operator(4, "", "2026-01-01T20:50:00.345678Z");
  oldBroken.label = "damaged historical operator label";
  await append(pool, [oldGeneral, oldNamed, oldOtherTerm, oldBroken]);
  await pool.query(`UPDATE analytics.interest_totals SET total=9007199254740993,
    first_at='2010-01-01T01:02:03.987654Z' WHERE action<>'operator_activity'`);
  await pool.query(`UPDATE analytics.interest_first_events SET occurred_at='2010-01-01T01:02:03.987654Z'
    WHERE action<>'operator_activity'`);
  const service = await install();
  let state = await service.status();
  assert.equal(state.ready, false);
  assert.deepEqual(state.rawCounts, { total: "4", summarized: "0", pending: "4" });
  assert.equal(state.dailyCounts.total, "0");
  await assert.rejects(pool.query("DELETE FROM analytics.interest_events"),
    (error: unknown) => (error as { code?: string }).code === "55000");
  assert.equal((await service.status()).rawCounts.total, "4", "old-version pruning rolls back atomically");

  const liveGeneral = event(5, { occurred_at: "2026-01-01T21:00:00.000000Z" });
  const liveNamed = operator(6, "Paracetamol", "2026-01-01T21:00:00.000000Z");
  const liveOtherEmployee = operator(7, "Paracetamol", "2026-01-01T21:01:00.654321Z", 8);
  assert.equal(await append(pool, [liveGeneral, liveNamed, liveNamed, liveOtherEmployee]), 3);
  assert.equal(await append(pool, [oldNamed, liveNamed]), 0,
    "BEFORE INSERT on a conflicting UUID must not summarize an old pending row or recount a live row");
  state = await service.status();
  assert.deepEqual(state.rawCounts, { total: "7", summarized: "3", pending: "4" });
  assert.equal(state.dailyCounts.total, "3");
  assert.equal(state.lifetimeTotals.generalTotal, "9007199254740994");
  await assert.rejects(pool.query("DELETE FROM analytics.interest_events WHERE summary_version=1"),
    (error: unknown) => (error as { code?: string }).code === "55000",
    "retention remains gated until complete coverage, even for a summarized live row");

  const partial = await service.backfill({ batchSize: 2, maxBatches: 1 });
  assert.equal(partial.processed, "2");
  assert.equal(partial.status.ready, false);
  assert.equal(partial.status.rawCounts.pending, "2");
  const laterNamed = operator(8, "Paracetamol", "2026-01-01T21:02:00.765432Z");
  await append(pool, [laterNamed]);
  const finished = await service.backfill({ batchSize: 1, maxBatches: 20 });
  state = finished.status;
  assert.equal(state.ready, true);
  assert.deepEqual(state.rawCounts, { total: "8", summarized: "8", pending: "0" });
  assert.equal(state.backfilledEvents, "4");
  assert.equal(state.liveSummarizedEvents, "4");
  assert.equal(state.dailyCounts.total, "8");
  assert.equal(state.dailyCounts.generalTotal, "2");
  assert.equal(state.dailyCounts.operatorTotal, "6");
  assert.equal(state.lifetimeTotals.generalTotal, "9007199254740994",
    "backfill cannot reconstruct or add to the older general lifetime history");
  assert.equal(state.lifetimeTotals.operatorTotal, "6");
  assert.equal(state.invalidOperatorContexts, "1", "malformed historical labels remain visible and do not halt migration");

  const days = (await pool.query(`SELECT to_char(activity_day,'YYYY-MM-DD') AS day,SUM(total)::text AS total
    FROM analytics.interest_daily GROUP BY activity_day ORDER BY activity_day`)).rows;
  assert.deepEqual(days, [{ day: "2026-01-01", total: "4" }, { day: "2026-01-02", total: "4" }],
    "21:00 UTC starts the next Asia/Aden day exactly");
  const operators = (await pool.query(`SELECT dimension_text,total::text,
    to_char(first_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS first,
    to_char(last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last
    FROM analytics.interest_totals WHERE action='operator_activity'`)).rows;
  assert.equal(operators.length, 4, "term and employee each belong to the permanent aggregate key");
  const sameTerm = operators.find(row => {
    const value = JSON.parse(row.dimension_text);
    return value[2] === "Paracetamol" && value[3] === 7;
  });
  assert(sameTerm);
  assert.deepEqual(JSON.parse(sameTerm.dimension_text), ["items.search", null, "Paracetamol", 7, null]);
  assert.equal(sameTerm.total, "3");
  assert.equal(sameTerm.first, oldNamed.occurred_at);
  assert.equal(sameTerm.last, laterNamed.occurred_at);
  const first = (await pool.query(`SELECT action,event_uuid,
    to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
    FROM analytics.interest_first_events ORDER BY action`)).rows;
  assert.deepEqual(first, [
    { action: "card_open", event_uuid: oldGeneral.event_uuid, at: "2010-01-01T01:02:03.987654Z" },
    { action: "operator_activity", event_uuid: oldNamed.event_uuid, at: oldNamed.occurred_at },
  ]);
  const repeated = await createInterestDailyService(pool).backfill({ batchSize: 2, maxBatches: 2 });
  assert.equal(repeated.processed, "0");
  assert.deepEqual(repeated.status.dailyCounts, state.dailyCounts);
  assert.deepEqual(repeated.status.lifetimeTotals, state.lifetimeTotals);

  // Prove the DB guard checks row coverage as well as the readiness flag.
  await assert.rejects(transaction(pool, async client => {
    await client.query("UPDATE analytics.interest_events SET summary_version=0 WHERE event_uuid=$1", [oldNamed.event_uuid]);
    await client.query("DELETE FROM analytics.interest_events");
  }), (error: unknown) => (error as { code?: string }).code === "55000");
  assert.equal((await service.status()).rawCounts.total, "8");
  await pool.query("DELETE FROM analytics.interest_events");
  const retained = await service.status();
  assert.deepEqual(retained.rawCounts, { total: "0", summarized: "0", pending: "0" });
  assert.deepEqual(retained.dailyCounts, state.dailyCounts);
  assert.deepEqual(retained.lifetimeTotals, state.lifetimeTotals);
  assert.deepEqual(retained.firstEventCounts, state.firstEventCounts);
  assert.equal(retained.ready, true);
});

test("copy-phase raw rows stay uncounted until backfill and new active rows never overlap the imported batch", async t => {
  const { pool, install } = await fixture(t, "copying");
  const service = await install();
  const old = operator(20, "Paracetamol", "2026-01-01T20:00:00.123456Z");
  await append(pool, [old]);
  assert.equal((await service.status()).rawCounts.pending, "1");
  assert.equal((await service.status()).dailyCounts.total, "0");
  await assert.rejects(service.backfill(),
    (error: unknown) => error instanceof HttpError && error.status === 409);
  await pool.query("UPDATE analytics.interest_storage_state SET phase='active'");
  const fresh = operator(21, "Paracetamol", "2026-01-01T21:00:00.123456Z");
  await append(pool, [fresh]);
  let state = await service.status();
  assert.deepEqual(state.rawCounts, { total: "2", summarized: "1", pending: "1" });
  assert.equal(state.dailyCounts.total, "1");
  const backfill = await service.backfill();
  state = backfill.status;
  assert.equal(backfill.processed, "1");
  assert.equal(state.ready, true);
  assert.equal(state.dailyCounts.total, "2");
  assert.equal(state.lifetimeTotals.operatorTotal, "2");
  assert.equal((await service.backfill()).processed, "0");
});

test("history uses inclusive Aden days, exact period visitors and permanent summaries after raw retention", async t => {
  const { pool, install } = await fixture(t);
  const anonymous = "33333333-3333-4333-8333-333333333333";
  const now = (await pool.query(`SELECT to_char((now()-interval '1 hour') AT TIME ZONE 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`)).rows[0].at;
  const history = [
    event(31, { action: "page_view", target_type: "page", target_id: 0, label: "", occurred_at: "2026-01-01T20:59:59.999999Z" }),
    event(32, { action: "page_view", target_type: "page", target_id: 0, label: "", occurred_at: "2026-01-01T21:00:00.000000Z" }),
    event(33, { action: "page_view", target_type: "page", target_id: 0, label: "", subject_key: "u:3", actor_id: 3, occurred_at: "2026-01-02T20:59:59.999999Z" }),
    operator(34, "Paracetamol", "2026-01-01T21:30:00.123456Z"),
    event(35, { action: "search", target_type: "market-search", target_id: 0, label: "", dimension_text: "Paracetamol",
      subject_key: `v:${anonymous}`, actor_id: null, visitor_id: anonymous, occurred_at: "2026-01-02T10:00:00.000000Z" }),
    event(36, { action: "click", target_type: "button", target_id: 0, dimension_text: "فتح", label: "",
      subject_key: "u:3", actor_id: 3, occurred_at: "2026-01-02T21:00:00.000000Z" }),
    operator(37, "Paracetamol", "2026-01-31T21:00:00.000000Z"),
    operator(38, "Paracetamol", now),
  ];
  await append(pool, history);
  const service = await install(), remote = interestTestRemote(pool, secret, owner);
  const range = { from: "2026-01-01", to: "2026-02-01", groupBy: "day" };
  assert.equal((await remote.call("history", range)).status, 503);
  for (const action of ["history", "daily-status", "daily-backfill"])
    assert.equal((await remote.call(action, action === "history" ? range : {}, member)).status, 403);
  const before = await remote.call("report", { days: 0 });
  assert.equal(before.status, 200);
  assert.equal(before.data.summaryReady, false);
  const partial = await service.backfill({ batchSize: 2, maxBatches: 1 });
  assert.equal(partial.ready, false);
  const midway = await remote.call("report", { days: 0 });
  assert.deepEqual(midway.data.actions, before.data.actions);
  assert.deepEqual(midway.data.searches, before.data.searches);
  await service.backfill({ batchSize: 3, maxBatches: 20 });
  const after = await remote.call("report", { days: 0 });
  assert.equal(after.data.summaryReady, true);
  assert.deepEqual(after.data.actions, before.data.actions, "partial lifetime operator totals cannot double count raw fallback");
  assert.deepEqual(after.data.searches, before.data.searches);
  assert.deepEqual(after.data.searches, [{ term: "Paracetamol", total: "4", visitors: 2 }]);
  for (const days of [7, 30, 100]) {
    const report = await remote.call("report", { days });
    assert.equal(report.status, 200);
    assert.deepEqual(report.data.actions, [{ action: "search", total: "1", visitors: 1 }]);
    assert.deepEqual(report.data.searches, [{ term: "Paracetamol", total: "1", visitors: 1 }]);
  }
  const daily = await remote.call("history", range);
  assert.equal(daily.status, 200);
  assert.equal(daily.cache, "private, no-store");
  assert.equal(daily.data.total, "7");
  assert.equal(daily.data.visitors, 3, "distinct visitors over a period are not the sum of each day's visitors");
  assert.deepEqual(daily.data.periods, [
    { period: "2026-01-01", total: "1", visitors: 1 },
    { period: "2026-01-02", total: "4", visitors: 3 },
    { period: "2026-01-03", total: "1", visitors: 1 },
    { period: "2026-02-01", total: "1", visitors: 1 },
  ]);
  assert.deepEqual(daily.data.coverage, { earliestDay: "2026-01-01", backfillComplete: true });
  const monthly = await remote.call("history", { ...range, groupBy: "month" });
  assert.deepEqual(monthly.data.periods, [
    { period: "2026-01", total: "6", visitors: 3 }, { period: "2026-02", total: "1", visitors: 1 },
  ]);
  assert.equal(monthly.data.visitors, 3);
  const oneDay = await remote.call("history", { from: "2026-01-02", to: "2026-01-02" });
  assert.equal(oneDay.data.total, "4");
  assert.equal(oneDay.data.visitors, 3);
  const oneUser = await remote.call("history", { ...range, actorIds: [2] });
  assert.equal(oneUser.data.total, "4");
  assert.equal(oneUser.data.visitors, 1);
  assert.deepEqual(oneUser.data.users, [{ subject_key: "u:2", actorId: 2, total: "4" }]);
  const empty = await remote.call("history", { ...range, actorIds: [] });
  assert.equal(empty.data.total, "0");
  assert.equal(empty.data.visitors, 0);
  assert.deepEqual(empty.data.periods, []);
  assert.equal((await remote.call("history", { from: "2026-02-01", to: "2026-01-01" })).status, 400);
  assert.equal((await remote.call("history", { from: "2024-01-01", to: "2026-01-01", groupBy: "day" })).status, 400);

  await pool.query("DELETE FROM analytics.interest_events WHERE occurred_at<now()-interval '100 days'");
  assert.equal((await service.status()).rawCounts.total, "1");
  assert.deepEqual((await remote.call("history", range)).data, daily.data,
    "permanent date history survives normal raw retention unchanged");
  const retainedReport = await remote.call("report", { days: 0 });
  assert.deepEqual(retainedReport.data.actions, after.data.actions);
  assert.deepEqual(retainedReport.data.searches, after.data.searches);
  assert.equal(retainedReport.data.firstEventsRetained, after.data.firstEventsRetained);
});
