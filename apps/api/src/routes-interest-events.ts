import { createHash } from "node:crypto";
import { summarizeDeviceAgent } from "./routes-company-devices.ts";
import { requestDevice } from "./services/user-device-activity.ts";
import { browserListQuery, marketBrowserInput } from "./market/browser-profiles.ts";
import { Router } from "express";
import type { Pool } from "pg";
import type { User } from "../../../packages/contracts/src/index.ts";
import { z } from "zod";
import { transaction } from "./db.ts";
import { actor, handler, parse } from "./http.ts";
import {
  avatarActivityActionKeys, operatorSearchActionKeys, operatorActivityPageKeys,
  isOperatorSearchAllowed, normalizeOperatorSearchText, operatorActivityDetailLabels,
} from "../../../packages/contracts/src/operator-activity.ts";
import { pageByKey } from "../../../packages/contracts/src/pages.ts";
import { deny, HttpError } from "./errors.ts";
import { currentActor, ownerOnly } from "./policies/access.ts";
import { appendInterestEvents, type InterestEventInput } from "./services/interest-store.ts";
import type { InterestStorage } from "./services/interest-storage.ts";

const interestAction = z.enum(["page_view", "click", "card_open", "search"]);
const eventSchema = z.object({
  id: z.string().uuid(),
  expectedActorId:z.number().int().positive().max(2147483647).nullable().optional(),
  action: interestAction,
  targetType: z.string().min(1).max(48).regex(/^[a-z0-9:_-]+$/),
  targetId: z.number().int().min(0).max(2147483647).default(0),
  path: z.string().startsWith("/").max(220),
  label: z.string().max(120).default(""),
  text: z.string().max(150).default(""),
}).strict();
const operatorIdSchema = z.number().int().min(1).max(2147483647);
const operatorActivityBase = {
  id: z.string().uuid(),
  actorId: operatorIdSchema,
  companyId: operatorIdSchema.nullable(),
  pageKey: z.enum(operatorActivityPageKeys),
};
const operatorActivitySchema = z.discriminatedUnion("surface", [
  z.object({ ...operatorActivityBase, surface: z.literal("avatar_menu"),
    actionKey: z.enum(avatarActivityActionKeys),
    detailKey: z.string().max(96).refine(key => !!pageByKey(key) ||
      (avatarActivityActionKeys as readonly string[]).includes(key) || Object.hasOwn(operatorActivityDetailLabels,key)).optional()
  }).strict(),
  z.object({ ...operatorActivityBase, surface: z.literal("operator_search"),
    actionKey: z.enum(operatorSearchActionKeys), searchText: z.string().max(128) }).strict(),
]);
const batchSchema = z.object({
  visitorId: z.string().uuid(),
  events: z.array(z.union([eventSchema, operatorActivitySchema])).min(1).max(24),
}).strict();

function publicText(value: string, max: number): string {
  const normalized = value.normalize("NFKC").replace(/[\r\n\t]+/g," ").replace(/\s+/g," ").trim().slice(0,max);
  // Search terms and button labels are not a place to retain phone numbers,
  // credentials, patient details or email addresses.
  if (/@|(?:\+?\d[\d\s\-]{7,})|(?:password|كلمة المرور|رمز التحقق|otp|bearer|token|secret)/i.test(normalized))
    return "[محجوب للخصوصية]";
  return normalized;
}

let nextPruneAt = 0;
/** Opportunistic hourly cleanup: every aggregate and first-event snapshot has
 * already been committed before its corresponding raw event can be deleted.
 * Deletes never touch the permanent operational/security audit table. */
async function pruneOldEvents(pool: Pool): Promise<void> {
  if (Date.now() < nextPruneAt) return;
  nextPruneAt = Date.now() + 60 * 60 * 1000;
  try {
    await transaction(pool, async db => {
      const lock = await db.query("SELECT pg_try_advisory_xact_lock(81912026) AS acquired");
      if (!lock.rows[0]?.acquired) return;
      await db.query(`
        DELETE FROM interest_events WHERE id IN (
          SELECT id FROM interest_events
          WHERE occurred_at < now() - interval '100 days'
          ORDER BY occurred_at, id LIMIT 25000
        )`);
    });
  } catch (error) {
    console.error("INTEREST_EVENT_RETENTION_ERROR", error instanceof Error ? error.name : "unknown");
  }
}

