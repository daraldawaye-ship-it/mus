import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import express, { type ErrorRequestHandler } from "express";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import type { Database } from "../apps/api/src/db.ts";
import { visitorAccountStatus, visitorEntryRoutes } from "../apps/api/src/routes-visitor-entry.ts";

const regular = {id:3,kind:"member",owner:false,editor:false,monitor:false,
  archived:false,suspended:false,last_company_id:null,phone_verified_at:null,phone:"777123456"};
const mock = (employed:boolean) => ({query:async (q:string,args:unknown[])=>{
  assert.match(q,/FROM employees WHERE user_id/);
  assert.deepEqual(args,[regular.id]);
  return {rows:[{employed}]};
}} as unknown as Database);

test("phone-only entry never substitutes for required account authentication", async()=>{
  assert.equal((await visitorAccountStatus(mock(false),regular)).hardProtected,false);
  assert.equal((await visitorAccountStatus(mock(true),regular)).hardProtected,true);
  for (const flags of [{owner:true},{editor:true},{monitor:true},{kind:"admin"},
    {kind:"supervisor"},{archived:true},{suspended:true}])
    assert.equal((await visitorAccountStatus(mock(false),{...regular,...flags})).hardProtected,true);
});

test("unnamed phone accounts keep their actual allocated user ID in both names", async t=>{
  const db=new PGlite();
  for(const file of ["001_foundation.sql","034_phone_first_identity.sql","20261108_visitor_market_fast_entry.sql","20261102_user_presence.sql"])
    await db.exec(await readFile("apps/api/migrations/"+file,"utf8"));
  await db.exec("ALTER TABLE users ALTER COLUMN id RESTART WITH 28");
  const pool={
    async query(){return {rows:[],rowCount:0};}, // Device telemetry only.
    async connect(){return {release(){}, async query(sql:string,params?: unknown[]){
      if(sql.includes("FROM notification_templates"))return {rows:[],rowCount:0}; // No notification template in this isolated schema.
      const result=await db.query(sql,params);
      return {rows:result.rows,rowCount:result.affectedRows||result.rows.length};
    }};}
  } as unknown as Pool;
  const app=express();
  app.use(express.json());
  app.use(visitorEntryRoutes(pool,false));
  app.use(((error,_req,res,_next)=>{
    res.status(error.status??500).json({error:error.message});
  }) as ErrorRequestHandler);
  const server=app.listen(0,"127.0.0.1");
  await new Promise<void>(r=>server.once("listening",r));
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise<void>(r=>server.close(()=>r()));
    await db.close();
  });
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const port=address.port;
  async function enter(body:unknown,cookie=""){
    const r=await fetch(`http://127.0.0.1:${port}/auth/visitor/enter`,{
      method:"POST",headers:{"Content-Type":"application/json",cookie},body:JSON.stringify(body),
    });
    const data=await r.json();
    assert.equal(r.status,200,JSON.stringify(data));
    return {data,device:r.headers.getSetCookie().find(s=>s.startsWith("alraesy_visitor_device="))?.split(";")[0]};
  }
  const guest=await enter({resume:true});assert.equal(guest.data.status,"not_authenticated");
  assert.equal(guest.data.user,undefined);
  const first=await enter({phone:"+967711234567"});
  assert.equal(first.data.status,"authenticated");
  assert.equal(first.data.visitorOnly,true);
  assert.deepEqual([first.data.user.id,first.data.user.name,first.data.user.displayName],[28,"مستخدم28","مستخدم28"]);
  assert.ok(first.device);
  const resumed=await enter({resume:true},first.device);
  assert.equal(resumed.data.user.displayName,"مستخدم28");
  const second=await enter({phone:"711234568",name:"اسم اختاره المستخدم"});
  assert.deepEqual([second.data.user.id,second.data.user.name,second.data.user.displayName],[29,"اسم اختاره المستخدم","اسم اختاره المستخدم"]);
  const third=await enter({phone:"711234569",name:" "});
  assert.deepEqual([third.data.user.id,third.data.user.name,third.data.user.displayName],[30,"مستخدم30","مستخدم30"]);
  const registrations=await db.query<{actor_name:string; saved:string}>(
    "SELECT actor_name,after_value->>'displayName' AS saved FROM audit_events WHERE action='user.register' ORDER BY target_id");
  assert.deepEqual(registrations.rows.map(row=>[row.actor_name,row.saved]),[
    ["مستخدم28","مستخدم28"],["اسم اختاره المستخدم","اسم اختاره المستخدم"],["مستخدم30","مستخدم30"],
  ]);
});
