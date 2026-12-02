import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import express, { type ErrorRequestHandler } from "express";
import type { Pool, QueryResultRow } from "pg";
import { ZodError } from "zod";
import { userAdministrativeDescriptionRoutes } from "../apps/api/src/routes-user-administrative-descriptions.ts";
import { userDTO } from "../apps/api/src/repositories/models.ts";

test("private administrative descriptions: exact access, limited directory, no public DTO, optimistic save", async t=>{
  const db=new PGlite();
  await db.exec(await readFile("apps/api/migrations/001_foundation.sql","utf8"));
  await db.exec(await readFile("apps/api/migrations/20261122_zz_user_site_traits.sql","utf8"));
  await db.exec(`
    CREATE TABLE page_registry(key text PRIMARY KEY);
    CREATE TABLE page_settings(page_key text,company_id integer,enabled boolean);
    CREATE TABLE page_access_grants(page_key text,company_id integer,action text,principal_type text,principal_value text,effect text);
    CREATE TABLE general_table_grants(user_id integer);
    CREATE TABLE legal_case_access(user_id integer);
    CREATE TABLE explanation_groups(slug text,default_read jsonb,default_edit jsonb);
    INSERT INTO users(name,display_name,email,password_hash,kind,owner,suspended) VALUES
      ('Owner','Owner','a@test.invalid','','admin',true,false),
      ('Delegate','Delegate','b@test.invalid','','member',false,false),
      ('Target','Target','c@test.invalid','','member',false,false),
      ('Legacy admin','Legacy admin','d@test.invalid','','admin',false,false),
      ('Suspended','Suspended','e@test.invalid','','member',false,true);
    UPDATE user_site_traits SET traits=ARRAY['admin1'] WHERE user_id IN (2,5);`);
  await db.exec(await readFile("apps/api/migrations/20261202_user_administrative_descriptions.sql","utf8"));
  const users=new Map((await db.query<QueryResultRow>("SELECT * FROM users")).rows.map(row=>{
    const user=userDTO(row);
    return [user.id,user];
  }));
  const sql=async(text:string,values?:unknown[])=>{
    const r=await db.query(text,values);
    return {rows:r.rows,rowCount:r.affectedRows||r.rows.length};
  };
  const pool={async connect(){return {query:sql,release(){}};}} as unknown as Pool;
  const app=express();
  app.use(express.json());
  app.use((req,_res,next)=>{
    const id=Number(req.get("x-fixture-actor"));
    const user=users.get(id);
    if(user)req.auth={user,tokenHash:"test",csrf:"test",visitorOnly:req.get("x-fixture-visitor")==="true"};
    next();
  });
  app.use(userAdministrativeDescriptionRoutes(pool));
  app.use(((error,_req,res,_next)=>{
    res.status(error instanceof ZodError ? 400 : error.status??500).json({error:error.message});
  }) as ErrorRequestHandler);
  const server=app.listen(0,"127.0.0.1");
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await db.close();});
  await new Promise<void>(r=>server.once("listening",r));
  const address=server.address();assert.ok(address&&typeof address!=="string");
  const port=address.port;
  async function request(id:number,target:string,body?:unknown,extra?:Record<string,string>){
    const response=await fetch(`http://127.0.0.1:${port}/user-administrative-descriptions${target}`,{
      method:body?"PATCH":"GET",
      headers:{"x-fixture-actor":String(id),"content-type":"application/json",...extra},
      ...(body?{body:JSON.stringify(body)}:{}),
    });
    assert.equal(response.headers.get("cache-control"),"private, no-store");
    return {status:response.status,data:await response.json()};
  }
  assert.deepEqual(await request(1,"/3"),{status:200,data:{description:"",revision:0}});
  const list=await request(2,"?q=3");
  assert.deepEqual(list,{status:200,data:{items:[{id:3,displayName:"Target"}],hasMore:false}});
  const saved=await request(2,"/3",{description:"نص إداري اختباري",expectedRevision:0});
  assert.deepEqual(saved,{status:200,data:{description:"نص إداري اختباري",revision:1}});
  assert.deepEqual(await request(1,"/3"),saved);
  assert.equal((await request(1,"/3",{description:"لا يستبدل",expectedRevision:0})).status,409);
  assert.equal((await request(1,"/3",{description:"x".repeat(4001),expectedRevision:1})).status,400);
  for(const id of [3,4,5]){
    assert.equal((await request(id,"/3")).status,403);
    assert.equal((await request(id,"/3",{description:"لا يحفظ",expectedRevision:1})).status,403);
    assert.equal((await request(id,"")).status,403);
  }
  assert.equal((await request(0,"/3")).status,401);
  assert.equal((await request(2,"/2")).status,404);
  assert.equal((await request(2,"/1")).status,404);
  assert.equal((await request(2,"/3",undefined,{"x-fixture-visitor":"true"})).status,403);
  assert.equal((await request(1,"/3",undefined,{"X-Alraesy-Employee-Preview":"2:3"})).status,403);
  await db.exec("UPDATE user_site_traits SET traits=ARRAY['member'] WHERE user_id=2");
  assert.equal((await request(2,"/3")).status,403);
  assert.equal((await request(2,"/3",{description:"لا يحفظ",expectedRevision:1})).status,403);
  assert.deepEqual(await request(1,"/3"),saved);
  assert.equal(Object.hasOwn(userDTO((await db.query("SELECT * FROM users WHERE id=3")).rows[0]!),"description"),false);
  assert.equal((await db.query("SELECT id FROM audit_events")).rows.length,0);
});
