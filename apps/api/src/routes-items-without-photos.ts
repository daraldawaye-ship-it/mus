import { randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { canUseMissingItemPhotos, missingItemPhotoCompanyId, missingItemPhotoPage, missingItemPhotoShelves } from "../../../packages/contracts/src/missing-item-photo-shelves.ts";
import { medicineImageMaxBytes } from "../../../packages/contracts/src/medicine-image-limits.ts";
import { transaction } from "./db.ts";
import { HttpError } from "./errors.ts";
import { actor, handler, id, parse } from "./http.ts";
import { companyAccess, currentActor } from "./policies/access.ts";
import { assertDirectoryAccess, directoryEntries } from "./services/pages.ts";
import { audit } from "./services/audit.ts";
import { buildMarketImageVariants } from "./market/image-variants.ts";
import { readRaster } from "./routes-media.ts";
import { awardFirstItemPhoto } from "./services/item-photo-reward.ts";

const shelfQuery = z.object({
  group: z.enum(["first", "middle", "last"]),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});
export const missingItemPhotoUploadSchema = z.object({
  image: z.string().max(Math.ceil(medicineImageMaxBytes/3)*4+32),
}).strict();
const PAGE_SIZE=50;
export const missingPhotoAvailableStock = "(COALESCE(st.stock_showroom,0)+COALESCE(st.stock_warehouse,0))>0";
const itemWithPhotoStock = `FROM items i JOIN item_statistics st ON st.company_id=i.company_id AND st.item_id=i.id`;
const shelfFrom = `${itemWithPhotoStock}
  LEFT JOIN item_shelves sh ON sh.company_id=i.company_id AND sh.id=i.shelf_id
  CROSS JOIN LATERAL (SELECT coalesce(nullif(trim(sh.name),''),nullif(trim(i.shelf),''),'') AS label) shelf
  CROSS JOIN LATERAL (SELECT left(translate(shelf.label,'أإآٱ','اااا'),1) AS letter) prefix
  WHERE i.company_id=$1 AND i.active AND i.image_id IS NULL AND ${missingPhotoAvailableStock}`;

export const missingItemPhotoGroupWhere = shelfFrom +
  " AND ((prefix.letter<>'' AND strpos($2::text,prefix.letter)>0) OR (shelf.label='' AND $3::boolean))";

async function access(db:PoolClient, req:Request, companyId:number, edit:boolean) {
  const user=await currentActor(db,actor(req),edit);
  if(companyId!==missingItemPhotoCompanyId || user.suspended || user.archived || req.auth?.visitorOnly)
    throw new HttpError(403,"forbidden","هذه الصفحة لمبيعات دار الدواء والمالك فقط");
  const context=await companyAccess(db,user,companyId);
  if(!canUseMissingItemPhotos(companyId,user,context.employee?.positions??[]))
    throw new HttpError(403,"forbidden","هذه الصفحة لمبيعات دار الدواء والمالك فقط");
  const entry=(await directoryEntries(db,user,companyId)).find(p=>p.key===missingItemPhotoPage);
  if(!entry) throw new HttpError(403,"forbidden","الصفحة غير متاحة");
  assertDirectoryAccess(entry,"view");
  if(edit) assertDirectoryAccess(entry,"edit");
  return user;
}

const recordAvailable=`SELECT i.id,i.name,i.image_id ${itemWithPhotoStock}
 WHERE i.company_id=$1 AND i.id=$2 AND i.active AND ${missingPhotoAvailableStock}`;

export function itemsWithoutPhotosRoutes(pool:Pool) {
  const router=Router();
  const path="/companies/:companyId/items-without-photos";
  router.get(path,handler(async(req,res)=>{
    const companyId=id(req.params.companyId), input=parse(shelfQuery,req.query);
    const result=await transaction(pool,async(db)=>{
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await access(db,req,companyId,false);
      const where=missingItemPhotoGroupWhere;
      const params=[companyId,missingItemPhotoShelves[input.group].letters,input.group==="last"];
      const total=(await db.query<{total:number}>(`SELECT count(*)::int AS total ${where}`,params)).rows[0]?.total??0;
      const r=await db.query(`SELECT i.id,i.name,i.english_name AS "englishName",shelf.label AS shelf
        ${where} ORDER BY shelf.label, i.name, i.id LIMIT $4 OFFSET $5`,
        [...params,PAGE_SIZE,(input.page-1)*PAGE_SIZE]);
      return {items:r.rows,total,pageSize:PAGE_SIZE,page:input.page};
    });
    res.set("Cache-Control","private, no-store").json(result);
  }));
  router.patch(path+"/:itemId/image",handler(async(req,res)=>{
    const companyId=id(req.params.companyId), itemId=id(req.params.itemId);
    if(req.header("X-Alraesy-Employee-Preview"))
      throw new HttpError(403,"forbidden","لا يمكن حفظ الصور أو احتساب النقاط في وضع معاينة الموظف");
    const input=parse(missingItemPhotoUploadSchema,req.body);
    const initial=await transaction(pool,async(db)=>{
      await access(db,req,companyId,true);
      return (await db.query(recordAvailable,[companyId,itemId])).rows[0];
    });
    if(!initial) throw new HttpError(409,"photo_item_unavailable","الصنف ليس متوفرًا الآن؛ حدّث القائمة");
    if(initial.image_id){res.json({itemId,alreadySaved:true,pointsAwarded:"0"});return;}
    const { bytes }=readRaster(input.image,medicineImageMaxBytes);
    const variants=await buildMarketImageVariants(bytes,{medicine:true,cropWhitespace:false});
    const result=await transaction(pool,async(db)=>{
      const user=await access(db,req,companyId,true);
      // Row lock and second stock check prevent overwriting a photo another employee just saved.
      const item=(await db.query(recordAvailable+" FOR UPDATE OF i",[companyId,itemId])).rows[0];
      if(!item) throw new HttpError(409,"photo_item_unavailable","الصنف ليس متوفرًا الآن؛ حدّث القائمة");
      if(item.image_id) return {itemId,alreadySaved:true,pointsAwarded:"0"};
      const imageId=randomUUID();
      await db.query(`INSERT INTO media_assets(id,purpose,company_id,uploaded_by,original_mime,thumbnail_mime,original_bytes,thumbnail_bytes)
        VALUES($1,'item',$2,$3,'image/webp','image/webp',$4,$5)`,
        [imageId,companyId,user.id,variants.preview,variants.icon]);
      await db.query("UPDATE items SET image_id=$1,revision=revision+1,updated_at=clock_timestamp() WHERE company_id=$2 AND id=$3",
        [imageId,companyId,itemId]);
      await audit(db,user,"media.upload","media",null,null,{id:imageId,purpose:"item",bytes:variants.preview.length},companyId);
      await audit(db,user,"item.field.update","item",itemId,{field:"imageId",label:"الصورة",value:null},
        {field:"imageId",label:"الصورة",value:imageId},companyId);
      const pointsAwarded=await awardFirstItemPhoto(db,user,companyId,itemId,item.name,imageId);
      return {itemId,alreadySaved:false,pointsAwarded};
    });
    res.json(result);
  }));
  return router;
}
