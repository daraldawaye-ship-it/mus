import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import type { Pool } from "pg";
import sharp from "sharp";
import { medicineImageMaxBytes } from "../../../../packages/contracts/src/medicine-image-limits.ts";
import type { Database } from "../db.ts";
import { HttpError } from "../errors.ts";

// This module is invoked only against the isolated market database.
sharp.concurrency(1);
sharp.cache({ memory: 16, files: 0, items: 16 });
const MAX_SOURCE = 12 * 1024 * 1024;
const LOCAL_IMAGE = /^\/api\/medicine-market\/images\/([a-f0-9-]{36})$/;
// Only two persistent files: bounded main WebP and icon. The preview name
// remains an HTTP/schema compatibility alias, never a third local file.
export type ImageVariant = "icon" | "preview" | "main";
export type ImageVariants = {
  icon: Buffer; preview: Buffer;
  iconWidth: number; iconHeight: number;
  previewWidth: number; previewHeight: number; sourceBytes: number;
};
export const imageSourceKey = (source: string) => createHash("sha256").update(source).digest("hex");
let transformations = 0;

export const agentShareImageWidth = 1200;
export const agentShareImageHeight = 630;

export async function buildAgentShareImage(bytes: Buffer): Promise<Buffer> {
  if (!bytes.length || bytes.length > MAX_SOURCE)
    throw new HttpError(400, "image_size", "حجم الصورة غير مدعوم");
  if (transformations >= 2)
    throw new HttpError(429, "image_busy", "تجهيز الصور مشغول؛ أعد المحاولة");
  transformations++;
  try {
    const margin = 48;
    const background = "#ffffff";
    return await sharp(bytes, { limitInputPixels: 30_000_000, pages: 1 })
      .rotate().flatten({ background })
      .resize(agentShareImageWidth - 2 * margin, agentShareImageHeight - 2 * margin, { fit: "contain", background })
      .extend({ top: margin, bottom: margin, left: margin, right: margin, background })
      .webp({ quality: 80, effort: 3 }).timeout({ seconds: 2 }).toBuffer();
  } catch {
    throw new HttpError(400, "image_decode", "تعذر تجهيز صورة المشاركة");
  } finally { transformations--; }
}

/** Only exterior white/near-white pixels are expendable; keep every darker pixel
 * and a small safety margin, including isolated marks near the image edge. */
