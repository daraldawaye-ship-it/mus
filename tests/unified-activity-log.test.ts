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

test("inline previews include changed values, protect private fields and remain bounded",async t=>{
 const {PGlite}=await import("@electric-sql/pglite");
 const db=new PGlite();t.after(()=>db.close());
 await db.exec(`CREATE TABLE audit_events(
   id bigint PRIMARY KEY, actor_id integer, actor_name text, company_id integer,
   action text,target_type text,target_id integer,created_at timestamptz,
   before_value jsonb,after_value jsonb);`);
 const add=(id:number,company:number|null,action:string,before:unknown,after:unknown)=>
   db.query(`INSERT INTO audit_events VALUES($1,1,'مالك', $2,$3,'user',4,'2026-12-02T10:05:06.123456Z',$4::jsonb,$5::jsonb)`,
   [id,company,action,before===null?null:JSON.stringify(before),after===null?null:JSON.stringify(after)]);
 await add(1,null,"user.update",{name:"قبل",sessionToken:"private",revision:1},{name:"بعد",sessionToken:"changed",revision:2});
 await add(2,null,"card.field.update",{field:"notes",value:"قيمة قديمة"},{field:"notes",value:"ص".repeat(500)});
 await add(3,10,"user.update",{name:"شركة قبل"},{name:"شركة بعد"});
 await add(4,null,"audit.view",null,null);
 await add(5,null,"user.update",{notes:{secrets:"سر قديم"}},{notes:{secrets:"سر جديد"}});
 const page=await readActivityAudit(db as unknown as Database,{from:"2026-12-02",to:"2026-12-02"});
 assert.deepEqual(page.items.map(r=>r.id),["5","4","2","1"]);
 const row=(id:string)=>page.items.find(r=>r.id===id)!;
 assert.deepEqual(row("1").changes,[{field:"name",before:"قبل",after:"بعد"},{field:"sessionToken",before:"[محجوب]",after:"[محجوب]"}]);
 assert.deepEqual(row("2").changes,[{field:"notes",before:"قيمة قديمة",after:"ص".repeat(95)+"…"}]);
 assert.equal(row("4").hasValues,false);assert.deepEqual(row("4").changes,[]);
 assert.deepEqual(row("5").changes,[{field:"notes",before:"[بيانات مركبة]",after:"[بيانات مركبة]"}]);
 assert.ok(!JSON.stringify(page).includes("private")&&!JSON.stringify(page).includes("سر قديم"));
});
