import { Router, type Request, type Response } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { actor, handler, id, parse } from "./http.ts";
import { transaction, type Database } from "./db.ts";
import { deny, missing, HttpError } from "./errors.ts";
import { currentActor } from "./policies/access.ts";
import { assertDirectoryAccess, directoryEntries } from "./services/pages.ts";
import { searchPattern } from "./services/lists.ts";

const key = "public.user-administrative-descriptions";
const root = "/user-administrative-descriptions";
const patch = z.object({
  description: z.string().max(4000),
  expectedRevision: z.number().int().min(0).max(2147483646),
}).strict();
const list = z.object({
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
}).strict();

export function userAdministrativeDescriptionRoutes(pool: Pool) {
  const router = Router();
  router.use(root, (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (req.auth?.visitorOnly || req.get("X-Alraesy-Employee-Preview"))
      return next(new HttpError(403, "forbidden", "هذا الحقل غير متاح في وضع الزائر أو المعاينة."));
    next();
  });
  async function authorize(db: Database, req: Request, edit = false) {
    const user = await currentActor(db, actor(req), edit);
    if (user.suspended) deny();
    if (!user.owner) {
      const check = await db.query<{allowed:boolean}>(
        "SELECT 'admin1'=ANY(traits) AS allowed FROM user_site_traits WHERE user_id=$1" + (edit ? " FOR SHARE" : ""),
        [user.id],
      );
      if (check.rows[0]?.allowed !== true) deny();
    }
    const entry = (await directoryEntries(db, user, null)).find(e => e.key === key);
    if (!entry) deny();
    assertDirectoryAccess(entry);
    if (edit) assertDirectoryAccess(entry, "edit");
    return user;
  }
  function read(req: Request, res: Response, run: (db: Database, viewerId: number) => Promise<unknown>) {
    return transaction(pool, async db => {
      // Lock-free, consistent read of current account and site trait. Do not use
      // a cached role or serialize private text into any general user response.
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const viewer = await authorize(db, req);
      return run(db, viewer.id);
    }).then(value => {res.json(value);});
  }
  async function target(db: Database, targetId: number, viewerId: number) {
    if (targetId === viewerId) missing();
    if (!(await db.query("SELECT 1 FROM users WHERE id=$1 AND NOT owner",[targetId])).rowCount) missing();
  }
  router.get(root, handler(async (req,res)=>{
    await read(req,res,async (db,viewerId)=>{
      const {q,page} = parse(list,req.query);
      const result = await db.query<{id:number;displayName:string}>(
        `SELECT id,COALESCE(NULLIF(display_name,''),name) AS "displayName"
           FROM users WHERE id<>$1 AND NOT owner AND NOT archived
           AND (name ILIKE $2 OR display_name ILIKE $2 OR id::text=$3)
           ORDER BY id DESC LIMIT 31 OFFSET $4`, [viewerId,searchPattern(q ?? ""),q ?? "",(page-1)*30],
      );
      return {items:result.rows.slice(0,30),hasMore:result.rows.length>30};
    });
  }));
  router.get(root + "/:id", handler(async (req,res)=>{
    await read(req,res,async (db,viewerId)=>{
      const targetId=id(req.params.id);
      await target(db,targetId,viewerId);
      const result=await db.query(
        "SELECT description,revision FROM user_administrative_descriptions WHERE user_id=$1", [targetId],
      );
      return result.rows[0] ?? {description:"",revision:0};
    });
  }));
  router.patch(root + "/:id", handler(async (req,res)=>{
    const saved=await transaction(pool,async db=>{
      const viewer=await authorize(db,req,true), targetId=id(req.params.id);
      await target(db,targetId,viewer.id);
      const {description,expectedRevision}=parse(patch,req.body);
      const result=await db.query(
        expectedRevision===0 ?
          `INSERT INTO user_administrative_descriptions(user_id,description,revision,updated_by)
             VALUES($1,$2,1,$3) ON CONFLICT(user_id) DO NOTHING RETURNING description,revision` :
          `UPDATE user_administrative_descriptions SET description=$2,revision=revision+1,
             updated_at=now(),updated_by=$3 WHERE user_id=$1 AND revision=$4 RETURNING description,revision`,
        expectedRevision===0 ? [targetId,description,viewer.id] : [targetId,description,viewer.id,expectedRevision],
      );
      if (!result.rows[0]) throw new HttpError(409,"conflict","تغيّر الوصف. حدّثه قبل الحفظ.");
      return result.rows[0];
    });
    res.json(saved);
  }));
  return router;
}
