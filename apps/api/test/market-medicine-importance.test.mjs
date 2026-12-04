import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import {PGlite} from "@electric-sql/pglite";
import {createMarketApp} from "../src/market/app.ts";
import {signMarketRequest} from "../src/market/transport.ts";

test("medicine importance updates, sorts before pagination and never discloses a score to guests or admins", async () => {
  const db = new PGlite();
  const query=(sql,args=[])=>db.query(sql,args);
  const one=async(sql,args=[]) => (await query(sql,args)).rows[0];
  const files=["001_market.sql","015_market_image_uploads.sql","018_prescription_cards.sql","20261116_card_statistics.sql","20261117_card_rating_statistics.sql","20261120_drug_classification.sql","20261127_agent_manufacturer_statistics.sql","20261130_market_questions.sql","20261130_zz_market_private_notes.sql","20261201_card_extended_relation_statistics.sql","20261205_medicine_importance.sql"];
  const card=async(kind,name,data={},status="published")=>(await one(
    "INSERT INTO medicine_market_cards(kind,name,normalized_name,data,status,created_by,idempotency_key) VALUES($1,$2,lower($2),$3,$4,1,$5) RETURNING id",
    [kind,name,JSON.stringify(data),status,randomUUID()])).id;
  const cached=async(id)=>(await one("SELECT score FROM market_medicine_importance WHERE card_id=$1",[id]))?.score;
  const refresh=async()=>{while((await one("SELECT market_importance_refresh(10) AS n")).n){}};
  const secret="synthetic-test-secret-enough-bytes-only";
  const owner={id:1,displayName:"Owner",kind:"admin",owner:true,archived:false,suspended:false,editor:false,monitor:false};
  const admin={...owner,id:2,owner:false,marketAdmin1:true};
  let server;
  try {
    for(const file of files.slice(0,-1))
      await db.exec(await readFile(new URL("../market-migrations/"+file,import.meta.url),"utf8"));
    await db.exec("INSERT INTO users VALUES(1,'Owner'),(2,'Admin')");
    const agent=await card("agent","Agent"), comp=await card("composition","Composition");
    const high=await card("medicine","Test extra",{agentId:agent,compositionId:comp,imageUrl:"/fixture.webp"});
    const exact=await card("medicine","Test",{});
    const lower=await card("medicine","Test less",{});
    await db.exec(await readFile(new URL("../market-migrations/"+files.at(-1),import.meta.url),"utf8"));
    await refresh();
    assert.equal(await cached(exact),0);
    assert.equal(await cached(high),3);
    await query("UPDATE medicine_market_cards SET data=jsonb_build_object('genericMedicineId',$2::int) WHERE id=$1",[comp,high]);
    await query("INSERT INTO market_owner_card_notes(card_id,owner_id,notes,revision) VALUES($1,1,'Existing (اهمية1) (اهمية3) (اهمية3)',1)",[high]);
    const rx=await card("prescription","Rx 1",{prescriptionLines:[high,high,{kind:"composition",id:comp}]});
    await card("prescription","Draft ignored",{prescriptionLines:[high]},"pending");
    await refresh(); assert.equal(await cached(high),10);
    await card("prescription","Rx 2",{prescriptionLines:[{kind:"medicine",id:high}]});
    await refresh(); assert.equal(await cached(high),10);
    const third=await card("prescription","Rx 3",{prescriptionLines:[high]});
    await refresh(); assert.equal(await cached(high),11);
    await query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[third]);
    await refresh(); assert.equal(await cached(high),10);
    const app=createMarketApp({query,connect:async()=>({query,release(){}})},secret);
    server=app.listen(0,"127.0.0.1"); await new Promise(resolve=>server.once("listening",resolve));
    const call=async(path,user=null,method="GET",value)=>{
      const body=value===undefined?"":JSON.stringify(value);
      const resp=await fetch("http://127.0.0.1:"+server.address().port+path,{method,
        headers:{...signMarketRequest(secret,method,path,user,[],body),"content-type":"application/json"},
        body:body||undefined});
      return {status:resp.status,body:await resp.json(),cache:resp.headers.get("cache-control")};
    };
    const sync="/api/internal/market-importance/pharmacy";
    assert.equal((await call(sync,owner,"POST",{cardIds:[high],takenAt:new Date().toISOString()})).status,403);
    assert.equal((await call(sync,null,"POST",{cardIds:[high,high],takenAt:new Date().toISOString()})).status,200);
    await refresh(); assert.equal(await cached(high),11);
    const endpoint="/api/medicine-market/owner/medicines";
    for(const x of [null,admin,{...owner,suspended:true}]) {
      assert.equal((await call(endpoint,x)).status,403);
      assert.equal((await call(endpoint+"/"+high+"/importance",x)).status,403);
    }
    const cardScore=await call(endpoint+"/"+high+"/importance",owner);
    assert.equal(cardScore.status,200); assert.deepEqual(cardScore.body,{importance:11});
    assert.match(cardScore.cache,/private, no-store/);
    const admins=(await call(endpoint+"?sort=importance&pageSize=1",owner));
    assert.equal(admins.status,200);assert.equal(admins.body.items[0].id,high);assert.equal(admins.body.items[0].importance,11);
    const publicList="/api/medicine-market/cards?kind=medicine&sort=recommended";
    const normal=await call(publicList+"&pageSize=1");
    assert.equal(normal.status,200);assert.equal(normal.body.items[0].id,high); assert.doesNotMatch(JSON.stringify(normal.body),/importance|اهمية/);
    const publicSearch=await call(publicList+"&q=test&pageSize=1");
    assert.equal(publicSearch.status,200);assert.equal(publicSearch.body.items[0].id,exact);
    const page2=await call(publicList+"&q=test&pageSize=1&page=2");
    assert.equal(page2.body.items[0].id,high);
    assert.deepEqual((await call(publicList+"&q=test&navigation=true")).body.ids,[exact,high,lower]);
    assert.equal((await call(publicList+"&q="+high+"&pageSize=1")).body.items[0].id,high);
    await query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[agent]); await refresh();
    assert.equal(await cached(high),10);
    await query("DELETE FROM market_owner_card_notes WHERE card_id=$1",[high]);await refresh();
    assert.equal(await cached(high),7);
    await query("UPDATE medicine_market_cards SET data='{}' WHERE id=$1",[rx]);await refresh();
    assert.equal(await cached(high),7); // two prescriptions to one is the same band
    await query("SELECT market_importance_pharmacy_snapshot(ARRAY[]::int[], now()+interval '1 second')");
    assert.equal((await one("SELECT market_importance_pharmacy_snapshot(ARRAY[$1]::int[], now()-interval '1 second') AS applied",[high])).applied,false);
    await refresh();assert.equal(await cached(high),6);
    await query("UPDATE market_medicine_importance SET next_check=now()-interval '1 minute',score=42 WHERE card_id=$1",[lower]);
    await refresh();assert.equal(await cached(lower),0);
    const freshComp=await card("composition","Generic definition test");
    const realMaker=await card("manufacturer","Commercial manufacturer");
    const groupItem=await card("medicine","Generic catalogue item",{compositionId:freshComp,agentId:63344,manufacturerId:63573});
    const commercial=await card("medicine","Commercial product",{compositionId:freshComp,manufacturerId:realMaker});
    const other=await card("medicine","Generic item of different composition",{compositionId:comp,agentId:63344,manufacturerId:63573});
    const define=value=>call("/api/medicine-market/cards/"+freshComp+"/contributions",owner,"POST",
      {fieldKey:"genericMedicineId",expectedValue:null,value,idempotencyKey:randomUUID(),source:"synthetic fixture"});
    for(const id of [commercial,other]) {
      const invalid=await define(id);
      assert.equal(invalid.status,400);
      assert.equal(invalid.body.error.code,"invalid_generic_medicine");
    }
    assert.equal((await define(groupItem)).status,201);
    assert.equal((await one("SELECT data->>'genericMedicineId' AS generic FROM medicine_market_cards WHERE id=$1",[freshComp])).generic,String(groupItem));
    await refresh();
    assert.equal(await cached(groupItem),4); // linked composition + generic definition, no real agent in this fixture
  } finally {
    if(server) await new Promise(resolve=>server.close(resolve));
    await db.close();
  }
});
