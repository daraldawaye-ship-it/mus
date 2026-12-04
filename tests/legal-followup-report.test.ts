import test from "node:test";
import assert from "node:assert/strict";
import express,{type ErrorRequestHandler} from "express";
import {PGlite} from "@electric-sql/pglite";
import type {Pool} from "pg";
import type {User} from "../packages/contracts/src/index.ts";
import {aiTaskRoutes} from "../apps/api/src/routes-ai-tasks.ts";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {LegalPrioritySections,ScopedLegalFollowupReport} from "../apps/web/src/pages/LegalFollowupReport.tsx";

test("section formatting emits an ordered list and strong headings without raw HTML",()=>{
  const summary="**أهم المهام المستعجلة الآن**\n\n1. **فهد:** تحضير.\n2. **العلفي:** تأكيد.\n\n**جلساتك المثبتة:** الأحد.\n\n**قضايا مكتب الأستاذة يمن، منفصلة:** <script>doNotRun()</script>";
  const html=renderToStaticMarkup(createElement(LegalPrioritySections,{summary}));
  assert.match(html,/<ol><li><strong>فهد:<\/strong> تحضير\.<\/li><li>/u);
  assert.match(html,/<p><strong>جلساتك المثبتة:<\/strong>/u);
  assert.match(html,/<p><strong>قضايا مكتب الأستاذة يمن، منفصلة:<\/strong>/u);
  assert.match(html,/&lt;script&gt;/u);assert.doesNotMatch(html,/<script>/u);
});

test("legal priorities returns only the latest ready private legal report, not task receipts",async()=>{
  const db=new PGlite();
  await db.exec(`CREATE TABLE legal_records (id int PRIMARY KEY, kind text, source_issuer text,status text,body text,created_at timestamptz);
    CREATE TABLE legal_record_cases(record_id int,case_id int)`);
  const marker="تقرير أولويات متابعة القضايا #1525";
  const seed=(id:number,body:string,kind="report",status="جاهز للعرض",source=marker)=>db.query(
    "INSERT INTO legal_records VALUES($1,$2,$3,$4,$5,$6)",[id,kind,source,status,body,"2026-12-03T"+String(id).padStart(2,"0")+":00:00Z"]);
  await seed(1,"قديم"); await seed(2,"1. **فهد:** تحضير.\n**جلساتك المثبتة:** الأحد.");
  await seed(3,"مسودة","report","مسودة"); await seed(4,"مهمة","task");
  await seed(5,"تقرير منفصل","report","جاهز للعرض","مصدر مختلف");
  await seed(6,"تقرير مرتبط بقضية"); await db.exec("INSERT INTO legal_record_cases VALUES(6,20)");
  const pool={query:(sql:string,args:unknown[])=>db.query(sql,args)} as unknown as Pool;
  const app=express();app.use((req,_res,next)=>{req.auth={user:{owner:req.get("x-owner")==="yes"} as User,tokenHash:"fixture",csrf:"fixture"};next()});
  app.use("/api",aiTaskRoutes(pool));
  const fail:ErrorRequestHandler=(err,_req,res,_next)=>{res.status(err.status??500).json({error:err.code??err.message})};
  app.use(fail);
  const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/api/ai-tasks/legal-followup-report";
  try{
    assert.equal((await fetch(url)).status,403);
    const r=await fetch(url,{headers:{"x-owner":"yes"}});assert.equal(r.status,200);
    assert.match(r.headers.get("cache-control")??"",/no-store/u);
    assert.deepEqual(await r.json(),{report:{id:2,publishedAt:"2026-12-03T02:00:00.000Z",summary:"1. **فهد:** تحضير.\n**جلساتك المثبتة:** الأحد."}});
    await db.exec("DELETE FROM legal_records");
    assert.deepEqual(await (await fetch(url,{headers:{"x-owner":"yes"}})).json(),{report:null});
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await db.close()}
});


