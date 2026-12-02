import assert from "node:assert/strict";
import test from "node:test";
import { initialMergeState, mergeLogPage, type LogRow, type LogSource } from "../apps/web/src/unified-activity-log.ts";
import { readActivityAudit,readActivityAuditValues } from "../apps/api/src/services/activity-log.ts";
import type { Database } from "../apps/api/src/db.ts";

const row=(source:LogSource,id:string,at:string,anonymous=false):LogRow=>({id,source,at,anonymous,actor:"اختبار",action:"إجراء",context:"عام"});
const date=(n:string)=>"2026-12-02T17:20:11."+n+"Z";
test("merges independent cursors in descending microsecond order without losing buffered rows", async()=>{
 const a=Array.from({length:35},(_,i)=>row("activity","a"+i,date(String(800000-2*i).padStart(6,"0"))));
 const b=Array.from({length:35},(_,i)=>row("audit","b"+i,date(String(799999-2*i).padStart(6,"0"))));
 const load = async(source:LogSource,cursor: {at:string;id:string}|null)=>{
   const all=source==="activity"?a:b;const i=cursor?Number(cursor.id):0;
   const rows=all.slice(i,i+11);
   return {rows,nextCursor:i+rows.length<all.length?{at:rows.at(-1)!.at,id:String(i+rows.length)}:null};
 };
 let state:ReturnType<typeof initialMergeState>|null=initialMergeState("all");
 const actual:LogRow[]=[];
 while(state){const got=await mergeLogPage(state,"all",load);actual.push(...got.rows);state=got.next;}
 assert.deepEqual(actual.map(x=>x.id),[...a,...b].sort((l,r)=>r.at.localeCompare(l.at)).map(x=>x.id));
});
test("visitor scan never fetches audit and keeps cursor for older rows beyond the scan bound",async()=>{
 let count=0;
 const load=async(source:LogSource)=>{
   assert.equal(source,"activity");count++;
   return {rows:[row(source,"a"+count,date("5"),count===7)],nextCursor:count<7?{id:String(count),at:date("5")}:null};
 };
 const first=await mergeLogPage(initialMergeState("visitors"),"visitors",load);
 assert.equal(count,6);assert.equal(first.rows.length,0);assert.ok(first.next);
 const second=await mergeLogPage(first.next!,"visitors",load);
 assert.equal(second.rows[0]?.id,"a7");assert.equal(second.next,null);
});
test("audit summaries are date-bounded and omit snapshots; detail stays in the public scope",async()=>{
 const seen:Array<[string,unknown[]|undefined]>=[];
 const db={query:async(sql:string,args?:unknown[])=>{
   seen.push([sql,args]);return {rows:sql.includes("AS before")?[{before:null,after:{x:1}}]:[]};
 }} as unknown as Database;
 await readActivityAudit(db,{from:"2026-12-02",to:"2026-12-02",user:"الربيعي",audience:"registered"});
 assert.match(seen[0][0],/company_id IS NULL/);assert.match(seen[0][0],/Asia\/Aden/);
 assert.doesNotMatch(seen[0][0],/SELECT[\s\S]*before_value AS before/);
 assert.deepEqual(seen[0][1]?.slice(0,4),["2026-12-02","2026-12-02","الربيعي",true]);
 await assert.rejects(readActivityAudit(db,{cursorId:"1"}));
 await assert.rejects(readActivityAuditValues(db,"1 OR 1=1"));
 assert.deepEqual(await readActivityAuditValues(db,"99"),{before:null,after:{x:1}});
 assert.match(seen[1][0],/company_id IS NULL/);assert.deepEqual(seen[1][1],["99"]);
});
