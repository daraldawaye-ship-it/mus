import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { apiCatalog } from "../apps/api/src/services/mcp-api.ts";
import { createMarketApp } from "../apps/api/src/market/app.ts";
import { signMarketRequest, type MarketViewer } from "../apps/api/src/market/transport.ts";
import { readPublicDiscovery } from "../apps/api/src/market/public-discovery.ts";
import { guestMarketCardData, medicineMarketRoutes } from "../apps/api/src/routes-medicine-market.ts";
import { ownerMarketCardBumpPath, ownerMarketCardNotesPath } from "../apps/api/src/market/owner-card-notes.ts";
import { isMarketCachePath } from "../apps/web/src/market-offline.ts";

test("signed market note reads and writes are owner-scoped, uncached, revision safe, and absent from public cards",async t=>{
  const db=new PGlite();t.after(()=>db.close());
  await db.exec(await readFile("apps/api/market-migrations/001_market.sql","utf8"));
  await db.exec(await readFile("apps/api/market-migrations/20261130_zz_market_private_notes.sql","utf8"));
  await db.exec(`CREATE TABLE market_card_statistics(card_id int,relations jsonb);
    INSERT INTO users VALUES(1,'fixture');
    INSERT INTO medicine_market_cards (kind,name,normalized_name,status,created_by,idempotency_key) VALUES
      ('medicine','اختبار صنف','fixture medicine','published',1,'bef03dd8-96f8-4b56-892d-b044af9d7f5c'),
      ('pharmacy','صيدلية نموذج','fixture pharmacy','published',1,'00c9d77a-14ba-47d5-93fc-eeb98bfbc4d8'),
      ('composition','تركيب نموذج','fixture composition','pending',1,'9a1a7c22-ed29-4653-822e-d1931688d274');
  `);
  const query=async(sql:string,args?:unknown[])=>{const v=await db.query(sql,args);return {rows:v.rows,rowCount:v.affectedRows||v.rows.length};};
  const pool={query,connect:async()=>({query,release(){}})} as unknown as Pool;
  const owner={id:1,displayName:"fixture",owner:true,kind:"admin",archived:false,suspended:false,editor:false,monitor:false} as MarketViewer;
  const admin={...owner,id:2,owner:false}, another={...owner,id:3}, employee={...owner,id:4,kind:"member" as const,owner:false};
  const secret="fixture secret of at least thirty-two bytes";
  const server=createMarketApp(pool,secret).listen(0,"127.0.0.1");t.after(()=>server.close());
  await once(server,"listening");
  const a=server.address();if(!a||typeof a==="string")throw Error("missing test server");
  const origin=`http://127.0.0.1:${a.port}`;
  const path=(cardId:number)=>"/api"+ownerMarketCardNotesPath.replace(":cardId",String(cardId));
  const call=(method:string,user:MarketViewer|null,cardId:number,body?:unknown,bump=false)=>{
    const url=bump ? "/api"+ownerMarketCardBumpPath.replace(":cardId",String(cardId)) : path(cardId), payload=body===undefined?"":JSON.stringify(body);
    return fetch(origin+url,{method,headers:{...signMarketRequest(secret,method,url,user,[],payload),
      ...(payload?{"content-type":"application/json"}:{})},...(payload?{body:payload}:{})});
  };
  assert.equal((await fetch(origin+path(1))).status,401);
  for(const u of [admin,employee,null,{...owner,suspended:true},{...owner,archived:true}]) {
    const forbidden=u?.archived?401:403;
    assert.equal((await call("GET",u,1)).status,forbidden);
    assert.equal((await call("PATCH",u,1,{notes:"unauthorized",expectedRevision:0})).status,forbidden);
  }
  assert.equal((await call("GET",owner,999)).status,404);
  assert.equal((await call("GET",owner,3)).status,200);
  const note="تم متابعة كذا";
  const first=await call("PATCH",owner,1,{notes:note,expectedRevision:0});
  assert.equal(first.status,200);assert.match(first.headers.get("cache-control")??"",/no-store/);
  assert.deepEqual(await first.json(),{notes:note,revision:1});
  const appended=note+"\nالبيان الجديد";
  assert.equal((await call("PATCH",owner,1,{notes:appended,expectedRevision:1})).status,200);
  assert.equal((await call("PATCH",owner,1,{notes:"stale-write",expectedRevision:1})).status,409);
  const live=await call("GET",owner,1);
  assert.match(live.headers.get("cache-control")??"",/private, no-store/);
  assert.deepEqual(await live.json(),{notes:appended,revision:2});
  assert.deepEqual(await (await call("GET",another,1)).json(),{notes:"",revision:0});
  assert.deepEqual(await (await call("GET",owner,2)).json(),{notes:"",revision:0});
  const pub=await readPublicDiscovery(pool,"card",1,guestMarketCardData,true);
  assert.doesNotMatch(JSON.stringify(pub),/تم متابعة|البيان الجديد/);
  const rows=await query("SELECT revision,data FROM medicine_market_cards WHERE id=1");
  assert.deepEqual(rows.rows[0],{revision:1,data:{}});
  await query("UPDATE medicine_market_cards SET updated_at=CASE WHEN id=1 THEN '2020-01-01'::timestamptz ELSE '2021-01-01'::timestamptz END");
  const snapshot=(await query("SELECT id,to_jsonb(c)-'updated_at' AS unchanged FROM medicine_market_cards c ORDER BY id")).rows;
  for (const u of [admin,employee,null,{...owner,suspended:true},{...owner,archived:true}]) {
    assert.equal((await call("POST",u,1,undefined,true)).status,u?.archived?401:403);
  }
  assert.equal((await call("POST",owner,999,undefined,true)).status,404);
  const raised=await call("POST",owner,1,undefined,true);
  assert.equal(raised.status,200);
  assert.match(raised.headers.get("cache-control")??"",/private, no-store/);
  const stamp=await raised.json();
  assert.equal(stamp.id,1);
  assert.ok(Date.parse(stamp.updatedAt)>Date.parse("2021-01-01"));
  assert.equal(((await query("SELECT id FROM medicine_market_cards ORDER BY updated_at DESC,id DESC LIMIT 1")).rows[0] as {id:number}|undefined)?.id,1);
  assert.deepEqual((await query("SELECT id,to_jsonb(c)-'updated_at' AS unchanged FROM medicine_market_cards c ORDER BY id")).rows,snapshot);
  assert.deepEqual(await (await call("GET",owner,1)).json(),{notes:appended,revision:2});
  assert.equal((await query("SELECT * FROM audit_events")).rows.length,0);
  assert.equal(isMarketCachePath(path(1).slice(4)),false);
  const catalog=apiCatalog(medicineMarketRoutes(pool),{operation:"PATCH "+ownerMarketCardNotesPath});
  assert.equal(catalog.operations[0]?.operation,"PATCH "+ownerMarketCardNotesPath);
});