const activityQuerySchema=z.object({
  employee:z.string().trim().max(100).default(""),
  user:z.string().trim().max(100).default(""),
  event:z.string().trim().max(120).default(""),
  audience:z.enum(["all","registered","visitors"]).default("all"),
  guestDevices:z.literal("true").optional(),
  from:z.iso.date().refine(s=>s>="1900-01-01"&&s<="9998-12-31").optional(),
  to:z.iso.date().refine(s=>s>="1900-01-01"&&s<="9998-12-31").optional(),
  cursorAt:z.iso.datetime().optional(),
  cursorId:z.string().regex(/^[1-9][0-9]{0,18}$/)
    .refine(s=>BigInt(s)<=9223372036854775807n).optional(),
}).strict().refine(q=>!q.from||!q.to||q.from<=q.to,"تاريخ البداية يجب ألا يكون بعد النهاية")
  .refine(q=>Boolean(q.cursorAt)===Boolean(q.cursorId),"مؤشر الصفحة غير مكتمل");

const historyQuerySchema=z.object({
  from:z.iso.date().refine(s=>s>="1900-01-01"&&s<="9998-12-31"),
  to:z.iso.date().refine(s=>s>="1900-01-01"&&s<="9998-12-31"),
  groupBy:z.enum(["day","month"]).default("day"),
  user:z.string().trim().max(100).default(""),
}).strict().refine(q=>q.from<=q.to,"تاريخ البداية يجب ألا يكون بعد النهاية")
  .refine(q=>(Date.parse(q.to)-Date.parse(q.from))/86400000+1<=(q.groupBy==="day"?366:3660),
    "الفترة اليومية لا تتجاوز 366 يومًا، والشهرية لا تتجاوز 3660 يومًا");

const activityLabels={
  page_view:"فتح صفحة",click:"نقر",card_open:"فتح كرت",search:"بحث",
  operator_activity:"نشاط المشغل",
};
const activityPageSize=30;
export const interestActivitySql=`
  WITH evidence AS (
    SELECT e.id,e.occurred_at,e.actor_id,e.action,e.target_type,e.target_id,
           e.dimension_text,e.label,e.pathname,
           CASE WHEN e.action='operator_activity' THEN e.label::jsonb ELSE NULL END AS context
      FROM interest_events e
     WHERE ($1::date IS NULL OR e.occurred_at >= ($1::timestamp AT TIME ZONE 'Asia/Aden'))
       AND ($2::date IS NULL OR e.occurred_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Aden'))
       AND ($6::timestamptz IS NULL OR (e.occurred_at,e.id)<($6::timestamptz,$7::bigint))
       AND ($11::text='all' OR (e.actor_id IS NULL)=($11::text='visitors'))
  ), identified AS (
    SELECT i.*,employee.name AS employee_name,
           COALESCE(NULLIF(u.display_name,''),u.name) AS actor_name,
           CASE WHEN i.action='operator_activity' THEN
                  COALESCE($9::jsonb->>(i.context->>'detailKey'),
                           CASE WHEN i.target_type='operator_search' THEN 'بحث المشغل' ELSE 'نشاط المشغل' END)
                ELSE COALESCE($8::jsonb->>i.action,i.action) END AS action_label
      FROM evidence i
      LEFT JOIN users u ON u.id=i.actor_id
      LEFT JOIN employees employee ON i.action='operator_activity' AND employee.company_id=i.target_id
        AND employee.id=(i.context->>'employeeId')::integer
  )
  SELECT id::text,
         to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
         actor_name AS "actorName",actor_id IS NULL AS anonymous,
         employee_name AS "employeeName",context->>'employeeId' AS "employeeId",
         action_label AS "actionLabel",pathname,
         CASE WHEN action='operator_activity' THEN COALESCE(context->>'searchText',context->>'detailKey',dimension_text)
              ELSE COALESCE(NULLIF(label,''),NULLIF(dimension_text,''),NULLIF(target_type,'')) END AS "eventDetail",
         CASE WHEN action='operator_activity' THEN 'operator' ELSE 'general' END AS source
    FROM identified
   WHERE ($3::text='' OR strpos(lower(COALESCE(employee_name,'')),lower($3::text))>0)
     AND ($4::text='' OR strpos(lower(COALESCE(actor_name,'')),lower($4::text))>0
       OR ($12::boolean AND actor_id IS NULL AND strpos('زائر غير مسجل',lower($4::text))>0))
     AND ($5::text='' OR strpos(lower(concat_ws(' ',action_label,action,target_type,
        dimension_text,CASE WHEN action<>'operator_activity' THEN label END,
        context->>'detailKey',context->>'searchText')),lower($5::text))>0)
   ORDER BY identified.occurred_at DESC,identified.id DESC
   LIMIT $10`;

