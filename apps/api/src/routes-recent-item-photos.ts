import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { canSeeRecentItemPhotos, recentItemPhotosPage, type RecentItemPhoto } from "../../../packages/contracts/src/recent-item-photos.ts";
import { transaction } from "./db.ts";
import { HttpError } from "./errors.ts";
import { actor, handler, id, parse } from "./http.ts";
import { companyAccess, currentActor } from "./policies/access.ts";
import { assertDirectoryAccess, directoryEntries } from "./services/pages.ts";

const PAGE_SIZE=24;
const photoQuery=z.object({
  q:z.string().trim().max(120).default(""),
  page:z.coerce.number().int().min(1).max(10_000).default(1),
});
// Only actual item photos currently attached in this company. File creation
// and uploader are taken from the same asset, never the item's last edit.
export const recentItemPhotosSql=`
  SELECT i.id AS "itemId",i.name,i.english_name AS "englishName",NOT i.active AS archived,
         m.id AS "imageId",m.created_at::text AS "savedAt",
         COALESCE(NULLIF(trim(u.display_name),''),NULLIF(trim(u.name),'')) AS "savedBy"
  FROM items i
  JOIN media_assets m ON m.id=i.image_id AND m.company_id=i.company_id AND m.purpose='item'
  LEFT JOIN users u ON u.id=m.uploaded_by
  WHERE i.company_id=$1 AND (
    $2::text='' OR strpos(lower(i.name),lower($2))>0 OR
    strpos(lower(COALESCE(i.english_name,'')),lower($2))>0 OR
    strpos(lower(COALESCE(NULLIF(trim(u.display_name),''),NULLIF(trim(u.name),''),'')),lower($2))>0
  )
  ORDER BY m.created_at DESC,m.id DESC,i.id ASC LIMIT $3 OFFSET $4`;

export function recentItemPhotosRoutes(pool:Pool) {
  const router=Router();
  router.get("/companies/:companyId/recent-item-photos",handler(async(req,res)=>{
    const companyId=id(req.params.companyId);
    const input=parse(photoQuery,req.query);
    const result=await transaction(pool,async(db)=>{
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const user=await currentActor(db,actor(req),false);
      if(!canSeeRecentItemPhotos(companyId,user)||req.auth?.visitorOnly||req.header("X-Alraesy-Employee-Preview"))
        throw new HttpError(403,"forbidden","هذا السجل خاص بمالك دار الدواء");
      await companyAccess(db,user,companyId);
      const entry=(await directoryEntries(db,user,companyId)).find(p=>p.key===recentItemPhotosPage);
      if(!entry) throw new HttpError(403,"forbidden","الصفحة غير متاحة");
      assertDirectoryAccess(entry,"view");
      const {rows}=await db.query<RecentItemPhoto>(recentItemPhotosSql,[companyId,input.q,PAGE_SIZE+1,(input.page-1)*PAGE_SIZE]);
      const items=rows.slice(0,PAGE_SIZE).map(r=>({...r,savedAt:new Date(r.savedAt).toISOString()}));
      return {items,hasMore:rows.length>PAGE_SIZE,page:input.page};
    });
    res.set("Cache-Control","private, no-store").json(result);
  }));
  return router;
}
