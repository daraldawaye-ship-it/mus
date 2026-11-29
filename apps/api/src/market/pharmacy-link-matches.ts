import { z } from "zod";
import type { Database } from "../db.ts";

export const internalMatchPath = "/api/internal/pharmacy-market-link-matches";
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const keysSchema = z.object({ keys: z.array(digest).max(180) }).strict();
export const matchesSchema = z.object({
  matches: z.array(z.object({ key: digest, cardId: z.number().int().positive().nullable() }).strict()).max(180),
}).strict();

// These expressions take server-defined SQL identifiers only. Preserve digits,
// decimal separators, dose separators, pack and form; never fuzzy-match a title.
const normalized = (column: string) => `lower(btrim(regexp_replace(translate(COALESCE(${column},''),'٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹أإآ','01234567890123456789ااا'),'[[:space:]]+',' ','g')))`;
const fingerprint = (prefix: string, value: string) => `encode(sha256(convert_to('${prefix}:'||${value},'UTF8')),'hex')`;
export const barcodeDigest = (value: string) => `CASE WHEN btrim(${value}) ~ '^[0-9]{8,14}$' AND btrim(${value}) !~ '^0+$' THEN ${fingerprint("barcode", `btrim(${value})`)} END`;
export const clearlyNotDrug = (value: string) =>
  `(${normalized(value)} ~ '(^|[^a-z])(medical supplies|health supplies|dietary supplements?|cosmetics?|syringes?|needles?|gloves?|bandages?|masks?|gauze|catheters?|test strips?)([^a-z]|$)'
     OR ${normalized(value)} ~ 'مستلزمات|مكمل غذائي|مستحضر تجميلي|قفازات|كمامات|ضمادات|شرائط فحص|سرنج|محاقن|قسطرة')`;
export const titleDigest = (value: string) => {
  const name = normalized(value);
  return `CASE WHEN ${name} ~ '[0-9][[:space:]]*(mg|mcg|mg/ml|g|iu|مجم|ملغ|ملجم|ميكروغرام|جرام|وحدة)([^a-z[:digit:]]|$)'
    AND ${name} ~ '[0-9][[:space:]]*(tablets?|capsules?|sachets?|ampoules?|vials?|اقراص|قرص|كبسول|كبسولة|اكياس|امبول|فيال)([^a-z[:digit:]]|$)'
    THEN ${fingerprint("title", name)} END`;
};

export async function findPharmacyLinkMatches(db: Database, keys: string[]) {
  if (!keys.length) return { matches: [] };
  const result = await db.query<{key: string; cardId: number | null}>(`
    SELECT candidate.key,CASE WHEN count(DISTINCT c.id)=1 THEN min(c.id) END AS "cardId"
    FROM medicine_market_cards c
    CROSS JOIN LATERAL (VALUES (${barcodeDigest("c.data->>'barcode'")}),
      (${titleDigest("c.name")}),(${titleDigest("c.data->>'englishName'")})) candidate(key)
    WHERE c.kind='medicine' AND c.status='published' AND NOT c.archived
      AND candidate.key=ANY($1::text[])
    GROUP BY candidate.key`, [keys]);
  return { matches: result.rows };
}