async function exteriorWhitespaceBounds(bytes: Buffer, buttonClickProduct = false) {
  const { data, info } = await sharp(bytes, { limitInputPixels: 30_000_000, animated: false, pages: 1 })
    .rotate().toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let left = info.width, top = info.height, right = -1, bottom = -1;
  const rowLeft = buttonClickProduct ? new Int32Array(info.height).fill(info.width) : null;
  const rowRight = buttonClickProduct ? new Int32Array(info.height).fill(-1) : null;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const at = (y * info.width + x) * 4, alpha = data[at + 3]!;
      // Composite transparent pixels on white for the blank-margin test only.
      const visible = Math.min(data[at]!, data[at + 1]!, data[at + 2]!) * alpha +
        255 * (255 - alpha) < 240 * 255;
      if (!visible) continue;
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      if (rowLeft && rowRight) {
        rowLeft[y] = Math.min(rowLeft[y]!, x);
        rowRight[y] = Math.max(rowRight[y]!, x);
      }
    }
  }
  if (right < left || bottom < top) return null; // Entirely blank: preserve it.
  // Button Click originals can contain a small, detached lower-right brand
  // stamp beneath a white horizontal gutter. Exclude only that isolated
  // corner band; preserve all marks within the product and ambiguous layouts.
  if (rowLeft && rowRight) {
    const contentWidth = right - left + 1, contentHeight = bottom - top + 1;
    const minGap = Math.max(4, Math.ceil(contentHeight * 0.015));
    let best: { left: number; right: number; bottom: number; gap: number } | null = null;
    let next = bottom;
    let tailLeft = rowLeft[bottom]!, tailRight = rowRight[bottom]!;
    for (let y = bottom - 1; y >= top; y--) {
      if (rowRight[y]! < 0) continue;
      const gap = next - y - 1;
      const tailWidth = tailRight - tailLeft + 1;
      const tailHeight = bottom - next + 1;
      if (gap >= minGap &&
          next >= top + contentHeight * 0.72 &&
          tailLeft >= left + contentWidth * 0.62 &&
          tailRight >= left + contentWidth * 0.86 &&
          tailWidth <= contentWidth * 0.29 &&
          tailHeight <= contentHeight * 0.18 &&
          tailWidth >= contentWidth * 0.035 &&
          y - top + 1 >= contentHeight * 0.22) {
        let productLeft = info.width, productRight = -1;
        for (let yy = top; yy <= y; yy++) {
          productLeft = Math.min(productLeft, rowLeft[yy]!);
          productRight = Math.max(productRight, rowRight[yy]!);
        }
        if (productRight - productLeft + 1 >= tailWidth * 1.5 &&
            (!best || gap > best.gap)) {
          best = { left: productLeft, right: productRight, bottom: y, gap };
        }
      }
      tailLeft = Math.min(tailLeft, rowLeft[y]!);
      tailRight = Math.max(tailRight, rowRight[y]!);
      next = y;
    }
    if (best) {
      left = best.left; right = best.right; bottom = best.bottom;
    }
  }
  const padding = buttonClickProduct ? 2 :
    Math.min(12, Math.max(2, Math.ceil(Math.max(right - left + 1, bottom - top + 1) * 0.02)));
  left = Math.max(0, left - padding); top = Math.max(0, top - padding);
  right = Math.min(info.width - 1, right + padding);
  bottom = Math.min(info.height - 1, bottom + padding);
  if (left === 0 && top === 0 && right === info.width - 1 && bottom === info.height - 1) return null;
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/** GIF is decoded as one still frame; metadata and the raw input are not stored. */
export async function buildMarketImageVariants(
  bytes: Buffer,
  input: { cropWhitespace?: boolean; buttonClickProduct?: boolean; agentCatalog?: boolean; medicine?: boolean } = {},
  existingIcon?: { data: Buffer; info: { width: number; height: number } },
): Promise<ImageVariants> {
  if (!bytes.length || bytes.length > MAX_SOURCE)
    throw new HttpError(400, "image_size", "حجم الصورة غير مدعوم");
  if (transformations >= 2)
    throw new HttpError(429, "image_busy", "تجهيز الصور مشغول؛ أعد المحاولة");
  transformations++;
  try {
    const options = { limitInputPixels: 30_000_000, animated: false, pages: 1 };
    const meta = await sharp(bytes, options).metadata();
    if (!["jpeg", "png", "webp", "gif", "avif", "heif"].includes(meta.format ?? ""))
      throw new HttpError(400, "image_format", "صيغة الصورة غير مدعومة");
    const crop = input.cropWhitespace ? await exteriorWhitespaceBounds(bytes, input.buttonClickProduct) : null;
    const resize = async (size: number, maximum: number, medicine = false) => {
      // Keep label details legible: reduce dimensions before using very low quality.
      const scales = medicine ? [1, 0.85, 0.7, 0.55, 0.42, 0.3, 0.2, 0.12, 0.08] : [1, 0.8, 0.6];
      const qualities = medicine ? [82, 70, 58] : [82, 70, 56, 42, 28];
      for (const scale of scales) {
        for (const quality of qualities) {
          const side = Math.max(1, Math.floor(size * scale));
          const pipeline = sharp(bytes, options).rotate();
          if (crop) pipeline.extract(crop);
          const output = await pipeline
            .resize(side, side, { fit: "inside", withoutEnlargement: true })
            .webp({ quality, effort: 3 }).timeout({ seconds: 2 })
            .toBuffer({ resolveWithObject: true });
          if (output.data.length <= maximum) return output;
        }
      }
      throw new HttpError(400, "image_size", "تعذر تجهيز نسخة خفيفة للصورة");
    };
    const mainSize = input.agentCatalog ? 2100 : 1200;
    const mainBytes = input.medicine ? medicineImageMaxBytes : (input.agentCatalog ? 450 : 200) * 1024;
    // Do not recompress or enlarge old images that already meet the policy.
    const reusable = !crop && meta.format === "webp" && (meta.pages ?? 1) === 1 &&
      !!meta.width && !!meta.height && meta.width <= mainSize && meta.height <= mainSize &&
      bytes.length <= mainBytes && !meta.exif && !meta.xmp && !meta.icc && !meta.orientation;
    const longestSide = Math.max(crop?.width ?? meta.width!, crop?.height ?? meta.height!);
    const initialSide = input.medicine ? Math.min(mainSize, longestSide) : mainSize;
    const main = reusable ? { data: bytes, info: { width: meta.width!, height: meta.height! } }
      : await resize(initialSide, mainBytes, input.medicine);
    const icon = existingIcon ?? await resize(input.agentCatalog?480:64, (input.agentCatalog?64:16)*1024);
    return { icon: icon.data, preview: main.data,
      iconWidth: icon.info.width, iconHeight: icon.info.height,
      previewWidth: main.info.width, previewHeight: main.info.height,
      sourceBytes: main.data.length };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "image_decode", "تعذر قراءة الصورة أو أبعادها كبيرة جدًا");
  } finally { transformations--; }
}

