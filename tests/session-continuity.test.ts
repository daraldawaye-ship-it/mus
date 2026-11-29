import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import type { Pool } from "pg";
import { PGlite } from "@electric-sql/pglite";
import { loadSession } from "../apps/api/src/http.ts";
import { authRoutes } from "../apps/api/src/routes-auth.ts";
import { tokenHash } from "../apps/api/src/services/auth.ts";

test("same-origin employee session rolls over without reviving expired, revoked or suspended sessions", async t => {
  const db = await PGlite.create();
  const token = "a".repeat(43);
  await db.exec(`
    CREATE TABLE users(id int PRIMARY KEY, archived boolean NOT NULL, suspended boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    INSERT INTO users(id,archived,suspended) VALUES(1,false,false);
    CREATE TABLE sessions(token_hash text PRIMARY KEY,user_id int,csrf text,expires_at timestamptz,visitor_only boolean);
  `);
  let failRenew = false;
  const pool = { query: async (sql: string, values: unknown[] = []) => {
    if (failRenew && sql.startsWith("UPDATE sessions")) throw new Error("temporary database refusal");
    const result = await db.query(sql, values);
    return {rows: result.rows, rowCount: result.affectedRows ?? result.rows.length};
  }} as unknown as Pool;
  const app = express();
  app.use(loadSession(pool), authRoutes(pool, true));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening",resolve));
  t.after(async () => { await new Promise<void>((resolve,reject) => server.close(e=>e?reject(e):resolve())); await db.close(); });
  const port = (server.address() as {port:number}).port;
  const read = (site="same-origin") => fetch(`http://127.0.0.1:${port}/auth/session`,{headers:{Cookie:"tijara_session="+token,"Sec-Fetch-Site":site}});
  const reset = (days:number) => db.query(
    "INSERT INTO sessions VALUES($1,1,'test-csrf',now()+($2::int*interval '1 day'),false) ON CONFLICT(token_hash) DO UPDATE SET expires_at=excluded.expires_at",[tokenHash(token),days]);
  const expiration = async () => (await db.query<{days:number}>(
    "SELECT floor(extract(epoch FROM expires_at-now())/86400)::int AS days FROM sessions")).rows[0]?.days;
  await reset(4);
  const cross = await read("cross-site");
  await cross.json();
  assert.equal(cross.headers.get("set-cookie"),null);
  assert.ok((await expiration())! < 7);
  const live = await read();
  assert.equal(live.status,200);
  assert.equal(live.headers.get("cache-control"),"no-store");
  assert.match(live.headers.get("set-cookie")??"",/^tijara_session=a{43};.*Max-Age=2592000;.*HttpOnly; Secure; SameSite=Lax/);
  assert.equal((await live.json()).user.id,1);
  assert.ok((await expiration())! >= 29);
  const immediate = await read();
  assert.equal(immediate.headers.get("set-cookie"),null);
  assert.equal((await immediate.json()).user.id,1);
  await reset(1);
  failRenew = true;
  const briefFailure = await read();
  assert.equal(briefFailure.headers.get("set-cookie"),null);
  assert.equal((await briefFailure.json()).user.id,1);
  failRenew = false;
  await db.exec("UPDATE users SET suspended=true");
  const suspended = await read();
  assert.equal(suspended.headers.get("set-cookie"),null);
  assert.equal((await suspended.json()).user.suspended,true);
  await db.exec("UPDATE users SET suspended=false");
  await reset(-1);
  const expired = await read();
  assert.equal(expired.headers.get("set-cookie"),null);
  assert.equal((await expired.json()).user,null);
  await db.exec("DELETE FROM sessions");
  const revoked = await read();
  assert.equal(revoked.headers.get("set-cookie"),null);
  assert.equal((await revoked.json()).user,null);
});
