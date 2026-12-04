import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import type {PoolClient} from "pg";
import {scanLegalFollowupNotifications,currentLegalNoticeDisplay,sendLegalFollowupOwnerTest} from "../apps/api/src/services/legal-followup-notifications.ts";
import {effectiveTemplate} from "../apps/api/src/services/notifications.ts";

test("legal follow-up notifies eligible users with overdue tasks even without individual grants, respecting cooldown and latest-only",async()=>{
 const db=new PGlite();
 try{
  await db.exec(`
   CREATE TABLE users(id int PRIMARY KEY,owner bool,archived bool DEFAULT false,suspended bool DEFAULT false);
   CREATE TABLE user_site_traits(user_id int,traits text[],revision int DEFAULT 1,updated_at timestamptz DEFAULT now(),CONSTRAINT user_site_traits_traits_check CHECK(cardinality(traits)<=12));
   CREATE TABLE page_settings(company_id int,page_key text,enabled bool);
   CREATE TABLE legal_records(id int PRIMARY KEY,kind text,status text,due_at timestamptz,source_issuer text,body text,created_at timestamptz DEFAULT now());
   CREATE TABLE legal_cases(id int,next_hearing date);
   CREATE TABLE legal_record_cases(record_id int,case_id int);
   CREATE TABLE legal_case_access(case_id int,user_id int);
   CREATE TABLE notification_templates(code text PRIMARY KEY,name text,category text,scope text,description text,
     implemented bool,can_disable bool,default_importance text,default_notify_managers bool,default_position_keys text[] DEFAULT '{}',
     default_latest_only bool,default_min_interval_hours int);
   CREATE TABLE notification_settings(id int,company_id int,code text,importance text,enabled bool,can_snooze bool,
     allow_repeat bool,repeat_interval text,notify_managers bool,notify_subject bool,position_keys text[],
     employee_ids int[],revision int,min_interval_hours int,latest_only bool,notify_owner bool,reviewed bool,complete_on_click bool);
   CREATE TABLE notifications(id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,company_id int,code text,recipient_user_id int,
     subject_employee_id int,subject_key text,event_key text,title text,message text,importance text,href text,repeat_interval text,
     next_reminder_at timestamptz,created_at timestamptz,assigned bool,stream_key text,silent_update bool,
     read_at timestamptz,snoozed_until timestamptz,delivery_id int,last_reminded_at timestamptz,completed_at timestamptz,
     revision int DEFAULT 1,updated_at timestamptz);
   CREATE UNIQUE INDEX fixture_pending_notices ON notifications(COALESCE(company_id,0),code,recipient_user_id,subject_key) WHERE completed_at IS NULL;
   CREATE TABLE audit_events(actor_id int,actor_name text,scope text,company_id int,action text,target_type text,target_id int,before_value jsonb,after_value jsonb);
   INSERT INTO users(id,owner) VALUES(1,true),(2,false),(3,false),(4,false),(5,false);
   UPDATE users SET suspended=true WHERE id=5;
   INSERT INTO legal_cases VALUES(9,NULL);
   INSERT INTO legal_records(id,kind,status,due_at) VALUES(8,'task','pending',clock_timestamp()-interval '1 day');
   INSERT INTO legal_record_cases VALUES(8,9);
   INSERT INTO legal_case_access VALUES(9,2),(9,3),(9,5);
  `);
  await db.exec(await readFile("apps/api/migrations/20261203_zzz_legal_followup_notices.sql","utf8"));
  await db.exec(await readFile("apps/api/migrations/20261203_zzzz_legal_notice_digest.sql","utf8"));
  await db.exec(`INSERT INTO legal_records(id,kind,source_issuer,status,body) VALUES
    (20,'report','تقرير أولويات متابعة القضايا #1525','جاهز للعرض','تقرير مفصل');
    INSERT INTO legal_priority_notice_digests(report_id,labels) VALUES
    (20,'[{"label":"خاص بالمالك","caseIds":[]},{"label":"فهد","caseIds":[9]},{"label":"لا صلاحية","caseIds":[10]}]'::jsonb)`);
  await db.exec("INSERT INTO user_site_traits(user_id,traits) VALUES(2,ARRAY['legalCasesAllowed','legalCasesFollowup','member']),(3,ARRAY['legalCasesAllowed']),(4,ARRAY['legalCasesFollowup']),(5,ARRAY['legalCasesFollowup'])");
  await db.exec(await readFile("apps/api/migrations/20261204_unify_legal_followup_trait.sql","utf8"));
  assert.deepEqual((await db.query("SELECT traits,revision FROM user_site_traits WHERE user_id=2")).rows,[{traits:["legalCasesFollowup","member"],revision:2}]);
  assert.deepEqual((await db.query("SELECT traits FROM user_site_traits WHERE user_id=3")).rows,[{traits:[]}]);
  const client={query:async(sql:string,args:unknown[]=[])=>{const r=await db.query(sql,args);return {...r,rowCount:r.rows.length||r.affectedRows||0};}} as unknown as PoolClient;
  const kind=await effectiveTemplate(client,null,"LEGAL_TASK_FOLLOWUP");
  assert.equal(kind?.minIntervalHours,4);assert.equal(kind.latestOnly,true);
  assert.equal(await scanLegalFollowupNotifications(client),3);
  assert.equal(await scanLegalFollowupNotifications(client),0);
  const list=()=>db.query<{recipient_user_id:number;href:string;message:string;completed_at:Date|null}>("SELECT recipient_user_id,href,message,completed_at FROM notifications ORDER BY id");
  assert.deepEqual((await list()).rows.map(r=>[r.recipient_user_id,r.href,r.message]),[
    [1,"/legal-cases?from=legal-notice","خاص بالمالك، فهد، لا صلاحية"],[2,"/legal-cases?from=legal-notice","فهد، لا صلاحية"],[4,"/legal-cases?from=legal-notice","فهد، لا صلاحية"],
  ]);
  const before=(await list()).rows;
  await db.exec(`UPDATE legal_priority_notice_digests SET labels='[{"label":"الحمزي","caseIds":[9]},{"label":"خاص بالمالك","caseIds":[]}]'::jsonb`);
  assert.equal((await currentLegalNoticeDisplay(client,{id:1,owner:true}))?.message,"الحمزي، خاص بالمالك");
  assert.equal((await currentLegalNoticeDisplay(client,{id:2,owner:false}))?.message,"الحمزي");
  assert.equal(await currentLegalNoticeDisplay(client,{id:3,owner:false}),null);
  await db.exec("DELETE FROM legal_case_access WHERE user_id=2 AND case_id=9;");
  assert.equal((await currentLegalNoticeDisplay(client,{id:2,owner:false}))?.message,"الحمزي");
  assert.deepEqual((await list()).rows,before,"viewing the refreshed body must not write or send");
  await db.exec("UPDATE notifications SET created_at=clock_timestamp()-interval '5 hours'; DELETE FROM user_site_traits WHERE user_id=2;");
  assert.equal(await scanLegalFollowupNotifications(client),2);
  assert.equal((await list()).rows.filter(r=>r.recipient_user_id===1&&!r.completed_at).length,1);
  await db.exec("INSERT INTO notification_settings(id,code,enabled,min_interval_hours,latest_only) VALUES(1,'LEGAL_TASK_FOLLOWUP',true,4,false); UPDATE notifications SET created_at=clock_timestamp()-interval '5 hours';");
  assert.equal(await scanLegalFollowupNotifications(client),2);
  assert.equal((await list()).rows.filter(r=>r.recipient_user_id===1&&!r.completed_at).length,2);
  await db.exec("UPDATE notifications SET created_at=clock_timestamp()-interval '5 hours'; UPDATE legal_records SET status='completed';");
  assert.equal(await scanLegalFollowupNotifications(client),0);
  await db.exec("UPDATE legal_records SET status='جاهز للعرض' WHERE id=20; UPDATE notifications SET created_at=clock_timestamp() WHERE recipient_user_id=1;");
  const productionGuard=await readFile("apps/api/migrations/020_notifications.sql","utf8");
  const guard=productionGuard.slice(productionGuard.indexOf("CREATE FUNCTION protect_notification_identity"),productionGuard.indexOf("INSERT INTO notification_templates"));
  await db.exec(guard);
  const beforeTest=(await list()).rows.length;
  assert.equal(await sendLegalFollowupOwnerTest(client,2,20),null);
  assert.equal(await sendLegalFollowupOwnerTest(client,1,19),null);
  const sent=await sendLegalFollowupOwnerTest(client,1,20);
  assert.ok(sent);
  assert.equal(sent.reused,false);
  assert.equal((await sendLegalFollowupOwnerTest(client,1,20))?.notification.id,sent.notification.id);
  assert.equal((await list()).rows.length,beforeTest+1);
  const fresh=(await db.query<{recipient_user_id:number;message:string;href:string;silent_update:boolean;read_at:null}>(
    "SELECT recipient_user_id,message,href,silent_update,read_at FROM notifications WHERE id=$1",[sent.notification.id])).rows[0];
  assert.deepEqual(fresh,{recipient_user_id:1,message:"الحمزي، خاص بالمالك",href:"/legal-cases?from=legal-notice",silent_update:false,read_at:null});
 }finally{await db.close()}
});