/** Local main bytes live once in uploads; external cached main bytes live once here. */
export async function storeMarketImageVariants(db: Database, source: string, value: ImageVariants) {
  const localId = LOCAL_IMAGE.exec(source)?.[1] ?? null;
  if (localId) {
    // Preserve identity, moderation, card revision and ordering. Replace oversized
    // historical bytes only after a valid, bounded WebP has been generated.
    await db.query(`UPDATE market_image_uploads SET image_bytes=$2,byte_size=$3,width=$4,height=$5
      WHERE id=$1 AND (image_bytes IS DISTINCT FROM $2 OR byte_size IS DISTINCT FROM $3
        OR width IS DISTINCT FROM $4 OR height IS DISTINCT FROM $5)`,
      [localId,value.preview,value.preview.length,value.previewWidth,value.previewHeight]);
  }
  await db.query(`INSERT INTO market_image_variants
    (source_key,source_url,image_id,status,icon_bytes,preview_bytes,icon_width,icon_height,
     preview_width,preview_height,source_bytes,error_code,storage_version)
    VALUES($1,$2,$3,'ready',$4,$5,$6,$7,$8,$9,$10,'',2)
    ON CONFLICT(source_key) DO UPDATE SET status='ready',image_id=EXCLUDED.image_id,
      icon_bytes=EXCLUDED.icon_bytes,preview_bytes=EXCLUDED.preview_bytes,
      icon_width=EXCLUDED.icon_width,icon_height=EXCLUDED.icon_height,
      preview_width=EXCLUDED.preview_width,preview_height=EXCLUDED.preview_height,
      source_bytes=EXCLUDED.source_bytes,error_code='',storage_version=2,updated_at=now()`,
    [imageSourceKey(source), source, localId, value.icon, localId ? null : value.preview,
      value.iconWidth, value.iconHeight, localId ? null : value.previewWidth,
      localId ? null : value.previewHeight, value.sourceBytes]);
}

export async function readMarketImageVariant(db: Database, source: string, variant: ImageVariant): Promise<Buffer | null> {
  // The caller checks card/image visibility and source-card binding first.
  const column = variant === "icon" ? "v.icon_bytes"
    : "CASE WHEN v.image_id IS NOT NULL THEN i.image_bytes ELSE v.preview_bytes END";
  const result = await db.query(`SELECT ${column} AS bytes FROM market_image_variants v
    LEFT JOIN market_image_uploads i ON i.id=v.image_id
    WHERE v.source_key=$1 AND v.status='ready'`, [imageSourceKey(source)]);
  return result.rows[0]?.bytes ?? null;
}

