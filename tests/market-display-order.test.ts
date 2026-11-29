import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import express, { type ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import { ZodError } from "zod";
import { HttpError } from "../apps/api/src/errors.ts";
import { medicineMarketRoutes } from "../apps/api/src/routes-medicine-market.ts";
import { asUser, marketVerifier, signMarketRequest, type MarketViewer } from "../apps/api/src/market/transport.ts";
import { hasMarketAdmin1 } from "../apps/api/src/market/admin1.ts";

const user: MarketViewer = { id: 2, name:"Editor", displayName:"Editor", email:"", phone:"",
  image:"", createdAt:"", kind:"member", owner:false, archived:false, suspended:false,
  editor:false, monitor:false };

for (const isolated of [false,true]) test(`protected display order and complete related lists (isolated=${isolated})`, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(await readFile("apps/api/market-migrations/001_market.sql", "utf8"));
  await db.exec(await readFile("apps/api/market-migrations/002_reference_geography.sql", "utf8"));
  if (isolated) for (const file of ["20261116_card_statistics.sql","20261117_card_rating_statistics.sql","20261127_agent_manufacturer_statistics.sql"])
    await db.exec(await readFile("apps/api/market-migrations/" + file, "utf8"));
  await db.exec("INSERT INTO users(id,display_name) VALUES(1,'Owner'),(2,'Editor'); CREATE TABLE user_site_traits(user_id int PRIMARY KEY, traits text[]); INSERT INTO user_site_traits VALUES(2,ARRAY['member','admin1']);");
  const insert = async (kind: string, name: string, data = {}) =>
    (await db.query<{id:number}>(`INSERT INTO medicine_market_cards
      (kind,name,normalized_name,data,status,created_by,idempotency_key)
      VALUES($1,$2,lower($2),$3,'published',1,$4) RETURNING id`,
      [kind,name,JSON.stringify(data),randomUUID()])).rows[0]!.id;
  const agentId = await insert("agent","Agent");
  const manufacturerId = await insert("manufacturer","Z Maker",{agentId});
  const alpha = await insert("manufacturer","A Maker",{agentId,displayOrder:3});
  const unranked = await insert("manufacturer","0 Unranked",{agentId});
  const compositionId = await insert("composition","Composition");
  const medicines: {id:number; order?:number}[] = [];
  for(let i=0;i<25;i++){
    const order = i%4===0 ? undefined : i%3-1;
    medicines.push({id:await insert("medicine","Product "+i,{agentId,manufacturerId,compositionId,...(order===undefined?{}:{displayOrder:order})}),order});
  }
  const app = express();
  app.use(express.json());
  const query = db.query.bind(db);
  const pool = {query,connect:async()=>({query,release(){}})} as unknown as Pool;
  const secret = "TEST_SECRET_ONLY_no_production_credentials_01234";
  const verify=marketVerifier(secret);
  app.use(medicineMarketRoutes(pool, {
    async viewer(_db, req) {
      const mode = req.get("x-test-mode");
      if (!mode) return null;
      const caller: MarketViewer = { ...user, owner:mode==="owner", kind:mode==="legacy-admin"?"admin":"member", suspended:mode==="suspended" };
      if (mode==="trait" || mode==="suspended") caller.marketAdmin1 = await hasMarketAdmin1(pool, caller);
      if (!isolated) return caller;
      const h=signMarketRequest(secret,req.method,req.originalUrl,caller,[],"");
      const context=verify(req.method,req.originalUrl,h["x-market-context"],h["x-market-signature"],"");
      return asUser(context.user!);
    },
    async enabled() {},
  },isolated));
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error instanceof HttpError ? error.status : error instanceof ZodError ? 400 : 500).json({message:error.message});
  };
  app.use(errors);
  const server=app.listen(0,"127.0.0.1");
  t.after(()=>{server.close()});
  await once(server,"listening");
  const address=server.address();
  assert(address && typeof address!=="string");
  const call=async (path:string, mode="", body?:unknown)=>{
    const res=await fetch(`http://127.0.0.1:${address.port}/medicine-market${path}`,{
      method:body===undefined?"GET":"POST",headers:{"x-test-mode":mode,"content-type":"application/json"},
      body:body===undefined?undefined:JSON.stringify(body),
    });
    return {status:res.status,data:await res.json()};
  };
  const change=(id:number,value:unknown,expectedValue:unknown,mode="trait")=>call(`/cards/${id}/contributions`,mode,
    {fieldKey:"displayOrder",value,expectedValue,idempotencyKey:randomUUID()});
  let out=await change(manufacturerId,"٣",null);
  assert.equal(out.status,201,JSON.stringify(out));
  assert.equal(out.data.card.data.displayOrder,3);
  assert.equal(out.data.contribution.status,"approved");
  assert.equal((await change(manufacturerId,"3.5",3)).status,400);
  assert.equal((await change(manufacturerId,2147483648,3)).status,400);
  assert.equal((await change(manufacturerId,4,null)).status,409);
  for(const mode of ["member","legacy-admin","suspended"]){
    assert.equal((await change(manufacturerId,4,3,mode)).status,403);
    const d=(await call(`/cards/${manufacturerId}`,mode)).data;
    assert.equal(d.card.data.displayOrder,undefined);
    assert(!d.contributions.some((x:{fieldKey:string})=>x.fieldKey==="displayOrder"));
  }
  const meta=(await call("/meta","trait")).data;
  assert.equal(meta.permissions.canManageDisplayOrder,true);
  assert.equal(meta.types.find((x:{key:string})=>x.key==="medicine").fields.find((f:{key:string})=>f.key==="displayOrder").type,"integer");
  assert.equal((await call("/meta")).data.permissions.canManageDisplayOrder,false);
  const makers=(await call(`/cards/${agentId}`)).data.linkedManufacturers;
  assert.deepEqual(makers.map((x:{id:number})=>x.id),[alpha,manufacturerId,unranked]);
  assert(makers.every((x:object)=>Object.keys(x).length===2));
  const row=medicines[0]!;
  assert.equal((await change(row.id,0,null)).status,201);
  row.order=0;
  assert.equal((await change(row.id,null,0)).status,201);
  row.order=undefined;
  const sorted=[...medicines].sort((a,b)=>(a.order??Infinity)===(b.order??Infinity)?b.id-a.id:(a.order??Infinity)-(b.order??Infinity));
  const lists = [[agentId,sorted],[manufacturerId,sorted],[compositionId,[...medicines].reverse()]] as const;
  for(const [id,want] of lists){
    const first=await call(`/cards/${id}/related-medicines`);
    assert.equal(first.status,200,JSON.stringify(first));
    assert.equal(first.data.items.length,20);
    const more=await call(`/cards/${id}/related-medicines?cursor=${first.data.nextCursor}`);
    assert.equal(more.status,200,JSON.stringify(more));
    assert.equal(more.data.nextCursor,null);
    const all=[...first.data.items,...more.data.items];
    assert.deepEqual(all.map(x=>x.id),want.map(x=>x.id));
    assert(all.every(x=>x.data.displayOrder===undefined));
  }
  await db.exec("UPDATE user_site_traits SET traits=ARRAY['member'] WHERE user_id=2");
  assert.equal((await change(manufacturerId,4,3)).status,403);
  assert.equal((await change(manufacturerId,4,3,"owner")).status,201);
});
