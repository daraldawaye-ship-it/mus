import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler } from "express";
import { PGlite } from "@electric-sql/pglite";
import type { Pool } from "pg";
import { medicineMarketRoutes } from "../apps/api/src/routes-medicine-market.ts";
import { isMarketCachePath, searchSavedMarketCards } from "../apps/web/src/market-offline.ts";
import type { MarketCard, MarketKind } from "../packages/contracts/src/medicine-market.ts";

test("prescription medicine search matches linked public fields and sorts by importance before pagination", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  for (const file of ["001_market.sql", "20261116_card_statistics.sql", "20261117_card_rating_statistics.sql",
    "20261120_drug_classification.sql", "20261127_agent_manufacturer_statistics.sql", "20261130_market_questions.sql",
    "20261130_zz_market_private_notes.sql", "20261201_card_extended_relation_statistics.sql", "20261205_medicine_importance.sql"]) {
    await db.exec(await readFile("apps/api/market-migrations/" + file, "utf8"));
  }
  await db.exec("INSERT INTO users(id,display_name) VALUES(1,'Owner')");
  async function add(kind: MarketKind, name: string, data = {}, status = "published", archived = false) {
    return (await db.query<{ id: number }>(
      `INSERT INTO medicine_market_cards(kind,name,normalized_name,data,status,archived,created_by,idempotency_key)
        VALUES($1,$2,lower($2),$3,$4,$5,1,$6) RETURNING id`,
      [kind, name, JSON.stringify(data), status, archived, randomUUID()],
    )).rows[0]!.id;
  }
  const comp = await add("composition", "Paracetamol Tablets", {keywords:"Acetaminophen أسيتامينوفين"});
  const agent = await add("agent", "أصيل فارما", {englishName:"Aseel"});
  const inactive = await add("composition", "Archived secret", {keywords:"archivealias"}, "published", true);
  const hidden = await add("agent", "Unpublished secret", {englishName:"pendingalias"}, "pending");
  const high = await add("medicine", "أول صنف", {englishName:"Medish One", keywords:"Medish_One", agentId:agent, compositionId:comp});
  const low = await add("medicine", "أسيتامينوفين", {englishName:"Medish Two", agentId:agent, compositionId:comp});
  await add("medicine", "Hidden Links", {agentId:hidden, compositionId:inactive});
  await add("medicine", "Bad Links", {agentId:"invalid", compositionId:"9223372036854775808"});
  await add("medicine", "Private Item", {agentId:agent, compositionId:comp}, "pending");
  await db.query("UPDATE market_medicine_importance SET score=9 WHERE card_id=$1", [high]);
  await db.query("UPDATE market_medicine_importance SET score=1 WHERE card_id=$1", [low]);
  await db.query("UPDATE medicine_market_cards SET updated_at='2025-01-01' WHERE id=$1", [high]);

  const app = express();
  app.use(medicineMarketRoutes(db as unknown as Pool, { async viewer(){return null;}, async enabled(){} }, true));
  app.use(((error,_req,res,_next) => { res.status(500).json({error:String(error)}); }) as ErrorRequestHandler);
  const server = app.listen(0,"127.0.0.1");
  await new Promise<void>(resolve=>server.once("listening",resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const address=server.address(); assert(address&&typeof address!=="string");
  const origin = `http://127.0.0.1:${address.port}`;
  async function search(q:string, args:Record<string,string> = {}, scoped=true) {
    const params = new URLSearchParams({ kind:"medicine",q,...(scoped?{lookup:"prescription"}:{}),...args });
    const result = await fetch(`${origin}/medicine-market/cards?${params}`);
    const body = await result.json() as {items:MarketCard[];total:number};
    assert.equal(result.status,200,JSON.stringify(body));
    return body;
  }
  const ids=(body:{items:MarketCard[]})=>body.items.map(card=>card.id);
  for (const q of ["Medish","أصيل","Aseel","paracetamol","acetaminophen","اسيتامينوفين"])
    assert.deepEqual(ids(await search(q)),[high,low],q);
  for (const q of ["اول صنف","Medish One","Medish_One","aseel acetaminophen one"])
    assert.deepEqual(ids(await search(q)),[high],q);
  for (const q of ["archivealias","pendingalias","%","medish_one_"])
    assert.deepEqual(ids(await search(q)),[],q);
  const paged=await search("أصيل",{pageSize:"1",page:"2"});
  assert.deepEqual(ids(paged),[low]);
  assert.equal(paged.total,2);
  assert.deepEqual(ids(await search("Medish",{},false)),[low,high],"catalog order stays recent");
  assert.deepEqual(ids(await search("Aseel",{},false)),[],"ordinary lookups are not broadened");
  const scoped=await search("aseel");
  assert(scoped.items.every(card=>!("score" in card)&&!("importance" in card)&&!("importance" in card.data)));
  assert.equal(scoped.items[0]?.medicineListFacts?.agent,"أصيل فارما");
  const path=(q:string)=>"/medicine-market/cards?"+new URLSearchParams({kind:"medicine",lookup:"prescription",q});
  assert(isMarketCachePath(path("أصيل")));
  assert(!isMarketCachePath(path("أصيل")+"&archived=true"));
  assert.deepEqual(ids(searchSavedMarketCards(scoped.items,path("acetaminophen medish one"))),[high]);
  assert.deepEqual(ids(searchSavedMarketCards(scoped.items,path("أصيل medish two"))),[low]);
});