test("scoped priorities use only linked, open tasks from the authorized board",()=>{
  const cases=[{id:55,title:"قضية مسموحة",next_hearing:"2026-12-06"}];
  const tasks=[
    {id:1,title:"إجراء ظاهر",status:"pending",due_at:null,cases,follow_up_required:true},
    {id:2,title:"مهمة غير مرتبطة",status:"pending",due_at:null,cases:[]},
    {id:3,title:"مهمة منجزة",status:"verified",due_at:null,cases},
    {id:4,title:"مهمة مبلغ عنها",status:"submitted",due_at:null,cases},
    {id:5,title:"إجراء آخر",status:"working",due_at:null,cases},
  ];
  const html=renderToStaticMarkup(createElement(ScopedLegalFollowupReport,{tasks,checkedAt:Date.parse("2026-12-04T17:00:00Z")}));
  assert.match(html,/أهم المهام المستعجلة الآن/u);
  assert.match(html,/إجراء ظاهر.*مطلوب تحديث النتيجة/u);
  assert.match(html,/الجلسات القادمة المسجلة/u);
  assert.equal(html.match(/قضية مسموحة/gu)?.length,1);
  assert.doesNotMatch(html,/مهمة غير مرتبطة|مهمة منجزة|مهمة مبلغ عنها/u);
});

test("legal task board marks follow-up viewers and only grants edit controls across all linked cases",async()=>{
  const {legalCaseRoutes}=await import("../apps/api/src/routes-legal-cases.ts");
  const db=new PGlite();
  await db.exec(`
    CREATE TABLE users (id int PRIMARY KEY,display_name text);
    CREATE TABLE user_site_traits (user_id int, traits text[]);
    INSERT INTO user_site_traits VALUES (10,ARRAY['legalCasesFollowup']),(11,ARRAY['legalCasesFollowup']);
    CREATE TABLE legal_records (id int PRIMARY KEY,kind text,title text,body text,status text,
      due_at timestamptz,assigned_to int,sort_order int,revision int,task_priority int,
      task_priority_reason text,created_at timestamptz,updated_at timestamptz,content_text text);
    CREATE TABLE legal_cases (id int PRIMARY KEY,title text,next_hearing date);
    CREATE TABLE legal_record_cases (record_id int,case_id int);
    CREATE TABLE legal_case_access (case_id int,user_id int, role text);
    CREATE TABLE legal_record_links (first_record_id int,second_record_id int);
    CREATE TABLE legal_task_comments (task_id int,id int,body text,created_at timestamptz);
    INSERT INTO legal_cases VALUES (50,'visible','2026-12-10'),(51,'confidential',NULL);
    INSERT INTO legal_records (id,kind,title,body,status,revision,sort_order,task_priority_reason)
      VALUES (1,'task','single','permitted','pending',1,0,''),
             (2,'task','mixed','not for partial viewers','pending',1,0,''),
             (3,'task','owner-only','unlinked','pending',1,0,'');
    INSERT INTO legal_record_cases VALUES (1,50),(2,50),(2,51);
    INSERT INTO legal_case_access VALUES (50,10,'editor'),(50,11,'viewer'),(50,12,'editor');
  `);
  const pool={query:(sql:string,args:unknown[])=>db.query(sql,args)} as unknown as Pool;
  const app=express();
  app.use((req,_res,next)=>{
    req.auth={user:{id:Number(req.get("x-user")),owner:req.get("x-owner")==="yes",
      suspended:req.get("x-suspended")==="yes"} as User,tokenHash:"fixture",csrf:"fixture"};next();
  });
  app.use("/api",legalCaseRoutes(pool));
  const fail:ErrorRequestHandler=(err,_req,res,_next)=>{res.status(err.status??500).json({error:err.code??err.message})};
  app.use(fail);
  const server=app.listen(0,"127.0.0.1");await new Promise<void>(resolve=>server.once("listening",resolve));
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port+"/api/legal/tasks";
  const get=async(user:number,extra:Record<string,string>={})=>{
    const r=await fetch(url,{headers:{"x-user":String(user),...extra}});
    assert.equal(r.status,200,await r.clone().text());
    return (await r.json()).items.map((item:{id:number;can_edit:boolean;can_follow_up:boolean})=>[item.id,item.can_edit,item.can_follow_up]).sort((a:unknown[],b:unknown[])=>Number(a[0])-Number(b[0]));
  };
  try{
    assert.deepEqual(await get(10),[[1,true,true]]);
    assert.deepEqual(await get(11),[[1,false,true]]);
    assert.deepEqual(await get(12),[[1,true,false]]);
    assert.deepEqual(await get(10,{"x-suspended":"yes"}),[[1,false,false]]);
    assert.deepEqual(await get(1,{"x-owner":"yes"}),[[1,true,false],[2,true,false],[3,true,false]]);
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await db.close();}
});
