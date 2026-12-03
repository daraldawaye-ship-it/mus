import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { PGlite } from "@electric-sql/pglite";
import sharp from "sharp";
import type { Pool } from "pg";
import { readPublicDiscovery, mountPublicDiscovery } from "../apps/api/src/market/public-discovery.ts";
import { createMarketApp } from "../apps/api/src/market/app.ts";
import { signMarketRequest } from "../apps/api/src/market/transport.ts";
import { guestMarketCardData } from "../apps/api/src/routes-medicine-market.ts";

test("guest HTML and bounded sitemap reflect publish/archive without changing normal shell",async t=>{
  const db=new PGlite(); t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE medicine_market_cards(id int PRIMARY KEY, kind text,name text,data jsonb,status text,archived bool);
    CREATE TABLE page_settings(company_id int,page_key text,enabled bool);
    CREATE TABLE market_reference_entries(kind text,code text,name text);
    CREATE TABLE market_card_statistics(card_id int,relations jsonb);
    INSERT INTO medicine_market_cards VALUES
      (1,'medicine','اسم الصنف & <الأصلي>','{"englishName":"Sample Brand 100mg","productDetails":"56 hard gelatin capsules","compositionId":2,"drugClassificationId":9,"agentId":4,"manufacturerId":5,"keywords":"internal-no-export","purchasePrice":"secret-333","ministryNotes":"not-public","accountingMappings":["secret"]}','published',false),
      (2,'composition','تركيب 100','{"drugClassificationId":8,"compositionDescription":"Oral tablet presentation","ingredients":[{"scientificId":3,"strength":"100","unit":"mg"}]}','published',false),
      (3,'scientific-name','مادة علمية','{}','published',false),
      (4,'agent','وكيل عام','{"cityCode":"YE-ADEN-ADEN","contacts":[{"phone":"hidden-contact"}]}','published',false),
      (5,'manufacturer','مصنع مؤرشف','{}','published',true),
      (6,'medicine','مسودة','{}','pending',false),
      (7,'prescription','وصفة لا تفهرس','{"image":"https://example.test/patient.png"}','published',false),
      (8,'drug-classification','التصنيف المنشور','{}','published',false),
      (9,'drug-classification','تصنيف مباشر قديم','{}','published',false),
      (5001,'manufacturer','مصنّع معلن','{"country":"اليمن","agentId":4}','published',false);
    INSERT INTO market_reference_entries VALUES ('city','YE-ADEN-ADEN','عدن');
    INSERT INTO market_card_statistics VALUES (2,'{"medicines":1}'),(4,'{"medicines":7,"manufacturers":2}');
  `);
  const pool={query:(sql:string,v?:unknown[])=>db.query(sql,v)} as unknown as Pick<Pool,"query">;
  const folder=await mkdtemp(join(tmpdir(),"public-market-"));t.after(()=>rm(folder,{recursive:true,force:true}));
  const shell='<html><head><title>الرئيسي | Alraesy</title></head><body><div id="root"></div><script src="/assets/client.js"></script></body></html>';
  const path=join(folder,"index.html");await writeFile(path,shell);
  const app=express();
  const read=(r:string,n:number)=>readPublicDiscovery(pool,r,n,guestMarketCardData,true);
  mountPublicDiscovery(app,"https://market.example",path,pool,undefined,read);
  app.get("/{*rest}",(_req,res)=>res.type("html").send(shell));
  const server=app.listen(0,"127.0.0.1");t.after(()=>server.close());
  await once(server,"listening");
  const addr=server.address();if(!addr||typeof addr==="string")throw Error("no address");
  const get=(p:string)=>fetch(`http://127.0.0.1:${addr.port}${p}`);
  assert.equal(await (await get("/")).text(),shell);
  assert.equal(await (await get("/medicine-market?q=offline")).text(),shell);
  const html=await (await get("/medicine-market?kind=medicine&card=1")).text();
  assert.match(html,/<title>اسم الصنف &amp; &lt;الأصلي&gt;<\/title>/);
  assert.match(html,/property="og:title" content="اسم الصنف &amp; &lt;الأصلي&gt;"/);
  assert.match(html,/rel="canonical" href="https:\/\/market.example\/medicine-market\?card=1"/);
  assert.match(html,/مادة علمية 100 mg/);assert.match(html,/وكيل عام/);
  assert.match(html,/href="\/medicine-market\?card=2"/);
  assert.doesNotMatch(html,/secret|internal-no-export|مصنع مؤرشف|hidden-contact|not-public|<الأصلي>/);
  assert.match(html,/og:image" content="https:\/\/market.example\/site-icon-512.png"/);
  assert.match(html,/og:description[^>]+56 hard gelatin capsules/);
  assert.doesNotMatch(html,/<title>[^<]+gelatin/);
  assert.match(html,/og:description[^>]+تركيب 100[^>]+التصنيف المنشور/);
  assert.match(html,/href="\/medicine-market\?card=8"/);
  assert.doesNotMatch(html,/تصنيف مباشر قديم/);
  const composition=await (await get("/medicine-market?card=2")).text();
  assert.match(composition,/<title>تركيب 100<\/title>/);
  assert.match(composition,/og:description[^>]+Oral tablet presentation/);
  assert.match(composition,/og:description[^>]+التصنيف المنشور/);
  assert.match(composition,/href="\/medicine-market\?card=8"/);
  await db.exec("UPDATE medicine_market_cards SET archived=true WHERE id=8");
  for(const id of [1,2])assert.doesNotMatch(await (await get("/medicine-market?card="+id)).text(),/التصنيف المنشور|تصنيف مباشر قديم/);
  await db.exec("UPDATE medicine_market_cards SET archived=false WHERE id=8; UPDATE medicine_market_cards SET status='pending' WHERE id=2");
  assert.doesNotMatch(await (await get("/medicine-market?card=1")).text(),/التصنيف المنشور|تركيب 100|تصنيف مباشر قديم/);
  await db.exec("UPDATE medicine_market_cards SET status='published' WHERE id=2");
  const agent=await (await get("/medicine-market?card=4")).text();
  assert.match(agent,/<title>وكيل عام<\/title>/);assert.match(agent,/عدن/);assert.match(agent,/7 صنفًا/);
  assert.doesNotMatch(agent,/summary_large_image/);
  const logoId="4a000000-0000-4000-8000-000000000001";
  const productImageId="4a000000-0000-4000-8000-000000000002";
  const original=await sharp({create:{width:200,height:200,channels:3,background:"#123456"}}).webp().toBuffer();
  await db.exec(`
    ALTER TABLE medicine_market_cards ADD COLUMN created_by int DEFAULT 1;
    CREATE TABLE market_image_uploads(id uuid PRIMARY KEY,card_id int,image_bytes bytea,uploaded_by int);
  `);
  for(const [cardId,imageId] of [[4,logoId],[1,productImageId]] as const) {
    await db.query("INSERT INTO market_image_uploads VALUES ($1,$2,$3,1)",[imageId,cardId,original]);
    await db.query("UPDATE medicine_market_cards SET data=jsonb_set(data,'{image}',to_jsonb($2::text)) WHERE id=$1",[cardId,`/api/medicine-market/images/${imageId}`]);
  }
  const agentWithLogo=await (await get("/medicine-market?card=4")).text();
  assert.ok(agentWithLogo.includes(`property="og:image" content="https://market.example/api/medicine-market/images/${logoId}?variant=share"`));
  assert.match(agentWithLogo,/property="og:image:width" content="1200"/);
  assert.match(agentWithLogo,/property="og:image:height" content="630"/);
  assert.match(agentWithLogo,/name="twitter:card" content="summary_large_image"/);
  assert.ok(agentWithLogo.includes(`<noscript><img src="https://market.example/api/medicine-market/images/${logoId}"`));
  const picturedProduct=await (await get("/medicine-market?card=1")).text();
  assert.ok(picturedProduct.includes(`property="og:image" content="https://market.example/api/medicine-market/images/${productImageId}"`));
  assert.doesNotMatch(picturedProduct,/summary_large_image|variant=share/);
  for(const id of [5,6,7,99999]) {
    const r=await get("/medicine-market?card="+id);
    assert.equal(r.headers.get("x-robots-tag"),"noindex"); assert.equal(await r.text(),shell);
  }
  const secret="local fixture secret, at least thirty-two bytes";
  const backend=createMarketApp(pool as Pool,secret).listen(0,"127.0.0.1");
  t.after(()=>backend.close());await once(backend,"listening");
  const backendAddr=backend.address();
  if(!backendAddr||typeof backendAddr==="string")throw Error("no backend address");
  const url=`http://127.0.0.1:${backendAddr.port}`;
  assert.equal((await fetch(url+"/api/medicine-market/discovery/card/1")).status,401);
  const image=(imageId:string,variant="")=>{
    const path=`/api/medicine-market/images/${imageId}${variant?`?variant=${variant}`:""}`;
    return fetch(url+path,{headers:signMarketRequest(secret,"GET",path,null,[],"")});
  };
  const share=await image(logoId,"share");
  assert.equal(share.status,200);
  assert.equal(share.headers.get("content-type"),"image/webp");
  const wide=await sharp(Buffer.from(await share.arrayBuffer())).metadata();
  assert.deepEqual([wide.width,wide.height],[1200,630]);
  assert.deepEqual(Buffer.from(await (await image(logoId)).arrayBuffer()),original);
  assert.equal((await image(productImageId,"share")).status,404);
  await db.exec("UPDATE medicine_market_cards SET archived=true WHERE id=4");
  assert.equal((await image(logoId,"share")).status,404);
  await db.exec("UPDATE medicine_market_cards SET archived=false WHERE id=4");
  const isolated=express();
  mountPublicDiscovery(isolated,"https://market.example",path,pool,{url,secret},async()=>{throw Error("no embedded database reads expected");});
  const forwarded=isolated.listen(0,"127.0.0.1");t.after(()=>forwarded.close());await once(forwarded,"listening");
  const forwardedAddr=forwarded.address();if(!forwardedAddr||typeof forwardedAddr==="string")throw Error("no gateway address");
  const authorized=await fetch(`http://127.0.0.1:${forwardedAddr.port}/medicine-market?card=1`,{headers:{cookie:"session=fixture-private"}});
  assert.equal(authorized.status,200);
  assert.equal(await authorized.text(),picturedProduct);
  const index=await get("/sitemap.xml");
  assert.match(index.headers.get("content-type")??"",/xml/);
  assert.match(await index.text(),/sitemap-market-2.xml/);
  const first=await (await get("/sitemap-market-1.xml")).text();
  assert.match(first,/card=1</);assert.doesNotMatch(first,/card=[567]</);
  assert.match(await (await get("/sitemap-market-2.xml")).text(),/card=5001</);
  assert.match(await (await get("/robots.txt")).text(),/Sitemap: https:\/\/market.example\/sitemap.xml/);
  await db.exec("UPDATE medicine_market_cards SET archived=true WHERE id=1; UPDATE medicine_market_cards SET status='published' WHERE id=6;");
  const second=await (await get("/sitemap-market-1.xml")).text();
  assert.doesNotMatch(second,/card=1</);assert.match(second,/card=6</);
  await db.exec("INSERT INTO page_settings VALUES (null,'public.medicine-market',false)");
  assert.equal((await get("/medicine-market?card=4")).headers.get("x-robots-tag"),"noindex");
  assert.equal((await get("/sitemap.xml")).status,404);
});
