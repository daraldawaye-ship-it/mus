import { Router } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { handler, parse } from "./http.ts";
import { HttpError } from "./errors.ts";
import { ownerOnly } from "./policies/access.ts";
import { mutateMaster } from "./services/masters.ts";
import { audit } from "./services/audit.ts";
import { type MarketGatewayOptions } from "./market/gateway.ts";
import { signMarketRequest } from "./market/transport.ts";
import { barcodeDigest, titleDigest, findPharmacyLinkMatches, internalMatchPath, matchesSchema } from "./market/pharmacy-link-matches.ts";

export const pharmacyMarketLinkPath = "/companies/:companyId/items/legacy-sales-market-link";
export const pharmacyMarketLinkSchema = z.object({
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(60).default(30),
  dryRun: z.boolean().default(true),
}).strict();

const company = 2; // Dar Aldawa; the only company with this historical provenance.
const source = "dar-aldawa-legacy-2026-10";
const from = "2025-11-08", through = "2026-11-07";
const sourceDay = "left(s.source_metadata->>'sourceCreatedAt',10)";
type Candidate = { id: number; revision: number; market_card_id: number | null; keys: Array<string | null> };

export async function rankPharmacyItems(db: PoolClient, offset: number, limit: number) {
  const bounds = await db.query<{invoices: number; first: string | null; last: string | null}>(`
    SELECT min(${sourceDay}) AS first,max(${sourceDay}) AS last,count(*)::int AS invoices
    FROM transaction_source_imports s JOIN invoices i
      ON i.company_id=s.company_id AND i.id=s.invoice_id
    WHERE s.company_id=$1 AND s.source_system=$2 AND s.source_kind='invoice'
      AND i.kind='sale' AND i.posted AND ${sourceDay} BETWEEN $3 AND $4
      AND ${sourceDay} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`, [company,source,from,through]);
  const rows = await db.query<Candidate>(`
    WITH invoice_items AS (
      SELECT l.item_id,i.id,sign(sum(l.smallest_quantity)) AS direction
      FROM transaction_source_imports s JOIN invoices i ON i.company_id=s.company_id AND i.id=s.invoice_id
      JOIN invoice_lines l ON l.company_id=i.company_id AND l.invoice_id=i.id
      WHERE s.company_id=$1 AND s.source_system=$2 AND s.source_kind='invoice'
        AND i.kind='sale' AND i.posted AND ${sourceDay} BETWEEN $3 AND $4
        AND ${sourceDay} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      GROUP BY l.item_id,i.id
    ), ranked AS (
      SELECT item_id,sum(direction) AS net_count FROM invoice_items
      GROUP BY item_id HAVING sum(direction)>0
    )
    SELECT i.id,i.revision,i.market_card_id,
      ARRAY[${barcodeDigest("i.barcode")},${titleDigest("i.name")},${titleDigest("i.english_name")}] AS keys
    FROM ranked r JOIN items i ON i.id=r.item_id AND i.company_id=$1 AND i.active
    JOIN item_compositions f ON f.id=i.composition_id AND f.company_id=i.company_id
      AND f.active AND f.classification='medicine'
    ORDER BY r.net_count DESC,i.id ASC LIMIT $5 OFFSET $6`, [company,source,from,through,limit+1,offset]);
  return { coverage: bounds.rows[0]!, candidates: rows.rows.slice(0,limit), hasMore: rows.rows.length>limit };
}

export function uniquePharmacyCard(keys: Array<string | null>, matches: Map<string, number | null>) {
  const ids = new Set<number>();
  for (const key of keys) {
    if (!key || !matches.has(key)) continue;
    const id = matches.get(key);
    if (id == null) return null; // Ambiguous on any independently valid identity.
    ids.add(id);
  }
  return ids.size === 1 ? [...ids][0]! : null;
}

export function pharmacyMarketLinkRoutes(pool: Pool, market?: MarketGatewayOptions) {
  const router = Router();
  router.post(pharmacyMarketLinkPath, handler(async (req,res) => {
    const input = parse(pharmacyMarketLinkSchema,req.body);
    const result = await mutateMaster(pool,req,"items.manage",async (client,user,companyId) => {
      ownerOnly(user);
      if (user.suspended || req.auth?.visitorOnly || companyId !== company)
        throw new HttpError(403,"forbidden","عملية الربط مخصصة لمالك صيدلية دار الدواء");
      await client.query("SET LOCAL statement_timeout='7500ms'");
      await client.query("SET LOCAL lock_timeout='600ms'");
      const {coverage,candidates,hasMore} = await rankPharmacyItems(client,input.offset,input.limit);
      const open = candidates.filter(row => row.market_card_id == null);
      const keys = [...new Set(open.flatMap(row => row.keys.filter((key): key is string => key !== null)))];
      let found: z.infer<typeof matchesSchema> = {matches: []};
      if (keys.length && market) {
        const body = JSON.stringify({keys});
        try {
          const reply = await fetch(new URL(internalMatchPath,market.url),{
            method:"POST",body,redirect:"error",signal:AbortSignal.timeout(4500),
            headers:{"content-type":"application/json",...signMarketRequest(market.secret,"POST",internalMatchPath,user,[],body)},
          });
          if (!reply.ok) throw new Error("unavailable");
          found = matchesSchema.parse(await reply.json());
        } catch {
          throw new HttpError(503,"market_unavailable","تعذر التحقق من بطاقات السوق؛ لم تُحفظ هذه الدفعة");
        }
      } else if (keys.length) found = await findPharmacyLinkMatches(client,keys);
      const matches = new Map(found.matches.map(m => [m.key,m.cardId]));
      let matched = 0, linked = 0, conflicts = 0, unresolved = 0;
      for (const row of open) {
        const card = uniquePharmacyCard(row.keys,matches);
        if (card == null) { unresolved++; continue; }
        matched++;
        if (input.dryRun) continue;
        const saved = await client.query(`UPDATE items SET market_card_id=$1,revision=revision+1,
          updated_at=clock_timestamp() WHERE company_id=$2 AND id=$3 AND revision=$4
          AND active AND market_card_id IS NULL AND EXISTS (SELECT 1 FROM item_compositions f
            WHERE f.company_id=items.company_id AND f.id=items.composition_id AND f.active
              AND f.classification='medicine') RETURNING id`, [card,company,row.id,row.revision]);
        if (!saved.rowCount) { conflicts++; continue; }
        await audit(client,user,"item.field.update","item",row.id,
          {field:"marketCardId",label:"معرف صنف السوق",value:null},
          {field:"marketCardId",label:"معرف صنف السوق",value:card},company);
        linked++;
      }
      return {status:coverage.invoices===0?"no_source_sales":hasMore?"more_batches":"last_batch",
        dryRun:input.dryRun,sourceInvoices:coverage.invoices,sourceCoverage:coverage.invoices===0?"empty":coverage.first===from && coverage.last===through?"reaches_window_bounds":"partial_window",
        scanned:candidates.length,alreadyLinked:candidates.length-open.length,matched,linked,unresolved,conflicts,
        nextOffset:input.offset+candidates.length,hasMore};
    });
    res.set("Cache-Control","no-store").json(result);
  }));
  return router;
}
