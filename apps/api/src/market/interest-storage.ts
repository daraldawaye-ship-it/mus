import { browserListQuery, listMarketBrowsers, marketBrowserInput, touchMarketBrowser } from "./browser-profiles.ts";
import { createHash } from "node:crypto";
import { Router, type Request } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction, type Database } from "../db.ts";
import { handler, parse } from "../http.ts";
import { HttpError } from "../errors.ts";
import { operatorActivityDetailLabels } from "../../../../packages/contracts/src/operator-activity.ts";
import { createInterestDailyService } from "./interest-daily.ts";
import {
  appendInterestEvents, interestColumns, interestManifest, interestRelation,
  interestTables, type InterestEventInput, type InterestManifest, type InterestTable,
} from "../services/interest-store.ts";

const schema = "analytics";
const positiveId = z.number().int().positive().max(2147483647);
const bigInteger = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine(value => /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n);
const instant = z.iso.datetime();
const eventShape = {
  event_uuid: z.string().uuid(), subject_key: z.string(),
  actor_id: positiveId.nullable(), visitor_id: z.string().uuid().nullable(),
  action: z.string(), target_type: z.string(), target_id: z.number().int().min(0).max(2147483647),
  dimension_text: z.string(), label: z.string(), pathname: z.string(), occurred_at: instant,
};
const eventSchema = z.object(eventShape).strict();
const rowSchemas = {
  interest_events: eventSchema.extend({ id: bigInteger.refine(value => value !== "0") }),
  interest_totals: z.object({
    subject_key: z.string(), action: z.string(), target_type: z.string(),
    target_id: z.number().int().min(0).max(2147483647), dimension_text: z.string(),
    pathname: z.string(), label: z.string(), total: bigInteger, first_at: instant, last_at: instant,
  }).strict(),
  interest_first_events: eventSchema,
};
const runSchema = z.object({ runId: z.string().uuid() }).strict();
const copySchema = z.object({
  runId: z.string().uuid(), table: z.enum(interestTables),
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  rows: z.array(z.unknown()).min(1).max(1000),
}).strict();
const tableManifestSchema = z.object({ count: bigInteger, hash: z.string().regex(/^[0-9a-f]{32}$/) }).strict();
const manifestSchema = z.object({
  interest_events: tableManifestSchema, interest_totals: tableManifestSchema, interest_first_events: tableManifestSchema,
}).strict();
const activateSchema = runSchema.extend({ manifest: manifestSchema });
const appendSchema = z.object({ events: z.array(eventSchema.extend({
  action: z.enum(["page_view", "click", "card_open", "search", "operator_activity"]),
})).min(1).max(1000), browserProfile:marketBrowserInput.optional() }).strict();
const drainSchema = appendSchema.omit({browserProfile:true}).extend({ runId: z.string().uuid() });

