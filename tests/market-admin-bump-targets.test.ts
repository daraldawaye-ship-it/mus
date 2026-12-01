import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Request, RequestHandler, Response } from "express";
import type { Pool } from "pg";
import { HttpError } from "../apps/api/src/errors.ts";
import { medicineMarketRoutes } from "../apps/api/src/routes-medicine-market.ts";
import type { User } from "../packages/contracts/src/index.ts";
import { ownerMarketCardNotesRoutes } from "../apps/api/src/market/owner-card-notes.ts";

test("market owner table exposes exact bump targets and raising only changes target timestamp", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  for (const file of ["001_market.sql", "20261120_drug_classification.sql"]) {
    await db.exec(await readFile(new URL("../apps/api/market-migrations/" + file, import.meta.url), "utf8"));
  }
  await db.exec("INSERT INTO users(id,display_name) VALUES(1,'Owner')");
  const owner = { id: 1, displayName: "Owner", owner: true, kind: "admin", suspended: false, archived: false } as User;
  const query = async (sql: string, args?: unknown[]) => {
    const result = await db.query(sql, args);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  const targetPool = {
    query,
    async connect() { return { query, release() {} }; },
  } as unknown as Pool;
  const access = {
    async viewer(_: unknown, req: Request) { return req.auth?.user ?? null; },
    async enabled() {},
  };
  const router = medicineMarketRoutes(targetPool, access);
  const notesRouter = ownerMarketCardNotesRoutes(targetPool,access.viewer,access.enabled);
  const root = "/medicine-market";
  function invoke<T>(method: "get" | "post", path: string, cardId?: number, body?: unknown, guest = false) {
    const layer = (path.endsWith("/bump")?notesRouter:router).stack.find(entry=>entry.route?.path===root+path&&entry.route.stack.some(handler=>handler.method===method));
    assert(layer?.route, method + " " + path);
    return new Promise<{ status: number; data: T }>((resolve, reject) => {
      const req = { method: method.toUpperCase(), params: { cardId: String(cardId) }, headers: {}, get() {},
        query: {}, body, auth: guest ? undefined : { user: owner } } as unknown as Request;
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

  const add = async (kind: string, name: string, data = {}, archived = false) =>
    (await db.query<{id:number}>(`INSERT INTO medicine_market_cards
      (kind,name,normalized_name,data,status,archived,created_by,idempotency_key,updated_at)
      VALUES($1,$2,lower($2),$3,'published',$4,1,$5,'2020-01-01') RETURNING id`,
      [kind,name,JSON.stringify(data),archived,randomUUID()])).rows[0]!.id;
  const agentId=await add("agent","Agent");
  const manufacturerId=await add("manufacturer","Maker");
  const archivedMaker=await add("manufacturer","Archived Maker",{},true);
  const medicineId=await add("medicine","Medicine",{agentId,manufacturerId});
  const hollow=await add("medicine","Hollow",{agentId:manufacturerId,manufacturerId:archivedMaker});
  type Result={items:{id:number;agentId:number|null;manufacturerId:number|null}[]};
  const list=await invoke<Result>("get","/owner/medicines");
  assert.equal(list.status,200);
  assert.deepEqual(list.data.items.map(r=>[r.id,r.agentId,r.manufacturerId]),[[hollow,null,null],[medicineId,agentId,manufacturerId]]);
  for (const cardId of [medicineId,agentId,manufacturerId]) {
    assert.equal((await invoke("post","/cards/:cardId/bump",cardId,undefined,true)).status,403);
    const before=await db.query<{id:number;updated_at:Date;content:unknown}>("SELECT id,updated_at,to_jsonb(c)-'updated_at' AS content FROM medicine_market_cards c ORDER BY id");
    const raised=await invoke<{id:number;updatedAt:Date}>("post","/cards/:cardId/bump",cardId);
    assert.equal(raised.status,200);
    assert.equal(raised.data.id,cardId);
    const after=await db.query<{id:number;updated_at:Date;content:unknown}>("SELECT id,updated_at,to_jsonb(c)-'updated_at' AS content FROM medicine_market_cards c ORDER BY id");
    assert.deepEqual(after.rows.map(r=>r.content),before.rows.map(r=>r.content));
    assert.deepEqual(after.rows.filter((r,i)=>String(r.updated_at)!==String(before.rows[i]!.updated_at)).map(r=>r.id),[cardId]);
  }
});
