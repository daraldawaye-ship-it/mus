import test from "node:test";
import assert from "node:assert/strict";
import express,{type ErrorRequestHandler} from "express";
import {PGlite} from "@electric-sql/pglite";
import type {Pool} from "pg";
import type {User} from "../packages/contracts/src/index.ts";
import {aiTaskRoutes} from "../apps/api/src/routes-ai-tasks.ts";

test("legal follow-up shows latest closed receipt only to the owner",async()=>{
  const db=new PGlite();
  await db.exec(`CREATE TABLE general_table (
    general_table_id int PRIMARY KEY,general_table_table_name text,general_table_title text,
    general_table_description text,general_table_category text,created_at timestamptz,
    general_table_date2 timestamptz,general_table_text1 text,general_table_text2 text,
    general_table_text8 text,general_table_text9 text
  )`);
  const seed=(id:number,task:number,startedAt:string,finishedAt:string|null,detail:string,cat="تشغيل مهمة "+task)=>
    db.query("INSERT INTO general_table VALUES($1,$2,'متابعة',$3,$4,$5,$6,$7,'','','')",
      [id,"سجل إنجاز مهام الذكاء الاصطناعي",detail,cat,startedAt,finishedAt,
       JSON.stringify({taskId:task,startedAt,finishedAt,status:finishedAt?"finished":"started"})]);
  const date=(n:number)=>"2026-12-03T"+String(n).padStart(2,"0")+":00:00Z";
  await seed(1,1525,date(1),date(2),"|dar| موعد قديم");
  await seed(2,1525,date(8),date(9),"|dar| فهد • الأحد\nقضايا المكتب • متابعة العصري");
  await seed(3,1525,date(15),null,"بدء فقط");
  await seed(4,2670,date(16),date(17),"تقرير مرفق آخر");
  await seed(5,2670,date(18),date(19),"تصنيف غير مطابق","تشغيل مهمة 1525");
  const pool={query:(sql:string,args:unknown[])=>db.query(sql,args)} as unknown as Pool;
  const app=express();
  app.use((req,_res,next)=>{req.auth={user:{owner:req.get("x-owner")==="yes"} as User,tokenHash:"fixture",csrf:"fixture"};next()});
  app.use("/api",aiTaskRoutes(pool));
  const fail:ErrorRequestHandler=(err,_req,res,_next)=>{res.status(err.status??500).json({error:err.code??err.message})};
  app.use(fail);
  const server=app.listen(0,"127.0.0.1");
  await new Promise<void>(resolve=>server.once("listening",resolve));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const path=origin+"/api/ai-tasks/legal-followup-report";
  try{
    assert.equal((await fetch(path)).status,403);
    const r=await fetch(path,{headers:{"x-owner":"yes"}});
    assert.equal(r.status,200); assert.match(r.headers.get("cache-control")??"",/no-store/);
    assert.deepEqual(await r.json(),{report:{id:2,finishedAt:"2026-12-03T09:00:00.000Z",summary:"فهد • الأحد\nقضايا المكتب • متابعة العصري"}});
    await db.exec("DELETE FROM general_table");
    const empty=await fetch(path,{headers:{"x-owner":"yes"}});
    assert.deepEqual(await empty.json(),{report:null});
  }finally{await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));await db.close()}
});
