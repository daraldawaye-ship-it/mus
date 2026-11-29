import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import type { Request, Response as ExpressResponse, RequestHandler } from "express";
import { ZodError } from "zod";
import type { User } from "../packages/contracts/src/index.ts";
import { transaction } from "../apps/api/src/db.ts";
import { HttpError } from "../apps/api/src/errors.ts";
import { interestStorageRoutes } from "../apps/api/src/market/interest-storage.ts";
import { asUser, marketVerifier } from "../apps/api/src/market/transport.ts";
import { createInterestStorage } from "../apps/api/src/services/interest-storage.ts";
import {
  appendInterestEvents, interestManifest, interestTables,
  type InterestEventInput,
} from "../apps/api/src/services/interest-store.ts";

// These tests never read DATABASE_URL or connect to a deployed database.
// PGlite executes real PostgreSQL statements on one connection. The adapter
// serializes transactions, so these tests do not assert two-session lock timing.
function isolatedPool(db: PGlite): Pool {
  let tail = Promise.resolve();
  const acquire = async () => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    return release;
  };
  const query = async (sql: string, values?: unknown[]) => {
    const result = await db.query(sql, values);
    return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
  };
  const pooledQuery = async (sql: string, values?: unknown[]) => {
    const release = await acquire();
    try { return await query(sql, values); } finally { release(); }
  };
  return {
    query: pooledQuery,
    async connect() {
      let release: (() => void) | undefined;
      return {
        async query(sql: string, values?: unknown[]) {
          if (/^BEGIN\b/i.test(sql)) release = await acquire();
          // Session-level advisory-lock clients do not hold a transaction open.
          // PGlite has one session; concurrent advisory-lock ownership is outside
          // this harness's claims. Real SQL gate/replay behavior is exercised.
          return release ? query(sql, values) : pooledQuery(sql, values);
        },
        release() { release?.(); release = undefined; },
      };
    },
  } as unknown as Pool;
}

const sqlFile = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const event = (suffix: number, changes: Partial<InterestEventInput> = {}): InterestEventInput => ({
  event_uuid: `00000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`,
  subject_key: "u:7", actor_id: 7, visitor_id: null,
  action: "card_open", target_type: "medicine", target_id: 12,
  dimension_text: "", label: "دواء اختباري", pathname: "/medicine-market",
  occurred_at: "2026-11-29T10:00:00.123456Z", ...changes,
});

async function sourceDatabase(t: TestContext) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(await sqlFile("apps/api/migrations/20261114_interest_events.sql"));
  await db.exec(await sqlFile("apps/api/migrations/20261129_interest_storage_source.sql"));
  return { db, pool: isolatedPool(db) };
}

async function seedHistoricalRows(pool: Pool) {
  await transaction(pool, client => appendInterestEvents(client, [event(1)], "public"));
  // Historical aggregates deliberately cannot be reconstructed from the raw
  // table, and both bigint values are beyond JavaScript's exact integer range.
  await pool.query("UPDATE interest_events SET id=$1", ["9007199254740993"]);
  await pool.query(`UPDATE interest_totals SET total=$1,
    first_at='2020-01-02T03:04:05.987654Z', last_at='2026-11-29T10:00:00.123456Z'`,
  ["9007199254740993"]);
  await pool.query(`UPDATE interest_first_events SET occurred_at='2020-01-02T03:04:05.987654Z',
    event_uuid='00000000-0000-4000-8000-000000000099', label='أول حدث محفوظ'`);
  return interestManifest(pool, "public");
}

const owner = {
  id: 1, owner: true, kind: "admin", displayName: "مالك الاختبار", name: "مالك الاختبار",
  archived: false, suspended: false, editor: false, monitor: false,
  email: "", phone: "", image: "", createdAt: "",
} as User;
const visitor = { ...owner, id: 7, owner: false, kind: "member", displayName: "مستخدم الاختبار" } as User;
const runId = "22222222-2222-4222-8222-222222222222";
const secret = "isolated-interest-storage-test-secret-000000000000000";

