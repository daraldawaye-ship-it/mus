import { Router, type RequestHandler, type Request } from "express";
import type { Pool } from "pg";
import { currentActor } from "../policies/access.ts";
import { actor, handler } from "../http.ts";
import { HttpError } from "../errors.ts";
import { assertRequestPagesEnabled } from "../services/pages.ts";
import { hasMarketAdmin1 } from "./admin1.ts";
import { marketPages, requireMarketSecret, signMarketRequest } from "./transport.ts";

export interface MarketGatewayOptions { url: string; secret: string; concurrency?: number; timeoutMs?: number; }
export function marketGatewayOptions(): MarketGatewayOptions | undefined {
  // Blueprint wires a private service hostname before cutover. Never switch automatically
  // merely because the private service exists; migration and validation come first.
  // Explicit opt-in is required even when a legacy URL is present.
  // Provisioning, environment drift, or an old URL must never initiate a cutover.
  if (process.env.MARKET_SERVICE_ENABLED !== "1") return undefined;
  const explicitUrl = process.env.MARKET_SERVICE_URL?.trim();
  const hostport = process.env.MARKET_SERVICE_HOSTPORT?.trim();
  if (!explicitUrl && !hostport) {
    throw new Error("MARKET_SERVICE_ENABLED=1 requires MARKET_SERVICE_HOSTPORT or MARKET_SERVICE_URL");
  }
  const url = explicitUrl ?? `http://${hostport}`;
  return { url, secret: process.env.MARKET_SERVICE_SECRET ?? "" };
}
const unavailable = () => new HttpError(503, "market_unavailable", "سوق الأدوية غير متاح مؤقتًا؛ حاول لاحقًا");
/** This gate is shared by browser (before session lookup) and MCP dispatch. No request queue. */
export function createMarketGateway(pool: Pool, options: MarketGatewayOptions,
  friendReferralNotice?: (referralId: number, actorName: string) => Promise<unknown>) {
  requireMarketSecret(options.secret);
  const endpoint = new URL(options.url);
  if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/") throw new Error("MARKET_SERVICE_URL must be a service origin");
  const max = options.concurrency ?? 8, timeoutMs = options.timeoutMs ?? 4000;
  if (!Number.isInteger(max) || max < 1 || max > 32 || timeoutMs < 100 || timeoutMs > 10000) throw new Error("Invalid market gateway limits");
  let inflight = 0, failures = 0, openUntil = 0;
  const accepted = new WeakSet<Request>();
  const admission: RequestHandler = (req, res, next) => {
    if (accepted.has(req)) return next();
    if (inflight >= max || Date.now() < openUntil) {
      res.setHeader("Retry-After", "5");
      return next(unavailable());
    }
    accepted.add(req); inflight++;
    let released = false;
    const release = () => { if (!released) { released = true; inflight--; } };
    res.once("finish", release); res.once("close", release);
    next();
  };
  const router = Router();
  router.use("/medicine-market", admission);
  router.use("/medicine-market", handler(async (req, res) => {
    const friendReferral = req.method === "POST" && /^\/friend-referrals\/?$/.test(req.path);
    const body = ["GET", "HEAD"].includes(req.method) ? "" : JSON.stringify(req.body ?? {});
    const ownerImageBatch=req.method==="POST" && /^\/owner\/images-batch\/?$/.test(req.path);
    const imageUpload=ownerImageBatch || (req.method==="POST" && (/^\/cards\/[1-9]\d*\/(?:images|agent-catalog)$/.test(req.url) || req.url==="/prescriptions" || req.url==="/staging/image-filenames" || req.url==="/staging/preview-images" || /^\/staging\/[1-9]\d*\/append$/.test(req.url)));
    const scientificNamesBatch = req.method === "POST" && /^\/owner\/scientific-names-batch\/?$/.test(req.path);
    const imageFetch=req.method==="GET" && (/^\/staging\/[1-9]\d*\/rows\/[1-9]\d*\/preview-image(?:\?|$)/.test(req.url) || /^\/(?:images\/[a-f\d-]{36}|agent-catalog-images\/[a-f\d-]{36}\/(?:main|thumbnail))(?:\?|$)/.test(req.url) || /^\/cards\/[1-9]\d*\/image-variants\/(?:icon|preview|main)(?:\?|$)/.test(req.url));
    if (Buffer.byteLength(body) > (imageUpload ? 768 * 1024 : scientificNamesBatch ? 128 * 1024 : 64 * 1024))
      throw new HttpError(413, "body_too_large", "حجم الطلب كبير");
    // Read current authority per request; never cache an owner's privileges in a browser token.
    const user = req.auth ? await currentActor(pool, actor(req), false) : null;
    await assertRequestPagesEnabled(pool, req);
    const settings = await pool.query("SELECT page_key FROM page_settings WHERE company_id IS NULL AND page_key=ANY($1::text[]) AND NOT enabled", [marketPages]);
    const path = "/api/medicine-market" + req.url;
    const marketUser = req.auth?.visitorOnly && user
      ? { ...user, owner: false, kind: "member" as const, editor: false, monitor: false }
      : user && { ...user, marketAdmin1: await hasMarketAdmin1(pool, user) };
    const headers = signMarketRequest(options.secret, req.method, path, marketUser, settings.rows.map(r => r.page_key), body);
    // Conditional validators affect transfer size only. Authority and page access
    // above are checked anew even when the remote result is unchanged.
    const conditional = ["GET", "HEAD"].includes(req.method) ? req.get("if-none-match") : undefined;
    const abort = new AbortController();
    // Ten sequential source downloads plus transforms exceed the normal read
    // budget. Extend only this owner operation; retain all admission limits.
    const ownerAgentBatch = req.method==="POST" && /^\/owner\/define-(?:manufacturer-)?agents\/?$/.test(req.path);
    const requestTimeoutMs = marketUser?.owner
      ? ownerImageBatch ? 120000 : ownerAgentBatch ? Math.max(timeoutMs,15000) : timeoutMs
      : timeoutMs;
    const timer = setTimeout(() => abort.abort(), requestTimeoutMs);
    const disconnect = () => { if (!res.writableEnded) abort.abort(); };
    res.once("close", disconnect);
    try {
      const response = await fetch(new URL(path, endpoint), {
        method: req.method, headers: { ...headers, "content-type": "application/json",
          ...(conditional && conditional.length <= 1000 ? { "if-none-match": conditional } : {}),
        },
        body: body || undefined, signal: abort.signal, redirect: "error",
      });
      // Bound retained response memory; do not forward cookies, redirects or internal headers.
      const reader = response.body?.getReader(), chunks: Uint8Array[] = [];
      let bytes = 0;
      if (reader) for (;;) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 2 * 1024 * 1024) { await reader.cancel(); throw unavailable(); }
        chunks.push(part.value);
      }
      if (response.status >= 500) { failures++; if (failures >= 3) openUntil = Date.now() + 10000; }
      else failures = 0;
      // Never parse an empty 304 body as JSON. Keep the remote validator so the
      // browser's user-scoped local copy can be checked on its next read.
      const etag = response.headers.get("etag");
      if (etag) res.set("ETag", etag);
      res.set("Cache-Control", response.headers.get("cache-control") ?? "no-store").vary("Cookie");
      if (req.method === "HEAD" || response.status === 304) res.status(response.status).end();
      else if(imageFetch && response.ok && response.headers.get("content-type")?.startsWith("image/webp")) {
        if(bytes>512000)throw unavailable();
        res.status(response.status).set("Cache-Control",response.headers.get("cache-control")??"no-store")
          .set("Content-Security-Policy","default-src 'none'; sandbox")
          .type("image/webp").send(Buffer.concat(chunks));
      } else {
        const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (friendReferral && response.ok && marketUser) {
          const referralId = result?.id;
          if (!Number.isSafeInteger(referralId) || referralId <= 0) throw unavailable();
          // The remote write has committed. A retry returns the same referral ID;
          // the core notification's unique event key makes that safe.
          try {
            if (!friendReferralNotice) throw new Error("Owner referral notification handler unavailable");
            await friendReferralNotice(referralId, marketUser.displayName);
          } catch {
            // A core inbox failure must not open the market's circuit breaker.
            console.error("MARKET_REFERRAL_NOTICE_PENDING", referralId);
            res.status(503).json({ error: { code: "market_referral_notice_pending",
              message: "حُفظ التعريف، لكن تنبيه المالك لم يكتمل؛ أعد المحاولة دون تغيير البيانات." } });
            return;
          }
        }
        res.status(response.status).json(result);
      }
    } catch (error) {
      // Report only the transport error category, never URL, signed headers or user data.
      const cause = error instanceof Error ? error.cause : undefined;
      const code = cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
        ? cause.code : error instanceof Error ? error.name : "unknown";
      console.error("MEDICINE_MARKET_UPSTREAM_FAILURE", code);
      failures++; if (failures >= 3) openUntil = Date.now() + 10000;
      // No fallback to the primary DB, and no automatic write retry after uncertain delivery.
      throw unavailable();
    } finally { clearTimeout(timer); res.off("close", disconnect); }
  }));
  return { router, admission };
}

/** Freeze the market alone during a verified one-time copy; sales remain available. */
export const marketMaintenance: RequestHandler = (_req, res, next) => {
  if (process.env.MARKET_MAINTENANCE !== "1") return next();
  res.status(503).set("Retry-After", "60").json({ error: { code: "market_maintenance", message: "سوق الأدوية في صيانة مؤقتة" } });
};