/** IPv4-only pinned DNS: never fetch localhost, private networks or metadata services. */
export function isPublicImageAddress(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const octets = address.split(".").map(Number);
  const [a, b, c] = octets;
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 192 && b === 0) || (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}
export function validateExternalImageUrl(source: string): URL {
  let url: URL;
  try { url = new URL(source); } catch { throw new Error("image_source"); }
  if (url.protocol !== "https:" || url.username || url.password ||
      (url.port && url.port !== "443") || url.hostname.includes(":") ||
      url.hostname.endsWith(".") || url.hostname === "localhost" ||
      !url.hostname.includes(".") || source.length > 2000)
    throw new Error("image_source");
  if (isIP(url.hostname) && !isPublicImageAddress(url.hostname)) throw new Error("image_source");
  return url;
}
/** Narrow source used by the owner-requested Modern Pharma import. */
export function validateModernProductImageUrl(source: string): URL {
  let url: URL;
  try { url = validateExternalImageUrl(source); }
  catch { throw new HttpError(400, "image_source", "استخدم رابط صورة منتج أصلي من موقع مودرن فارما"); }
  if (url.hostname !== "modernpharmaye.com" || url.search || url.hash ||
      !/^\/upload\/products\/packs\/original\/[A-Za-z0-9_-]+\.(?:jpe?g|png|webp|gif|avif)$/i.test(url.pathname))
    throw new HttpError(400, "image_source", "استخدم رابط صورة منتج أصلي من موقع مودرن فارما");
  return url;
}
/** Owner-only import: narrowly permit original product assets, never arbitrary remote URLs. */
export const ownerProductImageUrlPattern = /^https:\/\/(?:modernpharmaye\.com\/upload\/products\/packs\/original\/[A-Za-z0-9_-]+|(?:www\.)?button-click\.com\/storage\/[0-9]+\/[A-Za-z0-9_-]+)\.(?:jpe?g|png|webp|gif|avif)$/i;
export function validateOwnerProductImageUrl(source: string): URL {
  if (!ownerProductImageUrlPattern.test(source))
    throw new HttpError(400, "image_source", "استخدم رابط صورة منتج أصلية من مودرن فارما أو ضغطة زر");
  const url = validateExternalImageUrl(source);
  if (url.hostname === "modernpharmaye.com") return validateModernProductImageUrl(source);
  if (!["button-click.com", "www.button-click.com"].includes(url.hostname) || url.search || url.hash ||
      !/^\/storage\/[0-9]+\/[A-Za-z0-9_-]+\.(?:jpe?g|png|webp|gif|avif)$/i.test(url.pathname))
    throw new HttpError(400, "image_source", "استخدم رابط صورة منتج أصلية من ضغطة زر");
  return url;
}
export async function downloadPublicImage(source: string, validateSource?: (source: string) => unknown): Promise<Buffer> {
  let current = source;
  for (let redirect = 0; redirect < 4; redirect++) {
    validateSource?.(current); // Re-apply narrow source rules before every redirect request.
    const url = validateExternalImageUrl(current);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const addresses = await Promise.race([
      lookup(url.hostname, { all: true, family: 4 }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("image_dns")), 3000); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (!addresses.length || addresses.some(entry => !isPublicImageAddress(entry.address)))
      throw new Error("image_source");
    const address = addresses[0].address;
    const response = await new Promise<{ bytes?: Buffer; location?: string }>((resolve, reject) => {
      const req = request(url, { method: "GET", family: 4,
        // Keep the original hostname for TLS/SNI, but connect only to the checked IP.
        lookup: (_hostname, _options, callback) => callback(null, address, 4),
        headers: { Accept: "image/webp,image/png,image/jpeg,image/gif,image/avif", "User-Agent": "Alraesy-Market-Image-Variants/1.0" },
      }, res => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          const location = new URL(res.headers.location, url).href;
          res.resume(); resolve({ location }); return;
        }
        if (status !== 200 || !/^image\/(?:webp|png|jpeg|gif|avif)(?:;|$)/i.test(res.headers["content-type"] ?? "") ||
            Number(res.headers["content-length"] ?? 0) > MAX_SOURCE) {
          res.resume(); reject(new Error("image_http")); return;
        }
        const parts: Buffer[] = []; let size = 0;
        res.on("data", (part: Buffer) => {
          size += part.length;
          if (size > MAX_SOURCE) { req.destroy(new Error("image_size")); return; }
          parts.push(part);
        });
        res.on("error", reject);
        res.on("end", () => resolve({ bytes: Buffer.concat(parts) }));
      });
      const timeout = setTimeout(() => req.destroy(new Error("image_timeout")), 6000);
      req.on("close", () => clearTimeout(timeout));
      req.on("error", reject); req.end();
    });
    if (response.bytes) return response.bytes;
    if (!response.location) throw new Error("image_http");
    current = response.location;
  }
  throw new Error("image_redirects");
}

