import { z } from "zod";
import { documentDateSchema } from "../../../../packages/contracts/src/index.ts";
import { HttpError } from "../errors.ts";
import { parse } from "../http.ts";
import type { Database } from "../db.ts";

const eventId = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(s => BigInt(s) <= 9223372036854775807n);
const querySchema = z.object({
  from: documentDateSchema.optional(), to: documentDateSchema.optional(),
  user: z.string().trim().max(100).default(""),
  audience: z.enum(["all", "registered"]).default("all"),
  cursorAt: z.iso.datetime().optional(), cursorId: eventId.optional(),
}).strict().refine(q => !q.from || !q.to || q.from <= q.to, "تاريخ البداية بعد تاريخ النهاية")
  .refine(q => Boolean(q.cursorAt) === Boolean(q.cursorId), "مؤشر الصفحة غير مكتمل");

// Only the selected page is summarized, never the whole date range.
const privateField = "password|token|secret|credential|csrf|hash|session|api[_-]?key|private[_-]?key|authorization|cookie|otp|(^|[_-])pin($|[_-])";
const metadataFields = ["revision","createdAt","updatedAt","createdBy","updatedBy","created_at","updated_at","lastModified","lastSeenAt"];
const valuePreview=(column:"old_value"|"new_value")=>`CASE
  WHEN fields.field_name ~* $8 THEN '[محجوب]'
  WHEN fields.${column} IS NULL THEN NULL
  WHEN jsonb_typeof(fields.${column}) IN ('object','array') THEN '[بيانات مركبة]'
  WHEN length(fields.${column} #>> '{}') > 95 THEN left(fields.${column} #>> '{}',95)||'…'
  ELSE fields.${column} #>> '{}' END`;

export const auditActivityPageSize = 30;
export async function readActivityAudit(db: Database, input: unknown) {
  const q = parse(querySchema, input);
  const r = await db.query(`
    WITH picked AS (
      SELECT a.* FROM audit_events a
      WHERE a.company_id IS NULL
        AND ($1::date IS NULL OR a.created_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Aden'))
        AND ($2::date IS NULL OR a.created_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Aden'))
        AND ($3::text = '' OR (a.actor_id IS NOT NULL AND strpos(lower(COALESCE(a.actor_name,'')),lower($3::text)) > 0))
        AND (NOT $4::boolean OR a.actor_id IS NOT NULL)
        AND ($5::timestamptz IS NULL OR (a.created_at,a.id) < ($5::timestamptz,$6::bigint))
      ORDER BY a.created_at DESC,a.id DESC LIMIT $7
    )
    SELECT a.id::text AS id, a.actor_id AS "actorId", a.actor_name AS "actorName",
           a.action, a.target_type AS "targetType", a.target_id AS "targetId",
           (a.before_value IS NOT NULL OR a.after_value IS NOT NULL) AS "hasValues",
           to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
           COALESCE(preview.changes,'[]'::jsonb) AS changes
    FROM picked a
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object(
        'field',left(fields.field_name,65),
        'before',${valuePreview("old_value")},
        'after',${valuePreview("new_value")}) ORDER BY fields.field_name) AS changes
      FROM (
        SELECT
          CASE WHEN key='value' AND a.before_value->>'field'=a.after_value->>'field'
               AND a.action IN ('card.field.update','item.field.update')
               THEN a.before_value->>'field' ELSE key END AS field_name,
          CASE WHEN key='' THEN a.before_value ELSE a.before_value->key END AS old_value,
          CASE WHEN key='' THEN a.after_value ELSE a.after_value->key END AS new_value
        FROM (
          SELECT key FROM jsonb_object_keys(CASE WHEN jsonb_typeof(a.before_value)='object' THEN a.before_value ELSE '{}'::jsonb END) t(key)
          UNION
          SELECT key FROM jsonb_object_keys(CASE WHEN jsonb_typeof(a.after_value)='object' THEN a.after_value ELSE '{}'::jsonb END) t(key)
          UNION
          SELECT '' WHERE (a.before_value IS NOT NULL AND jsonb_typeof(a.before_value)<>'object')
                     OR (a.after_value IS NOT NULL AND jsonb_typeof(a.after_value)<>'object')
        ) keys
        WHERE NOT (key=ANY($9::text[]))
          AND (CASE WHEN key='' THEN a.before_value ELSE a.before_value->key END)
              IS DISTINCT FROM (CASE WHEN key='' THEN a.after_value ELSE a.after_value->key END)
        ORDER BY key LIMIT 3
      ) fields
    ) preview ON true
    ORDER BY a.created_at DESC,a.id DESC`,
    [q.from??null,q.to??null,q.user,q.audience==="registered",q.cursorAt??null,q.cursorId??null,
      auditActivityPageSize+1,privateField,metadataFields]);
  const items=r.rows.slice(0,auditActivityPageSize),last=items.at(-1);
  return {items,nextCursor:r.rows.length>auditActivityPageSize&&last?{at:last.occurredAt,id:last.id}:null};
}

export async function readActivityAuditValues(db: Database, input: unknown) {
  const id=parse(eventId,input);
  const r=await db.query(`SELECT before_value AS before,after_value AS after
    FROM audit_events WHERE company_id IS NULL AND id=$1::bigint`,[id]);
  if(!r.rows[0])throw new HttpError(404,"not_found","لا يوجد حدث تدقيق عام بهذا الرقم.");
  return r.rows[0];
}
