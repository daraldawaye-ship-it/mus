import { z } from "zod";
import type { Database } from "../db.ts";
export const marketBrowserInput=z.object({
  keyHash:z.string().regex(/^[0-9a-f]{64}$/),
  browser:z.enum(["Edge","Opera","Firefox","Chrome","Safari","متصفح غير معروف"]),
  os:z.enum(["Android","iOS / iPadOS","Windows","macOS","Linux","غير معروف"]),
  deviceKind:z.enum(["desktop_browser","mobile_browser","android_app","iphone_app"]),
}).strict();
export type MarketBrowserInput=z.infer<typeof marketBrowserInput>;
const profileId=z.string().regex(/^[1-9][0-9]{0,18}$/).refine(s=>BigInt(s)<=9223372036854775807n);
export const browserListQuery=z.object({
  q:z.string().trim().max(100).default(""),
  cursorAt:z.iso.datetime().optional(),cursorId:profileId.optional(),
}).strict().refine(x=>Boolean(x.cursorAt)===Boolean(x.cursorId),"مؤشر الصفحة غير مكتمل");

export async function touchMarketBrowser(db:Database, device:MarketBrowserInput):Promise<string>{
  const written=await db.query<{id:string}>(`
    INSERT INTO analytics.browser_profiles(key_hash,browser,operating_system,device_kind)
    VALUES($1,$2,$3,$4)
    ON CONFLICT(key_hash) DO UPDATE
       SET browser=EXCLUDED.browser,operating_system=EXCLUDED.operating_system,device_kind=EXCLUDED.device_kind,
           last_seen_at=GREATEST(analytics.browser_profiles.last_seen_at,clock_timestamp())
    RETURNING id::text AS id`,
    [device.keyHash,device.browser,device.os,device.deviceKind]);
  return written.rows[0]!.id;
}
export async function listMarketBrowsers(db:Database,q:z.infer<typeof browserListQuery>){
  const result=await db.query(`
    SELECT id::text AS id, label, browser, operating_system AS "operatingSystem",device_kind AS "deviceKind",
           to_char(first_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "firstSeenAt",
           to_char(last_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "lastSeenAt"
      FROM analytics.browser_profiles
     WHERE ($1::text='' OR strpos(lower(concat_ws(' ',label,browser,operating_system,
       'MKT-'||lpad(id::text,GREATEST(6,length(id::text)),'0'))),lower($1::text))>0)
       AND ($2::timestamptz IS NULL OR (last_seen_at,id)<($2::timestamptz,$3::bigint))
     ORDER BY last_seen_at DESC,id DESC LIMIT 31`,[q.q,q.cursorAt??null,q.cursorId??null]);
  const items=result.rows.slice(0,30),last=items.at(-1);
  return {items,nextCursor:result.rows.length>30&&last?{at:last.lastSeenAt,id:last.id}:null};
}
