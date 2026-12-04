import { medicineImageMaxBytes as maxMainBytes } from "../../../../packages/contracts/src/medicine-image-limits.ts";
import { z } from "zod";
import type { Database } from "../db.ts";

export const pharmacyImageSourcePath = "/api/internal/pharmacy-item-image-sources";
const itemImageBatchSize = 10;
const maxIconBytes = 16384;
export const imageIds = z.array(z.number().int().min(1).max(2147483647)).min(1).max(itemImageBatchSize);
export const imageSourceRequest = z.object({ cardIds: imageIds }).strict();
const missingStatus = z.enum(["no_image", "shared_source", "source_mismatch", "variants_unavailable", "too_large"]);
type MissingStatus = z.infer<typeof missingStatus>;
const unavailable = z.object({ cardId: z.number().int().positive(), status: missingStatus });
const ready = z.object({
  cardId: z.number().int().positive(), cardRevision: z.number().int().positive(), status: z.literal("ready"),
  sourceKey: z.string().regex(/^[a-f0-9]{64}$/),
  main: z.string().max(Math.ceil(maxMainBytes / 3) * 4), icon: z.string().max(Math.ceil(maxIconBytes / 3) * 4),
});
export const imageSourceResponse = z.object({ sources: z.array(z.union([ready, unavailable])).max(itemImageBatchSize) });
export type ReadyImage = z.infer<typeof ready>;
export function validImage(bytes: Buffer, icon: boolean): boolean {
  return bytes.length >= 12 && bytes.length <= (icon ? maxIconBytes : maxMainBytes) &&
    bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
}

// Keep the dose and package numbers, including Arabic/Persian digits. The
// expressions are built from the fixed card columns below, never API input.
function cardNumbers(alias: string, field: string) {
  return `NULLIF(trim(both ' ' from regexp_replace(translate(COALESCE(${alias}.${field},''),
    '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹','01234567890123456789'),'[^0-9]+',' ','g')),'')`;
}
function differentNumbers(field: string) {
  return `COALESCE(${cardNumbers("t",field)} <> ${cardNumbers("other",field)},false)`;
}

// Read both renditions from the same published card and MVCC snapshot. A local
// upload belongs to its original card. An external URL has no owner, so a
// URL shared by distinct presentations needs review unless both records identify the same pack.
export async function pharmacyImageSources(db: Database, cardIds: number[]) {
  const result = await db.query<{
    id: number; revision: number; source_key: string; status: "ready" | MissingStatus;
    main: Buffer | null; icon: Buffer | null;
  }>(`
    WITH targets AS (
      SELECT id,revision,name,data,COALESCE(data->>'image',data->>'imageUrl') AS source
      FROM medicine_market_cards WHERE id=ANY($1::int[]) AND kind='medicine' AND status='published' AND NOT archived
    ), external_cards AS MATERIALIZED (
      SELECT id,name,data,COALESCE(data->>'image',data->>'imageUrl') AS source
      FROM medicine_market_cards WHERE kind='medicine' AND status='published' AND NOT archived
        AND COALESCE(data->>'image',data->>'imageUrl') IN
          (SELECT source FROM targets WHERE source LIKE 'https://%' OR source LIKE 'http://%')
    ), candidates AS (
      SELECT t.*,v.source_key,v.status AS variant_status,v.image_id,u.card_id AS upload_owner,
        CASE WHEN v.image_id IS NULL THEN v.preview_bytes ELSE u.image_bytes END AS main,v.icon_bytes AS icon,
        CASE WHEN t.source LIKE 'https://%' OR t.source LIKE 'http://%' THEN EXISTS (
          SELECT 1 FROM external_cards other WHERE other.id<>t.id AND other.source=t.source
            AND (NOT (
              (COALESCE(t.data->>'barcode','') ~ '^[1-9][0-9]{7,13}$' AND t.data->>'barcode'=COALESCE(other.data->>'barcode',''))
              OR (btrim(COALESCE(t.data->>'englishName',''))<>'' AND lower(btrim(t.data->>'englishName'))=lower(btrim(COALESCE(other.data->>'englishName',''))))
              OR lower(btrim(t.name))=lower(btrim(other.name))
            ) OR ${differentNumbers("name")} OR ${differentNumbers("data->>'englishName'")}
               OR (COALESCE(t.data->>'productDetails','')<>'' AND COALESCE(other.data->>'productDetails','')<>''
                  AND lower(btrim(t.data->>'productDetails'))<>lower(btrim(other.data->>'productDetails'))))
        ) ELSE false END AS shared
      FROM targets t LEFT JOIN market_image_variants v ON v.source_url=t.source AND v.storage_version>=2
      LEFT JOIN market_image_uploads u ON u.id=v.image_id
    ), checked AS (
      SELECT *, CASE
        WHEN COALESCE(source,'')='' THEN 'no_image'
        WHEN shared THEN 'shared_source'
        WHEN variant_status IS DISTINCT FROM 'ready' THEN 'variants_unavailable'
        WHEN source LIKE '/api/medicine-market/images/%' AND
          (upload_owner IS DISTINCT FROM id OR source IS DISTINCT FROM '/api/medicine-market/images/'||image_id::text) THEN 'source_mismatch'
        WHEN source NOT LIKE '/api/medicine-market/images/%' AND
          (image_id IS NOT NULL OR (source NOT LIKE 'https://%' AND source NOT LIKE 'http://%')) THEN 'source_mismatch'
        WHEN main IS NULL OR icon IS NULL THEN 'variants_unavailable'
        WHEN octet_length(main)>$2 OR octet_length(icon)>$3 THEN 'too_large'
        ELSE 'ready' END AS outcome FROM candidates
    )
    SELECT id,revision,source_key,outcome AS status,
      CASE WHEN outcome='ready' THEN main END AS main,
      CASE WHEN outcome='ready' THEN icon END AS icon FROM checked
  `, [cardIds, maxMainBytes, maxIconBytes]);
  return { sources: result.rows.map(row => {
    if (row.status !== "ready") return { cardId: row.id, status: row.status };
    const main = Buffer.from(row.main!), icon = Buffer.from(row.icon!);
    if (!validImage(main, false) || !validImage(icon, true))
      return { cardId: row.id, status: "variants_unavailable" as const };
    return { cardId: row.id, cardRevision: row.revision, sourceKey: row.source_key, status: "ready" as const,
      main: main.toString("base64"), icon: icon.toString("base64") };
  }) };
}
