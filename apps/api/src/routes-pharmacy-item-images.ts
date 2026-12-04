import { randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { User } from "../../../packages/contracts/src/index.ts";
import { HttpError } from "./errors.ts";
import { handler, parse } from "./http.ts";
import type { MarketGatewayOptions } from "./market/gateway.ts";
import { imageIds, imageSourceResponse, pharmacyImageSourcePath, validImage, type ReadyImage } from "./market/pharmacy-item-images.ts";
import { marketPages, signMarketRequest } from "./market/transport.ts";
import { ownerOnly } from "./policies/access.ts";
import { audit } from "./services/audit.ts";
import { mutateMaster } from "./services/masters.ts";

export const pharmacyItemImagesPath = "/companies/:companyId/items/copy-linked-market-images";
export const pharmacyItemImagesSchema = z.object({ itemIds: imageIds, dryRun: z.boolean().default(true) }).strict();
type Item = { id: number; revision: number; market_card_id: number | null; image_id: string | null };
type Result = { itemId: number; marketCardId?: number; status: string; imageId?: string };

function requirePharmacyOwner(req: Request, user: User, companyId: number) {
  ownerOnly(user);
  if (companyId !== 2 || user.suspended || req.auth?.visitorOnly)
    throw new HttpError(403, "forbidden", "نسخ صور الأصناف مخصص لمالك صيدلية دار الدواء");
}

async function readSources(market: MarketGatewayOptions | undefined, user: User, cardIds: number[]) {
  if (!market) throw new HttpError(503, "market_unavailable", "خدمة سوق الأدوية غير متاحة");
  const body = JSON.stringify({cardIds});
  try {
    const response = await fetch(new URL(pharmacyImageSourcePath, market.url), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(6000), body,
      headers: { "content-type": "application/json",
        ...signMarketRequest(market.secret, "POST", pharmacyImageSourcePath, user, [], body) },
    });
    if (!response.ok || !response.body) throw Error("market_image_sources");
    const reader = response.body.getReader(), parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 950000) { await reader.cancel(); throw Error("market_image_size"); }
      parts.push(part.value);
    }
    const { sources } = imageSourceResponse.parse(JSON.parse(Buffer.concat(parts).toString("utf8")));
    const result = new Map(sources.map(source => [source.cardId, source]));
    if (result.size !== sources.length || sources.some(source => !cardIds.includes(source.cardId))) throw Error("market_image_identity");
    return result;
  } catch { throw new HttpError(503, "market_unavailable", "تعذرت قراءة صور السوق؛ أعد المحاولة لهذه الأصناف"); }
}

export async function savePharmacyImage(db: PoolClient, companyId: number, user: User, item: Item, image: ReadyImage) {
  if (item.market_card_id !== image.cardId) return null;
  const original = Buffer.from(image.main, "base64"), thumbnail = Buffer.from(image.icon, "base64");
  if (!validImage(original, false) || !validImage(thumbnail, true))
    throw new HttpError(502, "market_image_invalid", "حجم صورة السوق أو تنسيقها غير صالح");
  // Lock only after the signed remote read. Concurrent edits and a repeat of a
  // successful request cannot replace an image or leave an unused media asset.
  const current = await db.query(`SELECT 1 FROM items WHERE company_id=$1 AND id=$2
    AND active AND revision=$3 AND market_card_id=$4 AND image_id IS NULL FOR UPDATE`,
    [companyId, item.id, item.revision, image.cardId]);
  if (!current.rowCount) return null;
  const imageId = randomUUID();
  await db.query(`INSERT INTO media_assets(id,purpose,company_id,uploaded_by,original_mime,thumbnail_mime,original_bytes,thumbnail_bytes)
    VALUES($1,'item',$2,$3,'image/webp','image/webp',$4,$5)`, [imageId, companyId, user.id, original, thumbnail]);
  await db.query(`UPDATE items SET image_id=$1,revision=revision+1,updated_at=clock_timestamp()
    WHERE id=$2 AND company_id=$3`, [imageId, item.id, companyId]);
  await audit(db,user,"media.upload","media",null,null,{id:imageId,purpose:"item",bytes:original.length,
    thumbnailBytes:thumbnail.length,marketCardId:image.cardId,marketRevision:image.cardRevision,sourceKey:image.sourceKey},companyId);
  await audit(db,user,"item.field.update","item",item.id,{field:"imageId",label:"الصورة",value:null},
    {field:"imageId",label:"الصورة",value:imageId,marketCardId:image.cardId},companyId);
  return imageId;
}

export function pharmacyItemImagesRoutes(pool: Pool, market?: MarketGatewayOptions) {
  const router = Router();
  router.post(pharmacyItemImagesPath, handler(async (req, res) => {
    const input = parse(pharmacyItemImagesSchema, req.body);
    const ids = [...new Set(input.itemIds)].sort((a,b) => a-b);
    const snapshot = await mutateMaster(pool, req, "items.manage", async (db, user, companyId) => {
      requirePharmacyOwner(req,user,companyId);
      const setting = await db.query("SELECT 1 FROM page_settings WHERE company_id IS NULL AND page_key=$1 AND NOT enabled", [marketPages[0]]);
      if (setting.rowCount) throw new HttpError(403, "page_disabled", "صفحة سوق الأدوية موقوفة");
      const rows = await db.query<Item>(`SELECT id,revision,market_card_id,image_id FROM items
        WHERE company_id=$1 AND id=ANY($2::int[]) AND active`, [companyId,ids]);
      return { user, items: new Map(rows.rows.map(item => [item.id,item])) };
    });
    const cardIds = [...new Set([...snapshot.items.values()].flatMap(item =>
      item.market_card_id && !item.image_id ? [item.market_card_id] : []))];
    const sources = cardIds.length ? await readSources(market,snapshot.user,cardIds) : new Map<number,never>();
    const results: Result[] = [];
    const pending: { item: Item; source: ReadyImage; result: Result }[] = [];
    for (const itemId of ids) {
      const item = snapshot.items.get(itemId);
      const result: Result = {itemId, status:"not_found"};
      results.push(result);
      if (!item) continue;
      if (item.market_card_id) result.marketCardId = item.market_card_id;
      if (item.image_id) { result.status = "already_has_image"; result.imageId = item.image_id; continue; }
      if (!item.market_card_id) { result.status = "not_linked"; continue; }
      const source = sources.get(item.market_card_id);
      result.status = source?.status ?? "no_published_card";
      if (source?.status === "ready") pending.push({item,source,result});
    }
    if (!input.dryRun && pending.length) {
      await mutateMaster(pool, req, "items.manage", async (db, user, companyId) => {
        requirePharmacyOwner(req,user,companyId);
        await db.query("SET LOCAL lock_timeout='1200ms'");
        for (const {item,source,result} of pending) {
          const imageId = await savePharmacyImage(db,companyId,user,item,source);
          result.status = imageId ? "copied" : "changed";
          if (imageId) result.imageId = imageId;
        }
      });
    }
    res.set("Cache-Control","no-store").json({dryRun:input.dryRun,ready:pending.length,
      copied:results.filter(row => row.status==="copied").length,results});
  }));
  return router;
}
