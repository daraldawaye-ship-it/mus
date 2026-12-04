import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { PoolClient } from "pg";
import { PGlite } from "@electric-sql/pglite";
import { findPharmacyLinkMatches } from "../apps/api/src/market/pharmacy-link-matches.ts";
import { rankPharmacyItems, uniquePharmacyCard, pharmacyMarketLinkSchema, pharmacyGenericLinkSchema, verifiedGenericTarget } from "../apps/api/src/routes-pharmacy-market-link.ts";

test("uses the saved prior-system sales count, ranks globally, keeps links and excludes supplies and weakly identified items", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE company_item_previous_year_sale_times(company_id int,legacy_id text,sale_times numeric);
      CREATE TABLE items(company_id int,id int,revision int,market_card_id int,barcode text,name text,english_name text,
        active bool,composition_id int,product_form text,legacy_id text,code text);
      CREATE TABLE item_compositions(company_id int,id int,active bool,classification text);
      CREATE TABLE medicine_market_cards(id int,kind text,status text,archived bool,name text,data jsonb);
      INSERT INTO item_compositions VALUES (2,1,true,'medicine'),(2,2,true,'medical_supplies'),(2,3,true,'health_supplies'),
        (2,4,true,'medical_and_health_supplies'),(2,5,true,null),(9,1,true,'medicine');
      INSERT INTO items VALUES
        (2,10,1,null,'','Alpha 500 mg 20 tablets','',true,1,'اقراص','10','10'),
        (2,11,3,700,'','Beta 250 mg 30 capsules','',true,1,'اقراص','11','11'),
        (2,12,1,null,'','Medical 500 mg 20 tablets','',true,2,'اقراص','12','12'),
        (2,13,1,null,'','Health 500 mg 20 tablets','',true,3,'اقراص','13','13'),
        (2,14,1,null,'','Both 500 mg 20 tablets','',true,4,'اقراص','14','14'),
        (2,15,1,null,'','Unknown 500 mg 20 tablets','',true,5,'عام','15','15'),
        (2,16,1,null,'','Gamma 500 mg 20 tablets','',true,5,'اقراص','16','16'),
        (2,17,1,null,'','Dietary supplement 500 mg 20 tablets','',true,5,'اقراص','17','17'),
        (2,18,1,null,'','Zero 500 mg 20 tablets','',true,1,'اقراص','18','18'),
        (9,10,1,null,'','Foreign 500 mg 20 tablets','',true,1,'اقراص','10','10');
      INSERT INTO company_item_previous_year_sale_times VALUES
        (2,'10',100),(2,'11',120),(2,'12',500),(2,'13',500),(2,'14',500),(2,'15',500),
        (2,'16',90),(2,'17',500),(2,'18',0),(9,'10',1000);
      INSERT INTO medicine_market_cards VALUES
        (100,'medicine','published',false,'alpha 500 mg 20 tablets','{}'),
        (101,'medicine','published',false,'Alpha 500 mg 10 tablets','{}'),
        (102,'medicine','published',false,'Alpha 50 mg 20 tablets','{}'),
        (103,'medicine','published',true,'Alpha 500 mg 20 tablets','{}'),
        (104,'medicine','draft',false,'Alpha 500 mg 20 tablets','{}');
    `);
    await db.exec("BEGIN");
    await db.exec(await readFile(new URL("../apps/api/market-migrations/20261129_pharmacy_link_lookup_indexes.sql",import.meta.url),"utf8"));
    await db.exec("COMMIT");
    const client = db as unknown as PoolClient;
    const page = await rankPharmacyItems(client,0,1);
    assert.equal(page.sourceItems,8);
    assert.equal(page.hasMore,true);
    assert.equal(page.candidates[0]?.id,11);
    assert.equal(page.candidates[0]?.market_card_id,700);
    const next = await rankPharmacyItems(client,1,30);
    assert.deepEqual(next.candidates.map(x=>x.id),[10,16]);
    assert.equal(next.hasMore,false);
    const candidate = next.candidates[0]!;
    const keys = candidate.keys.filter((x):x is string=>x!==null);
    assert.equal(keys.length,1);
    let found = await findPharmacyLinkMatches(client,keys);
    assert.equal(uniquePharmacyCard(keys,new Map(found.matches.map(x=>[x.key,x.cardId]))),100);
    await db.exec(`INSERT INTO medicine_market_cards VALUES (105,'medicine','published',false,'  ALPHA   500 mg 20 tablets ','{}')`);
    found = await findPharmacyLinkMatches(client,keys);
    assert.equal(uniquePharmacyCard(keys,new Map(found.matches.map(x=>[x.key,x.cardId]))),null);
  } finally { await db.close(); }
});

test("preview by default; rejects payloads with rows and conflicting match evidence",()=>{
  assert.equal(pharmacyMarketLinkSchema.parse({}).dryRun,true);
  assert.equal(pharmacyMarketLinkSchema.safeParse({items:[1]}).success,false);
  assert.equal(uniquePharmacyCard(["a","b"],new Map([["a",1],["b",2]])),null);
});

test("only a published, noncommercial, bidirectional generic target is eligible",()=>{
 const target={id:14,kind:"medicine",name:"Generic",status:"published",archived:false,data:{compositionId:15}};
 const comp={id:15,kind:"composition",name:"Generic",status:"published",archived:false,data:{genericMedicineId:14}};
 assert.equal(verifiedGenericTarget(target,comp,14,15),true);
 assert.equal(verifiedGenericTarget({...target,data:{compositionId:15,agentId:63344}},comp,14,15),true);
 assert.equal(verifiedGenericTarget({...target,data:{compositionId:15,agentId:"63344"}},comp,14,15),true);
 assert.equal(verifiedGenericTarget({...target,data:{compositionId:15,agentId:63345}},comp,14,15),false);
 assert.equal(verifiedGenericTarget(target,{...comp,data:{genericMedicineId:31}},14,15),false);
 assert.equal(verifiedGenericTarget({...target,data:{compositionId:11}},comp,14,15),false);
 assert.equal(verifiedGenericTarget({...target,data:{compositionId:15,agentId:27}},comp,14,15),false);
 assert.equal(verifiedGenericTarget({...target,data:{compositionId:15,manufacturerId:27}},comp,14,15),false);
 assert.equal(verifiedGenericTarget({...target,data:{compositionId:15,manufacturerId:63573,agentId:63344}},comp,14,15),true);
 assert.equal(verifiedGenericTarget({...target,data:{compositionId:15,manufacturerId:"63573",agentId:"63344"}},comp,14,15),true);
 assert.equal(verifiedGenericTarget({...target,archived:true},comp,14,15),false);
 const req={legacyId:"16095",marketCardId:14,compositionId:15,expectedMarketCardId:null,expectedRevision:1};
 assert.equal(pharmacyGenericLinkSchema.safeParse(req).success,true);
 assert.equal(pharmacyGenericLinkSchema.safeParse({...req,expectedRevision:undefined}).success,false);
 assert.equal(pharmacyGenericLinkSchema.safeParse({...req,salePrice1:"5"}).success,false);
});