// Include historical and pending local uploads too, not only current card photos.
const sourcesSql = `SELECT DISTINCT ON (source_url) card_id,source_url,is_medicine,upload_id
  FROM (
    SELECT i.card_id,'/api/medicine-market/images/'||i.id::text AS source_url,
      c.kind='medicine' AS is_medicine,i.id AS upload_id
      FROM market_image_uploads i JOIN medicine_market_cards c ON c.id=i.card_id
      WHERE c.kind<>'composition'
    UNION ALL
    SELECT c.id AS card_id,COALESCE(NULLIF(c.data->>'image',''),NULLIF(c.data->>'imageUrl','')),
      c.kind='medicine',NULL::uuid FROM medicine_market_cards c WHERE c.kind<>'composition'
  ) all_sources WHERE source_url IS NOT NULL
  ORDER BY source_url,upload_id NULLS LAST,is_medicine DESC,card_id`;
// Classify a local file by its owning card, including uploads no longer displayed.
const imageSourceJoins = `FROM sources s LEFT JOIN market_image_variants v ON v.source_url=s.source_url
  LEFT JOIN market_image_uploads i ON i.id=s.upload_id`;
const mainLength = "COALESCE(octet_length(i.image_bytes),octet_length(v.preview_bytes),0)";
const oversizedMedicine = `(s.is_medicine AND ${mainLength}>${medicineImageMaxBytes})`;
const needsUpdate = `(v.source_key IS NULL OR (v.status='ready' AND
  (v.storage_version<2 OR ${oversizedMedicine} OR (s.upload_id IS NOT NULL AND v.preview_bytes IS NOT NULL))))`;
type BackfillState = { running: boolean; processed: number; ready: number; failed: number; lastError: string | null };
const jobs = new WeakMap<Pool, BackfillState>();

export async function marketImageBackfillStatus(pool: Pool) {
  const counts = (await pool.query(`WITH sources AS (${sourcesSql})
    SELECT count(*)::integer AS total,
      count(*) FILTER(WHERE v.status='ready' AND NOT ${needsUpdate})::integer AS ready,
      count(*) FILTER(WHERE v.status='error')::integer AS failed,
      count(*) FILTER(WHERE ${needsUpdate})::integer AS pending,
      count(*) FILTER(WHERE ${oversizedMedicine})::integer AS "oversizedMedicine",
      COALESCE(sum(octet_length(v.icon_bytes)),0)::text AS "iconBytes",
      COALESCE(sum(octet_length(v.preview_bytes)) FILTER(WHERE v.image_id IS NOT NULL),0)::text AS "previewBytes",
      COALESCE(sum(${mainLength}),0)::text AS "mainBytes",
      COALESCE(sum(v.source_bytes),0)::text AS "sourceBytes"
    ${imageSourceJoins}`)).rows[0];
  const failures = (await pool.query(`WITH sources AS (${sourcesSql})
    SELECT s.card_id AS "cardId",c.name,v.error_code AS "reason"
    FROM sources s JOIN market_image_variants v ON v.source_url=s.source_url AND v.status='error'
    JOIN medicine_market_cards c ON c.id=s.card_id ORDER BY s.card_id LIMIT 30`)).rows;
  return { ...counts, running: jobs.get(pool)?.running ?? false,
    run: jobs.get(pool) ?? null, failures, iconMaxSide: 64, iconMaxBytes: 16384,
    mainMaxSide: 1200, mainMaxBytes: 204800, medicineMaxBytes: medicineImageMaxBytes, storedCopies: 2, policyVersion: 3 };
}