type IdentityRow = {
  actorId?: number | null;
  actor_id?: number | null;
  employeeId?: number | string | null;
  companyId?: number | null;
  subject_key?: string;
  [key: string]: unknown;
};

function identityId(value: unknown): number | null {
  const id = typeof value === "string" && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}
function rowActorId(row: IdentityRow): number | null {
  return identityId(row.actorId ?? row.actor_id ?? /^u:([1-9]\d*)$/.exec(row.subject_key ?? "")?.[1]);
}

/** Resolve current display names for a bounded page/report, never the event history. */
async function identityNames(pool: Pool, rows: IdentityRow[]) {
  const actorIds = [...new Set(rows.map(rowActorId).filter((id): id is number => id !== null))];
  const employeePairs = new Map<string, { companyId: number; employeeId: number }>();
  for (const row of rows) {
    const companyId = identityId(row.companyId), employeeId = identityId(row.employeeId);
    if (companyId !== null && employeeId !== null)
      employeePairs.set(`${companyId}:${employeeId}`, { companyId, employeeId });
  }
  const [users, employees] = await Promise.all([
    actorIds.length ? pool.query<{ id: number; name: string | null }>(`
      SELECT id,COALESCE(NULLIF(display_name,''),name) AS name
        FROM users WHERE id=ANY($1::integer[])`, [actorIds]) : Promise.resolve({ rows: [] }),
    employeePairs.size ? pool.query<{ company_id: number; id: number; name: string }>(`
      SELECT e.company_id,e.id,e.name FROM employees e
      JOIN jsonb_to_recordset($1::jsonb) AS wanted("companyId" integer,"employeeId" integer)
        ON e.company_id=wanted."companyId" AND e.id=wanted."employeeId"`,
      [JSON.stringify([...employeePairs.values()])]) : Promise.resolve({ rows: [] }),
  ]);
  const names = new Map(users.rows.map(row => [row.id, row.name]));
  const employeeNames = new Map(employees.rows.map(row => [`${row.company_id}:${row.id}`, row.name]));
  return {
    actorName: (row: IdentityRow) => names.get(rowActorId(row) ?? 0) ?? null,
    employeeName: (row: IdentityRow) => employeeNames.get(`${row.companyId}:${row.employeeId}`) ?? null,
  };
}

/** Name filtering must happen before the remote cursor/limit is applied. */
async function identityFilters(pool: Pool, query: { user: string; employee?: string }) {
  const limit = 10000;
  const [users, employees] = await Promise.all([
    query.user ? pool.query<{ id: number }>(`
      SELECT id FROM users
      WHERE strpos(lower(COALESCE(NULLIF(display_name,''),name,'')),lower($1))>0
      ORDER BY id LIMIT $2`, [query.user, limit + 1]) : Promise.resolve(undefined),
    query.employee ? pool.query<{ companyId: number; employeeId: number }>(`
      SELECT company_id AS "companyId",id AS "employeeId" FROM employees
      WHERE strpos(lower(COALESCE(name,'')),lower($1))>0
      ORDER BY company_id,id LIMIT $2`, [query.employee, limit + 1]) : Promise.resolve(undefined),
  ]);
  if ((users?.rows.length ?? 0) > limit || (employees?.rows.length ?? 0) > limit)
    throw new HttpError(400, "interest_filter_too_broad", "طابق البحث أسماء كثيرة؛ اكتب جزءًا أطول من الاسم.");
  return {
    ...(users ? { actorIds: users.rows.map(row => row.id) } : {}),
    ...(employees ? { employees: employees.rows } : {}),
  };
}

/** Public visitor/event ingestion plus a strictly owner-only analytics report.
 * The only accepted identity of a logged-in user is the server session. */
