import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import express, { type ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import { ZodError } from "zod";
import { PGlite } from "@electric-sql/pglite";
import { userMarketLinksRoutes } from "../apps/api/src/routes-user-market-links.ts";
import { createMarketApp } from "../apps/api/src/market/app.ts";
import { userDTO } from "../apps/api/src/repositories/models.ts";
import { HttpError } from "../apps/api/src/errors.ts";

test("self and public admins can save verified private links through the separate market", async t=>{
  async function database() {
    const db = new PGlite();
    t.after(()=>db.close());
    const query = async (sql:string,args:unknown[] = [])=>{
      const result=await db.query(sql,args);
      return {rows:result.rows,rowCount:result.affectedRows??result.rows.length};
    };
    return {db,query,pool:{query,connect:async()=>({query,release(){}})} as unknown as Pool};
  }
  const core=await database(), market=await database();
  for (const name of ["001_foundation.sql","20261129_user_market_links.sql"])
    await core.db.exec(await readFile("apps/api/migrations/"+name,"utf8"));
  await core.db.exec(`CREATE TABLE page_registry(key text PRIMARY KEY); CREATE TABLE page_settings(page_key text,company_id int,enabled bool);
    INSERT INTO users(name,display_name,email,password_hash,kind,owner) VALUES
    ('A','A','a@test.invalid','x','member',false),('B','B','b@test.invalid','x','member',false),
    ('Admin','Admin','c@test.invalid','x','admin',false),('Owner','Owner','d@test.invalid','x','admin',true)`);
  await market.db.exec(`CREATE TABLE medicine_market_cards(id int PRIMARY KEY,kind text,name text,normalized_name text,
    data jsonb DEFAULT '{}',status text DEFAULT 'published',archived boolean DEFAULT false);
    INSERT INTO medicine_market_cards(id,kind,name,normalized_name) VALUES
    (11,'pharmacy','صيدلية دار الدواء','صيدلية دار الدواء'),(12,'agent','شركة الاختبار','شركة الاختبار'),
    (13,'wholesaler','محل جملة','محل جملة'),(14,'college','الجامعة','الجامعة'),(15,'manufacturer','المصنّع','المصنع');
    INSERT INTO medicine_market_cards(id,kind,name,normalized_name,status,archived) VALUES
    (16,'pharmacy','Archived','archived','published',true),(17,'pharmacy','Draft','draft','pending',false)`);
  async function serve(app:ReturnType<typeof express>) {
    const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
    t.after(()=>{server.close()});
    return "http://127.0.0.1:"+(server.address() as {port:number}).port;
  }
  const secret="fake_test_market_signature_key_1234567890";
  const remote=await serve(createMarketApp(market.pool,secret));
  const app=express();
  app.use(express.json(),async(req,_res,next)=>{
    const row=(await core.query("SELECT * FROM users WHERE id=$1",[Number(req.get("x-fixture"))||0])).rows[0];
    if (row) req.auth={user:userDTO(row),tokenHash:"",csrf:"",visitorOnly:req.get("x-visitor")==="true"};
    next();
  });
  app.use("/api",userMarketLinksRoutes(core.pool,{url:remote,secret}));
  const errors:ErrorRequestHandler=(err,_req,res,_next)=>
    {res.status(err instanceof HttpError?err.status:err instanceof ZodError?400:500).json({message:err.message});};
  app.use(errors);
  const url=await serve(app), self="/profile/market-links", admin="/users/1/market-links";
  const request=(id:number,path:string,body?:object,visitor=false)=>fetch(url+"/api"+path,
    {method:body?"PATCH":"GET",headers:{"x-fixture":String(id),"x-visitor":String(visitor),"content-type":"application/json"},
      ...(body?{body:JSON.stringify(body)}:{})});
  assert.equal((await request(0,self)).status,401);
  assert.equal((await request(1,self,undefined,true)).status,403);
  assert.equal((await request(1,admin)).status,403);
  assert.equal((await request(3,"/users/4/market-links")).status,403);
  const options=await request(1,self+"/options?slot=pharmacy&q="+encodeURIComponent("الدواء دار"));
  assert.equal(options.status,200,await options.clone().text());
  assert.deepEqual((await options.json()).items.map((item:{id:number})=>item.id),[11]);
  for (const pharmacy of [12,16,17,99])
    assert.equal((await request(1,self,{revision:0,changes:{pharmacy}})).status,400);
  for (const [slot,expected] of [["agent",[12]],["company",[15]]] as const) {
    const result=await request(1,self+"/options?slot="+slot);
    assert.equal(result.status,200,await result.clone().text());
    assert.deepEqual((await result.json()).items.map((item:{id:number})=>item.id),expected);
  }
  assert.equal((await request(1,self,{revision:0,changes:{company:12}})).status,400);
  assert.equal((await request(1,self,{revision:0,changes:{agent:15}})).status,400);
  const saved=await request(1,self,{revision:0,changes:{pharmacy:11,company:15,agent:12,wholesaler:13,college:14}});
  assert.equal(saved.status,200,await saved.clone().text());
  const first=await saved.json();
  assert.equal(first.revision,1);
  assert.deepEqual(Object.values(first.links).map(option=>(option as {id:number}).id).sort(),[11,12,13,14,15]);
  const fromAdmin=await request(3,admin);
  assert.equal(fromAdmin.status,200,await fromAdmin.clone().text());
  assert.deepEqual(await fromAdmin.json(),first);
  assert.equal((await request(3,admin,{revision:0,changes:{company:15}})).status,409);
  const adminSaved=await request(3,admin,{revision:1,changes:{company:15,pharmacy:null}});
  assert.equal(adminSaved.status,200,await adminSaved.clone().text());
  const second=await adminSaved.json();
  assert.equal(second.links.company.id,15);
  assert.equal(second.links.agent.id,12);
  assert.equal(second.links.pharmacy,null);
  assert.equal(second.links.college.id,14);
  assert.deepEqual(await (await request(1,self)).json(),second);
  assert.equal((await (await request(2,self)).json()).revision,0);
  assert.deepEqual((await core.query("SELECT actor_id FROM audit_events WHERE action='user.market-links' ORDER BY id")).rows,[{actor_id:1},{actor_id:3}]);
  assert.deepEqual((await core.query("SELECT kind,owner FROM users WHERE id=1")).rows,[{kind:"member",owner:false}]);
  assert.equal((await core.query("SELECT * FROM employees")).rows.length,0);
  await core.query("INSERT INTO user_market_links(user_id,links,revision) VALUES(2,$1,1)",
    [JSON.stringify({company:{id:12,kind:"agent",name:"شركة الاختبار"}})]);
  const legacy=await (await request(2,self)).json();
  assert.equal(legacy.links.company,null);
  assert.equal(legacy.links.agent.id,12);
  const savedLegacy=await request(2,self,{revision:1,changes:{company:15}});
  assert.equal(savedLegacy.status,200,await savedLegacy.clone().text());
  const legacyResult=await savedLegacy.json();
  assert.equal(legacyResult.links.company.id,15);
  assert.equal(legacyResult.links.agent.id,12);
  const removed=await request(2,self,{revision:2,changes:{agent:null}});
  assert.equal(removed.status,200,await removed.clone().text());
  assert.equal((await removed.json()).links.agent,null);
});
