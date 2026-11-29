import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "../errors.ts";

export const interestDailyBackfillSchema = z.object({
  batchSize: z.number().int().min(1).max(1000).default(500),
  maxBatches: z.number().int().min(1).max(20).default(8),
}).strict();
export type InterestDailyBackfillInput = z.input<typeof interestDailyBackfillSchema>;

export interface InterestDailyStatus {
  version: number;
  ready: boolean;
  startedAt: string | null;
  completedAt: string | null;
  coverageFrom: string | null;
  coverageTo: string | null;
  earliestDay: string | null;
  lastDay: string | null;
  backfilledEvents: string;
  liveSummarizedEvents: string;
  invalidOperatorContexts: string;
  rawCounts: { total: string; summarized: string; pending: string };
  dailyCounts: { rows: string; total: string; generalTotal: string; operatorTotal: string };
  lifetimeTotals: { generalRows: string; generalTotal: string; operatorRows: string; operatorTotal: string; allTotal: string };
  firstEventCounts: { general: string; operator: string };
}

/** One statement gives a consistent evidence snapshot while new events arrive.
 * Daily totals can exceed surviving raw rows after the existing retention policy
 * runs; historical general lifetime totals are intentionally not recomputed. */
async function statusFrom(db: Pool | PoolClient): Promise<InterestDailyStatus> {
  const result = await db.query(`WITH raw AS (
    SELECT count(*)::text AS total,
      count(*) FILTER(WHERE summary_version=1)::text AS summarized,
      count(*) FILTER(WHERE summary_version=0)::text AS pending
    FROM analytics.interest_events
  ), daily AS (
    SELECT count(*)::text AS rows,COALESCE(sum(total),0)::text AS total,
      COALESCE(sum(total) FILTER(WHERE action<>'operator_activity'),0)::text AS general_total,
      COALESCE(sum(total) FILTER(WHERE action='operator_activity'),0)::text AS operator_total,
      COALESCE(sum(total) FILTER(WHERE action='operator_activity' AND analytics.interest_operator_context(label) IS NULL),0)::text AS invalid_contexts,
      min(first_at) AS first_at,max(last_at) AS last_at,min(activity_day) AS first_day,max(activity_day) AS last_day
    FROM analytics.interest_daily
  ), lifetime AS (
    SELECT count(*) FILTER(WHERE action<>'operator_activity')::text AS general_rows,
      COALESCE(sum(total) FILTER(WHERE action<>'operator_activity'),0)::text AS general_total,
      count(*) FILTER(WHERE action='operator_activity')::text AS operator_rows,
      COALESCE(sum(total) FILTER(WHERE action='operator_activity'),0)::text AS operator_total,
      COALESCE(sum(total),0)::text AS all_total
    FROM analytics.interest_totals
  ), first_events AS (
    SELECT count(*) FILTER(WHERE action<>'operator_activity')::text AS general,
      count(*) FILTER(WHERE action='operator_activity')::text AS operator
    FROM analytics.interest_first_events
  ) SELECT s.version,(s.ready AND raw.pending='0') AS ready,
    to_char(s.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "startedAt",
    to_char(s.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "completedAt",
    to_char(daily.first_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "coverageFrom",
    to_char(daily.last_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "coverageTo",
    to_char(daily.first_day,'YYYY-MM-DD') AS "earliestDay",to_char(daily.last_day,'YYYY-MM-DD') AS "lastDay",
    s.backfilled_events::text AS "backfilledEvents",
    (daily.total::numeric-s.backfilled_events)::text AS "liveSummarizedEvents",
    daily.invalid_contexts AS "invalidOperatorContexts",
    json_build_object('total',raw.total,'summarized',raw.summarized,'pending',raw.pending) AS "rawCounts",
    json_build_object('rows',daily.rows,'total',daily.total,'generalTotal',daily.general_total,'operatorTotal',daily.operator_total) AS "dailyCounts",
    json_build_object('generalRows',lifetime.general_rows,'generalTotal',lifetime.general_total,
      'operatorRows',lifetime.operator_rows,'operatorTotal',lifetime.operator_total,'allTotal',lifetime.all_total) AS "lifetimeTotals",
    json_build_object('general',first_events.general,'operator',first_events.operator) AS "firstEventCounts"
    FROM analytics.interest_summary_state s CROSS JOIN raw CROSS JOIN daily CROSS JOIN lifetime CROSS JOIN first_events
    WHERE s.singleton`);
  if (!result.rows[0]) throw new HttpError(503, "interest_summaries_unavailable", "تهيئة ملخصات التفاعل غير مكتملة");
  return result.rows[0] as InterestDailyStatus;
}

export function createInterestDailyService(pool: Pool) {
  return {
    status: () => statusFrom(pool),
    async backfill(input: InterestDailyBackfillInput = {}) {
      const { batchSize, maxBatches } = interestDailyBackfillSchema.parse(input);
      const db = await pool.connect();
      let locked = false, inTransaction = false, broken = false;
      let processed = 0n, batches = 0;
      try {
        // A session lock serializes callers across the short transactions below.
        // A restart releases the lock; markers and progress remain durable.
        locked = !!(await db.query("SELECT pg_try_advisory_lock(81912030) AS acquired")).rows[0]?.acquired;
        if (!locked) throw new HttpError(409, "interest_backfill_busy", "تجري دفعة ملخصات أخرى؛ استأنف بعد انتهائها");
        if (!(await db.query("SELECT 1 FROM analytics.interest_storage_state WHERE singleton AND phase='active'")).rowCount)
          throw new HttpError(409, "interest_storage_not_active", "فعّل تخزين التفاعل قبل استكمال الملخصات");
        const deadline = Date.now() + 10000;
        while (batches < maxBatches && Date.now() < deadline) {
          await db.query("BEGIN"); inTransaction = true;
          await db.query("SET LOCAL statement_timeout='10000'");
          const result = await db.query<{ processed: string }>(
            "SELECT analytics.backfill_interest_daily($1::integer)::text AS processed", [batchSize]);
          await db.query("COMMIT"); inTransaction = false;
          const count = BigInt(result.rows[0].processed);
          processed += count; batches++;
          if (count === 0n) break;
        }
        const status = await statusFrom(db);
        return { processed: processed.toString(), batches, ready: status.ready, status };
      } catch (error) {
        if (inTransaction) try { await db.query("ROLLBACK"); } catch { broken = true; }
        throw error;
      } finally {
        if (locked) try { await db.query("SELECT pg_advisory_unlock(81912030)"); } catch { broken = true; }
        db.release(broken);
      }
    },
  };
}
