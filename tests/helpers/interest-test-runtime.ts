import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Request, RequestHandler, Response, Router } from "express";
import type { Pool } from "pg";
import type { PGlite } from "@electric-sql/pglite";
import { ZodError } from "zod";
import { HttpError } from "../../apps/api/src/errors.ts";
import type { User } from "../../packages/contracts/src/index.ts";
import { interestStorageRoutes } from "../../apps/api/src/market/interest-storage.ts";
import { asUser, marketVerifier, signMarketRequest } from "../../apps/api/src/market/transport.ts";

/** Real PostgreSQL SQL, one serialized PGlite session. This is not a test of
 * simultaneous row-lock waits on independent native PostgreSQL connections. */
export function interestTestPool(db: PGlite): Pool {
  let tail = Promise.resolve();
  const acquire = async () => {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    return release;
  };
  const query = async (sql: string, values?: unknown[]) => {
    const result = await db.query(sql, values);
    // PGlite reports affectedRows=0 for SELECT; pg reports selected row count.
    return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
  };
  const pooledQuery = async (sql: string, values?: unknown[]) => {
    const release = await acquire();
    try { return await query(sql, values); } finally { release(); }
  };
  return {
    query: pooledQuery,
    async connect() {
      let release: (() => void) | undefined;
      return {
        async query(sql: string, values?: unknown[]) {
          if (/^BEGIN\b/i.test(sql)) release = await acquire();
          if (!release) return pooledQuery(sql, values);
          try { return await query(sql, values); }
          finally {
            if (/^(?:COMMIT|ROLLBACK)\b/i.test(sql)) { release(); release = undefined; }
          }
        },
        release() { release?.(); release = undefined; },
      };
    },
  } as unknown as Pool;
}

export async function invokeInterestRouter(router: Router, input: {
  path: string;
  method?: "GET" | "POST";
  body?: unknown;
  auth?: Request["auth"];
  headers?: Record<string, string>;
}): Promise<{ status: number; data: any; cache: string | null }> {
  const url = new URL(input.path, "http://isolated-test.invalid");
  const method = input.method ?? "POST", headers = new Headers(input.headers);
  const route = router.stack.find(layer => layer.route?.path === url.pathname &&
    (layer.route as typeof layer.route & { methods?: Record<string, boolean> }).methods?.[method.toLowerCase()]);
  assert(route?.route, `${method} ${url.pathname} route exists`);
  const req = {
    method, path: url.pathname, url: url.pathname + url.search,
    originalUrl: url.pathname + url.search, body: input.body,
    query: Object.fromEntries(url.searchParams), params: {}, auth: input.auth,
    get: (name: string) => headers.get(name) ?? undefined,
  } as unknown as Request;
  const handlers = [
    ...router.stack.filter(layer => !layer.route).map(layer => layer.handle),
    ...route.route.stack.map(layer => layer.handle),
  ] as RequestHandler[];
  return new Promise((resolve, reject) => {
    let status = 200, finished = false;
    const responseHeaders = new Headers();
    const res = Object.assign(new EventEmitter(), {
      status(value: number) { status = value; return res; },
      set(name: string, value: string) { responseHeaders.set(name, value); return res; },
      json(payload: unknown) {
        if (finished) return res;
        finished = true;
        res.emit("finish");
        resolve({ status, data: JSON.parse(JSON.stringify(payload)), cache: responseHeaders.get("cache-control") });
        return res;
      },
    }) as unknown as Response;
    const next = (error?: unknown): void => {
      if (error) {
        if (error instanceof HttpError) res.status(error.status).json({ error: { code: error.code, message: error.message } });
        else if (error instanceof ZodError) res.status(400).json({ error: { code: "validation", message: error.message } });
        else { res.emit("close"); reject(error); }
        return;
      }
      const handler = handlers.shift();
      if (!handler) { reject(new Error(`Route ${url.pathname} did not respond`)); return; }
      try { handler(req, res, next); } catch (error) { next(error); }
    };
    next();
  });
}

/** Replace the transport only: signatures, route middleware, authorization,
 * schemas and database statements are the production implementations. */
export function interestTestRemote(pool: Pool, secret: string, defaultUser: User) {
  const router = interestStorageRoutes(pool), verify = marketVerifier(secret);
  return {
    async call(action: string, body: unknown = {}, user: User | null = defaultUser, signed = true) {
      const path = `/api/internal/interest-storage/${action}`, raw = JSON.stringify(body);
      const headers = signed ? signMarketRequest(secret, "POST", path, user, [], raw) : undefined;
      try {
        const context = verify("POST", path, headers?.["x-market-context"] ?? "", headers?.["x-market-signature"] ?? "", raw);
        return await invokeInterestRouter(router, {
          path: `/${action}`, body: JSON.parse(raw),
          auth: context.user ? { user: asUser(context.user), csrf: "", tokenHash: "" } : undefined,
        });
      } catch (error) {
        if (error instanceof HttpError) return { status: error.status, data: { error: { code: error.code } }, cache: null };
        throw error;
      }
    },
    async close() { /* no sockets, no external resources */ },
  };
}
