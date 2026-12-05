import { randomUUID } from "node:crypto";
import sharp from "sharp";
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


export const itemPhotoCropPath = "/companies/:companyId/items/:itemId/photo-crop";
export const itemPhotoCropSchema = z.object({
  expectedImageId: z.uuid(),
  sourceWidth: z.int().positive(),
  sourceHeight: z.int().positive(),
  left: z.int().nonnegative(),
  top: z.int().nonnegative(),
  width: z.int().positive(),
  height: z.int().positive(),
  clockwise: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
}).strict();

async function eligiblePhoto(db: PoolClient, companyId: number, itemId: number, expectedId?: string, lock = false) {
  const row = await db.query<{image_id:string; original_bytes:Buffer; tagged:boolean}>(`
    SELECT i.image_id, m.original_bytes,
           strpos(coalesce(i.administrative_notes,''),'(تم_للقص)')>0 AS tagged
    FROM items i JOIN media_assets m ON m.id=i.image_id AND m.company_id=i.company_id AND m.purpose='item'
    WHERE i.company_id=$1 AND i.id=$2 AND ($3::uuid IS NULL OR i.image_id=$3)
    ${lock ? "FOR UPDATE OF i,m" : ""}`, [companyId,itemId,expectedId ?? null]);
  if (!row.rows[0]) throw conflict();
  if (row.rows[0].tagged) throw new HttpError(409, "already_cropped", "سبق وسم هذا الصنف للقص");
  return row.rows[0];
}

const rasterOptions = { limitInputPixels: 30_000_000, pages: 1 };

async function displaySize(bytes: Buffer) {
  const m = await sharp(bytes, rasterOptions).metadata();
  const swap = (m.orientation ?? 1) >= 5;
  return {width: swap ? m.height : m.width, height: swap ? m.width : m.height};
}

function registerItemPhotoCrop(router: Router, pool: Pool) {
  router.get(itemPhotoCropPath, handler(async (req,res) => {
    const itemId = id(req.params.itemId);
    const photo = await mutateMaster(pool,req,"items.manage",async (db,user,companyId) => {
      requirePharmacyOwner(req,user,companyId);
      return eligiblePhoto(db,companyId,itemId);
    });
    const bytes = Buffer.from(photo.original_bytes);
    const size = await displaySize(bytes);
    const preview = await sharp(bytes,rasterOptions).rotate()
      .resize(512,512,{fit:"inside",withoutEnlargement:true}).webp({quality:76}).toBuffer();
    res.set("Cache-Control","private, no-store").json({itemId,imageId:photo.image_id,...size,
      dataUrl:"data:image/webp;base64,"+preview.toString("base64")});
  }));
  router.post(itemPhotoCropPath, handler(async (req,res) => {
    const itemId = id(req.params.itemId);
    const input = parse(itemPhotoCropSchema,req.body);
    const source = await mutateMaster(pool,req,"items.manage",async (db,user,companyId) => {
      requirePharmacyOwner(req,user,companyId);
      return eligiblePhoto(db,companyId,itemId,input.expectedImageId);
    });
    const bytes = Buffer.from(source.original_bytes);
    const size = await displaySize(bytes);
    const {left,top,width,height,clockwise} = input;
    if (size.width !== input.sourceWidth || size.height !== input.sourceHeight ||
        left+width>size.width || top+height>size.height)
      throw new HttpError(409,"crop_bounds","حدود القص لا تطابق الصورة الأصلية");
    // Crop in the visually upright original coordinate system. Apply manual rotation afterwards.
    const extracted = await sharp(bytes,rasterOptions).rotate().extract({left,top,width,height})
      .png().timeout({seconds:5}).toBuffer();
    const rotated = clockwise ? await sharp(extracted,rasterOptions).rotate(clockwise).png().toBuffer() : extracted;
    const variants = await buildMarketImageVariants(rotated,{medicine:true});
    const result = await mutateMaster(pool,req,"items.manage",async (db,user,companyId) => {
      requirePharmacyOwner(req,user,companyId);
      const current = await eligiblePhoto(db,companyId,itemId,input.expectedImageId,true);
      if (!Buffer.from(current.original_bytes).equals(bytes)) throw conflict();
      const imageId = randomUUID();
      await db.query(`INSERT INTO media_assets(id,purpose,company_id,uploaded_by,original_mime,thumbnail_mime,original_bytes,thumbnail_bytes)
        VALUES ($1,'item',$2,$3,'image/webp','image/webp',$4,$5)`,[imageId,companyId,user.id,variants.preview,variants.icon]);
      await db.query("UPDATE items SET image_id=$1,revision=revision+1,updated_at=clock_timestamp() WHERE company_id=$2 AND id=$3",
        [imageId,companyId,itemId]);
      await audit(db,user,"media.upload","media",null,null,{id:imageId,purpose:"item",bytes:variants.preview.length},companyId);
      await audit(db,user,"item.field.update","item",itemId,{field:"imageId",label:"الصورة",value:input.expectedImageId},
        {field:"imageId",label:"الصورة",value:imageId,crop:{left,top,width,height,clockwise}},companyId);
      return {itemId,imageId,originalImageId:input.expectedImageId,width:variants.previewWidth,
        height:variants.previewHeight,bytes:variants.preview.length};
    });
    res.json(result);
  }));
}

export function registerItemImageCompression(router: Router, pool: Pool) {
  registerItemPhotoCrop(router,pool);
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
