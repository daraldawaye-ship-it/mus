import { Router, type Request } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction, type Database } from "../db.ts";
import { deny, HttpError, missing } from "../errors.ts";
import { handler, id, parse } from "../http.ts";
import type { MarketViewer } from "./transport.ts";

export const ownerMarketCardNotesPath = "/medicine-market/cards/:cardId/administrative-notes";
export const ownerMarketCardBumpPath = "/medicine-market/cards/:cardId/bump";
export const ownerMarketCardNotesSchema = z.object({
  notes: z.string().max(5000),
  expectedRevision: z.number().int().min(0).max(2147483646),
}).strict();
type Viewer=(db:Database,req:Request)=>Promise<MarketViewer|null>;
type Enabled=(db:Database,req:Request)=>Promise<void>;
type Notes={notes:string;revision:number};

export function ownerMarketCardNotesRoutes(pool:Pool,viewer:Viewer,enabled:Enabled) {
  const router=Router();
  const authorize=async (req:Request)=>{
    const u=await viewer(pool,req);
    if(!u?.owner||u.suspended||u.archived||req.auth?.visitorOnly)deny();
    await enabled(pool,req);
    return {owner:u.id,card:id(req.params.cardId)};
  };
  router.get(ownerMarketCardNotesPath,handler(async(req,res)=>{
    res.set("Cache-Control","private, no-store").vary("Cookie");
    const {card,owner}=await authorize(req);
    const result=await pool.query<Notes>(
      `SELECT COALESCE(n.notes,'') AS notes,COALESCE(n.revision,0) AS revision
       FROM medicine_market_cards c LEFT JOIN market_owner_card_notes n ON n.card_id=c.id AND n.owner_id=$2
       WHERE c.id=$1`,[card,owner]);
    if(!result.rows[0])missing();
    res.json(result.rows[0]);
  }));
  router.patch(ownerMarketCardNotesPath,handler(async(req,res)=>{
    res.set("Cache-Control","private, no-store").vary("Cookie");
    const {card,owner}=await authorize(req);
    const {notes,expectedRevision}=parse(ownerMarketCardNotesSchema,req.body);
    const result=await transaction(pool,async db=>{
      // Consistent lock order even for the first note, without touching the public card.
      if(!(await db.query("SELECT id FROM medicine_market_cards WHERE id=$1 FOR NO KEY UPDATE",[card])).rowCount)missing();
      const old=(await db.query<Notes>("SELECT notes,revision FROM market_owner_card_notes WHERE card_id=$1 AND owner_id=$2",[card,owner])).rows[0]??{notes:"",revision:0};
      if(old.revision!==expectedRevision)throw new HttpError(409,"administrative_notes_conflict","تغيّرت الملاحظات الإدارية؛ اقرأ أحدث نسخة قبل إعادة الحفظ.");
      if(old.notes===notes)return old;
      const next=(await db.query<Notes>(
        `INSERT INTO market_owner_card_notes (card_id,owner_id,notes,revision) VALUES ($1,$2,$3,$4)
         ON CONFLICT (card_id,owner_id) DO UPDATE SET notes=EXCLUDED.notes,revision=EXCLUDED.revision,updated_at=clock_timestamp()
         RETURNING notes,revision`,[card,owner,notes,old.revision+1])).rows[0];
      return next;
    });
    // Never add note contents to shared audit events or contribution history.
    res.json(result);
  }));
  router.post(ownerMarketCardBumpPath,handler(async(req,res)=>{
    res.set("Cache-Control","private, no-store").vary("Cookie");
    const {card}=await authorize(req);
    // Raising a card is not a content edit; leave data, notes and revision alone.
    const next=(await pool.query<{updated_at:Date}>(
      "UPDATE medicine_market_cards SET updated_at=clock_timestamp() WHERE id=$1 RETURNING updated_at",
      [card])).rows[0];
    if(!next)missing();
    res.json({id:card,updatedAt:next.updated_at});
  }));
  return router;
}