async function destinationBridge(t: TestContext) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(await sqlFile("apps/api/market-migrations/20261129_interest_storage.sql"));
  await db.exec(await sqlFile("apps/api/market-migrations/20261129_zz_interest_daily.sql"));
  const pool = isolatedPool(db), router = interestStorageRoutes(pool), verify = marketVerifier(secret);
  const faults: { before?: string; after?: string } = {};
  const requests: string[] = [];

  // The environment disallows listening sockets. Exercise the real route
  // middleware/handlers and signature verification in process, replacing only
  // the network transport so response loss can be injected after DB commit.
  t.mock.method(globalThis, "fetch", async (input: string | URL | globalThis.Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "http://analytics-test.invalid", "tests never contact a real host");
    const action = url.pathname.split("/").at(-1)!;
    requests.push(action);
    if (faults.before === action) { delete faults.before; throw new TypeError("synthetic unavailable destination"); }
    const raw = String(init?.body ?? ""), headers = new Headers(init?.headers);
    const context = verify(init?.method ?? "GET", url.pathname,
      headers.get("x-market-context") ?? "", headers.get("x-market-signature") ?? "", raw);
    const route = router.stack.find(layer => layer.route?.path === `/${action}` &&
      (layer.route as typeof layer.route & { methods?: Record<string, boolean> }).methods?.post);
    assert(route?.route, `destination route ${action} is available`);
    const req = {
      method: "POST", path: `/${action}`, url: `/${action}`,
      originalUrl: url.pathname, body: JSON.parse(raw), query: {},
      auth: context.user ? { user: asUser(context.user), tokenHash: "", csrf: "" } : undefined,
    } as unknown as Request;
    const handlers = [
      ...router.stack.filter(layer => !layer.route).map(layer => layer.handle),
      ...route.route.stack.map(layer => layer.handle),
    ] as RequestHandler[];
    const response = await new Promise<Response>((resolve, reject) => {
      let status = 200, finished = false;
      const res = Object.assign(new EventEmitter(), {
        status(value: number) { status = value; return res; },
        set() { return res; },
        json(payload: unknown) {
          if (finished) return res;
          finished = true;
          res.emit("finish");
          resolve(new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } }));
          return res;
        },
      }) as unknown as ExpressResponse;
      const next = (error?: unknown): void => {
        if (error) {
          if (error instanceof HttpError) {
            res.status(error.status).json({ error: { code: error.code, message: error.message } });
          } else if (error instanceof ZodError) {
            res.status(400).json({ error: { code: "validation", message: error.message } });
          } else { res.emit("close"); reject(error); }
          return;
        }
        const handler = handlers.shift();
        if (!handler) { reject(new Error(`Route ${action} did not respond`)); return; }
        try { handler(req, res, next); } catch (error) { next(error); }
      };
      next();
    });
    if (faults.after === action) { delete faults.after; throw new TypeError("synthetic acknowledgement lost after commit"); }
    return response;
  });
  return { db, pool, faults, requests, options: { url: "http://analytics-test.invalid", secret } };
}

test("source triggers allow the original writer only in main and freeze all three tables", async t => {
  const { pool } = await sourceDatabase(t);
  const original = await seedHistoricalRows(pool);
  for (const mode of ["copying", "market"]) {
    await pool.query("UPDATE interest_storage_control SET mode=$1 WHERE singleton", [mode]);
    const inserts = [
      `INSERT INTO interest_events(event_uuid,subject_key,action,pathname)
        VALUES('00000000-0000-4000-8000-000000000090','u:8','page_view','/')`,
      `INSERT INTO interest_totals(subject_key,action,target_type,target_id,dimension_text,pathname,total,first_at,last_at)
        VALUES('u:8','page_view','page',0,'','/',1,now(),now())`,
      `INSERT INTO interest_first_events(subject_key,action,target_type,target_id,pathname,event_uuid,occurred_at)
        VALUES('u:8','page_view','page',0,'/','00000000-0000-4000-8000-000000000090',now())`,
    ];
    for (let index = 0; index < interestTables.length; index++) {
      const table = interestTables[index];
      for (const sql of [inserts[index], `UPDATE ${table} SET pathname=pathname`, `DELETE FROM ${table}`]) {
        await assert.rejects(pool.query(sql), (error: unknown) => {
          assert.equal((error as { code?: string }).code, "55000", `${mode}: ${sql}`);
          return true;
        });
      }
    }
    assert.deepEqual(await interestManifest(pool, "public"), original,
      `legacy insert, update, and retention delete cannot change the ${mode} source`);
  }
  // An absent gate row is fail-closed, including a partially initialized worker.
  await pool.query("DELETE FROM interest_storage_control");
  await assert.rejects(pool.query("DELETE FROM interest_events"),
    (error: unknown) => (error as { code?: string }).code === "55000");
  assert.deepEqual(await interestManifest(pool, "public"), original);
});

