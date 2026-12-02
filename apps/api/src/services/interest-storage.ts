import type { MarketBrowserInput } from "../market/browser-profiles.ts";
import type { Pool, PoolClient } from "pg";
import type { User } from "../../../../packages/contracts/src/index.ts";
import { transaction } from "../db.ts";
import { HttpError } from "../errors.ts";
import { requireMarketSecret, signMarketRequest } from "../market/transport.ts";
import type { MarketGatewayOptions } from "../market/gateway.ts";
import {
  appendInterestEvents, interestManifest, readInterestRows,
  type InterestEventInput, type InterestManifest, type InterestTable,
} from "./interest-store.ts";

export type InterestStorageMode = "main" | "copying" | "market";
export interface InterestStorage {
  mode(): Promise<InterestStorageMode>;
  append(events: InterestEventInput[], user: User | null, browserProfile?:MarketBrowserInput): Promise<number>;
  request<T = any>(action: string, body: unknown, user: User | null): Promise<T>;
}
type Control = {
  mode: InterestStorageMode; run_id: string | null; owner_id: number | null;
  source_manifest: InterestManifest | null; copied: Record<InterestTable, number>;
  started_at: Date | null; verified_at: Date | null; activated_at: Date | null;
};
const tables: InterestTable[] = ["interest_events", "interest_totals", "interest_first_events"];
const actions = new Set(["status", "prepare", "copy", "activate", "append", "drain", "activity", "report", "history", "daily-status", "daily-backfill", "browser-profiles"]);
const unavailable = () => new HttpError(503, "interest_storage_unavailable", "تسجيل التفاعل غير متاح مؤقتًا؛ أعد المحاولة");
const conflict = (message: string) => new HttpError(409, "interest_migration_conflict", message);

/** A dedicated signed channel; it does not consume the public market gateway's
 * concurrency budget, and it never falls back to the companies database. */