function owner(req: Request): void {
  if (!req.auth?.user.owner || req.auth.user.archived || req.auth.user.suspended)
    throw new HttpError(403, "forbidden", "هذه العملية لمالك الموقع فقط");
}
const conflict = (message: string) => new HttpError(409, "interest_storage_conflict", message);
async function state(db: Database, lock = false) {
  return (await db.query(`SELECT run_id AS "runId",phase,verified_manifest AS manifest,
    activated_at AS "activatedAt" FROM analytics.interest_storage_state
    WHERE singleton${lock ? " FOR UPDATE" : ""}`)).rows[0] as
      { runId: string; phase: "copying" | "active"; manifest: InterestManifest | null; activatedAt: unknown } | undefined;
}
async function status(db: Database, withActualCounts = true) {
  const current = await state(db);
  const copied = Object.fromEntries(interestTables.map(table => [table, "0"])) as Record<InterestTable, string>;
  if (current) {
    const rows = (await db.query(`SELECT table_name,sum(row_count)::text AS copied
      FROM analytics.interest_storage_batches WHERE run_id=$1 GROUP BY table_name`, [current.runId])).rows;
    for (const row of rows) copied[row.table_name as InterestTable] = row.copied;
  }
  let actualCounts: Record<string, string> | undefined;
  if (withActualCounts) {
    const rows = (await db.query(`SELECT 'interest_events' AS name,count(*)::text AS count FROM analytics.interest_events
      UNION ALL SELECT 'interest_totals',count(*)::text FROM analytics.interest_totals
      UNION ALL SELECT 'interest_first_events',count(*)::text FROM analytics.interest_first_events`)).rows;
    actualCounts = Object.fromEntries(rows.map(row => [row.name, row.count]));
  }
  return { phase: current?.phase ?? null, runId: current?.runId ?? null, manifest: current?.manifest ?? null, copied,
    ...(actualCounts ? { actualCounts } : {}) };
}
function matchesManifest(a: InterestManifest, b: InterestManifest): boolean {
  return interestTables.every(table => a[table].count === b[table].count && a[table].hash === b[table].hash);
}
function validateActor(events: InterestEventInput[], actorId: number | null) {
  for (const event of events) {
    const expected = actorId === null ? `v:${event.visitor_id}` : `u:${actorId}`;
    if (event.actor_id !== actorId || event.subject_key !== expected ||
        (actorId === null ? event.visitor_id === null || event.action === "operator_activity" : event.visitor_id !== null))
      throw new HttpError(403, "interest_actor_mismatch", "هوية الحدث لا تطابق الطلب المعتمد");
  }
}

const activityQuerySchema = z.object({
  event: z.string().trim().max(120).default(""),
  from: z.iso.date().refine(value => value >= "1900-01-01" && value <= "9998-12-31").optional(),
  to: z.iso.date().refine(value => value >= "1900-01-01" && value <= "9998-12-31").optional(),
  cursorAt: instant.optional(), cursorId: bigInteger.refine(value => value !== "0").optional(),
}).strict().refine(q => !q.from || !q.to || q.from <= q.to)
  .refine(q => Boolean(q.cursorAt) === Boolean(q.cursorId));
const activitySchema = z.object({
  query: activityQuerySchema,
  audience: z.enum(["all","registered","visitors"]).default("all"),
  guestDeviceSearch: z.string().trim().min(1).max(100).optional(),
  actorIds: z.array(positiveId).max(10000).optional(),
  employees: z.array(z.object({ companyId: positiveId, employeeId: positiveId }).strict()).max(10000).optional(),
}).strict();
const reportSchema = z.object({ days: z.union([z.literal(0), z.literal(7), z.literal(30), z.literal(100)]).default(30) }).strict();
const historySchema = z.object({
  from: z.iso.date().refine(value => value >= "1900-01-01" && value <= "9998-12-31"),
  to: z.iso.date().refine(value => value >= "1900-01-01" && value <= "9998-12-31"),
  groupBy: z.enum(["day", "month"]).default("day"),
  actorIds: z.array(positiveId).max(10000).optional(),
}).strict().refine(q => q.from <= q.to, "تاريخ البداية يجب ألا يكون بعد النهاية")
  .refine(q => (Date.parse(q.to) - Date.parse(q.from)) / 86400000 + 1 <= (q.groupBy === "day" ? 366 : 3660),
    "الفترة اليومية لا تتجاوز 366 يومًا، والشهرية لا تتجاوز 3660 يومًا");
const dailyBackfillSchema = z.object({
  batchSize: z.number().int().min(50).max(1000).default(500),
  maxBatches: z.number().int().min(1).max(16).default(8),
}).strict();
const activityLabels = { page_view: "فتح صفحة", click: "نقر", card_open: "فتح كرت", search: "بحث", operator_activity: "نشاط المشغل" };
const pageSize = 30;

async function summariesReady(db: Database): Promise<boolean> {
  return (await db.query("SELECT ready FROM analytics.interest_summary_state WHERE singleton")).rows[0]?.ready === true;
}
// Both raw and permanent summaries use the same reporting categories. The
// operator search payload remains untouched in the event log.
const reportAction = "CASE WHEN t.action='operator_activity' AND t.target_type='operator_search' THEN 'search' ELSE t.action END";
const reportSearchTerm = "CASE WHEN t.action='operator_activity' AND t.target_type='operator_search' THEN COALESCE(analytics.interest_operator_context(t.label)->>'searchText','') ELSE t.dimension_text END";

