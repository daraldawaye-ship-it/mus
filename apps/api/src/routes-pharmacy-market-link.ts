import { Router } from "express";
import { acceptsGenericMarketAgent, acceptsGenericMarketManufacturer } from "../../../packages/contracts/src/medicine-market.ts";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { handler, parse } from "./http.ts";
import { HttpError } from "./errors.ts";
import { ownerOnly } from "./policies/access.ts";
import { mutateMaster } from "./services/masters.ts";
import { audit } from "./services/audit.ts";
import { type MarketGatewayOptions } from "./market/gateway.ts";
import { signMarketRequest } from "./market/transport.ts";
import { barcodeDigest, titleDigest, clearlyNotDrug, findPharmacyLinkMatches, internalMatchPath, matchesSchema } from "./market/pharmacy-link-matches.ts";

export const pharmacyMarketLinkPath = "/companies/:companyId/items/legacy-sales-market-link";
export const pharmacyMarketLinkSchema = z.object({
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(60).default(30),
  dryRun: z.boolean().default(true),
}).strict();

export const pharmacyGenericLinkPath = "/companies/:companyId/items/:itemId/generic-market-link";
const positiveId = z.number().int().min(1).max(2147483647);
export const pharmacyGenericLinkSchema = z.object({
  legacyId:z.string().trim().min(1).max(100),
  marketCardId:positiveId,
  compositionId:positiveId,
  expectedMarketCardId:positiveId.nullable(),
  expectedRevision:positiveId,
}).strict();

const genericProofCard = z.object({
  id:positiveId,kind:z.string(),name:z.string(),status:z.string(),archived:z.boolean(),
  data:z.record(z.string(),z.unknown()),
});
type ProofCard = z.infer<typeof genericProofCard>;
export function verifiedGenericTarget(card:ProofCard, comp:ProofCard, cardId:number, compositionId:number) {
  const usable = (x:ProofCard) => x.status==="published" && !x.archived;
  const ref = (v:unknown,id:number) => v===id || v===String(id);
  return usable(card) && usable(comp) && card.id===cardId && comp.id===compositionId &&
    card.kind==="medicine" && comp.kind==="composition" &&
    ref(card.data.compositionId,compositionId) && ref(comp.data.genericMedicineId,cardId) &&
    acceptsGenericMarketAgent(card.data.agentId) && acceptsGenericMarketManufacturer(card.data.manufacturerId);
}

const company = 2; // Dar Aldawa; the only company with this historical provenance.
type Candidate = { id: number; revision: number; market_card_id: number | null; keys: Array<string | null> };

const drugForm = "('اقراص','كبسول','امبول','فيال','فوار')";
const safeUnclassified = `i.product_form IN ${drugForm}
  AND NOT ${clearlyNotDrug("i.name")} AND NOT ${clearlyNotDrug("i.english_name")}
  AND COALESCE(${titleDigest("i.name")},${titleDigest("i.english_name")}) IS NOT NULL`;
const classificationEligible = `(f.classification='medicine' OR (f.classification IS NULL
  AND ${safeUnclassified}))`;

