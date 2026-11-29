import { z } from "zod";
import type { Database } from "../db.ts";
import { userMarketLinkKinds, userMarketLinkSlots } from "../../../../packages/contracts/src/user-market-links.ts";
import { MAX_ID } from "../../../../packages/contracts/src/index.ts";

export const internalUserLinkOptionsPath = "/api/internal/user-market-link-options";
export const marketLinkCardId = z.number().int().min(1).max(MAX_ID);
export const userLinkOptionsSchema = z.object({
  slot: z.enum(userMarketLinkSlots),
  q: z.string().trim().max(120).default(""),
  cardId: marketLinkCardId.optional(),
}).strict();
export const userLinkResultSchema = z.object({
  items: z.array(z.object({id: marketLinkCardId, name: z.string(), kind: z.string()})).max(15),
}).strict();

export async function userLinkOptions(db: Database, input: z.infer<typeof userLinkOptionsSchema>) {
  const words = input.q.normalize("NFKC").toLowerCase().replace(/[أإآٱ]/g,"ا")
    .replace(/[\u064b-\u065f\u0670ـ]/g,"").replace(/ى/g,"ي").split(/\s+/).filter(Boolean).slice(0,8);
  const patterns = words.map(word => "%" + word.replace(/[\\%_]/g,"\\$&") + "%");
  const rows = await db.query(`SELECT id,kind,name FROM medicine_market_cards
    WHERE status='published' AND NOT archived AND kind=ANY($1::text[])
      AND ($2::int IS NULL OR id=$2)
      AND ($3::text=id::text OR NOT EXISTS (
        SELECT 1 FROM unnest($4::text[]) AS p(pattern)
        WHERE normalized_name NOT LIKE p.pattern
          AND coalesce(data->>'arabicSearchKey','') NOT LIKE p.pattern
          AND lower(coalesce(data->>'englishName','')) NOT LIKE p.pattern))
    ORDER BY (id::text=$3) DESC,name,id LIMIT 15`,[userMarketLinkKinds[input.slot],input.cardId??null,input.q,patterns]);
  return userLinkResultSchema.parse({items:rows.rows});
}