export function interestEventRoutes(pool: Pool, storage?: InterestStorage): Router {
  const router = Router();
  router.post("/interest-events", handler(async (req, res) => {
    const input = parse(batchSchema,req.body);
    const actorId = req.auth?.user.id ?? null;
    const visitorId = actorId === null ? input.visitorId : null;
    const subject = actorId === null ? `v:${input.visitorId}` : `u:${actorId}`;
    const occurredAt = new Date().toISOString();
    const events: InterestEventInput[] = [];
    const memberships = new Map<number, { employee_id: number | null } | undefined>();
    for (const item of input.events) {
      if ("surface" in item) {
        // The expected client actor only prevents cross-account queue replay;
        // the persisted actor and employee are derived on the server.
        if (actorId === null || item.actorId !== actorId) continue;
        if (item.pageKey.startsWith("company.") !== (item.companyId !== null)) continue;
        if (req.auth?.visitorOnly && item.companyId !== null) continue;
        const searchText = item.surface === "operator_search"
          && isOperatorSearchAllowed(item.actionKey,item.pageKey) ? normalizeOperatorSearchText(item.searchText) : null;
        if (item.surface === "operator_search" && !searchText) continue;
        const detailKey = item.surface === "avatar_menu" ? item.detailKey ?? null : null;
        let employeeId: number | null = null;
        if (item.companyId !== null) {
          if (!memberships.has(item.companyId)) {
            const access = await pool.query<{ employee_id: number | null }>(`
              SELECT e.id AS employee_id FROM companies c
              JOIN users u ON u.id=$2 AND NOT u.archived
              LEFT JOIN employees e ON e.company_id=c.id AND e.user_id=u.id AND e.active
              WHERE c.id=$1 AND (u.owner OR e.id IS NOT NULL)
              ORDER BY e.id LIMIT 1`,[item.companyId,actorId]);
            memberships.set(item.companyId,access.rows[0]);
          }
          const membership = memberships.get(item.companyId);
          if (!membership) continue;
          employeeId = membership.employee_id;
        }
        // Tagged activity remains raw-only. The shared storage writer never
        // aggregates it; the employee snapshot is verified here on the core DB.
        events.push({
          event_uuid:item.id,subject_key:subject,actor_id:actorId,visitor_id:null,
          action:"operator_activity",target_type:item.surface,target_id:item.companyId ?? 0,
          dimension_text:item.actionKey,label:JSON.stringify({employeeId,detailKey,searchText}),
          pathname:item.pageKey,occurred_at:occurredAt,
        });
        continue;
      }
      if(item.expectedActorId!==undefined&&item.expectedActorId!==actorId)continue;
      const pathname = item.path.split(/[?#]/,1)[0].slice(0,200);
      // Legacy builds could classify almost any text field as a search.
      // Only keep anonymous catalog searches here; named searches are explicit above.
      if (item.action === "search" && (!(pathname === "/" || pathname === "/medicine-market") ||
        !normalizeOperatorSearchText(item.text))) continue;
      const dimension = item.action === "search" ? publicText(item.text,120) :
        item.action === "click" ? publicText(item.label,100) : "";
      const label = item.action === "card_open" ? publicText(item.label,120) : "";
      if (item.action === "search" && !dimension) continue;
      events.push({
        event_uuid:item.id,subject_key:subject,actor_id:actorId,visitor_id:visitorId,
        action:item.action,target_type:item.targetType,target_id:item.targetId,
        dimension_text:dimension,label,pathname,occurred_at:occurredAt,
      });
    }
    // A phone-only session must never become an owner context at the private
    // service, even when the account itself has acquired administrative rights.
    const user: User | null = req.auth?.user ? req.auth.visitorOnly
      ? { ...req.auth.user, owner:false, kind:"member", editor:false, monitor:false }
      : req.auth.user : null;
    // Reuse the existing random browser-profile token. Never persist the
    // account, IP, full user agent or physical device ID in the registry.
    const agent=summarizeDeviceAgent(req.get("user-agent")??"");
    const description=req.get("sec-gpc")==="1"||req.get("dnt")==="1"||
      req.get("X-Alraesy-Employee-Preview")!==undefined?undefined:marketBrowserInput.parse({
        keyHash:createHash("sha256").update("market-browser:"+input.visitorId.toLowerCase()).digest("hex"),
        browser:agent.browser,os:agent.os,deviceKind:requestDevice(req),
      });
    const saved = !events.length ? 0 : storage ? await storage.append(events,user,description) :
      await transaction(pool, async db => {
        const schema = (await db.query<{ schema: string }>("SELECT current_schema() AS schema")).rows[0]!.schema;
        return appendInterestEvents(db,events,schema);
      });
    res.status(202).json({ saved });
    // The durable cutover gate also blocks any prune already in flight. A
    // retention failure must not turn a committed ingestion into a failed ack.
    if (!storage) void pruneOldEvents(pool);
    else void storage.mode().then(mode => mode === "main" ? pruneOldEvents(pool) : undefined)
      .catch(() => console.error("INTEREST_RETENTION_MODE_UNAVAILABLE"));
  }));

  router.get("/market-browsers",handler(async(req,res)=>{
    if(req.get("X-Alraesy-Employee-Preview")!==undefined||req.auth?.visitorOnly)deny();
    const user=await currentActor(pool,actor(req),false);
    ownerOnly(user);if(user.suspended)deny();
    const q=parse(browserListQuery,req.query);
    if(!storage||await storage.mode()!=="market")throw new HttpError(503,"market_browsers_unavailable","سجل المتصفحات غير متاح مؤقتًا.");
    res.set("Cache-Control","private, no-store").json(await storage.request("browser-profiles",q,user));
  }));
  router.get("/interest-events/activity",handler(async(req,res)=>{
    if(req.get("X-Alraesy-Employee-Preview")!==undefined || req.auth?.visitorOnly)deny();
    const user=await currentActor(pool,actor(req),false);
    ownerOnly(user);
    if(user.suspended)deny();
    const q=parse(activityQuerySchema,req.query);
    if (storage && await storage.mode() === "market") {
      const filters = await identityFilters(pool,q);
      const { employee: _employee, user: _user, guestDevices, audience, ...query } = q;
      const result = await storage.request<{ items: IdentityRow[]; nextCursor: unknown }>(
        "activity", { query, ...filters,
          ...(audience!=="all"?{audience}:{}),
          ...(guestDevices&&q.user&&audience!=="registered"?{guestDeviceSearch:q.user}:{}),
        }, user);
      const names = await identityNames(pool,result.items);
      res.set("Cache-Control","private, no-store").json({ ...result,
        items:result.items.map(row => ({ ...row,actorName:names.actorName(row),employeeName:names.employeeName(row) })),
      });
      return;
    }
    const rows=(await pool.query(interestActivitySql,[
      q.from??null,q.to??null,q.employee,q.user,q.event,q.cursorAt??null,q.cursorId??null,
      JSON.stringify(activityLabels),JSON.stringify(operatorActivityDetailLabels),activityPageSize+1,
      q.audience,!!q.guestDevices,
    ])).rows;
    const items=rows.slice(0,activityPageSize);
    const last=items.at(-1);
    res.set("Cache-Control","private, no-store").json({
      items,nextCursor:rows.length>activityPageSize&&last?{at:last.occurredAt,id:last.id}:null,
    });
  }));

  router.get("/interest-events/history",handler(async(req,res)=>{
    if(req.get("X-Alraesy-Employee-Preview")!==undefined || req.auth?.visitorOnly)deny();
    const user=await currentActor(pool,actor(req),false);
    ownerOnly(user);
    if(user.suspended)deny();
    const q=parse(historyQuerySchema,req.query);
    if(!storage || await storage.mode()!=="market")
      throw new HttpError(503,"interest_summary_pending","الملخصات التاريخية قيد التجهيز؛ أعد المحاولة بعد قليل.");
    const {actorIds}=await identityFilters(pool,q);
    const result=await storage.request<{users:IdentityRow[];[key:string]:unknown}>("history",{
      from:q.from,to:q.to,groupBy:q.groupBy,...(actorIds===undefined?{}:{actorIds}),
    },user);
    const names=await identityNames(pool,result.users);
    res.set("Cache-Control","private, no-store").json({...result,
      users:result.users.map(row=>({...row,name:names.actorName(row)??
        (row.subject_key?.startsWith("v:")?"زائر غير مسجل":"مستخدم")})),
    });
  }));

  router.get("/interest-events/report",handler(async(req,res)=>{
    if(req.get("X-Alraesy-Employee-Preview")!==undefined || req.auth?.visitorOnly)deny();
    const user = await currentActor(pool,actor(req),false);
    ownerOnly(user);
    if(user.suspended)deny();
    const requested = Number(req.query.days ?? 30);
    const days = [0,7,30,100].includes(requested) ? requested : 30;
    res.set("Cache-Control","private, no-store");
    if (storage && await storage.mode() === "market") {
      const result = await storage.request<{
        users:IdentityRow[]; recent:IdentityRow[]; operatorActivity:IdentityRow[];
        [key:string]:unknown;
      }>("report",{days},user);
      const names = await identityNames(pool,[...result.users,...result.recent,...result.operatorActivity]);
      res.json({ ...result,
        users:result.users.map(row => ({ ...row,name:names.actorName(row) ??
          (row.subject_key?.startsWith("v:") ? "زائر غير مسجل" : "مستخدم") })),
        recent:result.recent.map(row => ({ ...row,name:names.actorName(row) ?? "زائر غير مسجل" })),
        operatorActivity:result.operatorActivity.map(row => ({ ...row,
          actorName:names.actorName(row),employeeName:names.employeeName(row) })),
      });
      return;
    }
    const source = days === 0 ? "interest_totals" : "interest_events";
    const measure = days === 0 ? "SUM(t.total)" : "COUNT(*)";
    const period = days === 0 ? "" : "AND t.occurred_at >= now() - ($1::integer * interval '1 day')";
    const args = days === 0 ? [] : [days];
    const [actions,users,cards,searches,recent,firstCount,operatorActivity] = await Promise.all([
      pool.query(`SELECT t.action,${measure}::text AS total,
        COUNT(DISTINCT t.subject_key)::integer AS visitors
        FROM ${source} t WHERE t.action<>'operator_activity' ${period}
        GROUP BY t.action ORDER BY ${measure} DESC`,args),
      pool.query(`SELECT t.subject_key,coalesce(NULLIF(u.display_name,''),u.name,
        CASE WHEN left(t.subject_key,2)='v:' THEN 'زائر غير مسجل' ELSE 'مستخدم' END) AS name,
        ${measure}::text AS total
        FROM ${source} t LEFT JOIN users u ON t.subject_key=('u:'||u.id::text)
        WHERE true ${period}
        GROUP BY t.subject_key,u.display_name,u.name ORDER BY ${measure} DESC LIMIT 80`,args),
      pool.query(`SELECT t.target_type,t.target_id,MAX(t.label) AS label,
        ${measure}::text AS total,
        COUNT(DISTINCT t.subject_key)::integer AS visitors
        FROM ${source} t WHERE t.action='card_open' ${period}
        GROUP BY t.target_type,t.target_id ORDER BY ${measure} DESC LIMIT 80`,args),
      pool.query(`SELECT t.dimension_text AS term,${measure}::text AS total,
        COUNT(DISTINCT t.subject_key)::integer AS visitors
        FROM ${source} t WHERE t.action='search' AND t.dimension_text<>'' ${period}
        GROUP BY t.dimension_text ORDER BY ${measure} DESC LIMIT 80`,args),
      pool.query(`SELECT e.occurred_at,e.action,e.target_type,e.target_id,e.pathname,
        e.label,e.dimension_text,e.subject_key,
        coalesce(NULLIF(u.display_name,''),u.name,'زائر غير مسجل') AS name
        FROM interest_events e LEFT JOIN users u ON e.actor_id=u.id
        WHERE e.action<>'operator_activity'
        ORDER BY e.occurred_at DESC LIMIT 100`),
      pool.query("SELECT count(*)::text AS total FROM interest_first_events"),
      pool.query(`SELECT e.occurred_at AS "occurredAt",e.target_type AS surface,
        e.dimension_text AS "actionKey",e.pathname AS "pageKey",e.actor_id AS "actorId",
        NULLIF(e.target_id,0) AS "companyId",
        (e.label::jsonb->>'employeeId')::integer AS "employeeId",
        e.label::jsonb->>'detailKey' AS "detailKey",e.label::jsonb->>'searchText' AS "searchText",
        coalesce(NULLIF(u.display_name,''),u.name) AS "actorName",
        employee.name AS "employeeName"
        FROM interest_events e LEFT JOIN users u ON e.actor_id=u.id
        LEFT JOIN employees employee ON employee.company_id=e.target_id
          AND employee.id=CASE WHEN e.action='operator_activity' THEN (e.label::jsonb->>'employeeId')::integer END
        WHERE e.action='operator_activity'
          AND e.occurred_at >= now() - ($1::integer * interval '1 day')
        ORDER BY e.occurred_at DESC,e.id DESC LIMIT 100`,[days || 100]),
    ]);
    res.json({
      days, actions:actions.rows, users:users.rows, cards:cards.rows,
      searches:searches.rows, recent:recent.rows, operatorActivity:operatorActivity.rows,
      firstEventsRetained:Number(firstCount.rows[0]?.total ?? 0),
      retentionDays:100,
    });
  }));
  return router;
}
