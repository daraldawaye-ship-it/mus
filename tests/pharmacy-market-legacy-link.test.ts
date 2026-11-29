import { test } from "node:test";
import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { PGlite } from "@electric-sql/pglite";
import { findPharmacyLinkMatches } from "../apps/api/src/market/pharmacy-link-matches.ts";
import { rankPharmacyItems, uniquePharmacyCard, pharmacyMarketLinkSchema } from "../apps/api/src/routes-pharmacy-market-link.ts";

test("uses historical provenance, ranks net invoice frequency, keeps links and excludes supplies and unclassified", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE transaction_source_imports(company_id int,source_system text,source_kind text,invoice_id int,source_metadata jsonb);
      CREATE TABLE invoices(company_id int,id int,kind text,posted bool,document_date date);
      CREATE TABLE invoice_lines(company_id int,invoice_id int,item_id int,smallest_quantity numeric);
      CREATE TABLE items(company_id int,id int,revision int,market_card_id int,barcode text,name text,english_name text,
        active bool,composition_id int);
      CREATE TABLE item_compositions(company_id int,id int,active bool,classification text);
      CREATE TABLE medicine_market_cards(id int,kind text,status text,archived bool,name text,data jsonb);
      INSERT INTO item_compositions VALUES (2,1,true,'medicine'),(2,2,true,'medical_supplies'),(2,3,true,'health_supplies'),
        (2,4,true,'medical_and_health_supplies'),(2,5,true,null),(9,1,true,'medicine');
      INSERT INTO items VALUES
        (2,10,1,null,'','Alpha 500 mg 20 tablets','',true,1),
        (2,11,3,700,'','Beta 250 mg 30 capsules','',true,1),
        (2,12,1,null,'','Medical 500 mg 20 tablets','',true,2),
        (2,13,1,null,'','Health 500 mg 20 tablets','',true,3),
        (2,14,1,null,'','Both 500 mg 20 tablets','',true,4),
        (2,15,1,null,'','Unknown 500 mg 20 tablets','',true,5),
        (9,10,1,null,'','Foreign 500 mg 20 tablets','',true,1);
      INSERT INTO invoices
        SELECT 2,id,'sale',id<>7,'2026-11-09' FROM generate_series(1,7) id;
      INSERT INTO invoices VALUES (9,1,'sale',true,'2026-11-08');
      INSERT INTO transaction_source_imports
        SELECT 2,CASE WHEN id=6 THEN 'other' ELSE 'dar-aldawa-legacy-2026-10' END,'invoice',id,
        jsonb_build_object('sourceCreatedAt',CASE WHEN id=5 THEN '2026-11-08T06:00:00+03:00' ELSE '2026-11-07T12:00:00+03:00' END)
        FROM generate_series(1,7) id;
      INSERT INTO transaction_source_imports VALUES
        (9,'dar-aldawa-legacy-2026-10','invoice',1,'{"sourceCreatedAt":"2026-11-07"}');
      INSERT INTO invoice_lines VALUES
        (2,1,10,4),(2,1,10,2),(2,2,10,3),(2,3,10,-4),
        (2,1,11,1),(2,4,11,1),(2,1,12,300),(2,1,13,300),(2,1,14,300),(2,1,15,300),
        (2,5,10,10),(2,6,10,10),(2,7,10,10),(9,1,10,50);
      INSERT INTO medicine_market_cards VALUES
        (100,'medicine','published',false,'alpha 500 mg 20 tablets','{}'),
        (101,'medicine','published',false,'Alpha 500 mg 10 tablets','{}'),
        (102,'medicine','published',false,'Alpha 50 mg 20 tablets','{}'),
        (103,'medicine','published',true,'Alpha 500 mg 20 tablets','{}'),
        (104,'medicine','draft',false,'Alpha 500 mg 20 tablets','{}');
    `);
    const client = db as unknown as PoolClient;
    const page = await rankPharmacyItems(client,0,1);
    assert.equal(page.coverage.invoices,4);
    assert.equal(page.hasMore,true);
    assert.equal(page.candidates[0]?.id,11);
    assert.equal(page.candidates[0]?.market_card_id,700);
    const next = await rankPharmacyItems(client,1,30);
    assert.deepEqual(next.candidates.map(x=>x.id),[10]);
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
