import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Request, RequestHandler, Response } from "express";
import type { Pool } from "pg";
import { HttpError } from "../apps/api/src/errors.ts";
import { searchSavedMarketCards } from "../apps/web/src/market-offline.ts";
import { medicineMarketRoutes } from "../apps/api/src/routes-medicine-market.ts";
import type { User } from "../packages/contracts/src/index.ts";
import type { MarketCard, MarketDetail, MarketMeta } from "../packages/contracts/src/medicine-market.ts";

async function marketFixture(t: import("node:test").TestContext) {
  const db = new PGlite();
  t.after(() => db.close());
  for (const file of ["001_market.sql", "002_reference_geography.sql"]) {
    await db.exec(await readFile(new URL("../apps/api/market-migrations/" + file, import.meta.url), "utf8"));
  }
  await db.exec("INSERT INTO users(id,display_name) VALUES(1,'Owner')");
  const owner = { id: 1, displayName: "Owner", owner: true, kind: "admin", suspended: false, archived: false } as User;
  const query = async (sql: string, args?: unknown[]) => {
    const result = await db.query(sql, args);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  const router = medicineMarketRoutes({
    query,
    async connect() { return { query, release() {} }; },
  } as unknown as Pool, {
    async viewer(_, req) { return req.auth?.user ?? null; },
    async enabled() {},
  });
  const root = "/medicine-market";
  function invoke<T>(method: "get" | "post", path: string, cardId?: number, body?: unknown, guest = false, query: Record<string,string> = {}) {
    const layer = router.stack.find(entry=>entry.route?.path===root+path&&entry.route.stack.some(handler=>handler.method===method));
    assert(layer?.route, method + " " + path);
    return new Promise<{ status: number; data: T }>((resolve, reject) => {
      const req = { method: method.toUpperCase(), params: { cardId: String(cardId) }, headers: {}, get() {},
        query, body, auth: guest ? undefined : { user: owner } } as unknown as Request;
      let status = 200;
      const response = {
        set() { return response; },
        vary() { return response; },
        type() { return response; },
        send(bytes: string) { resolve({status,data:JSON.parse(bytes) as T}); },
        status(code: number) { status=code; return response; },
        json(data: T) { resolve({status,data}); },
      } as unknown as Response;
      (layer.route!.stack[0]!.handle as RequestHandler)(req,response,error => {
        if (error instanceof HttpError) resolve({status:error.status,data:undefined as T});
        else reject(error);
      });
    });
  }
  return invoke;
}

test("market composition storage choices are adjacent, persisted independently, and initially unset", async t => {
  const invoke=await marketFixture(t);
  const meta = await invoke<MarketMeta>("get","/meta");
  const fields = meta.data.types.find(type => type.key==="composition")!.fields;
  const start = fields.findIndex(field => field.key==="hasExpiry");
  assert.deepEqual(fields.slice(start,start+3).map(field=>[field.key,field.type]),[
    ["hasExpiry","boolean"],["requiresRefrigeration","boolean"],["protectFromLight","boolean"],
  ]);
  async function create(kind: "composition" | "medicine", name: string) {
    const r=await invoke<{card:MarketCard}>("post","/cards",undefined,{kind,name,idempotencyKey:randomUUID()});
    assert.equal(r.status,201);
    return r.data.card;
  }
  const card=await create("composition","خيارات حفظ اختبار");
  const medicine=await create("medicine","صنف اختبار");
  assert.equal(card.data.requiresRefrigeration,undefined);
  assert.equal(card.data.protectFromLight,undefined);
  const save=(cardId:number,fieldKey:string,value:boolean,expectedValue:boolean|null)=>
    invoke("post","/cards/:cardId/contributions",cardId,{fieldKey,value,expectedValue,idempotencyKey:randomUUID()});
  for(const key of ["hasExpiry","requiresRefrigeration","protectFromLight"])
    assert.equal((await save(card.id,key,true,null)).status,201);
  assert.equal((await save(card.id,"protectFromLight",false,null)).status,409);
  assert.equal((await save(card.id,"requiresRefrigeration",false,true)).status,201);
  const result=await invoke<MarketDetail>("get","/cards/:cardId",card.id,undefined,true);
  const saved=result.data.card.data;
  assert.deepEqual([saved.hasExpiry,saved.requiresRefrigeration,saved.protectFromLight],[true,false,true]);
  assert.equal((await save(medicine.id,"requiresRefrigeration",true,null)).status,404);
});

test("medicine details survive save and search without extending the title", async t => {
  const invoke=await marketFixture(t);
  const {data:meta}=await invoke<MarketMeta>("get","/meta");
  assert.equal(meta.types.find(type=>type.key==="medicine")?.fields.find(field=>field.key==="productDetails")?.label,"تفاصيل الصنف");
  const examples=[
    ["Gablix 300 mg capsules","56 hard gelatin capsules","gablix gelatin 56"],
    ["Enfexia 500 mg Tablets","10 film-coated tablets","enfexia film-coated"],
    ["Cellcept 250 mg Capsules","100 capsules (10 blisters × 10)","cellcept blisters"],
  ] as const;
  for(const [name,value,q] of examples) {
    const {data:{card}}=await invoke<{card:MarketCard}>("post","/cards",undefined,{kind:"medicine",name,idempotencyKey:randomUUID()});
    assert.equal(card.data.productDetails,undefined);
    const save=await invoke<{card:MarketCard}>("post","/cards/:cardId/contributions",card.id,{
      fieldKey:"productDetails",value,expectedValue:null,idempotencyKey:randomUUID(),
    });
    assert.equal(save.status,201);
    assert.equal(save.data.card.name,name);
    const {data:detail}=await invoke<MarketDetail>("get","/cards/:cardId",card.id,undefined,true);
    assert.equal(detail.card.data.productDetails,value);
    const {data:search}=await invoke<{items:MarketCard[]}>("get","/cards",undefined,undefined,true,{kind:"medicine",q,sort:"created"});
    assert.deepEqual(search.items.map(row=>row.id),[card.id]);
    const offline=searchSavedMarketCards([detail.card],"/cards?"+new URLSearchParams({kind:"medicine",q}));
    assert.deepEqual(offline.items.map(row=>row.id),[card.id]);
  }
});

test("composition description is optional, public, searchable and separate from its identity", async t => {
  const invoke=await marketFixture(t);
  const {data:meta}=await invoke<MarketMeta>("get","/meta");
  assert.equal(meta.types.find(type=>type.key==="composition")?.fields.find(field=>field.key==="compositionDescription")?.label,"وصف التركيب");
  const name="Paracetamol 500 mg Tablets";
  const {data:{card}}=await invoke<{card:MarketCard}>("post","/cards",undefined,{kind:"composition",name,idempotencyKey:randomUUID()});
  assert.equal(card.data.compositionDescription,undefined);
  const value="Oral tablet presentation; packaging varies by product.";
  const request={fieldKey:"compositionDescription",value,expectedValue:null,idempotencyKey:randomUUID()};
  assert.equal((await invoke("post","/cards/:cardId/contributions",card.id,request)).status,201);
  assert.equal((await invoke("post","/cards/:cardId/contributions",card.id,{...request,value:"stale",idempotencyKey:randomUUID()})).status,409);
  const {data:detail}=await invoke<MarketDetail>("get","/cards/:cardId",card.id,undefined,true);
  assert.equal(detail.card.name,name);
  assert.deepEqual(detail.card.data,{...card.data,compositionDescription:value});
  const q="paracetamol oral packaging";
  const {data:search}=await invoke<{items:MarketCard[]}>("get","/cards",undefined,undefined,true,{kind:"composition",q,sort:"created"});
  assert.deepEqual(search.items.map(row=>row.id),[card.id]);
  const offline=searchSavedMarketCards([detail.card],"/cards?"+new URLSearchParams({kind:"composition",q}));
  assert.deepEqual(offline.items.map(row=>row.id),[card.id]);
});
