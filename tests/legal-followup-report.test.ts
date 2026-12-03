import test from "node:test";
import assert from "node:assert/strict";
import express,{type ErrorRequestHandler} from "express";
import {PGlite} from "@electric-sql/pglite";
import type {Pool} from "pg";
import type {User} from "../packages/contracts/src/index.ts";
import {aiTaskRoutes} from "../apps/api/src/routes-ai-tasks.ts";
import {createElement} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {LegalPrioritySections} from "../apps/web/src/pages/LegalFollowupReport.tsx";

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
