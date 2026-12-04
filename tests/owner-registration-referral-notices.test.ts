import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import express, { type ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import { createMarketGateway } from "../apps/api/src/market/gateway.ts";
import { HttpError } from "../apps/api/src/errors.ts";
import { effectiveTemplate, inboxFilter } from "../apps/api/src/services/notifications.ts";
import { notifyOwnerNewUser, notifyOwnerMarketReferral } from "../apps/api/src/services/owner-notices.ts";
import { userDTO } from "../apps/api/src/repositories/models.ts";
import { authRoutes } from "../apps/api/src/routes-auth.ts";

test("owner-only account and market referral alerts are saved once after successful writes", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const migration = async (name: string) => db.exec(await readFile("apps/api/migrations/"+name,"utf8"));
  await migration("001_foundation.sql");
  await db.exec(`
    CREATE TABLE page_registry(key text PRIMARY KEY);
    CREATE TABLE page_settings(page_key text, company_id integer, enabled boolean);
    CREATE TABLE permission_definitions(key text,page_key text,action text,name text,rule_role text,required_permissions text[]);
    CREATE TABLE user_site_traits(user_id int,traits text[]);
    CREATE TABLE chat_group_members(group_id int,user_id int,left_at timestamp,joined_after_message_id int);
    CREATE TABLE chat_groups(id int,company_id int);
    CREATE TABLE chat_group_messages(id int,group_id int);
    CREATE TABLE memos(id int,company_id int,status text,current_user_id int,current_employee_id int);
    CREATE TABLE memo_followers(memo_id int,employee_id int);
    ALTER TABLE employees ADD COLUMN position_keys text[] DEFAULT '{}';
    ALTER TABLE employees ADD UNIQUE(company_id,id);
    ALTER TABLE sessions ADD COLUMN visitor_only boolean NOT NULL DEFAULT false;
    ALTER TABLE users ADD COLUMN phone_login_key text;
    INSERT INTO users(name,display_name,email,password_hash,owner) VALUES
      ('Owner','Owner','owner@test.org','-',true),('User','User','user@test.org','-',false);
  `);
  await migration("20261204_installed_app_sessions.sql");
  await migration("020_notifications.sql");
  await migration("20261112_owner_notification_opt_in.sql");
  await migration("20261112_notification_review_status.sql");
  await migration("20261115_notification_complete_on_click.sql");
  await db.exec(`
    ALTER TABLE notification_templates ADD COLUMN default_position_keys text[] NOT NULL DEFAULT '{}',ADD COLUMN default_latest_only boolean NOT NULL DEFAULT false;
    ALTER TABLE notification_settings ADD COLUMN position_keys text[] NOT NULL DEFAULT '{}',ADD COLUMN min_interval_hours integer, ADD COLUMN latest_only boolean;
    ALTER TABLE notifications ADD COLUMN stream_key text NOT NULL DEFAULT '',ADD COLUMN silent_update boolean NOT NULL DEFAULT false,ADD COLUMN delivery_id integer;
  `);
  await migration("20261119_inquiry_notification_defaults.sql");
  await migration("20261129_owner_registration_referral_notices.sql");
  await migration("20261102_user_presence.sql");
  const query = async (statement: string, args: unknown[] = []) => {
    const r = await db.query(statement,args);
    return { rows:r.rows, rowCount:r.affectedRows ?? r.rows.length };
  };
  const client = {query,release(){}};
  const pool = {query,connect:async()=>client} as unknown as Pool;
  async function serve(app: ReturnType<typeof express>) {
    const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
    t.after(()=>{server.close()}); return "http://127.0.0.1:"+(server.address() as {port:number}).port;
  }
  const remote=express();
  remote.use(express.json());
  let mutationStatus=201;
  remote.post("/api/medicine-market/friend-referrals",(_q,r)=>r.status(mutationStatus).json(
    mutationStatus===400 ? {error:"invalid"} : {id:9,duplicate:mutationStatus===200},
  ));
  const app=express();
  app.use(express.json(),authRoutes(pool,false));
  const member=userDTO((await query("SELECT * FROM users WHERE id=2")).rows[0]!);
  app.use((req,_res,next)=>{req.auth={user:member,tokenHash:"",csrf:""};next();});
  app.use("/api",createMarketGateway(pool,{url:await serve(remote),secret:"test_only_123456789012345678901234567890"}).router);
  const errors: ErrorRequestHandler = (err,_req,res,_next)=>{res.status(err instanceof HttpError?err.status:500).json({message:err.message});};
  app.use(errors);
  const base=await serve(app);
  const send=(path:string,body:object)=>fetch(base+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
  const signup=await send("/auth/register",{name:"New member",displayName:"New member",email:"new@test.org",phone:"777111222",password:"Example-password-2026"});
  assert.equal(signup.status,201,await signup.clone().text());
  const referred={phone:"777555999",note:"private referral note",category:"مستخدم",cardId:null,idempotencyKey:"11223344-1111-4111-8111-112233445566"};
  assert.equal((await send("/api/medicine-market/friend-referrals",referred)).status,201);
  mutationStatus=200;
  assert.equal((await send("/api/medicine-market/friend-referrals",referred)).status,200);
  mutationStatus=400;
  assert.equal((await send("/api/medicine-market/friend-referrals",referred)).status,400);
  const notices=await query("SELECT recipient_user_id,code,message,href FROM notifications ORDER BY id");
  assert.deepEqual(notices.rows,[
    {recipient_user_id:1,code:"OWNER_USER_REGISTERED",message:"أُضيف مستخدم جديد: New member (#3).",href:"/users"},
    {recipient_user_id:1,code:"OWNER_MARKET_FRIEND_REFERRAL",message:"سجّل User تعريفًا جديدًا بالتطبيق (#9).",href:"/medicine-market/friend-referrals"},
  ]);
  const serviceClient=client as unknown as import("pg").PoolClient;
  assert.equal((await effectiveTemplate(serviceClient,null,"OWNER_USER_REGISTERED"))?.notifyOwner,true);
  await notifyOwnerNewUser(serviceClient,3,"New member");
  await notifyOwnerMarketReferral(serviceClient,9,"User");
  assert.equal((await query("SELECT id FROM notifications")).rows.length,2);
  const compiled = inboxFilter.match(/n.code NOT IN \('OWNER_USER_REGISTERED','OWNER_MARKET_FRIEND_REFERRAL'\) OR EXISTS/);
  assert.ok(compiled);
});
