import { randomUUID } from "node:crypto";
import { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction } from "./db.ts";
import { actor, handler, id, parse } from "./http.ts";
import { HttpError, missing } from "./errors.ts";
import { companyAccess, currentActor } from "./policies/access.ts";
import { audit } from "./services/audit.ts";
import { directoryEntries, assertDirectoryAccess } from "./services/pages.ts";
import { registerItemImageCompression } from "./routes-item-image-compress.ts";
import { buildMarketImageVariants } from "./market/image-variants.ts";

// JSON image uploads intentionally contain small browser-resized raster files.
// Keeping originals and thumbnails in PostgreSQL makes them survive Railway redeploys.
const uploadSchema = z.object({
  purpose: z.enum(["avatar", "item", "letterhead", "chat", "logo"]),
  companyId: z.number().int().positive().nullable(),
  original: z.string().max(3_100_000),
  thumbnail: z.string().max(300_000),
}).strict();
const uuid = z.uuid();

export function readRaster(source: string, maxBytes: number): { bytes: Buffer; mime: string } {
  const match = /^data:image\/(webp|jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(source);
  if (!match) throw new HttpError(400,"invalid_image","يجب رفع صورة WebP أو JPEG أو PNG");
  const bytes = Buffer.from(match[2], "base64");
  const mime = "image/" + match[1];
  const valid =
    (mime === "image/webp" && bytes.subarray(0,4).toString() === "RIFF" &&
      bytes.subarray(8,12).toString() === "WEBP") ||
    (mime === "image/png" && bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
    (mime === "image/jpeg" && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255);
  if (!valid || bytes.length === 0 || bytes.length > maxBytes)
    throw new HttpError(400,"invalid_image","حجم الصورة أو تنسيقها غير صالح");
  return { bytes, mime };
}

export function mediaRoutes(pool: Pool): Router {
  const router = Router();
  router.post("/media",handler(async(req,res) => {
    const input = parse(uploadSchema,req.body);
    if ((input.purpose==="avatar" && input.companyId!==null) ||
        ((input.purpose==="item" || input.purpose==="letterhead" || input.purpose==="logo") && input.companyId===null))
      throw new HttpError(400,"invalid_scope","تحديد نطاق الصورة غير صالح");
    let original = readRaster(input.original,2_000_000);
    let thumbnail = readRaster(input.thumbnail,150_000);
    const mediaId=randomUUID();
    await transaction(pool,async(client)=>{
      const user=await currentActor(client,actor(req));
      if(input.purpose==="item") {
        await companyAccess(client,user,input.companyId!,"items.manage");
        const variants=await buildMarketImageVariants(original.bytes,{medicine:true});
        original={bytes:variants.preview,mime:"image/webp"};
        thumbnail={bytes:variants.icon,mime:"image/webp"};
      }
      if(input.purpose==="chat" && input.companyId!==null) await companyAccess(client,user,input.companyId);
      if(input.purpose==="letterhead" || input.purpose==="logo") {
        const access=await companyAccess(client,user,input.companyId!,undefined,true);
        if(!user.owner && access.company.createdBy!==user.id)
          throw new HttpError(403,"forbidden","تغيير ترويسة الشركة أو شعارها متاح للمالك فقط");
      }
      await client.query(
        `INSERT INTO media_assets(id,purpose,company_id,uploaded_by,original_mime,thumbnail_mime,original_bytes,thumbnail_bytes)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [mediaId,input.purpose,input.companyId,user.id,original.mime,thumbnail.mime,original.bytes,thumbnail.bytes],
      );
      await audit(client,user,"media.upload","media",null,
        null,{id:mediaId,purpose:input.purpose,bytes:original.bytes.length,thumbnailBytes:thumbnail.bytes.length},input.companyId);
    });
    res.status(201).json({
      id:mediaId,
      fullUrl:`/api/media/${mediaId}/full`,
      thumbnailUrl:`/api/media/${mediaId}/thumbnail`,
    });
  }));
  router.get("/media/:mediaId/:size",handler(async(req,res)=>{
    const imageId=parse(uuid,req.params.mediaId);
    const size=req.params.size;
    if(size!=="full" && size!=="thumbnail") missing();
    const image=await transaction(pool,async(client)=>{
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const user=await currentActor(client,actor(req),false);
      const result=await client.query(
        `SELECT purpose,company_id,uploaded_by,original_mime,thumbnail_mime,original_bytes,thumbnail_bytes
         FROM media_assets WHERE id=$1`,[imageId]);
      const record=result.rows[0];
      if(!record)missing();
      if(record.purpose==="avatar"){
        if(record.uploaded_by!==user.id){
          // Only the site's owner may see another user's current uploaded
          // thumbnail in the account directory. Never grant access to /full.
          if(!user.owner || size!=="thumbnail" || !(await client.query(
            "SELECT 1 FROM users WHERE id=$1 AND image=$2",
            [record.uploaded_by,`/api/media/${imageId}/full`],
          )).rowCount) missing();
          return {...record,adminAvatarThumbnail:true};
        }
      }else if(record.purpose==="chat"){
        if(user.suspended) missing();
        if(record.company_id!==null) await companyAccess(client,user,record.company_id);
        const key=record.company_id===null?"public.chat":"company.chat";
        const entry=(await directoryEntries(client,user,record.company_id)).find(value=>value.key===key);
        if(!entry) missing();
        assertDirectoryAccess(entry,"view");
        const permitted=(await client.query(`SELECT
          EXISTS(SELECT 1 FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
            WHERE m.image_id=$1 AND (m.sender_id=$2 OR m.recipient_id=$2)
              AND c.company_id IS NOT DISTINCT FROM $3::integer)
          OR EXISTS(SELECT 1 FROM chat_group_messages m JOIN chat_groups g ON g.id=m.group_id
            JOIN chat_group_members membership ON membership.group_id=g.id
            WHERE m.image_id=$1 AND membership.user_id=$2 AND membership.left_at IS NULL
              AND m.id>membership.joined_after_message_id
              AND g.company_id IS NOT DISTINCT FROM $3::integer) AS allowed`,
          [imageId,user.id,record.company_id])).rows[0]?.allowed;
        if(!permitted) missing("الصورة غير متاحة خارج المحادثة");
      }else{
        await companyAccess(client,user,record.company_id,
          record.purpose==="item"?"items.view":undefined);
      }
      return record;
    });
    res.setHeader("Cache-Control",image.purpose==="chat"||image.adminAvatarThumbnail?"private, no-store":"private, max-age=86400");
    res.setHeader("Content-Security-Policy","default-src 'none'; sandbox");
    res.type(size==="full"?image.original_mime:image.thumbnail_mime);
    res.send(size==="full"?image.original_bytes:image.thumbnail_bytes);
  }));
  registerItemImageCompression(router,pool);
  return router;
}
