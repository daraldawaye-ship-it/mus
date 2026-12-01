import { createHash, randomUUID } from "node:crypto";
import { Router, type Request } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { transaction, type Database } from "../db.ts";
import { deny, HttpError, missing } from "../errors.ts";
import { handler, id, parse } from "../http.ts";
import type { MarketViewer } from "./transport.ts";
import { marketNotModified, sendMarketRead } from "./conditional-read.ts";
import { buildMarketImageVariants } from "./image-variants.ts";

const root="/medicine-market";
export const agentCatalogPath=root+"/cards/:cardId/agent-catalog";
const maxImages=50;
export const agentCatalogUploadSchema=z.object({dataUrl:z.string().max(614424)
  .regex(/^data:image\/webp;base64,[a-zA-Z0-9+/]+={0,2}$/)}).strict();
type Viewer=(db:Database,req:Request)=>Promise<MarketViewer|null>;
type Enabled=(db:Database,req:Request)=>Promise<void>;
const canManage=(u:MarketViewer|null)=>!!u?.owner&&!u.archived&&!u.suspended;
type Visibility={status:string;archived:boolean};
type Photo={id:string;position:number};
const isPublic=(c:Visibility)=>c.status==="published"&&!c.archived;

export function agentCatalogImagesRoutes(pool:Pool,viewer:Viewer,enabled:Enabled) {
  const router=Router();
  const getAgent=async (db:Database,cardId:number,lock=false)=>{
    const row=(await db.query<Visibility>(
      "SELECT status,archived FROM medicine_market_cards WHERE id=$1 AND kind='agent'"+(lock?" FOR UPDATE":""),
      [cardId])).rows[0];
    if(!row)missing();
    return row;
  };
  router.get(agentCatalogPath,handler(async(req,res)=>{
    const user=await viewer(pool,req);
    await enabled(pool,req);
    const cardId=id(req.params.cardId),card=await getAgent(pool,cardId);
    if(!isPublic(card)&&!canManage(user))missing();
    const {rows:items}=await pool.query<Photo>(
      "SELECT id,position FROM market_agent_catalog_images WHERE agent_card_id=$1 ORDER BY position",
      [cardId]);
    sendMarketRead(req,res,{items});
  }));
  router.post(agentCatalogPath,handler(async(req,res)=>{
    const user=await viewer(pool,req);
    if(!canManage(user)||req.auth?.visitorOnly)deny();
    await enabled(pool,req);
    const cardId=id(req.params.cardId);
    await getAgent(pool,cardId);
    const input=Buffer.from(parse(agentCatalogUploadSchema,req.body).dataUrl.split(",",2)[1]!,"base64");
    if(!input.length||input.length>450*1024)throw new HttpError(413,"agent_catalog_size","حجم الصورة بعد الضغط أكبر من المسموح.");
    const hash=createHash("sha256").update(input).digest("hex");
    const find=async (db:Database)=>(await db.query<Photo>(
      "SELECT id,position FROM market_agent_catalog_images WHERE agent_card_id=$1 AND content_hash=$2",
      [cardId,hash])).rows[0];
    const previous=await find(pool);
    if(previous){res.json({item:previous});return;}
    const versions=await buildMarketImageVariants(input,{agentCatalog:true});
    const item=await transaction(pool,async db=>{
      await getAgent(db,cardId,true);
      const existing=await find(db);
      if(existing)return existing;
      const {rows:[count]}=await db.query<{last:number}>(
        "SELECT COALESCE(max(position),0)::int AS last FROM market_agent_catalog_images WHERE agent_card_id=$1",[cardId]);
      const position=(count?.last??0)+1;
      if(position>maxImages)throw new HttpError(409,"agent_catalog_limit","يمكن إضافة 50 صورة لكل وكيل.");
      return (await db.query<Photo>(`INSERT INTO market_agent_catalog_images
        (id,agent_card_id,position,content_hash,thumbnail_bytes,main_bytes)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id,position`,
        [randomUUID(),cardId,position,hash,versions.icon,versions.preview])).rows[0];
    });
    res.status(201).json({item});
  }));
  router.get(root+"/agent-catalog-images/:imageId/:size",handler(async(req,res)=>{
    const user=await viewer(pool,req);
    await enabled(pool,req);
    const imageId=parse(z.uuid(),req.params.imageId);
    const size=parse(z.enum(["thumbnail","main"]),req.params.size);
    const column=size==="thumbnail"?"thumbnail_bytes":"main_bytes";
    const {rows:[record]}=await pool.query<Visibility&{bytes:Buffer}>(`SELECT i.${column} AS bytes,c.status,c.archived
      FROM market_agent_catalog_images i JOIN medicine_market_cards c ON c.id=i.agent_card_id
      WHERE i.id=$1 AND c.kind='agent'`,[imageId]);
    if(!record||!isPublic(record)&&!canManage(user))missing();
    res.set("Cache-Control",isPublic(record)?"private, max-age=600":"private, no-store").vary("Cookie");
    res.set("Content-Security-Policy","default-src 'none'; sandbox");
    if(!marketNotModified(req,res,record.bytes))res.type("image/webp").send(record.bytes);
  }));
  return router;
}