/** Mount only after marketVerifier, never on the website's public API router. */
export function interestStorageRoutes(pool: Pool): Router {
  const router = Router();
  const daily = createInterestDailyService(pool);
  let nextPruneAt = Date.now() + 60 * 60 * 1000;
  const prune = () => {
    if (Date.now() < nextPruneAt) return;
    nextPruneAt = Date.now() + 60 * 60 * 1000;
    void transaction(pool, async db => {
      if (!(await db.query("SELECT pg_try_advisory_xact_lock(81912026) AS acquired")).rows[0]?.acquired ||
          (await state(db))?.phase !== "active" || !await summariesReady(db)) return;
      await db.query(`DELETE FROM analytics.interest_events WHERE id IN(
        SELECT id FROM analytics.interest_events WHERE occurred_at<now()-interval '100 days' AND summary_version=1
        ORDER BY occurred_at,id LIMIT 25000)`);
    }).catch(error => console.error("INTEREST_EVENT_RETENTION_ERROR", error instanceof Error ? error.name : "unknown"));
  };
  // This private analytics channel shares no company tables and has its own
  // admission limit so a burst cannot consume all market connections.
  let active = 0;
  router.use((_req, res, next) => {
    if (active >= 3) return res.status(503).set("Retry-After", "2").json({ error: { code: "interest_busy", message: "تسجيل التفاعل مشغول مؤقتًا" } });
    active++;
    let released = false;
    const release = () => { if (!released) { released = true; active--; } };
    res.once("finish", release); res.once("close", release); next();
  });
  router.get("/status", handler(async (req, res) => { owner(req); res.json(await status(pool)); }));
  router.post("/status", handler(async (req, res) => { owner(req); parse(z.object({}).strict(), req.body ?? {}); res.json(await status(pool)); }));
  router.post("/daily-status", handler(async (req, res) => {
    owner(req); parse(z.object({}).strict(), req.body ?? {});
    res.set("Cache-Control", "private, no-store").json(await daily.status());
  }));
  router.post("/daily-backfill", handler(async (req, res) => {
    owner(req);
    const input = parse(dailyBackfillSchema, req.body ?? {});
    res.set("Cache-Control", "private, no-store").json(await daily.backfill(input));
  }));
  router.post("/prepare", handler(async (req, res) => {
    owner(req);
    const { runId } = parse(runSchema, req.body);
    const result = await transaction(pool, async db => {
      await db.query("SELECT pg_advisory_xact_lock(81912029)");
      const current = await state(db, true);
      if (current) {
        if (current.runId !== runId) throw conflict("توجد عملية نقل أخرى؛ لا يمكن استبدالها");
        return status(db);
      }
      for (const table of interestTables) {
        if ((await db.query(`SELECT 1 FROM ${interestRelation(schema, table)} LIMIT 1`)).rowCount)
          throw conflict("وجهة النقل ليست فارغة؛ لن تُفرغ بيانات موجودة");
      }
      await db.query("INSERT INTO analytics.interest_storage_state(singleton,run_id,phase) VALUES(true,$1,'copying')", [runId]);
      return status(db);
    });
    res.json(result);
  }));
  router.post("/copy", handler(async (req, res) => {
    owner(req);
    const input = parse(copySchema, req.body);
    const rows = input.rows.map(row => rowSchemas[input.table].parse(row)) as Record<string, unknown>[];
    const digest = createHash("sha256").update(JSON.stringify(rows.map(row => interestColumns[input.table].map(column => row[column])))).digest("hex");
    const result = await transaction(pool, async db => {
      const current = await state(db, true);
      if (!current || current.runId !== input.runId) throw conflict("معرّف النقل لا يطابق الوجهة");
      const receipt = (await db.query(`SELECT row_count,digest FROM analytics.interest_storage_batches
        WHERE run_id=$1 AND table_name=$2 AND batch_offset=$3`, [input.runId, input.table, input.offset])).rows[0];
      if (receipt) {
        if (receipt.digest !== digest || receipt.row_count !== rows.length) throw conflict("محتوى الدفعة يختلف عن النسخة المحفوظة");
        return { ...await status(db, false), copiedRows: rows.length, replayed: true };
      }
      if (current.phase !== "copying") throw conflict("انتهى النقل ولا يمكن تغيير النسخة التاريخية");
      const expected = (await db.query(`SELECT COALESCE(sum(row_count),0)::text AS next
        FROM analytics.interest_storage_batches WHERE run_id=$1 AND table_name=$2`, [input.runId, input.table])).rows[0].next;
      if (BigInt(expected) !== BigInt(input.offset)) throw conflict("الدفعة لا تبدأ من موضع الاستئناف الصحيح");
      const relation = interestRelation(schema, input.table), columns = interestColumns[input.table].join(",");
      // Exact insertion, never replay through aggregate-increment logic. A
      // conflicting key rejects the entire batch, preserving every existing row.
      await db.query(`INSERT INTO ${relation}(${columns})
        SELECT ${columns} FROM jsonb_populate_recordset(NULL::${relation},$1::jsonb)`, [JSON.stringify(rows)]);
      await db.query(`INSERT INTO analytics.interest_storage_batches(run_id,table_name,batch_offset,row_count,digest)
        VALUES($1,$2,$3,$4,$5)`, [input.runId, input.table, input.offset, rows.length, digest]);
      return { ...await status(db, false), copiedRows: rows.length, replayed: false };
    });
    res.json(result);
  }));
  router.post("/activate", handler(async (req, res) => {
    owner(req);
    const input = parse(activateSchema, req.body);
    const result = await transaction(pool, async db => {
      await db.query("SET LOCAL statement_timeout='15000'");
      const current = await state(db, true);
      if (!current || current.runId !== input.runId) throw conflict("معرّف النقل لا يطابق الوجهة");
      if (current.phase === "active") {
        if (!current.manifest || !matchesManifest(current.manifest, input.manifest)) throw conflict("بصمة النقل المعتمدة مختلفة");
        return status(db);
      }
      const actual = await interestManifest(db, schema);
      if (!matchesManifest(actual, input.manifest)) throw conflict("لم تتطابق بيانات النقل كاملة؛ لن تتحول الكتابة");
      await db.query(`SELECT setval(pg_get_serial_sequence('analytics.interest_events','id'),
        COALESCE((SELECT max(id) FROM analytics.interest_events),1),
        EXISTS(SELECT 1 FROM analytics.interest_events))`);
      await db.query(`UPDATE analytics.interest_storage_state SET phase='active',verified_manifest=$1::jsonb,activated_at=now()
        WHERE singleton`, [JSON.stringify(actual)]);
      return status(db);
    });
    res.json(result);
  }));
  router.post("/append", handler(async (req, res) => {
    if (req.auth?.user.archived) throw new HttpError(403, "forbidden", "الحساب غير متاح");
    const { events,browserProfile } = parse(appendSchema, req.body);
    validateActor(events, req.auth?.user.id ?? null);
    const saved = await transaction(pool, async db => {
      if ((await state(db))?.phase !== "active") throw new HttpError(503, "interest_storage_pending", "نقل سجل التفاعل قيد التجهيز");
      let browserId:string|undefined;
      if(browserProfile){
        await db.query("SAVEPOINT browser_profile_touch");
        try { browserId=await touchMarketBrowser(db,browserProfile); }
        catch {
          await db.query("ROLLBACK TO SAVEPOINT browser_profile_touch");
          console.warn("MARKET_BROWSER_PROFILE_TOUCH_UNAVAILABLE");
        }
        await db.query("RELEASE SAVEPOINT browser_profile_touch");
      }
      return appendInterestEvents(db, events, schema,browserId);
    });
    res.status(202).json({ saved });
    prune();
  }));
  router.post("/drain", handler(async (req, res) => {
    owner(req);
    const { runId, events } = parse(drainSchema, req.body);
    const saved = await transaction(pool, async db => {
      const current = await state(db);
      if (current?.phase !== "active" || current.runId !== runId) throw conflict("لا يمكن تفريغ طابور النقل في هذه الحالة");
      return appendInterestEvents(db, events, schema);
    });
    res.status(202).json({ saved });
  }));
  router.post("/browser-profiles",handler(async(req,res)=>{
    owner(req);
    res.set("Cache-Control","private, no-store").json(await listMarketBrowsers(pool,parse(browserListQuery,req.body)));
  }));
  router.post("/activity", handler(async (req, res) => {
    owner(req);
    const input = parse(activitySchema, req.body), q = input.query;
    const rows = (await pool.query(`WITH matching_browsers AS (
      SELECT id FROM analytics.browser_profiles
      WHERE $12::text IS NOT NULL AND (
        strpos(lower(concat_ws(' ',label,browser,operating_system,
          'MKT-'||lpad(id::text,GREATEST(6,length(id::text)),'0'))),lower($12::text))>0
        OR strpos(lower(concat_ws(' · ',browser,operating_system)),lower($12::text))>0)
    ), evidence AS (
      SELECT e.*,CASE WHEN action='operator_activity' THEN analytics.interest_operator_context(label) ELSE NULL END AS context
      FROM analytics.interest_events e
      WHERE ($1::date IS NULL OR occurred_at>=($1::timestamp AT TIME ZONE 'Asia/Aden'))
        AND ($2::date IS NULL OR occurred_at<(($2::date+1)::timestamp AT TIME ZONE 'Asia/Aden'))
        AND ($4::timestamptz IS NULL OR (occurred_at,id)<($4::timestamptz,$5::bigint))
        AND ($11::text='all' OR (actor_id IS NULL)=($11::text='visitors'))
        AND (($8::integer[] IS NULL AND $12::text IS NULL) OR actor_id=ANY($8::integer[])
          OR ($12::text IS NOT NULL AND actor_id IS NULL AND (
              browser_profile_id IN (SELECT id FROM matching_browsers)
              OR (browser_profile_id IS NULL AND strpos('زائر غير مسجل',lower($12::text))>0))))
    ), identified AS (
      SELECT e.*,CASE WHEN action='operator_activity' THEN
        COALESCE($7::jsonb->>(context->>'detailKey'),CASE WHEN target_type='operator_search' THEN 'بحث المشغل' ELSE 'نشاط المشغل' END)
        ELSE COALESCE($6::jsonb->>action,action) END AS action_label
      FROM evidence e
      WHERE ($9::jsonb IS NULL OR (action='operator_activity' AND EXISTS(
        SELECT 1 FROM jsonb_to_recordset($9::jsonb) AS matching("companyId" integer,"employeeId" integer)
        WHERE matching."companyId"=target_id AND matching."employeeId"=(context->>'employeeId')::integer)))
    ), picked AS (
      SELECT * FROM identified
      WHERE ($3::text='' OR strpos(lower(concat_ws(' ',action_label,action,target_type,dimension_text,
        CASE WHEN action<>'operator_activity' THEN label END,context->>'detailKey',context->>'searchText')),lower($3))>0)
      ORDER BY occurred_at DESC,id DESC LIMIT $10
    ) SELECT picked.id::text,
      to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
      actor_id AS "actorId",actor_id IS NULL AS anonymous,
      browser_profile_id::text AS "browserProfileId",
      browser_display.profile_label AS "browserLabel",browser_display.browser AS "browser",
      browser_display.operating_system AS "browserOS",
      CASE WHEN action='operator_activity' THEN (context->>'employeeId')::integer END AS "employeeId",
      CASE WHEN action='operator_activity' THEN NULLIF(target_id,0) END AS "companyId",
      action_label AS "actionLabel",pathname,
      CASE WHEN action='operator_activity' THEN COALESCE(context->>'searchText',context->>'detailKey',dimension_text)
        ELSE COALESCE(NULLIF(label,''),NULLIF(dimension_text,''),NULLIF(target_type,'')) END AS "eventDetail",
      CASE WHEN action='operator_activity' THEN 'operator' ELSE 'general' END AS source
      FROM picked
      LEFT JOIN LATERAL (
        SELECT p.label AS profile_label,p.browser,p.operating_system FROM analytics.browser_profiles p WHERE p.id=picked.browser_profile_id
      ) browser_display ON true
      ORDER BY picked.occurred_at DESC,picked.id DESC`, [
      q.from ?? null, q.to ?? null, q.event, q.cursorAt ?? null, q.cursorId ?? null,
      JSON.stringify(activityLabels), JSON.stringify(operatorActivityDetailLabels), input.actorIds ?? null,
      input.employees === undefined ? null : JSON.stringify(input.employees), pageSize + 1,
      input.audience,input.guestDeviceSearch ?? null,
    ])).rows;
    const items = rows.slice(0, pageSize), last = items.at(-1);
    res.set("Cache-Control", "private, no-store").json({ items,
      nextCursor: rows.length > pageSize && last ? { at: last.occurredAt, id: last.id } : null });
  }));
  router.post("/history", handler(async (req, res) => {
    owner(req);
    const input = parse(historySchema, req.body);
    const result = await transaction(pool, async db => {
      // All sections describe one snapshot even while fresh events are arriving.
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      if (!await summariesReady(db))
        throw new HttpError(503, "interest_summary_pending", "جارٍ تجهيز الملخصات التاريخية؛ أعد المحاولة بعد قليل.");
      const args = [input.from, input.to, input.actorIds?.map(id => `u:${id}`) ?? null];
      // Resolve and restrict identities before aggregation, including distinct
      // visitors across the entire requested interval (never summed daily counts).
      const selected = `WITH selected AS (
        SELECT t.activity_day,t.subject_key,${reportAction} AS action,t.total
        FROM analytics.interest_daily t
        WHERE t.activity_day BETWEEN $1::date AND $2::date
          AND ($3::text[] IS NULL OR t.subject_key=ANY($3::text[]))
      )`;
      const aggregate = (await db.query(`${selected}
        SELECT COALESCE(SUM(total),0)::text AS total,COUNT(DISTINCT subject_key)::integer AS visitors
        FROM selected`, args)).rows[0];
      const period = input.groupBy === "month" ? "to_char(activity_day,'YYYY-MM')" : "to_char(activity_day,'YYYY-MM-DD')";
      const periods = (await db.query(`${selected}
        SELECT ${period} AS period,SUM(total)::text AS total,COUNT(DISTINCT subject_key)::integer AS visitors
        FROM selected GROUP BY ${period} ORDER BY period`, args)).rows;
      const actions = (await db.query(`${selected}
        SELECT action,SUM(total)::text AS total,COUNT(DISTINCT subject_key)::integer AS visitors
        FROM selected GROUP BY action ORDER BY SUM(total) DESC,action`, args)).rows;
      const users = (await db.query(`${selected}
        SELECT subject_key,
          CASE WHEN subject_key~'^u:[1-9][0-9]*$' THEN substring(subject_key FROM 3)::integer END AS "actorId",
          SUM(total)::text AS total
        FROM selected GROUP BY subject_key ORDER BY SUM(total) DESC,subject_key LIMIT 80`, args)).rows;
      const coverage = (await db.query(`SELECT to_char(min(activity_day),'YYYY-MM-DD') AS "earliestDay"
        FROM analytics.interest_daily`)).rows[0];
      return {
        from: input.from, to: input.to, groupBy: input.groupBy, timeZone: "Asia/Aden",
        coverage: { earliestDay: coverage?.earliestDay ?? null, backfillComplete: true },
        total: aggregate.total, visitors: aggregate.visitors, periods, actions, users,
      };
    });
    res.set("Cache-Control", "private, no-store").json(result);
  }));
  router.post("/report", handler(async (req, res) => {
    owner(req);
    const { days } = parse(reportSchema, req.body);
    const summaryReady = await summariesReady(pool);
    const columns = "subject_key,action,target_type,target_id,dimension_text,label";
    // General lifetime totals predate retention and must never be rebuilt from
    // the shorter raw log. While backfill runs, use only raw operator events so
    // the partially filled operator totals cannot inflate or omit interactions.
    const source = days === 0
      ? `SELECT ${columns},total FROM analytics.interest_totals${summaryReady ? "" : " WHERE action<>'operator_activity'"}
          ${summaryReady ? "" : `UNION ALL SELECT ${columns},1::bigint AS total FROM analytics.interest_events WHERE action='operator_activity'`}`
      : `SELECT ${columns},1::bigint AS total FROM analytics.interest_events
          WHERE occurred_at>=now()-($1::integer*interval '1 day')`;
    const selected = `WITH selected AS (SELECT t.subject_key,${reportAction} AS action,
      t.target_type,t.target_id,t.label,${reportSearchTerm} AS search_term,t.total FROM (${source}) t)`;
    const args = days === 0 ? [] : [days];
    // Keep the market pool available to card reads: use at most one connection
    // for this owner report rather than seven parallel aggregate scans.
    const actions = (await pool.query(`${selected} SELECT t.action,SUM(t.total)::text AS total,
      COUNT(DISTINCT t.subject_key)::integer AS visitors FROM selected t
      GROUP BY t.action ORDER BY SUM(t.total) DESC,t.action`, args)).rows;
    const users = (await pool.query(`${selected} SELECT t.subject_key,
      CASE WHEN t.subject_key~'^u:[1-9][0-9]*$' THEN substring(t.subject_key FROM 3)::integer END AS "actorId",
      SUM(t.total)::text AS total FROM selected t
      GROUP BY t.subject_key ORDER BY SUM(t.total) DESC,t.subject_key LIMIT 80`, args)).rows;
    const cards = (await pool.query(`${selected} SELECT t.target_type,t.target_id,MAX(t.label) AS label,
      SUM(t.total)::text AS total,COUNT(DISTINCT t.subject_key)::integer AS visitors
      FROM selected t WHERE t.action='card_open'
      GROUP BY t.target_type,t.target_id ORDER BY SUM(t.total) DESC,t.target_type,t.target_id LIMIT 80`, args)).rows;
    const searches = (await pool.query(`${selected} SELECT t.search_term AS term,SUM(t.total)::text AS total,
      COUNT(DISTINCT t.subject_key)::integer AS visitors FROM selected t
      WHERE t.action='search' AND t.search_term<>''
      GROUP BY t.search_term ORDER BY SUM(t.total) DESC,t.search_term LIMIT 80`, args)).rows;
    const recent = (await pool.query(`SELECT
      to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at,
      e.action,e.target_type,e.target_id,e.pathname,e.label,e.dimension_text,e.subject_key,e.actor_id AS "actorId"
      FROM analytics.interest_events e WHERE e.action<>'operator_activity'
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT 100`)).rows;
    const firstCount = (await pool.query("SELECT count(*)::text AS total FROM analytics.interest_first_events")).rows[0].total;
    const operatorActivity = (await pool.query(`SELECT
      to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
      e.target_type AS surface,e.dimension_text AS "actionKey",e.pathname AS "pageKey",e.actor_id AS "actorId",
      NULLIF(e.target_id,0) AS "companyId",(analytics.interest_operator_context(e.label)->>'employeeId')::integer AS "employeeId",
      analytics.interest_operator_context(e.label)->>'detailKey' AS "detailKey",
      analytics.interest_operator_context(e.label)->>'searchText' AS "searchText"
      FROM analytics.interest_events e WHERE e.action='operator_activity'
        AND e.occurred_at>=now()-($1::integer*interval '1 day')
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT 100`, [days || 100])).rows;
    res.set("Cache-Control", "private, no-store").json({ days, actions, users, cards, searches, recent,
      operatorActivity, firstEventsRetained: Number(firstCount), retentionDays: 100, summaryReady });
  }));
  return router;
}
