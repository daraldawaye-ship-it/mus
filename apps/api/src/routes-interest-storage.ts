import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { actor, handler, parse } from "./http.ts";
import { deny, HttpError } from "./errors.ts";
import { currentActor, ownerOnly } from "./policies/access.ts";
import type { InterestStorageCoordinator } from "./services/interest-storage.ts";

export const interestMigrationSchema = z.object({
  action:z.enum(["start","step","cutover","drain"]),
  runId:z.string().uuid(),
  batchSize:z.number().int().min(50).max(1000).default(500),
  maxBatches:z.number().int().min(1).max(16).default(8),
}).strict();

export const interestDailyBackfillSchema = z.object({
  batchSize:z.number().int().min(50).max(1000).default(500),
  maxBatches:z.number().int().min(1).max(16).default(8),
}).strict();

/** Mounted only in the OAuth/MCP administrative router, never public /api. */
export function interestStorageRoutes(pool: Pool, storage: InterestStorageCoordinator): Router {
  const router = Router();
  const owner = async (req: Parameters<typeof actor>[0]) => {
    if (req.auth?.visitorOnly || req.get("X-Alraesy-Employee-Preview") !== undefined) deny();
    const user = await currentActor(pool,actor(req));
    ownerOnly(user);
    if (user.suspended) deny();
    return user;
  };
  router.get("/interest-events/storage/status",handler(async(req,res)=>{
    const user = await owner(req);
    res.set("Cache-Control","private, no-store").json(await storage.status(user));
  }));
  router.post("/interest-events/storage/migrate",handler(async(req,res)=>{
    const user = await owner(req), input = parse(interestMigrationSchema,req.body);
    const result = input.action === "start" ? await storage.start(input.runId,user)
      : input.action === "step" ? await storage.step(input.runId,user,input.batchSize,input.maxBatches)
      : input.action === "cutover" ? await storage.cutover(input.runId,user)
      : await storage.drain(input.runId,user,input.maxBatches);
    res.set("Cache-Control","private, no-store").json(result);
  }));
  router.get("/interest-events/storage/daily-status",handler(async(req,res)=>{
    const user = await owner(req);
    res.set("Cache-Control","private, no-store").json(await storage.request("daily-status",{},user));
  }));
  router.post("/interest-events/storage/daily-backfill",handler(async(req,res)=>{
    const user = await owner(req), input = parse(interestDailyBackfillSchema,req.body);
    if (await storage.mode() !== "market")
      throw new HttpError(409,"interest_daily_not_active","يجب إكمال نقل التفاعل إلى السوق قبل تلخيص التاريخ");
    res.set("Cache-Control","private, no-store").json(await storage.request("daily-backfill",input,user));
  }));
  return router;
}
