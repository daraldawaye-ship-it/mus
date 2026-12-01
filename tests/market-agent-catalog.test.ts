import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import sharp from "sharp";
import { createMarketApp } from "../apps/api/src/market/app.ts";
import { signMarketRequest, type MarketViewer } from "../apps/api/src/market/transport.ts";
import { isMarketCachePath } from "../apps/web/src/market-offline.ts";

test("agent catalogue stores two sizes, deduplicates uploads and obeys card/access rules",async t=>{
  const db=new PGlite();t.after(()=>db.close());
  for(const m of ["001_market.sql","20261201_zz_agent_catalog_images.sql"])
    await db.exec(await readFile("apps/api/market-migrations/"+m,"utf8"));
  await db.exec(`INSERT INTO users VALUES (1,'fixture');
    INSERT INTO medicine_market_cards(kind,name,normalized_name,status,created_by,idempotency_key) VALUES
    ('agent','وكيل تجريبي','agent fixture','published',1,'bbc3b3cc-1001-4259-bb31-9cef6865babe'),
    ('medicine','صنف تجريبي','medicine fixture','published',1,'bbc3b3cc-1002-4259-bb31-9cef6865babe');`);
  const query=async(sql:string,params?:unknown[])=>{const x=await db.query(sql,params);return {rows:x.rows,rowCount:x.affectedRows||x.rows.length}};
  const pool={query,connect:async()=>({query,release(){}})} as unknown as Pool;
  const secret="fixture secret of at least thirty-two bytes";
  const app=createMarketApp(pool,secret);
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await once(server,"listening");
  const a=server.address();if(!a||typeof a==="string")throw Error("missing test server");
  const origin="http://127.0.0.1:"+a.port;
  const owner={id:1,displayName:"fixture",owner:true,kind:"admin",archived:false,suspended:false,editor:true,monitor:true} as MarketViewer;
  const other={...owner,id:2,owner:false,editor:true};
  const call=(method:string,url:string,user:MarketViewer|null,body?:unknown,etag?:string)=>{
    const payload=body===undefined?"":JSON.stringify(body);
    return fetch(origin+url,{method,headers:{...signMarketRequest(secret,method,url,user,[],payload),
      ...(payload?{"content-type":"application/json"}:{}),...(etag?{"if-none-match":etag}:{})},...(payload?{body:payload}:{})});
  };
  const data=async(color:string)=>({dataUrl:"data:image/webp;base64,"+(await sharp({create:{width:1280,height:1620,channels:3,background:color}}).webp().toBuffer()).toString("base64")});
  const path="/api/medicine-market/cards/1/agent-catalog";
  assert.equal(isMarketCachePath(path.slice(4)),true);
  assert.equal((await call("POST",path,other,await data("navy"))).status,403);
  assert.equal((await call("POST",path,{...owner,suspended:true},await data("navy"))).status,403);
  assert.equal((await call("POST",path.replace("/1/","/2/"),owner,await data("navy"))).status,404);
  assert.equal((await call("POST",path,owner,{dataUrl:"data:image/webp;base64,eA=="})).status,400);
  const navy=await data("navy"),green=await data("green");
  const first=await call("POST",path,owner,navy);
  assert.equal(first.status,201);
  const {item:a1}=await first.json();
  const replay=await call("POST",path,owner,navy);
  assert.equal(replay.status,200);
  assert.deepEqual((await replay.json()).item,a1);
  const second=await call("POST",path,owner,green);
  assert.equal(second.status,201);
  const {item:a2}=await second.json();
  const publicList=await call("GET",path,null);
  assert.deepEqual(await publicList.json(),{items:[a1,a2]});
  const thumbUrl=`/api/medicine-market/agent-catalog-images/${a1.id}/thumbnail`;
  const fullUrl=thumbUrl.replace("thumbnail","main");
  const small=await call("GET",thumbUrl,null);
  const etag=small.headers.get("etag")!;
  assert.equal((await call("GET",thumbUrl,null,undefined,etag)).status,304);
  const full=await call("GET",fullUrl,null);
  const thumb=await sharp(Buffer.from(await small.arrayBuffer())).metadata();
  const main=await sharp(Buffer.from(await full.arrayBuffer())).metadata();
  assert.equal(thumb.format,"webp");assert.equal(main.format,"webp");
  assert.equal(thumb.height,480);assert.equal(main.height,1620);
  assert.equal(((await query("SELECT count(*)::int n FROM market_agent_catalog_images")).rows[0] as {n:number}|undefined)?.n,2);
  await db.query("UPDATE medicine_market_cards SET archived=true WHERE id=1");
  assert.equal((await call("GET",path,null)).status,404);
  assert.equal((await call("GET",thumbUrl,null,undefined,etag)).status,404);
  assert.equal((await call("GET",fullUrl,other)).status,404);
  const ownerRead=await call("GET",fullUrl,owner);
  assert.equal(ownerRead.status,200);
  assert.match(ownerRead.headers.get("cache-control")!,/no-store/);
});