export async function rankPharmacyItems(db: PoolClient, offset: number, limit: number) {
  const source = await db.query<{count: number}>(`
    SELECT count(*)::int AS count FROM company_item_previous_year_sale_times
    WHERE company_id=$1 AND sale_times>0`, [company]);
  const rows = await db.query<Candidate>(`
    SELECT i.id,i.revision,i.market_card_id,
      ARRAY[CASE WHEN f.classification='medicine' THEN ${barcodeDigest("i.barcode")} END,
        ${titleDigest("i.name")},${titleDigest("i.english_name")}] AS keys
    FROM company_item_previous_year_sale_times previous JOIN items i
      ON i.company_id=previous.company_id AND i.legacy_id=previous.legacy_id AND i.active
    LEFT JOIN item_compositions f ON f.id=i.composition_id AND f.company_id=i.company_id
    WHERE previous.company_id=$1 AND previous.sale_times>0
      AND (f.id IS NULL OR f.active)
      AND ${classificationEligible}
    ORDER BY previous.sale_times DESC,i.code ASC,i.id ASC LIMIT $2 OFFSET $3`, [company,limit+1,offset]);
  return { sourceItems: source.rows[0]!.count, candidates: rows.rows.slice(0,limit), hasMore: rows.rows.length>limit };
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
  router.post(pharmacyGenericLinkPath, handler(async (req,res) => {
    const itemId=parse(z.coerce.number().int().min(1).max(2147483647),req.params.itemId);
    const input=parse(pharmacyGenericLinkSchema,req.body);
    const result=await mutateMaster(pool,req,"items.manage",async(client,user,companyId)=>{
      ownerOnly(user);
      if(user.suspended || req.auth?.visitorOnly || companyId!==company)
        throw new HttpError(403,"forbidden","الربط مخصص لمالك صيدلية دار الدواء");
      if(!market) throw new HttpError(503,"market_unavailable","تعذر التحقق من الصنف العام");
      const readProof=async(id:number)=>{
        const path="/api/medicine-market/cards/"+id;
        const reply=await fetch(new URL(path,market.url),{method:"GET",redirect:"error",
          signal:AbortSignal.timeout(3600),headers:signMarketRequest(market.secret,"GET",path,user,[],"")});
        if(!reply.ok) throw new Error("market_link_proof");
        return z.object({card:genericProofCard}).parse(await reply.json()).card;
      };
      let card:ProofCard, comp:ProofCard;
      try { [card,comp]=await Promise.all([readProof(input.marketCardId),readProof(input.compositionId)]); }
      catch { throw new HttpError(503,"market_unavailable","تعذرت قراءة علاقة الصنف العام في السوق؛ لم يُحفظ شيء."); }
      if(!verifiedGenericTarget(card,comp,input.marketCardId,input.compositionId))
        throw new HttpError(409,"generic_market_target_changed","الصنف ليس تعريفًا عامًا منشورًا لهذا التركيب.");
      await client.query("SET LOCAL lock_timeout='600ms'");
      const old=(await client.query<{id:number;revision:number;market_card_id:number|null}>(
        "SELECT id,revision,market_card_id FROM items WHERE id=$1 AND company_id=$2 AND legacy_id=$3 AND active FOR UPDATE",
        [itemId,companyId,input.legacyId],
      )).rows[0];
      if(!old) throw new HttpError(404,"item_not_found","لم يُطابق المعرّف القديم صنفًا نشطًا في دار الدواء.");
      if(old.market_card_id===card.id) return {itemId,marketCardId:card.id,revision:old.revision,changed:false};
      if(old.revision!==input.expectedRevision || old.market_card_id!==input.expectedMarketCardId)
        throw new HttpError(409,"item_changed","تغير صنف الصيدلية أو رابطه منذ آخر قراءة.");
      const saved=(await client.query<{revision:number}>(
        "UPDATE items SET market_card_id=$1,revision=revision+1,updated_at=clock_timestamp() WHERE id=$2 AND company_id=$3 RETURNING revision",
        [card.id,itemId,companyId],
      )).rows[0]!;
      await audit(client,user,"item.field.update","item",itemId,
        {field:"marketCardId",label:"معرف صنف السوق",value:old.market_card_id},
        {field:"marketCardId",label:"معرف صنف السوق",value:card.id},companyId);
      return {itemId,marketCardId:card.id,revision:saved.revision,changed:true};
    });
    res.set("Cache-Control","no-store").json(result);
  }));
  router.post(pharmacyMarketLinkPath, handler(async (req,res) => {
    const input = parse(pharmacyMarketLinkSchema,req.body);
    const result = await mutateMaster(pool,req,"items.manage",async (client,user,companyId) => {
      ownerOnly(user);
      if (user.suspended || req.auth?.visitorOnly || companyId !== company)
        throw new HttpError(403,"forbidden","عملية الربط مخصصة لمالك صيدلية دار الدواء");
      await client.query("SET LOCAL statement_timeout='7500ms'");
      await client.query("SET LOCAL lock_timeout='600ms'");
      const {sourceItems,candidates,hasMore} = await rankPharmacyItems(client,input.offset,input.limit);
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
      } else if (keys.length) found = await findPharmacyLinkMatches(client,keys,false);
      const matches = new Map(found.matches.map(m => [m.key,m.cardId]));
      let matched = 0, linked = 0, conflicts = 0, unresolved = 0;
      for (const row of open) {
        const card = uniquePharmacyCard(row.keys,matches);
        if (card == null) { unresolved++; continue; }
        matched++;
        if (input.dryRun) continue;
        const saved = await client.query(`UPDATE items i SET market_card_id=$1,revision=revision+1,
          updated_at=clock_timestamp() WHERE company_id=$2 AND id=$3 AND revision=$4
          AND active AND market_card_id IS NULL AND EXISTS (
            SELECT 1 FROM (SELECT 1) seed LEFT JOIN item_compositions f
              ON f.company_id=i.company_id AND f.id=i.composition_id
            WHERE (f.id IS NULL OR f.active) AND ${classificationEligible}
          ) RETURNING id`, [card,company,row.id,row.revision]);
        if (!saved.rowCount) { conflicts++; continue; }
        await audit(client,user,"item.field.update","item",row.id,
          {field:"marketCardId",label:"معرف صنف السوق",value:null},
          {field:"marketCardId",label:"معرف صنف السوق",value:card},company);
        linked++;
      }
      return {status:sourceItems===0?"no_source_items":hasMore?"more_batches":"last_batch",
        dryRun:input.dryRun,sourceItems,
        scanned:candidates.length,alreadyLinked:candidates.length-open.length,matched,linked,unresolved,conflicts,
        nextOffset:input.offset+candidates.length,hasMore};
    });
    res.set("Cache-Control","no-store").json(result);
  }));
  return router;
}
