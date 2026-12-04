import assert from "node:assert/strict";
import test from "node:test";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import type { User } from "../packages/contracts/src/index.ts";
import { pharmacyImageSources, imageSourceResponse } from "../apps/api/src/market/pharmacy-item-images.ts";
import { pharmacyItemImagesPath, pharmacyItemImagesRoutes, pharmacyItemImagesSchema, savePharmacyImage } from "../apps/api/src/routes-pharmacy-item-images.ts";
import { marketVerifier } from "../apps/api/src/market/transport.ts";
import { apiCatalog, dispatchApi } from "../apps/api/src/services/mcp-api.ts";
import { interestTestPool } from "./helpers/interest-test-runtime.ts";

test("copies the exact declared market pair, within the byte limit, with provenance and an idempotent item CAS", async t => {
  const market = new PGlite(), core = new PGlite();
  t.after(async () => { await market.close(); await core.close(); });
  const sourcePool = interestTestPool(market), targetPool = interestTestPool(core);
  const upload = randomUUID(), local = "/api/medicine-market/images/" + upload;
  const bytes = Buffer.from("RIFF1234WEBPmain"), icon = Buffer.from("RIFF1234WEBPicon");
  await market.exec(`
    CREATE TABLE medicine_market_cards(id int, revision int DEFAULT 1, kind text DEFAULT 'medicine',
       name text, data jsonb, status text DEFAULT 'published', archived bool DEFAULT false);
    CREATE TABLE market_image_uploads(id uuid, card_id int, image_bytes bytea);
    CREATE TABLE market_image_variants(source_key text, source_url text, status text, image_id uuid, preview_bytes bytea, icon_bytes bytea, storage_version int DEFAULT 2);
  `);
  const card = (id: number, name: string, image: string) => market.query("INSERT INTO medicine_market_cards(id,name,data) VALUES ($1,$2,$3)",
    [id,name,{image,englishName:name}]);
  await card(11,"A 20",local); await card(12,"A 10",local);
  await card(13,"B 20","https://img/B"); await card(14,"B 10","https://img/B");
  await card(15,"C 20","https://img/C"); await card(16,"C 20","https://img/C");
  await card(17,"D","https://img/D"); await card(18,"E","https://img/E"); await card(19,"F","");
  await card(20,"G 500","https://img/G");
  await market.exec("UPDATE medicine_market_cards SET archived=true WHERE id=20");
  // Legacy market records can share an English brand while their Arabic packs disagree.
  await market.exec(`UPDATE medicine_market_cards SET data=jsonb_set(data,'{englishName}','"Shared Brand"') WHERE id IN (13,14)`);
  await market.query("INSERT INTO market_image_uploads VALUES($1,11,$2)", [upload,bytes]);
  for (const [i,url] of [local,"https://img/B","https://img/C","https://img/D","https://img/E"].entries()) {
    await market.query("INSERT INTO market_image_variants(source_key,source_url,status,image_id,preview_bytes,icon_bytes) VALUES($1,$2,'ready',$3,$4,$5)",
      [String(i).repeat(64),url,i===0 ? upload : null,i===0 ? null : i===3 ? Buffer.alloc(50001) : i===4 ? Buffer.from("not webp") : bytes,icon]);
  }
  const { sources } = imageSourceResponse.parse(await pharmacyImageSources(sourcePool,[11,12,13,14,15,16,17,18,19,20]));
  assert.deepEqual(sources.map(x => [x.cardId,x.status]).sort((a,b) => Number(a[0])-Number(b[0])),
    [[11,"ready"],[12,"source_mismatch"],[13,"shared_source"],[14,"shared_source"],[15,"ready"],[16,"ready"],
      [17,"too_large"],[18,"variants_unavailable"],[19,"no_image"]]);
  const source = sources.find(x => x.cardId===11);
  assert(source?.status==="ready");
  assert.deepEqual(Buffer.from(source.main,"base64"),bytes);
  assert.deepEqual(Buffer.from(source.icon,"base64"),icon);
  const catalog = apiCatalog(pharmacyItemImagesRoutes(targetPool),{operation:"POST "+pharmacyItemImagesPath});
  assert.equal(catalog.operations[0]?.operation,"POST "+pharmacyItemImagesPath);
  assert.equal(pharmacyItemImagesSchema.parse({itemIds:[1]}).dryRun,true);
  assert.equal(pharmacyItemImagesSchema.safeParse({itemIds:Array(11).fill(1)}).success,false);
  assert.equal(pharmacyItemImagesSchema.safeParse({itemIds:[1],imageUrl:local}).success,false);

  await core.exec(`
    CREATE TABLE media_assets(id uuid primary key,purpose text,company_id int,uploaded_by int,original_mime text,
      thumbnail_mime text,original_bytes bytea,thumbnail_bytes bytea);
    CREATE TABLE items(company_id int,id int,active bool,revision int,market_card_id int,image_id uuid references media_assets(id),
      sale_price int,stock int,updated_at timestamptz);
    INSERT INTO items VALUES (2,1,true,5,11,null,150,20,now()),(3,1,true,5,11,null,200,10,now());
    CREATE TABLE audit_events(actor_id int,actor_name text,scope text,company_id int,action text,target_type text,
      target_id int,before_value jsonb,after_value jsonb);
  `);
  const client = await targetPool.connect();
  const user = { id:1, displayName:"Owner" } as User;
  const item = { id:1, revision:5, market_card_id:11, image_id:null };
  try {
    await client.query("BEGIN");
    assert.equal(await savePharmacyImage(client,2,user,{...item,revision:4},source),null);
    assert.equal(await savePharmacyImage(client,2,user,{...item,market_card_id:12},source),null);
    const saved = await savePharmacyImage(client,2,user,item,source);
    assert(saved);
    assert.equal(await savePharmacyImage(client,2,user,item,source),null);
    assert.equal(await savePharmacyImage(client,2,user,{...item,revision:6},source),null);
    await client.query("COMMIT");
    const copied = (await core.query<{o:Uint8Array;t:Uint8Array}>(`
      SELECT m.original_bytes o,m.thumbnail_bytes t FROM items i JOIN media_assets m ON m.id=i.image_id
      WHERE i.company_id=2 AND i.revision=6 AND i.sale_price=150 AND i.stock=20 AND m.purpose='item' AND m.company_id=2
    `)).rows[0];
    assert(copied);
    assert.deepEqual(Buffer.from(copied.o),bytes); assert.deepEqual(Buffer.from(copied.t),icon);
    assert.deepEqual((await core.query("SELECT company_id FROM items WHERE image_id IS NULL")).rows,[{company_id:3}]);
    assert.equal((await core.query("SELECT * FROM media_assets")).rows.length,1);
    assert.equal((await core.query("SELECT * FROM audit_events")).rows.length,2);
  } finally { client.release(); }

  await core.exec(`
    CREATE TABLE users(id int,display_name text,email text,kind text,owner bool,archived bool DEFAULT false,
      suspended bool DEFAULT false,editor bool DEFAULT false,monitor bool DEFAULT false,created_at timestamptz DEFAULT now());
    INSERT INTO users(id,display_name,email,kind,owner) VALUES (1,'Owner','','admin',true),(2,'Member','','member',false);
    CREATE TABLE employees(company_id int,user_id int,active bool);
    CREATE TABLE companies(id int,created_at timestamptz DEFAULT now());
    INSERT INTO companies(id) VALUES(2),(3);
    CREATE TABLE legacy_import_runs(company_id int,status text,defer_projections bool,idempotency_key uuid);
    CREATE TABLE page_registry(key text);
    CREATE TABLE page_settings(page_key text,company_id int,enabled bool);
    INSERT INTO items VALUES(2,2,true,1,11,null,7,3,now()),(2,3,true,1,null,null,6,2,now());
  `);
  const secret = "signed-local-test-transport-for-market-photos";
  const verify = marketVerifier(secret);
  let remoteReads = 0;
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    const headers = new Headers(options.headers), body = String(options.body);
    assert.equal(url.pathname,"/api/internal/pharmacy-item-image-sources");
    const context = verify("POST",url.pathname,headers.get("x-market-context")!,headers.get("x-market-signature")!,body);
    assert.equal(context.user?.owner,true); remoteReads++;
    return globalThis.Response.json(await pharmacyImageSources(sourcePool,JSON.parse(body).cardIds));
  });
  const router = pharmacyItemImagesRoutes(targetPool,{url:"http://market.test",secret});
  const call = (dryRun: boolean, companyId = 2, userId = 1) => new Promise<{
    ready: number; copied: number; results: {itemId:number;status:string}[]
  }>((resolve,reject) => {
    const req = {url:"/mcp",method:"POST",query:{},headers:{}} as Request;
    const res = {statusCode:200,set(){return this;},status(){return this;},
      json(envelope: {result:{structuredContent:{data:Parameters<typeof resolve>[0]}}}) {
        resolve(envelope.result.structuredContent.data);
      }} as unknown as Response;
    dispatchApi(router,req,res,error=>reject(error),{id:userId} as User,"tijara_api_write",{
      operation:"POST "+pharmacyItemImagesPath,pathParams:{companyId},
      body:{itemIds:[1,2,3,999],dryRun}
    },1);
  });
  const preview = await call(true);
  assert.deepEqual(preview.results.map(row=>row.status),["already_has_image","ready","not_linked","not_found"]);
  assert.equal(preview.copied,0);
  assert.equal((await call(false)).copied,1);
  assert.equal((await call(false)).copied,0);
  assert.equal(remoteReads,2);
  await assert.rejects(call(false,3),{status:403});
  await assert.rejects(call(false,2,2),{status:403});
  assert.equal(remoteReads,2);
});