/** One sequential, owner-triggered pass; saved successes survive process restarts. */
export function startMarketImageBackfill(pool: Pool, retryFailed = false) {
  if (jobs.get(pool)?.running) return false;
  const state: BackfillState = { running: true, processed: 0, ready: 0, failed: 0, lastError: null };
  jobs.set(pool, state);
  void (async () => {
    const db = await pool.connect(); let locked = false;
    try {
      locked = Boolean((await db.query("SELECT pg_try_advisory_lock(hashtext('market-image-variants-v1')) AS locked")).rows[0].locked);
      if (!locked) return;
      let after = "";
      for (;;) {
        const batch = (await db.query(`WITH sources AS (${sourcesSql})
          SELECT s.*,v.status,v.storage_version,v.icon_bytes,v.icon_width,v.icon_height,
            CASE WHEN s.upload_id IS NULL AND v.storage_version=2 THEN v.preview_bytes END AS cached_main
          ${imageSourceJoins}
          WHERE s.source_url>$1 AND (${needsUpdate} OR ($2 AND v.status='error'))
          ORDER BY s.source_url LIMIT 20`, [after, retryFailed])).rows;
        if (!batch.length) break;
        for (const entry of batch) {
          after = String(entry.source_url); const source = after;
          try {
            const localId = LOCAL_IMAGE.exec(source)?.[1];
            const bytes: Buffer | undefined = localId
              ? (await db.query("SELECT image_bytes FROM market_image_uploads WHERE id=$1 AND card_id=$2", [localId, entry.card_id])).rows[0]?.image_bytes
              : entry.cached_main ?? await downloadPublicImage(source);
            if (!bytes) throw new Error("image_missing");
            const icon = entry.status === "ready" && entry.storage_version === 2 && entry.icon_bytes
              ? { data: entry.icon_bytes, info: { width: entry.icon_width, height: entry.icon_height } } : undefined;
            const variants = await buildMarketImageVariants(bytes, { medicine: entry.is_medicine }, icon);
            await db.query("BEGIN");
            try {
              await storeMarketImageVariants(db, source, variants);
              await db.query("COMMIT");
            } catch (error) {
              await db.query("ROLLBACK");
              throw error;
            }
            state.ready++;
          } catch (cause) {
            const message = cause instanceof HttpError ? cause.code : cause instanceof Error ? cause.message : "image_error";
            const reason = /^image_[a-z_]+$/.test(message) ? message : "image_error";
            // Never store raw exception strings, remote bodies or a deleted private image.
            await db.query(`INSERT INTO market_image_variants(source_key,source_url,status,error_code)
              VALUES($1,$2,'error',$3) ON CONFLICT(source_key) DO UPDATE
              SET error_code=EXCLUDED.error_code,updated_at=now() WHERE market_image_variants.status<>'ready'`,
              [imageSourceKey(source), source, reason]);
            state.failed++;
          }
          state.processed++;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      }
    } finally {
      if (locked) await db.query("SELECT pg_advisory_unlock(hashtext('market-image-variants-v1'))").catch(() => undefined);
      db.release();
    }
  })().catch(() => { state.lastError = "image_backfill_interrupted"; })
    .finally(() => { state.running = false; });
  return true;
}
