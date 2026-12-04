import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { PoolClient } from "pg";
import type { User } from "../packages/contracts/src/index.ts";
import { awardFirstItemPhoto } from "../apps/api/src/services/item-photo-reward.ts";

test("first photo earns fifteen points once per item for all employees combined",async t=>{
  const db=new PGlite();t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE companies(id int primary key,created_by int);
    INSERT INTO companies VALUES(2,1),(3,1);
    CREATE TABLE reward_task_definitions(code text primary key,name text,description text,implemented bool,default_points int,default_repeat_rule text);
    CREATE TABLE reward_task_settings(company_id int,code text,points bigint,repeat_rule text,enabled bool,page_key text,updated_by int,revision int default 1, primary key(company_id,code));
    CREATE TABLE employees(id int,company_id int,user_id int,active bool,name text);
    INSERT INTO employees VALUES(11,2,12,true,'First tester'),(21,2,22,true,'Second tester');
    CREATE TABLE reward_task_roles(company_id int,code text,role_id int);
    CREATE TABLE employee_role_assignments(company_id int,role_id int,employee_id int,active bool);
    CREATE TABLE company_roles(company_id int,id int,active bool);
    CREATE TABLE employee_wallet_entries(id int generated always as identity primary key,company_id int,employee_id int,
      employee_name text,kind text,points bigint,reason text,task_code text,task_revision int,logical_line_count int,
      idempotency_key uuid,request_payload jsonb,created_by int,created_by_name text,money numeric default 0,reference_id int,
      invoice_id int,financial_document_id int,conversion_id int,attendance_entry_id int,clearance_earning_id int,
      stock_operation_id int,page_key text,pledge_account_id int,public_request_id int,
      CONSTRAINT wallet_entry_source_check CHECK (kind='manual' AND points>0));
    INSERT INTO employee_wallet_entries(kind,points) VALUES('manual',5);
    CREATE TABLE audit_events(actor_id int,actor_name text,scope text,company_id int,action text,target_type text,
       target_id int,before_value jsonb,after_value jsonb);
  `);
  await db.exec(await readFile("apps/api/migrations/20261205_z_item_photo_reward.sql","utf8"));
  const p=db as unknown as PoolClient;
  const first={id:12,owner:false,displayName:"First tester"} as User;
  const second={id:22,owner:false,displayName:"Second tester"} as User;
  assert.equal(await awardFirstItemPhoto(p,first,2,51,"Fixture","test-img-1"),"15");
  assert.equal(await awardFirstItemPhoto(p,second,2,51,"Fixture","test-img-2"),"0");
  assert.equal(await awardFirstItemPhoto(p,{...first,owner:true},2,52,"Fixture","test-img-3"),"0");
  assert.equal(await awardFirstItemPhoto(p,second,3,52,"Fixture","test-img-4"),"0");
  const ledger=(await db.query<{points:number|string;money:number;source:number}>(
    "SELECT points::int, money::int, item_photo_item_id AS source FROM employee_wallet_entries WHERE task_code='FIRST_ITEM_PHOTO'")).rows;
  assert.deepEqual(ledger,[{points:15,money:0,source:51}]);
  assert.equal((await db.query("SELECT * FROM audit_events")).rows.length,1);
  assert.equal((await db.query("SELECT * FROM reward_task_settings WHERE company_id=3")).rows.length,0);
  await assert.rejects(db.query("INSERT INTO employee_wallet_entries(kind,points,company_id,item_photo_item_id) VALUES('manual',5,2,72)"));
});
