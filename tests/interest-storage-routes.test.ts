import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import type { User } from "../packages/contracts/src/index.ts";
import { userDTO } from "../apps/api/src/repositories/models.ts";
import { interestEventRoutes } from "../apps/api/src/routes-interest-events.ts";
import type { InterestStorage } from "../apps/api/src/services/interest-storage.ts";
import type { InterestEventInput } from "../apps/api/src/services/interest-store.ts";
import { invokeInterestRouter } from "./helpers/interest-test-runtime.ts";

test("main analytics routes retain trusted identity, names, filtering and privacy after cutover", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(await readFile("apps/api/migrations/001_foundation.sql","utf8"));
  await db.exec(await readFile("apps/api/migrations/20261114_interest_events.sql","utf8"));
  await db.exec(`
    INSERT INTO users(name,display_name,email,password_hash,owner)
      VALUES('Owner','مالك','owner@test.invalid','test',true),
            ('Member','عمر المستخدم','member@test.invalid','test',false),
            ('Other','مستخدم آخر','other@test.invalid','test',false);
    INSERT INTO companies(name,created_by) VALUES('الشركة الأولى',1),('الشركة الثانية',1);
    INSERT INTO employees(company_id,user_id,name,created_by)
      VALUES(1,2,'أحمد الموظف',1),(2,2,'أحمد الفرع الثاني',1);
  `);
  const users = new Map((await db.query<Record<string,unknown>>("SELECT * FROM users")).rows
    .map(row => [Number(row.id),userDTO(row)]));
  const query = async (sql:string, params?:unknown[]) => {
    const result = await db.query(sql,params);
    return { ...result,rowCount:result.affectedRows ?? result.rows.length };
  };
  const pool = { query,connect:async()=>({query,release(){}}) } as unknown as Pool;
  let mode: "main" | "copying" | "market" = "market";
  const appended: { events:InterestEventInput[]; user:User|null }[] = [];
  const requests: { action:string; body:Record<string,unknown>; user:User|null }[] = [];
  const remoteRows = [
    { id:"9007199254740993",occurredAt:"2026-11-29T12:30:00.123456Z",actorId:2,
      employeeId:1,companyId:1,anonymous:false,actionLabel:"بحث المشغل",
      pathname:"company.items",eventDetail:"Paracetamol",source:"operator" },
    { id:"43",occurredAt:"2026-11-29T12:29:00.654321Z",actorId:3,
      employeeId:null,companyId:null,anonymous:false,actionLabel:"فتح صفحة",
      pathname:"/",eventDetail:"page",source:"general" },
  ];
  const storage: InterestStorage = {
    mode:async()=>mode,
    async append(events,user) { appended.push({events,user}); return events.length; },
    async request<T>(action:string,body:unknown,user:User|null):Promise<T> {
      const input=body as Record<string,unknown>;
      requests.push({action,body:input,user});
      if(action==="activity") {
        let items=[...remoteRows];
        const actorIds=input.actorIds;
        if(Array.isArray(actorIds)) items=items.filter(row=>actorIds.includes(row.actorId));
        if(Array.isArray(input.employees)) {
          const pairs=input.employees as {companyId:number;employeeId:number}[];
          items=items.filter(row=>pairs.some(pair=>pair.companyId===row.companyId&&pair.employeeId===row.employeeId));
        }
        return {items,nextCursor:null} as T;
      }
      if(action==="history") {
        const actorIds=input.actorIds as number[]|undefined;
        const users=actorIds===undefined||actorIds.includes(2)
          ?[{subject_key:"u:2",actorId:2,total:"9007199254740993"}]:[];
        return {from:input.from,to:input.to,groupBy:input.groupBy,timeZone:"Asia/Aden",
          coverage:{earliestDay:"2026-01-01",backfillComplete:true},
          total:users.length?"9007199254740993":"0",visitors:users.length,
          periods:[],actions:[],users} as T;
      }
      assert.equal(action,"report");
      return {days:30,actions:[],cards:[],searches:[],firstEventsRetained:2,retentionDays:100,
        users:[{subject_key:"u:2",total:"9007199254740993"},{subject_key:"v:"+randomUUID(),total:"1"}],
        recent:[{actorId:2,subject_key:"u:2",action:"page_view"}],
        operatorActivity:[{actorId:2,companyId:2,employeeId:2,actionKey:"items.search"}],
      } as T;
    },
  };
  const router=interestEventRoutes(pool,storage);
  const call=async(path:string,user=1,body?:unknown,headers:Record<string,string>={})=>{
    const selected=users.get(user);
    return invokeInterestRouter(router,{
      path,method:body===undefined?"GET":"POST",body,headers,
      auth:selected?{user:selected,tokenHash:"test",csrf:"test",visitorOnly:headers["x-test-visitor"]==="1"}:undefined,
    });
  };
  const operator=(actorId:number,companyId:number|null=1)=>({id:randomUUID(),actorId,companyId,
    pageKey:companyId===null?"public.medicine_market":"company.items",surface:"operator_search",
    actionKey:companyId===null?"market.search":"items.search",searchText:"Paracetamol"});
  const visitorId=randomUUID();
  const valid=operator(2);
  let result=await call("/interest-events",2,{visitorId,events:[valid,operator(3)]});
  assert.equal(result.status,202,JSON.stringify(result)); assert.equal(result.data.saved,1);
  assert.equal(appended.length,1);
  const stored=appended[0]!.events[0]!;
  assert.equal(stored.event_uuid,valid.id);
  assert.equal(stored.actor_id,2); assert.equal(stored.subject_key,"u:2");
  assert.equal(stored.visitor_id,null); assert.equal(stored.action,"operator_activity");
  assert.deepEqual(JSON.parse(stored.label),{employeeId:1,detailKey:null,searchText:"Paracetamol"});
  assert.match(stored.occurred_at,/^\d{4}-\d\d-\d\dT/);
  assert.equal((await call("/interest-events",3,{visitorId,events:[operator(3)]})).data.saved,0,
    "a real account without company membership cannot forge a company activity");
  assert.equal(appended.length,1);
  assert.equal((await call("/interest-events",1,{visitorId,events:[operator(1)]},{"x-test-visitor":"1"})).data.saved,0);
  result=await call("/interest-events",1,{visitorId,events:[operator(1,null)]},{"x-test-visitor":"1"});
  assert.equal(result.status,202);
  assert.equal(appended.at(-1)!.user!.owner,false);
  assert.equal(appended.at(-1)!.user!.kind,"member");
  assert.equal((await call("/interest-events",2,{visitorId,events:[{...valid,employeeId:999}]})).status,400);

  const pageId=randomUUID(),clickId=randomUUID();
  result=await call("/interest-events",0,{visitorId,events:[
    {id:pageId,action:"page_view",targetType:"page",path:"/medicine-market?secret=test#fragment"},
    {id:clickId,action:"click",targetType:"button",path:"/",label:"email@test.invalid"},
    {id:randomUUID(),action:"search",targetType:"search",path:"/companies/1/accounts",text:"Paracetamol"},
  ]});
  assert.equal(result.status,202); assert.equal(result.data.saved,2);
  const anonymous=appended.at(-1)!;
  assert.equal(anonymous.user,null);
  assert.equal(anonymous.events[0]!.subject_key,`v:${visitorId}`);
  assert.equal(anonymous.events[0]!.visitor_id,visitorId);
  assert.equal(anonymous.events[0]!.pathname,"/medicine-market");
  assert.equal(anonymous.events[1]!.dimension_text,"[محجوب للخصوصية]");
  assert.equal(anonymous.events[0]!.occurred_at,anonymous.events[1]!.occurred_at);

  for(const endpoint of ["activity","report","history"]){
    assert.equal((await call(`/interest-events/${endpoint}`,0)).status,401);
    assert.equal((await call(`/interest-events/${endpoint}`,2)).status,403);
    assert.equal((await call(`/interest-events/${endpoint}`,1,undefined,{"x-test-visitor":"1"})).status,403);
    assert.equal((await call(`/interest-events/${endpoint}`,1,undefined,{"X-Alraesy-Employee-Preview":"2"})).status,403);
  }
  result=await call("/interest-events/activity?user="+encodeURIComponent("عمر")+"&employee="+encodeURIComponent("أحمد"));
  assert.equal(result.status,200,JSON.stringify(result));
  assert.equal(result.cache,"private, no-store");
  assert.deepEqual(requests.at(-1)!.body.actorIds,[2]);
  assert.deepEqual(requests.at(-1)!.body.employees,[{companyId:1,employeeId:1},{companyId:2,employeeId:2}]);
  const sentQuery=requests.at(-1)!.body.query as Record<string,unknown>;
  assert.equal(sentQuery.user,undefined); assert.equal(sentQuery.employee,undefined);
  assert.equal(result.data.items.length,1);
  assert.equal(result.data.items[0].id,"9007199254740993");
  assert.equal(result.data.items[0].occurredAt,"2026-11-29T12:30:00.123456Z");
  assert.equal(result.data.items[0].actorName,"عمر المستخدم");
  assert.equal(result.data.items[0].employeeName,"أحمد الموظف");
  result=await call("/interest-events/activity?user="+encodeURIComponent("اسم غير موجود"));
  assert.deepEqual(requests.at(-1)!.body.actorIds,[]);
  assert.deepEqual(result.data.items,[]);

  await db.exec("UPDATE users SET display_name='عمر الجديد' WHERE id=2");
  result=await call("/interest-events/report?days=30");
  assert.equal(result.status,200,JSON.stringify(result));
  assert.equal(result.cache,"private, no-store");
  assert.equal(result.data.users[0].name,"عمر الجديد");
  assert.equal(result.data.users[0].total,"9007199254740993");
  assert.equal(result.data.users[1].name,"زائر غير مسجل");
  assert.equal(result.data.recent[0].name,"عمر الجديد");
  assert.equal(result.data.operatorActivity[0].employeeName,"أحمد الفرع الثاني");

  result=await call("/interest-events/history?from=2026-01-01&to=2026-02-01&groupBy=month&user="+encodeURIComponent("عمر"));
  assert.equal(result.status,200,JSON.stringify(result));
  assert.equal(result.cache,"private, no-store");
  assert.deepEqual(requests.at(-1)!.body,{from:"2026-01-01",to:"2026-02-01",groupBy:"month",actorIds:[2]},
    "the main API resolves names before the remote period aggregation");
  assert.equal(result.data.users[0].name,"عمر الجديد");
  assert.equal(result.data.users[0].total,"9007199254740993");
  result=await call("/interest-events/history?from=2026-01-01&to=2026-02-01&user="+encodeURIComponent("اسم غير موجود"));
  assert.deepEqual(requests.at(-1)!.body.actorIds,[]);
  assert.deepEqual(result.data.users,[]);
  const beforeInvalidHistory=requests.length;
  assert.equal((await call("/interest-events/history?from=2026-02-01&to=2026-01-01")).status,400);
  assert.equal((await call("/interest-events/history?from=2024-01-01&to=2026-01-01&groupBy=day")).status,400);
  assert.equal(requests.length,beforeInvalidHistory,"invalid dates never reach the private service");

  mode="copying";
  const priorRequests=requests.length;
  assert.equal((await call("/interest-events/history?from=2026-01-01&to=2026-02-01")).status,503);
  await db.query(`INSERT INTO interest_events(event_uuid,subject_key,actor_id,action,target_type,pathname)
    VALUES($1,'u:2',2,'page_view','page','/medicine-market')`,[randomUUID()]);
  result=await call("/interest-events/activity");
  assert.equal(result.status,200,JSON.stringify(result));
  assert.equal(result.data.items[0].actorName,"عمر الجديد");
  assert.equal(requests.length,priorRequests,"copying still reads the stable source until activated");

  mode="market";
  await db.exec("UPDATE users SET owner=false WHERE id=1");
  assert.equal((await call("/interest-events/report")).status,403,
    "the fresh authority check must reject an owner role revoked after the session snapshot");
});
