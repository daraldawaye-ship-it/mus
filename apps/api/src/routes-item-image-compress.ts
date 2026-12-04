import type { Request, Router } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { User } from "../../../packages/contracts/src/index.ts";
import { medicineImageMaxBytes } from "../../../packages/contracts/src/medicine-image-limits.ts";
import { HttpError } from "./errors.ts";
import { handler, id, parse } from "./http.ts";
import { buildMarketImageVariants } from "./market/image-variants.ts";
import { ownerOnly } from "./policies/access.ts";
import { audit } from "./services/audit.ts";
import { mutateMaster } from "./services/masters.ts";

export const itemImageCompressPath = "/companies/:companyId/items/:itemId/compress-image";
export const itemImageCompressSchema = z.object({ expectedImageId: z.uuid() }).strict();

type ItemPhoto = { original_bytes: Buffer; thumbnail_bytes: Buffer; original_mime: string; thumbnail_mime: string };
const sizes = (photo: ItemPhoto) => ({
  originalBytes: photo.original_bytes.length, thumbnailBytes: photo.thumbnail_bytes.length,
  originalMime: photo.original_mime, thumbnailMime: photo.thumbnail_mime,
});
const conflict = () => new HttpError(409, "image_changed", "تغيّرت صورة الصنف أو لم تعد مرتبطة به في هذه الصيدلية");

async function itemPhoto(db: PoolClient, companyId: number, itemId: number, imageId: string, lock: boolean) {
  const row = await db.query<ItemPhoto>(`SELECT m.original_bytes,m.thumbnail_bytes,m.original_mime,m.thumbnail_mime
    FROM items i JOIN media_assets m ON m.id=i.image_id AND m.company_id=i.company_id AND m.purpose='item'
    WHERE i.company_id=$1 AND i.id=$2 AND m.id=$3 ${lock ? "FOR UPDATE OF i,m" : ""}`, [companyId,itemId,imageId]);
  if (!row.rows[0]) throw conflict();
  return row.rows[0];
}

function requirePharmacyOwner(req: Request, user: User, companyId: number) {
  ownerOnly(user);
  if (companyId !== 2 || user.suspended || req.auth?.visitorOnly)
    throw new HttpError(403, "forbidden", "ضغط الصورة الخاصة بالصنف متاح لمالك صيدلية دار الدواء");
}

export function registerItemImageCompression(router: Router, pool: Pool) {
  router.post(itemImageCompressPath, handler(async (req,res) => {
    const itemId = id(req.params.itemId);
    const {expectedImageId: imageId} = parse(itemImageCompressSchema,req.body);
    const source = await mutateMaster(pool,req,"items.manage",async (db,user,companyId) => {
      requirePharmacyOwner(req,user,companyId);
      return itemPhoto(db,companyId,itemId,imageId,false);
    });
    const before = sizes(source);
    if (before.originalBytes <= medicineImageMaxBytes && before.thumbnailBytes <= medicineImageMaxBytes)
      return res.json({itemId,imageId,status:"already_compliant",before,after:before});

    // Decode only the item's own original. Keep any rendition already within the limit.
    const variants = await buildMarketImageVariants(Buffer.from(source.original_bytes),{medicine:true});
    const next = {...source};
    if (before.originalBytes > medicineImageMaxBytes) {
      next.original_bytes = variants.preview;
      next.original_mime = "image/webp";
    }
    if (before.thumbnailBytes > medicineImageMaxBytes) {
      next.thumbnail_bytes = variants.icon;
      next.thumbnail_mime = "image/webp";
    }
    const after = sizes(next);
    const result = await mutateMaster(pool,req,"items.manage",async (db,user,companyId) => {
      requirePharmacyOwner(req,user,companyId);
      const current = await itemPhoto(db,companyId,itemId,imageId,true);
      if (current.original_bytes.length <= medicineImageMaxBytes && current.thumbnail_bytes.length <= medicineImageMaxBytes)
        return {itemId,imageId,status:"already_compliant",before:sizes(current),after:sizes(current)};
      if (!Buffer.from(current.original_bytes).equals(source.original_bytes) ||
          !Buffer.from(current.thumbnail_bytes).equals(source.thumbnail_bytes) ||
          current.original_mime !== source.original_mime || current.thumbnail_mime !== source.thumbnail_mime)
        throw conflict();
      // Inspect references after acquiring the media row lock (including FK key-share locks).
      const shared = await db.query(`SELECT EXISTS (SELECT 1 FROM items WHERE image_id=$1 AND (id<>$2 OR company_id<>$3))
        OR EXISTS (SELECT 1 FROM chat_messages WHERE image_id=$1)
        OR EXISTS (SELECT 1 FROM chat_group_messages WHERE image_id=$1)
        OR EXISTS (SELECT 1 FROM company_letterheads WHERE media_id=$1)
        OR EXISTS (SELECT 1 FROM company_logos WHERE media_id=$1)
        OR EXISTS (SELECT 1 FROM users WHERE image='/api/media/' || ($1::uuid)::text || '/full') AS used`, [imageId,itemId,companyId]);
      if (shared.rows[0].used)
        throw new HttpError(409, "shared_image", "الصورة مستخدمة أيضًا في سجل آخر");
      await db.query(`UPDATE media_assets SET original_bytes=$2,original_mime=$3,thumbnail_bytes=$4,thumbnail_mime=$5
        WHERE id=$1 AND company_id=$6 AND purpose='item'`,
        [imageId,next.original_bytes,next.original_mime,next.thumbnail_bytes,next.thumbnail_mime,companyId]);
      const field = {field:"imageBytes",label:"حجم صورة الصنف",imageId};
      await audit(db,user,"item.field.update","item",itemId,{...field,value:before},{...field,value:after},companyId);
      return {itemId,imageId,status:"compressed",before,after};
    });
    res.json(result);
  }));
}