test("a failed destination prepare leaves the source writable and no inbox events stranded", async t => {
  const { pool } = await sourceDatabase(t);
  const remote = await destinationBridge(t);
  const storage = createInterestStorage(pool, remote.options);
  remote.faults.before = "prepare";
  await assert.rejects(storage.start(runId, owner),
    (error: unknown) => error instanceof HttpError && error.status === 503);
  assert.equal(await storage.mode(), "main");
  assert.equal(await storage.append([event(1)], visitor), 1);
  assert.equal((await pool.query("SELECT count(*)::text AS n FROM interest_events")).rows[0].n, "1");
  assert.equal((await pool.query("SELECT count(*)::text AS n FROM interest_pending_events")).rows[0].n, "0");
  assert.equal((await remote.pool.query("SELECT count(*)::text AS n FROM analytics.interest_storage_state")).rows[0].n, "0");
});

test("cutover preserves an exact baseline and drains durable pending events once across lost acknowledgements", async t => {
  const { pool } = await sourceDatabase(t);
  const baseline = await seedHistoricalRows(pool);
  const remote = await destinationBridge(t);
  const storage = createInterestStorage(pool, remote.options);
  const started = await storage.start(runId, owner);
  assert.equal(started.mode, "copying");
  assert.deepEqual(started.baseline, baseline);

  // All events accepted during migration are durable, including an earlier
  // client's retry. The three historical source tables remain byte-equivalent.
  const second = event(2, { occurred_at: "2026-11-29T10:01:00.123456Z" });
  const operator = event(3, {
    action: "operator_activity", target_type: "avatar_menu", target_id: 2,
    dimension_text: "profile", pathname: "company.overview",
    label: JSON.stringify({ employeeId: 55, detailKey: null, searchText: null }),
  });
  assert.equal(await storage.append([second], visitor), 1);
  assert.equal(await storage.append([second], visitor), 0, "the inbox is idempotent by UUID");
  assert.equal(await storage.append([event(1), operator], visitor), 2);
  assert.equal((await pool.query("SELECT count(*)::text AS n FROM interest_pending_events WHERE delivered_at IS NULL")).rows[0].n, "3");
  assert.deepEqual(await interestManifest(pool, "public"), baseline);
  await assert.rejects(storage.cutover(runId, owner),
    (error: unknown) => error instanceof HttpError && error.status === 409);

  // The first remote batch commits, but the source never receives the ACK.
  remote.faults.after = "copy";
  await assert.rejects(storage.step(runId, owner, 1, 8),
    (error: unknown) => error instanceof HttpError && error.status === 503);
  const afterLostBatch = (await pool.query("SELECT copied FROM interest_storage_control")).rows[0].copied;
  assert.equal(afterLostBatch.interest_events, 0);
  assert.equal((await remote.pool.query("SELECT count(*)::text AS n FROM analytics.interest_storage_batches")).rows[0].n, "1");
  const copied = await storage.step(runId, owner, 1, 8);
  assert.equal(copied.readyToActivate, true);
  assert.deepEqual(await interestManifest(remote.pool, "analytics"), baseline,
    "copy retries cannot increment or reconstruct historical aggregates");
  assert.equal((await remote.pool.query("SELECT count(*)::text AS n FROM analytics.interest_storage_batches")).rows[0].n, "3");

  // Destination activation is also replayable if the source does not learn
  // that it succeeded. New arrivals still go to the durable source inbox.
  remote.faults.after = "activate";
  await assert.rejects(storage.cutover(runId, owner),
    (error: unknown) => error instanceof HttpError && error.status === 503);
  assert.equal((await pool.query("SELECT mode FROM interest_storage_control")).rows[0].mode, "copying");
  assert.equal((await remote.pool.query("SELECT phase FROM analytics.interest_storage_state")).rows[0].phase, "active");
  assert.equal(await storage.append([event(4, { occurred_at: "2026-11-29T10:02:00.654321Z" })], visitor), 1);
  assert.deepEqual(await interestManifest(pool, "public"), baseline);

  // The drain commits, but delivery evidence remains unset after a lost ACK.
  // A newly created coordinator simulates a restarted application process.
  remote.faults.after = "drain";
  await assert.rejects(storage.cutover(runId, owner),
    (error: unknown) => error instanceof HttpError && error.status === 503);
  assert.equal((await pool.query("SELECT mode FROM interest_storage_control")).rows[0].mode, "market");
  assert.equal((await pool.query("SELECT count(*)::text AS n FROM interest_pending_events WHERE delivered_at IS NULL")).rows[0].n, "4");
  const beforeDrainReplay = await interestManifest(remote.pool, "analytics");
  const restarted = createInterestStorage(pool, remote.options);
  const drained = await restarted.drain(runId, owner);
  assert.equal(drained.inbox.delivered, 4);
  assert.equal(drained.inbox.pending, "0");
  assert.deepEqual(await interestManifest(remote.pool, "analytics"), beforeDrainReplay);
  const evidence = (await pool.query(`SELECT count(*)::text AS retained,
    count(*) FILTER(WHERE delivered_at IS NOT NULL)::text AS delivered FROM interest_pending_events`)).rows[0];
  assert.deepEqual(evidence, { retained: "4", delivered: "4" }, "successful drain keeps its source evidence");
  assert.deepEqual(await interestManifest(pool, "public"), baseline, "no source history was modified or deleted");

  const rows = await remote.pool.query(`SELECT id::text,event_uuid,
    to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
    FROM analytics.interest_events ORDER BY id`);
  assert.equal(rows.rows.length, 4, "a queued historical duplicate is not inserted twice");
  assert.equal(rows.rows[0].id, "9007199254740993");
  assert.equal(rows.rows[0].at, "2026-11-29T10:00:00.123456Z");
  assert(rows.rows.slice(1).every(row => BigInt(row.id) > 9007199254740993n), "the destination sequence advances beyond imported IDs");
  assert.equal(rows.rows.find(row => row.event_uuid === event(4).event_uuid)?.at,
    "2026-11-29T10:02:00.654321Z");
  const totals = (await remote.pool.query(`SELECT total::text,
    to_char(first_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS first,
    to_char(last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last
    FROM analytics.interest_totals WHERE action<>'operator_activity'`)).rows;
  assert.deepEqual(totals, [{ total: "9007199254740995", first: "2020-01-02T03:04:05.987654Z", last: "2026-11-29T10:02:00.654321Z" }],
    "only two new regular events affect the preserved general lifetime total");
  assert.equal((await remote.pool.query("SELECT total::text FROM analytics.interest_totals WHERE action='operator_activity'")).rows[0].total,"1",
    "the live daily trigger preserves a separate permanent operator total");
  const first = (await remote.pool.query(`SELECT event_uuid,label,
    to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
    FROM analytics.interest_first_events WHERE action<>'operator_activity'`)).rows;
  assert.deepEqual(first, [{ event_uuid: "00000000-0000-4000-8000-000000000099", label: "أول حدث محفوظ", at: "2020-01-02T03:04:05.987654Z" }]);

  const repeatedDrain = await restarted.drain(runId, owner);
  assert.equal(repeatedDrain.inbox.delivered, 0);
  assert.equal(repeatedDrain.inbox.pending, "0");

  // A destination outage, or a process lacking destination configuration,
  // must fail closed after cutover. Neither may append to source or its inbox.
  remote.faults.before = "append";
  await assert.rejects(restarted.append([event(5)], visitor),
    (error: unknown) => error instanceof HttpError && error.status === 503);
  const unconfigured = createInterestStorage(pool);
  await assert.rejects(unconfigured.append([event(6)], visitor),
    (error: unknown) => error instanceof HttpError && error.status === 503);
  assert.deepEqual(await interestManifest(pool, "public"), baseline);
  assert.deepEqual(await interestManifest(remote.pool, "analytics"), beforeDrainReplay);
  assert.equal((await pool.query("SELECT count(*)::text AS n FROM interest_pending_events")).rows[0].n, "4");
});
