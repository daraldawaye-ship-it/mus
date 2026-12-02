import type { Database } from "../db.ts";

export const interestTables = ["interest_events", "interest_totals", "interest_first_events"] as const;
export type InterestTable = typeof interestTables[number];
export type InterestManifest = Record<InterestTable, { count: string; hash: string }>;
export interface InterestEventInput {
  event_uuid: string;
  subject_key: string;
  actor_id: number | null;
  visitor_id: string | null;
  action: string;
  target_type: string;
  target_id: number;
  dimension_text: string;
  label: string;
  pathname: string;
  occurred_at: string;
}

export function interestRelation(schema: string, table: InterestTable): string {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema) || !interestTables.includes(table))
    throw new Error("Invalid interest storage relation");
  return `"${schema}"."${table}"`;
}

const keys: Record<InterestTable, string[]> = {
  interest_events: ["id"],
  interest_totals: ["subject_key", "action", "target_type", "target_id", "dimension_text", "pathname"],
  interest_first_events: ["subject_key", "action", "target_type", "target_id", "pathname"],
};
export const interestColumns: Record<InterestTable, string[]> = {
  interest_events: ["id", "event_uuid", "subject_key", "actor_id", "visitor_id", "action", "target_type", "target_id", "dimension_text", "label", "pathname", "occurred_at"],
  interest_totals: ["subject_key", "action", "target_type", "target_id", "dimension_text", "pathname", "label", "total", "first_at", "last_at"],
  interest_first_events: ["subject_key", "action", "target_type", "target_id", "pathname", "event_uuid", "actor_id", "visitor_id", "dimension_text", "label", "occurred_at"],
};

function projection(table: InterestTable): string {
  return `jsonb_build_object(${interestColumns[table].flatMap(column => [
    `'${column}'`,
    column === "id" || column === "total" ? `t.${column}::text` :
      column.endsWith("_at") ? `to_char(t.${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` : `t.${column}`,
  ]).join(",")})`;
}
function order(table: InterestTable): string {
  return keys[table].map(key => `t.${key}${key === "id" || key === "target_id" ? "" : ' COLLATE "C"'}`).join(",");
}

/** Identical projections are used for transfer and manifests. No Date/Number
 * conversion can truncate timestamp microseconds or PostgreSQL bigint values. */
export async function readInterestRows(db: Database, schema: string, table: InterestTable,
  offset: number, limit: number): Promise<Record<string, unknown>[]> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("Invalid interest transfer bounds");
  const result = await db.query(`SELECT ${projection(table)} AS row FROM ${interestRelation(schema, table)} t
    ORDER BY ${order(table)} OFFSET $1 LIMIT $2`, [offset, limit]);
  return result.rows.map(record => record.row as Record<string, unknown>);
}

export async function interestManifest(db: Database, schema: string): Promise<InterestManifest> {
  const result = {} as InterestManifest;
  // Sequential queries keep the operation bounded on the small market pool.
  for (const table of interestTables) {
    const { rows } = await db.query(`SELECT count(*)::text AS count,
      md5(COALESCE(string_agg(md5((${projection(table)})::text),'' ORDER BY ${order(table)}),'')) AS hash
      FROM ${interestRelation(schema, table)} t`);
    result[table] = rows[0] as InterestManifest[InterestTable];
  }
  return result;
}

/** Call inside a transaction. Only newly inserted UUIDs affect permanent totals.
 * A delayed queue may arrive out of order, so first/last snapshots use event time. */
export async function appendInterestEvents(db: Database, events: InterestEventInput[], schema: string, browserProfileId?: string): Promise<number> {
  if (!events.length) return 0;
  const seen = new Set<string>();
  const distinct = events.filter(event => !seen.has(event.event_uuid) && !!seen.add(event.event_uuid));
  const raw = interestRelation(schema, "interest_events");
  const totals = interestRelation(schema, "interest_totals");
  const first = interestRelation(schema, "interest_first_events");
  const withBrowser=!!browserProfileId&&schema==="analytics";
  const browserCol=withBrowser?",browser_profile_id":"";
  const browserValue=withBrowser?",$2::bigint":"";
  const { rows } = await db.query(`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS e(
        event_uuid uuid,subject_key text,actor_id integer,visitor_id uuid,
        action text,target_type text,target_id integer,dimension_text text,label text,pathname text,occurred_at timestamptz)
    ), inserted AS (
      INSERT INTO ${raw}(event_uuid,subject_key,actor_id,visitor_id,action,target_type,target_id,dimension_text,label,pathname,occurred_at${browserCol})
      SELECT event_uuid,subject_key,actor_id,visitor_id,action,target_type,target_id,dimension_text,label,pathname,occurred_at${browserValue}
      FROM incoming ORDER BY event_uuid ON CONFLICT(event_uuid) DO NOTHING RETURNING *
    ), rolled AS (
      INSERT INTO ${totals} AS existing(subject_key,action,target_type,target_id,dimension_text,pathname,label,total,first_at,last_at)
      SELECT subject_key,action,target_type,target_id,dimension_text,pathname,
        COALESCE((array_agg(label ORDER BY occurred_at DESC,event_uuid) FILTER(WHERE label<>''))[1],''),
        count(*),min(occurred_at),max(occurred_at)
      FROM inserted WHERE action<>'operator_activity'
      GROUP BY subject_key,action,target_type,target_id,dimension_text,pathname
      ORDER BY subject_key,action,target_type,target_id,dimension_text,pathname
      ON CONFLICT(subject_key,action,target_type,target_id,dimension_text,pathname) DO UPDATE SET
        total=existing.total+EXCLUDED.total,
        first_at=LEAST(existing.first_at,EXCLUDED.first_at),
        last_at=GREATEST(existing.last_at,EXCLUDED.last_at),
        label=CASE WHEN EXCLUDED.label<>'' AND EXCLUDED.last_at>=existing.last_at THEN EXCLUDED.label ELSE existing.label END
      RETURNING 1
    ), first_saved AS (
      INSERT INTO ${first} AS existing(subject_key,action,target_type,target_id,pathname,event_uuid,actor_id,visitor_id,dimension_text,label,occurred_at)
      SELECT DISTINCT ON(subject_key,action,target_type,target_id,pathname)
        subject_key,action,target_type,target_id,pathname,event_uuid,actor_id,visitor_id,dimension_text,label,occurred_at
      FROM inserted WHERE action<>'operator_activity'
      ORDER BY subject_key,action,target_type,target_id,pathname,occurred_at,event_uuid
      ON CONFLICT(subject_key,action,target_type,target_id,pathname) DO UPDATE SET
        event_uuid=EXCLUDED.event_uuid,actor_id=EXCLUDED.actor_id,visitor_id=EXCLUDED.visitor_id,
        dimension_text=EXCLUDED.dimension_text,label=EXCLUDED.label,occurred_at=EXCLUDED.occurred_at
      WHERE EXCLUDED.occurred_at<existing.occurred_at RETURNING 1
    ) SELECT count(*)::integer AS saved FROM inserted`, [JSON.stringify(distinct),...(withBrowser?[browserProfileId]:[])]);
  return rows[0].saved as number;
}