export function createInterestStorage(pool: Pool, options?: MarketGatewayOptions, schema = "public") {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error("Invalid analytics source schema");
  const qschema = `"${schema}"`;
  let permanentlyInMarket = false;
  let inFlight = 0;
  const origin = options ? new URL(options.url) : undefined;
  if (options) {
    requireMarketSecret(options.secret);
    if (!origin || !/^https?:$/.test(origin.protocol) || origin.username || origin.password ||
        origin.search || origin.hash || origin.pathname !== "/") throw new Error("Invalid analytics service origin");
  }

  async function request<T = any>(action: string, payload: unknown, user: User | null): Promise<T> {
    if (!actions.has(action)) throw new Error("Unknown interest storage action");
    if (!options || !origin || inFlight >= 6) throw unavailable();
    const path = `/api/internal/interest-storage/${action}`;
    const body = JSON.stringify(payload ?? {});
    if (Buffer.byteLength(body) > 1024 * 1024) throw new HttpError(413, "interest_batch_too_large", "دفعة نقل الأحداث كبيرة؛ قلّل عددها");
    const headers = signMarketRequest(options.secret, "POST", path, user, [], body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), action === "append" ? 5000 : action === "daily-backfill" ? 30000 : 15000);
    inFlight++;
    try {
      const response = await fetch(new URL(path, origin), {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body, redirect: "error", signal: controller.signal,
      });
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      if (reader) for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 2 * 1024 * 1024) { await reader.cancel(); throw unavailable(); }
        chunks.push(part.value);
      }
      const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!response.ok) {
        const code = typeof result?.error?.code === "string" ? result.error.code : "interest_storage_unavailable";
        if ([400, 401, 403, 409, 413].includes(response.status))
          throw new HttpError(response.status, code, typeof result?.error?.message === "string"
            ? result.error.message : "تعذر تنفيذ عملية نقل التفاعل");
        throw unavailable();
      }
      return result as T;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      // No signed context, request payload, SQL or secrets in logs.
      console.error("INTEREST_STORAGE_TRANSPORT_ERROR", error instanceof Error ? error.name : "unknown");
      throw unavailable();
    } finally { inFlight--; clearTimeout(timer); }
  }

  async function control(db: Pool | PoolClient = pool, lock = false): Promise<Control> {
    const result = await db.query<Control>(`SELECT mode,run_id,owner_id,source_manifest,copied,
      started_at,verified_at,activated_at FROM ${qschema}.interest_storage_control
      WHERE singleton${lock ? " FOR SHARE" : ""}`);
    if (!result.rows[0]) throw new Error("Interest storage control is missing");
    return result.rows[0];
  }

  async function mode(): Promise<InterestStorageMode> {
    if (permanentlyInMarket) return "market";
    const state = await control();
    if (state.mode === "market") permanentlyInMarket = true;
    return state.mode;
  }

  async function append(events: InterestEventInput[], user: User | null, browserProfile?:MarketBrowserInput): Promise<number> {
    if (!events.length) return 0;
    if (permanentlyInMarket) return (await request<{saved:number}>("append", {events,...(browserProfile?{browserProfile}:{})}, user)).saved;
    const result = await transaction(pool, async db => {
      const state = await control(db, true);
      if (state.mode === "market") return null;
      if (state.mode === "main") return appendInterestEvents(db, events, schema);
      // These sanitized, server-identified events are accepted durably during
      // the copy. They are not counted into the frozen historical aggregates.
      let accepted = 0;
      for (const event of events) {
        const inserted = await db.query(`INSERT INTO ${qschema}.interest_pending_events(event_uuid,payload)
          VALUES($1,$2::jsonb) ON CONFLICT(event_uuid) DO NOTHING`, [event.event_uuid, JSON.stringify(event)]);
        accepted += inserted.rowCount ?? 0;
      }
      return accepted;
    });
    if (result !== null) return result;
    permanentlyInMarket = true;
    return (await request<{saved:number}>("append", {events,...(browserProfile?{browserProfile}:{})}, user)).saved;
  }

  /** All migration commands serialize on a separate connection. A crash releases
   * this advisory lock; progress and the inbox are committed in PostgreSQL. */
  async function coordinated<T>(work: () => Promise<T>): Promise<T> {
    const client = await pool.connect();
    let locked = false, broken = false;
    try {
      const lock = await client.query("SELECT pg_try_advisory_lock(hashtext($1), 29112026) AS acquired", [schema]);
      locked = !!lock.rows[0]?.acquired;
      if (!locked) throw conflict("توجد خطوة نقل قيد التنفيذ؛ انتظر انتهاءها ثم استأنف بنفس رقم النقل");
      return await work();
    } finally {
      if (locked) try { await client.query("SELECT pg_advisory_unlock(hashtext($1), 29112026)", [schema]); }
      catch { broken = true; }
      client.release(broken);
    }
  }

  function requireRun(state: Control, runId: string): void {
    if (state.run_id !== runId) throw conflict("رقم النقل لا يطابق النقل الجاري");
  }

  async function status(user: User) {
    const state = await control();
    const pending = await pool.query(`SELECT count(*)::text AS total,
      count(*) FILTER (WHERE delivered_at IS NULL)::text AS pending,
      count(*) FILTER (WHERE delivered_at IS NOT NULL)::text AS delivered
      FROM ${qschema}.interest_pending_events`);
    const source = await pool.query(`SELECT 'interest_events' AS name,count(*)::text AS count FROM ${qschema}.interest_events
      UNION ALL SELECT 'interest_totals',count(*)::text FROM ${qschema}.interest_totals
      UNION ALL SELECT 'interest_first_events',count(*)::text FROM ${qschema}.interest_first_events`);
    let destination: unknown;
    try { destination = await request("status", {}, user); }
    catch (error) { destination = { available: false, code: error instanceof HttpError ? error.code : "unavailable" }; }
    return {
      mode: state.mode, runId: state.run_id, sourceSchema: schema, destinationSchema: "analytics",
      startedAt: state.started_at, activatedAt: state.activated_at, verifiedAt: state.verified_at,
      baseline: state.source_manifest, copied: state.copied,
      sourceCounts: Object.fromEntries(source.rows.map(r => [r.name, r.count])),
      inbox: pending.rows[0], destination,
    };
  }

  async function snapshotIfMissing(runId: string): Promise<Control> {
    let state = await control();
    requireRun(state, runId);
    if (state.mode !== "copying") return state;
    if (!state.source_manifest) {
      // The freeze transaction has ALREADY committed before this snapshot.
      const manifest = await interestManifest(pool, schema);
      await pool.query(`UPDATE ${qschema}.interest_storage_control
        SET source_manifest=$2::jsonb,updated_at=now() WHERE singleton AND run_id=$1 AND mode='copying'`,
      [runId, JSON.stringify(manifest)]);
      state = await control();
    }
    return state;
  }

  async function start(runId: string, user: User) {
    return coordinated(async () => {
      let state = await control();
      if (state.mode === "main") {
        // A failed prepare leaves all original writes untouched.
        await request("prepare", {runId}, user);
        await transaction(pool, async db => {
          // The update conflicts with every source writer's FOR SHARE lock.
          // It does not lock sales, invoices, inventory or users.
          await db.query("SET LOCAL lock_timeout = '15s'");
          const changed = await db.query(`UPDATE ${qschema}.interest_storage_control
            SET mode='copying',run_id=$1,owner_id=$2,started_at=now(),updated_at=now()
            WHERE singleton AND mode='main'`, [runId, user.id]);
          if (changed.rowCount !== 1) throw conflict("تغيرت حالة النقل؛ أعد قراءة الحالة");
        });
      } else requireRun(state, runId);
      state = await snapshotIfMissing(runId);
      return {mode:state.mode,runId,baseline:state.source_manifest,copied:state.copied};
    });
  }

  async function step(runId: string, user: User, batchSize = 500, maxBatches = 8) {
    return coordinated(async () => {
      const state = await snapshotIfMissing(runId);
      if (state.mode !== "copying" || !state.source_manifest) throw conflict("النقل ليس في مرحلة النسخ");
      const copied = {...state.copied};
      let batches = 0;
      const deadline = Date.now() + 10000;
      for (const table of tables) {
        const expected = Number(state.source_manifest[table].count);
        if (!Number.isSafeInteger(expected) || expected < 0) throw conflict("عدد السجلات يتطلب ترحيلًا بحدود أوسع");
        while (copied[table] < expected && batches < maxBatches && Date.now() < deadline) {
          const offset = copied[table];
          const rows = await readInterestRows(pool, schema, table, offset, batchSize);
          if (!rows.length) throw conflict("لم تطابق دفعة المصدر العدد المجمد؛ أوقف النسخ وافحصه");
          await request("copy", {runId,table,offset,rows}, user);
          copied[table] += rows.length;
          // A lost response repeats the same batch; the destination receipt
          // commits atomically with the imported rows and rejects changed data.
          await pool.query(`UPDATE ${qschema}.interest_storage_control
            SET copied=$2::jsonb,updated_at=now() WHERE singleton AND run_id=$1 AND mode='copying'`,
          [runId, JSON.stringify(copied)]);
          batches++;
        }
      }
      return {mode:"copying",runId,copied,batches,
        readyToActivate:tables.every(t=>String(copied[t])===state.source_manifest![t].count)};
    });
  }

  async function drainPending(runId: string, user: User, maxBatches: number) {
    let delivered = 0;
    const deadline = Date.now() + 10000;
    for (let batch = 0; batch < maxBatches && Date.now() < deadline; batch++) {
      const rows = await pool.query<{id:string,payload:InterestEventInput}>(`SELECT id::text,payload
        FROM ${qschema}.interest_pending_events WHERE delivered_at IS NULL ORDER BY id LIMIT 500`);
      if (!rows.rows.length) break;
      await request("drain", {runId,events:rows.rows.map(r=>r.payload)}, user);
      // Keep the source inbox as evidence; do not delete or overwrite history.
      await pool.query(`UPDATE ${qschema}.interest_pending_events SET delivered_at=now()
        WHERE id=ANY($1::bigint[]) AND delivered_at IS NULL`, [rows.rows.map(r=>r.id)]);
      delivered += rows.rows.length;
    }
    const result = await pool.query(`SELECT count(*)::text AS pending FROM ${qschema}.interest_pending_events WHERE delivered_at IS NULL`);
    return {delivered,pending:result.rows[0].pending};
  }

  async function cutover(runId: string, user: User) {
    return coordinated(async () => {
      const state = await control();
      requireRun(state, runId);
      if (state.mode === "copying") {
        if (!state.source_manifest || !tables.every(t=>String(state.copied[t])===state.source_manifest![t].count))
          throw conflict("يجب إكمال نسخ الجداول الثلاثة قبل التحويل");
        // Recompute the frozen source as well as verifying the destination,
        // rather than relying on counts or cached migration progress alone.
        const fresh = await interestManifest(pool, schema);
        if (!tables.every(t => fresh[t].count === state.source_manifest![t].count &&
            fresh[t].hash === state.source_manifest![t].hash)) throw conflict("تغير المصدر بعد تجميده");
        await request("activate", {runId,manifest:state.source_manifest}, user);
        await pool.query(`UPDATE ${qschema}.interest_storage_control
          SET mode='market',verified_at=now(),activated_at=now(),updated_at=now()
          WHERE singleton AND run_id=$1 AND mode='copying'`, [runId]);
      } else if (state.mode !== "market") throw conflict("لم يبدأ النقل بعد");
      permanentlyInMarket = true;
      const inbox = await drainPending(runId, user, 8);
      return {mode:"market",runId,inbox};
    });
  }

  async function drain(runId: string, user: User, maxBatches = 8) {
    return coordinated(async () => {
      const state = await control();
      requireRun(state, runId);
      if (state.mode !== "market") throw conflict("صندوق الاستقبال يصرف بعد تحويل التخزين فقط");
      return {mode:"market",runId,inbox:await drainPending(runId,user,maxBatches)};
    });
  }

  return {mode,append,request,status,start,step,cutover,drain};
}
export type InterestStorageCoordinator = ReturnType<typeof createInterestStorage>;
