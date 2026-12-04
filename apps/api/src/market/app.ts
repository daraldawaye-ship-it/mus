import { imageSourceRequest, pharmacyImageSources, pharmacyImageSourcePath } from "./pharmacy-item-images.ts";
import { internalUserLinkOptionsPath, userLinkOptions, userLinkOptionsSchema } from "./user-link-options.ts";
import { findPharmacyLinkMatches, internalMatchPath, keysSchema } from "./pharmacy-link-matches.ts";
import express, { type ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import { ZodError } from "zod";
import { medicineMarketRoutes, type MarketAccess } from "../routes-medicine-market.ts";
import { actor } from "../http.ts";
import { deny, HttpError } from "../errors.ts";
import { asUser, marketVerifier, type MarketContext } from "./transport.ts";
import { databaseMonitor, exactTableCount, renderDiskCapacity } from "../services/system-monitor.ts";
import { ownerMarketSqlRoutes } from "./owner-sql.ts";
import { productMarketLinkRoutes } from "./product-market-link.ts";
import { marketImportancePharmacyPath, marketImportancePharmacySchema } from "./medicine-importance.ts";
import { interestStorageRoutes } from "./interest-storage.ts";

export function createMarketApp(pool: Pool, secret: string) {
  const app = express(), verify = marketVerifier(secret);
  const contexts = new WeakMap<express.Request, MarketContext>();
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.use((_req, res, next) => { res.set("Cache-Control", "no-store"); res.set("X-Content-Type-Options", "nosniff"); next(); });
  app.get("/api/health", async (_req, res) => {
    try { await pool.query("SELECT 1"); res.json({ ok: true, service: "medicine-market" }); }
    catch { res.status(503).json({ ok: false }); }
  });
  // Bound requests before parsing or connecting to PostgreSQL; refuse excess work, do not queue it.
  let active = 0;
  app.use("/api/medicine-market", (_req, res, next) => {
    if (active >= 12) return res.status(503).set("Retry-After", "5").json({ error: { code: "market_busy", message: "السوق مشغول مؤقتًا" } });
    active++;
    let released = false;
    const release = () => { if (!released) { released = true; active--; } };
    res.once("finish", release); res.once("close", release); next();
  });
  const smallMarketBody=express.text({type:"application/json",limit:"64kb"});
  const imageMarketBody=express.text({type:"application/json",limit:"768kb"});
  const scientificNamesMarketBody=express.text({type:"application/json",limit:"128kb"});
  const importanceSnapshotBody=express.text({type:"application/json",limit:"1mb"});
  const interestStorageBody=express.text({type:"application/json",limit:"1mb"});
  app.use("/api",(req,res,next)=>
    (req.method==="POST" && `/api${req.path}`===marketImportancePharmacyPath
      ?importanceSnapshotBody:req.method==="POST" && /^\/internal\/interest-storage\/(?:prepare|copy|activate|append|drain|activity|report|status)$/.test(req.path)
      ?interestStorageBody:req.method==="POST" && /^\/medicine-market\/owner\/scientific-names-batch\/?$/.test(req.path)
        ?scientificNamesMarketBody:req.method==="POST" && (/^\/medicine-market\/cards\/[1-9]\d*\/(?:images|agent-catalog)$/.test(req.path) || req.path==="/medicine-market/prescriptions" || req.path==="/medicine-market/staging/image-filenames" || req.path==="/medicine-market/staging/preview-images" || /^\/medicine-market\/staging\/[1-9]\d*\/append$/.test(req.path) || /^\/medicine-market\/owner\/images-batch\/?$/.test(req.path))
        ?imageMarketBody:smallMarketBody)(req,res,next));
  app.use("/api", (req, _res, next) => {
    try {
      const raw = typeof req.body === "string" ? req.body : "";
      const context = verify(req.method, req.originalUrl, req.get("x-market-context") ?? "", req.get("x-market-signature") ?? "", raw);
      contexts.set(req, context);
      if (context.user) req.auth = { user: asUser(context.user), tokenHash: "", csrf: "" };
      req.body = raw ? JSON.parse(raw) : undefined;
      next();
    } catch (error) { next(error); }
  });
  const access: MarketAccess = {
    async viewer(db, req, write = false) {
      const context = contexts.get(req);
      if (!context) throw new HttpError(401, "market_auth", "طلب السوق غير معتمد");
      const user = context.user ? asUser(context.user) : null;
      if (user?.archived) throw new HttpError(401, "unauthenticated", "يرجى تسجيل الدخول");
      if (write) {
        if (!user) return actor(req);
        if (user.suspended) deny("الحساب موقوف عن المشاركة");
        // A public name snapshot only. Auth authority stays in the freshly signed request.
        await db.query("INSERT INTO users(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET display_name=EXCLUDED.display_name WHERE users.display_name IS DISTINCT FROM EXCLUDED.display_name", [user.id, user.displayName]);
      }
      return user;
    },
    async enabled(_db, req, section = "medicine-market") {
      const context = contexts.get(req);
      if (!context) throw new HttpError(401, "market_auth", "طلب السوق غير معتمد");
      if (context.disabledPages.includes("public.medicine-market") || context.disabledPages.some(key => key === `public.${section}`)) deny("هذه الصفحة موقوفة حاليًا");
    },
  };
  // Signed gateway identity is rechecked here. Never allow public market visitors to inspect infrastructure.
  app.get("/api/medicine-market/admin/monitor", async (req,res) => {
    if (!req.auth?.user.owner || req.auth.user.archived) return res.status(403).json({error:{code:"forbidden",message:"هذه الصفحة لمالك الموقع فقط"}});
    const capacity = await renderDiskCapacity("dpg-dbjfh4ou01pc73fasu80-a", Number(process.env.MARKET_DATABASE_DISK_GB ?? 5));
    res.json(await databaseMonitor(pool,"سوق الأدوية",capacity.gb,capacity.source));
  });
  app.get("/api/medicine-market/admin/monitor/count", async (req,res) => {
    if (!req.auth?.user.owner || req.auth.user.archived) return res.status(403).json({error:{code:"forbidden",message:"هذه الصفحة لمالك الموقع فقط"}});
    const schema=req.query.schema, table=req.query.table;
    if (typeof schema!=="string" || typeof table!=="string") return res.status(400).json({error:{code:"invalid_table",message:"حدد الجدول"}});
    res.json(await exactTableCount(pool,schema,table));
  });
  app.post(internalUserLinkOptionsPath, async (req,res) => {
    const user = await access.viewer(pool,req);
    if (!user || user.suspended) deny();
    await access.enabled(pool,req);
    res.json(await userLinkOptions(pool,userLinkOptionsSchema.parse(req.body)));
  });
  app.post(pharmacyImageSourcePath, async (req,res) => {
    const user = await access.viewer(pool,req);
    if (!user?.owner || user.archived || user.suspended) deny();
    await access.enabled(pool,req);
    const {cardIds} = imageSourceRequest.parse(req.body);
    res.json(await pharmacyImageSources(pool,cardIds));
  });
  app.post(internalMatchPath, async (req,res) => {
    const user = req.auth?.user;
    if (!user?.owner || user.archived || user.suspended)
      return res.status(403).json({error:{code:"forbidden",message:"غير مصرح بالبحث الداخلي"}});
    const {keys} = keysSchema.parse(req.body);
    return res.set("Cache-Control","no-store").json(await findPharmacyLinkMatches(pool,keys));
  });
  // The market service already verified the signature and nonce above.
  // This internal path is not forwarded by any browser-facing gateway.
  app.post(marketImportancePharmacyPath, async(req,res) => {
    if (contexts.get(req)?.user !== null) deny();
    const {cardIds,takenAt}=marketImportancePharmacySchema.parse(req.body);
    if (Math.abs(Date.now()-Date.parse(takenAt))>60000)
      throw new HttpError(400,"expired_snapshot","وقت اللقطة غير صالح");
    await pool.query("SELECT market_importance_pharmacy_snapshot($1::int[],$2::timestamptz)",[cardIds,takenAt]);
    res.json({ok:true});
  });
  app.use("/api/internal/owner-sql-market",ownerMarketSqlRoutes(pool));
  app.use("/api/internal/interest-storage",interestStorageRoutes(pool));
  app.use("/api/medicine-market/staging",productMarketLinkRoutes(pool));
  app.use("/api", medicineMarketRoutes(pool, access, true));
  app.use((req, res) => res.status(404).json({ error: { code: "not_found", message: "المسار غير موجود", ...(req.auth?.user.owner ? {route: req.path, service: "market-staging-v1"} : {}) } }));
  const errors: ErrorRequestHandler = (error: unknown, _req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof HttpError) return res.status(error.status).json({ error: { code: error.code, message: error.message } });
    if (error instanceof ZodError || error instanceof SyntaxError) return res.status(400).json({ error: { code: "validation", message: "تحقق من الحقول المطلوبة" } });
    const pg = error as { code?: string; type?: string };
    if (pg.type === "entity.too.large") return res.status(413).json({ error: { code: "body_too_large", message: "حجم الطلب كبير" } });
    if (["23505", "40P01", "40001"].includes(pg.code ?? "")) return res.status(409).json({ error: { code: "conflict", message: "تعارض في البيانات؛ حدّث الكرت" } });
    // Do not expose SQL, credentials or request payloads in service errors/logs.
    console.error("MARKET_REQUEST_FAILED", /^[0-9A-Z]{5}$/.test(pg.code ?? "") ? pg.code : "internal");
    return res.status(503).json({ error: { code: "market_unavailable", message: "سوق الأدوية غير متاح مؤقتًا" } });
  };
  app.use(errors);
  return app;
}
