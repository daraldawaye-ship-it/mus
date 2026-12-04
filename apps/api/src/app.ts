import { agentCatalogPath } from "./market/agent-catalog-images.ts";
import { guestMarketCardData } from "./routes-medicine-market.ts";
import { mountPublicDiscovery, readPublicDiscovery } from "./market/public-discovery.ts";
import { userMarketLinksRoutes } from "./routes-user-market-links.ts";
import { pharmacyItemImagesRoutes } from "./routes-pharmacy-item-images.ts";
import { pharmacyMarketLinkRoutes } from "./routes-pharmacy-market-link.ts";
import { Pool } from "pg";
import express, { type ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { createDatabase, transaction } from "./db.ts";
import { notifyOwnerMarketReferral } from "./services/owner-notices.ts";
import { configuration, type AppOptions } from "./config.ts";
import { HttpError } from "./errors.ts";
import { actor, handler, loadSession, mutationSecurity, visitorOnlyGuard } from "./http.ts";
import { ownerReadOnlyPreview } from "./owner-read-only-preview.ts";
import { trackAuthenticatedPresence } from "./services/user-presence.ts";
import { authRoutes } from "./routes-auth.ts";
import { userAdministrativeDescriptionRoutes } from "./routes-user-administrative-descriptions.ts";
import { visitorEntryRoutes } from "./routes-visitor-entry.ts";
import { setupRoutes } from "./routes-setup.ts";
import { permissionRequest } from "./services/permission-rules.ts";
import { chatgptOauthRoutes } from "./routes-chatgpt-oauth.ts";
import { socialAuthRoutes } from "./routes-social-auth.ts";
import { chatgptMcpRoutes } from "./routes-chatgpt-mcp.ts";
import { businessRoutes } from "./business-routes.ts";
import { systemMonitorRoutes } from "./routes-system-monitor.ts";
import { ownerSqlConsoleRoutes } from "./routes-owner-sql.ts";
import { ownerAdministrativeNotesRoutes } from "./routes-owner-administrative-notes.ts";
import { tableColumnDefaultsRoutes } from "./routes-table-column-defaults.ts";
import { callOwnerSqlMcp } from "./services/owner-sql-mcp.ts";
import { mediaRoutes } from "./routes-media.ts";
import { registerItemImageCompression } from "./routes-item-image-compress.ts";
import { chatRoutes } from "./routes-chat.ts";
import { chatGroupRoutes } from "./routes-chat-groups.ts";
import { quickMessagesRoutes } from "./routes-quick-messages.ts";
import { pledgeRoutes } from "./routes-pledges.ts";
import { AUTOMATIONS_PAUSED } from "./automation-control.ts";
import { createMarketGateway, marketGatewayOptions, marketMaintenance } from "./market/gateway.ts";
import { pushRoutes } from "./routes-push.ts";
import { createInterestStorage } from "./services/interest-storage.ts";
import { interestStorageRoutes } from "./routes-interest-storage.ts";

export async function createApp(options: AppOptions = {}) {
  const config = configuration(options),
    pool = await createDatabase(config.databaseUrl, config.schema);
  const app = express();
  // Before sessions, OAuth, MCP and business routes: even a read can otherwise
  // refresh statistics or session timestamps. Health remains stateless.
  if(config.production && AUTOMATIONS_PAUSED) app.use((req,res,next)=>{
    if(req.method==="GET" && req.path==="/api/health")return next();
    res.status(503).set("Retry-After","3600").json({error:{code:"automation_paused",
      message:"الموقع في صيانة مؤقتة بأمر المالك؛ المهام التلقائية والوصول إلى بيانات التطبيق متوقفة."}});
  });
  app.disable("x-powered-by");
  app.set("trust proxy", false);
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    next();
  });
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // Include authentication/pool waits in lookup timing without recording search
  // text, identities, tokens or response contents. One record per HTTP request.
  if (config.production) app.use((req, res, next) => {
    if (req.method === "GET" && /^\/api\/companies\/[1-9]\d*\/commerce-options$/.test(req.path)
        && req.query.type === "items") {
      const started = performance.now();
      let reported = false;
      const report = () => {
        if (reported) return;
        reported = true;
        console.info("ITEM_LOOKUP_HTTP", JSON.stringify({
          durationMs: Math.round(performance.now() - started),
          status: res.statusCode,
          completed: res.writableEnded,
        }));
      };
      res.once("finish", report);
      res.once("close", report);
    }
    next();
  });
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  // MCP and OAuth have dedicated bearer / PKCE / CSRF checks; they cannot use
  // the browser JSON API's Origin/CSRF middleware.
  app.use(chatgptOauthRoutes(pool, config.appOrigin, config.production));
  // External IdPs redirect here (Apple uses form_post); dedicated one-use
  // state/cookie and signed ID-token validation secure these callbacks.
  app.use("/api", socialAuthRoutes(pool, config.appOrigin, config.production));
  app.use("/api/medicine-market", marketMaintenance);
  const marketOptions = options.marketGateway === false ? undefined : options.marketGateway ?? marketGatewayOptions();
  // Market authentication cannot consume the sales connection pool. All queries here are read-only.
  const marketAuthPool = marketOptions ? new Pool({ connectionString: config.databaseUrl,
    options: `-c search_path=${config.schema} -c default_transaction_read_only=on`,
    max: 2, connectionTimeoutMillis: 750, statement_timeout: 1000, idleTimeoutMillis: 10000 }) : undefined;
  marketAuthPool?.on("error", () => console.error("MARKET_AUTH_CONNECTION_ERROR"));
  const market = marketOptions ? createMarketGateway(marketAuthPool!, marketOptions,
    // Keep market authentication read-only; only this validated post-commit event writes to the core inbox.
    (referralId, actorName) => transaction(pool, db => notifyOwnerMarketReferral(db, referralId, actorName))) : undefined;
  // Reject saturated market traffic before session queries or JSON parsing can consume core resources.
  if (market) {
    const smallMarketBody=express.json({limit:"64kb"});
    const imageMarketBody=express.json({limit:"768kb"});
    const scientificNamesMarketBody=express.json({limit:"128kb"});
    app.use("/api/medicine-market",market.admission,(req,res,next)=>
      (req.method==="POST" && /^\/owner\/scientific-names-batch\/?$/.test(req.path) ? scientificNamesMarketBody :
       req.method==="POST" && (/^\/cards\/[1-9]\d*\/(?:images|agent-catalog)$/.test(req.path) || req.path==="/prescriptions" || req.path==="/staging/image-filenames" || req.path==="/staging/preview-images" || /^\/staging\/[1-9]\d*\/append$/.test(req.path) || /^\/owner\/images-batch\/?$/.test(req.path))
       ?imageMarketBody:smallMarketBody)(req,res,next));
  }
  const interestStorage = createInterestStorage(pool, marketOptions, config.schema);
  const business = businessRoutes(pool, market?.router, interestStorage);
  // Publish the existing owner-only database reports through the authenticated MCP router.
  // Keep runtime and provider diagnostics outside this connector.
  const monitor = systemMonitorRoutes(pool);
  const mcpBusiness = express.Router();
  registerItemImageCompression(mcpBusiness,pool);
  mcpBusiness.use(interestStorageRoutes(pool, interestStorage));
  mcpBusiness.get(["/system-monitor/main", "/system-monitor/main/count"], monitor);
  if (market) {
    // The signed gateway forwards these paths to the isolated market database.
    mcpBusiness.get(["/medicine-market/admin/monitor", "/medicine-market/admin/monitor/count"], market.router);
    mcpBusiness.get("/medicine-market/staging/:sourceId/product-link-status",market.router);
    mcpBusiness.post("/medicine-market/staging/:sourceId/link-product-ids",market.router);
    mcpBusiness.get(agentCatalogPath,market.router);
    mcpBusiness.post(agentCatalogPath,market.router);
  }
  // Owner SQL mutations live ONLY on the internal OAuth-dispatched MCP router.
  // This router is never mounted under the website's public /api paths.
  mcpBusiness.post("/owner-bulk-sql/preview",handler(async(req,res)=>{
    const user=actor(req);
    const result=await callOwnerSqlMcp(pool,marketOptions,"preview_bulk_sql",req.body,user,"oauth-dispatch:"+user.id);
    res.json(result);
  }));
  mcpBusiness.post("/owner-bulk-sql/execute",handler(async(req,res)=>{
    const user=actor(req);
    const result=await callOwnerSqlMcp(pool,marketOptions,"execute_bulk_sql",req.body,user,"oauth-dispatch:"+user.id);
    res.json(result);
  }));
  const pharmacyImages = pharmacyItemImagesRoutes(pool, marketOptions);
  mcpBusiness.use(pharmacyImages);
  mcpBusiness.use(pharmacyMarketLinkRoutes(pool, marketOptions));
  mcpBusiness.use(ownerAdministrativeNotesRoutes(pool, ["items"]));
  mcpBusiness.use(business);
  app.use(chatgptMcpRoutes(pool, config.appOrigin, mcpBusiness, marketOptions));
  // Only the authenticated explanation attachment upload needs larger JSON bodies.
  app.use("/api/explanations/nodes/:nodeId/assets", express.json({limit:"15mb"}));
  // A single archive file may be 25 MiB (base64 JSON is larger).
  app.use("/api/archive/files", express.json({limit:"36mb"}));
  app.use(
    "/api",
    express.json({ limit: "5mb" }),
    (req, res, next) => loadSession(marketAuthPool && /^\/medicine-market(?:\/|$)/.test(req.path) ? marketAuthPool : pool)(req, res, next),
    visitorOnlyGuard,
    mutationSecurity(config.appOrigin),
    trackAuthenticatedPresence(pool),
    ownerReadOnlyPreview(pool),
  );
  app.use(setupRoutes(pool, config.appOrigin));
  app.use("/api", (req, _res, next) => permissionRequest.run(req, next));
  app.use(
    "/api",
    authRoutes(pool, config.production),
    userMarketLinksRoutes(pool, marketOptions),
    visitorEntryRoutes(pool, config.production),
    userAdministrativeDescriptionRoutes(pool),
    pushRoutes(pool),
    mediaRoutes(pool),
    chatRoutes(pool),
    chatGroupRoutes(pool),
    quickMessagesRoutes(pool),
    monitor,
    ownerSqlConsoleRoutes(pool,marketOptions),
    pharmacyImages,
    ownerAdministrativeNotesRoutes(pool),
    tableColumnDefaultsRoutes(pool),
    business,
    pledgeRoutes(pool),
  );
  app.use("/api", (_req, res) =>
    res
      .status(404)
      .json({ error: { code: "not_found", message: "المسار غير موجود" } }),
  );
  if (config.serveStatic) {
    const directory = resolve("dist/public");
    if (!existsSync(resolve(directory, "index.html"))) {
      await pool.end();
      throw new Error(
        "Build the client before serving static files (npm run build)",
      );
    }
    mountPublicDiscovery(app,config.appOrigin,resolve(directory,"index.html"),marketAuthPool??pool,marketOptions,
      (resource, value)=>readPublicDiscovery(pool,resource,value,guestMarketCardData,false));
    app.use(express.static(directory, { index: false }));
    app.get("/{*path}", (_req, res) =>
      res.sendFile(resolve(directory, "index.html")),
    );
  }
  const errors: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (res.headersSent) {
      _next(error);
      return;
    }
    if (error instanceof ZodError) {
      const fields: Record<string, string[]> = {};
      for (const issue of error.issues) {
        const key = issue.path.join(".") || "form";
        (fields[key] ??= []).push(issue.message);
      }
      res.status(400).json({
        error: {
          code: "validation",
          message: "تحقق من الحقول المطلوبة",
          fields,
        },
      });
      return;
    }
    if (error instanceof HttpError) {
      res
        .status(error.status)
        .json({ error: { code: error.code, message: error.message } });
      return;
    }
    const pgError = error as { code?: string; type?: string; status?: number; constraint?: string };
    if (pgError.code === "23505" && pgError.constraint === "items_company_shortcut_unique") {
      res.status(409).json({
        error: {
          code: "shortcut_taken",
          message: "هذا الاختصار مستخدم لصنف آخر؛ اختر اختصارًا مختلفًا",
        },
      });
      return;
    }
    if (pgError.code === "23505") {
      res.status(409).json({
        error: {
          code: "conflict",
          message: "القيمة أو الكود أو علاقة السجل موجودة بالفعل",
        },
      });
      return;
    }
    if (pgError.code === "40P01" || pgError.code === "40001") {
      res.status(409).json({
        error: {
          code: "conflict",
          message: "تغيرت البيانات بالتزامن، أعد المحاولة",
        },
      });
      return;
    }
    if (pgError.type === "entity.parse.failed") {
      res
        .status(400)
        .json({ error: { code: "invalid_json", message: "JSON غير صالح" } });
      return;
    }
    if (pgError.type === "entity.too.large") {
      res
        .status(413)
        .json({ error: { code: "body_too_large", message: "حجم الطلب كبير" } });
      return;
    }
    console.error(
      "API operation failed",
      error instanceof Error ? error.message : "Unknown error",
    );
    res
      .status(500)
      .json({ error: { code: "internal", message: "تعذر إتمام الطلب" } });
  };
  app.use(errors);
  let closed = false;
  return {
    app,
    pool,
    config,
    close: async () => {
      if (!closed) {
        closed = true;
        await marketAuthPool?.end();
        await pool.end();
      }
    },
  };
}
