import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Request, Response } from "express";
import sharp from "sharp";
import type { User } from "../packages/contracts/src/index.ts";
import { medicineImageMaxBytes } from "../packages/contracts/src/medicine-image-limits.ts";
import { mediaRoutes } from "../apps/api/src/routes-media.ts";
import { itemImageCompressPath } from "../apps/api/src/routes-item-image-compress.ts";
import { dispatchApi } from "../apps/api/src/services/mcp-api.ts";
import { interestTestPool } from "./helpers/interest-test-runtime.ts";

test("compresses only the current private pharmacy original and audits one change across retries", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE users(id int,display_name text,email text,image text,kind text,owner bool,archived bool DEFAULT false,
      suspended bool DEFAULT false,created_at timestamptz DEFAULT now());
    INSERT INTO users(id,display_name,email,kind,owner) VALUES (1,'Owner','','admin',true),(2,'Member','','member',false);
    CREATE TABLE employees(company_id int,user_id int,active bool);
    CREATE TABLE companies(id int,created_at timestamptz DEFAULT now());
    INSERT INTO companies(id) VALUES(2),(3);
    CREATE TABLE legacy_import_runs(company_id int,status text,defer_projections bool,idempotency_key uuid);
    CREATE TABLE page_registry(key text);
    CREATE TABLE page_settings(page_key text,company_id int,enabled bool);
    CREATE TABLE media_assets(id uuid PRIMARY KEY,purpose text,company_id int,original_bytes bytea,thumbnail_bytes bytea,original_mime text,thumbnail_mime text);
    CREATE TABLE items(id int,company_id int,image_id uuid REFERENCES media_assets(id));
    CREATE TABLE chat_messages(image_id uuid REFERENCES media_assets(id));
    CREATE TABLE chat_group_messages(image_id uuid REFERENCES media_assets(id));
    CREATE TABLE company_letterheads(media_id uuid REFERENCES media_assets(id));
    CREATE TABLE company_logos(media_id uuid REFERENCES media_assets(id));
    CREATE TABLE audit_events(actor_id int,actor_name text,scope text,company_id int,action text,target_type text,target_id int,before_value jsonb,after_value jsonb);
  `);
  const asset = randomUUID(), doc = randomUUID();
  const bytes = await sharp(randomBytes(320*320*3),{raw:{width:320,height:320,channels:3}}).png().toBuffer();
  const thumb = await sharp(bytes).resize(32).png().toBuffer();
  assert(bytes.length > medicineImageMaxBytes);
  for (const [id,purpose] of [[asset,"item"],[doc,"letterhead"]])
    await db.query("INSERT INTO media_assets VALUES ($1,$2,2,$3,$4,'image/png','image/png')",[id,purpose,bytes,thumb]);
  await db.query("INSERT INTO items VALUES (10,2,$1),(11,2,$2)",[asset,doc]);
  const pool = interestTestPool(db);
  let changeSourceOnConnection = 0;
  const router = mediaRoutes(new Proxy(pool,{get(target,key) {
    if (key !== "connect") return Reflect.get(target,key);
    return async () => {
      if (changeSourceOnConnection > 0 && --changeSourceOnConnection === 0)
        await db.query("UPDATE media_assets SET original_bytes=original_bytes || decode('ab','hex') WHERE id=$1",[asset]);
      return target.connect();
    };
  }}));
  type Result = {status:string; after:{originalBytes:number;thumbnailBytes:number}};
  const invoke = (itemId=10, expectedImageId=asset, companyId=2, userId=1) => new Promise<Result>((resolve,reject) => {
    const req = {url:"/mcp",method:"POST",query:{},headers:{}} as Request;
    const res = {statusCode:200,set(){return this;},status(){return this;},
      json(envelope:{result:{structuredContent:{data:Result}}}){resolve(envelope.result.structuredContent.data);}} as unknown as Response;
    dispatchApi(router,req,res,reject,{id:userId} as User,"tijara_api_write",{
      operation:"POST "+itemImageCompressPath,pathParams:{companyId,itemId},body:{expectedImageId}
    },1);
  });
  await assert.rejects(invoke(10,asset,3),{status:403});
  await assert.rejects(invoke(10,asset,2,2),{status:403});
  await assert.rejects(invoke(10,doc),{code:"image_changed"});
  await assert.rejects(invoke(11,doc),{code:"image_changed"});
  await db.query("INSERT INTO company_letterheads VALUES ($1)",[asset]);
  await assert.rejects(invoke(),{code:"shared_image"});
  await db.exec("DELETE FROM company_letterheads");
  await db.query("INSERT INTO items VALUES (20,3,$1)",[asset]);
  await assert.rejects(invoke(),{code:"shared_image"});
  await db.exec("DELETE FROM items WHERE id=20");
  changeSourceOnConnection = 2;
  await assert.rejects(invoke(),{code:"image_changed"});
  assert.deepEqual((await db.query("SELECT octet_length(original_bytes) AS bytes FROM media_assets WHERE id=$1",[asset])).rows,
    [{bytes:bytes.length+1}]);

  const result = await invoke();
  assert.equal(result.status,"compressed");
  assert(result.after.originalBytes <= medicineImageMaxBytes);
  assert.equal((await invoke()).status,"already_compliant");
  const rows = await db.query<{id:string;original_bytes:Uint8Array;thumbnail_bytes:Uint8Array}>("SELECT * FROM media_assets");
  assert.deepEqual(Buffer.from(rows.rows.find(row=>row.id===doc)!.original_bytes),bytes);
  const current = rows.rows.find(row=>row.id===asset)!;
  assert.equal((await sharp(Buffer.from(current.original_bytes)).metadata()).format,"webp");
  assert.deepEqual(Buffer.from(current.thumbnail_bytes),thumb);
  assert.deepEqual((await db.query("SELECT target_id,company_id,action FROM audit_events")).rows,
    [{target_id:10,company_id:2,action:"item.field.update"}]);
});
