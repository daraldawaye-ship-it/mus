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

const marketFilter = "kind='medicine' AND status='published' AND NOT archived";
export const marketMatchExpressions = (indexed = true) => {
  const hash = indexed
    ? (prefix: string, value: string) => `market_pharmacy_link_hash('${prefix}:'||${value})`
    : fingerprint;
  return [hash("barcode", "btrim(data->>'barcode')"), hash("title", normalized("name")),
    hash("title", normalized("data->>'englishName'"))];
};
export async function findPharmacyLinkMatches(db: Database, keys: string[], indexed = true) {
  if (!keys.length) return { matches: [] };
  // Match exact indexed counterparts; dose/pack/barcode validation is already
  // done before the source hashes are formed. Separate branches let the
  // market use the corresponding partial index instead of scanning all cards.
  const lookup = marketMatchExpressions(indexed).map(expression => `
    SELECT id,${expression} AS key FROM medicine_market_cards
    WHERE ${marketFilter} AND ${expression}=ANY($1::text[])`).join(" UNION ALL ");
  const result = await db.query<{key: string; cardId: number | null}>(`
    SELECT key,CASE WHEN count(DISTINCT id)=1 THEN min(id) END AS "cardId"
    FROM (${lookup}) AS matches GROUP BY key`, [keys]);
  return { matches: result.rows };
}
