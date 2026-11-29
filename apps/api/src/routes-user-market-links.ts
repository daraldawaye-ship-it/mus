import { Router, type Request } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { actor, handler, id, parse } from "./http.ts";
import { currentActor, publicAdmin } from "./policies/access.ts";
import { transaction, type Database } from "./db.ts";
import { deny, HttpError, missing } from "./errors.ts";
import { audit } from "./services/audit.ts";
import { assertRequestPagesEnabled } from "./services/pages.ts";
import { signMarketRequest } from "./market/transport.ts";
import type { MarketGatewayOptions } from "./market/gateway.ts";
import { internalUserLinkOptionsPath, marketLinkCardId, userLinkOptions, userLinkOptionsSchema, userLinkResultSchema } from "./market/user-link-options.ts";
import type { User } from "../../../packages/contracts/src/index.ts";
import { userMarketLinkSlots, type UserMarketLinkSlot, type UserMarketLinks, type UserMarketLinksSnapshot } from "../../../packages/contracts/src/user-market-links.ts";

const patchSchema = z.object({
  revision: z.number().int().min(0).max(2147483646),
  changes: z.partialRecord(z.enum(userMarketLinkSlots),marketLinkCardId.nullable()),
}).strict();
const empty = (): UserMarketLinks => ({pharmacy:null, company:null, agent:null, wholesaler:null, college:null});
const conflict = () => new HttpError(409,"conflict","تغيّر الربط. أعد تحميل الخانات قبل الحفظ.");

export function userMarketLinksRoutes(pool: Pool, market?: MarketGatewayOptions) {
  const router = Router();
  const bases = ["/profile/market-links","/users/:userId/market-links"];
  async function authorize(db: Database, req: Request, lock = false) {
    const user = await currentActor(db,actor(req),lock);
    if (user.suspended || req.auth?.visitorOnly) deny();
    const userId = req.params.userId === undefined ? user.id : id(req.params.userId);
    if (req.params.userId !== undefined) {
      publicAdmin(user);
      await assertRequestPagesEnabled(db,req,lock);
      if (userId !== user.id) {
        const target = await db.query("SELECT owner,archived FROM users WHERE id=$1",[userId]);
        if (!target.rows[0] || target.rows[0].archived) missing();
        if (target.rows[0].owner) deny("حساب مالك المنصة محمي");
      }
    }
    return {user,userId};
  }
  async function find(user: User, slot: UserMarketLinkSlot, q = "", cardId?: number) {
    const input = userLinkOptionsSchema.parse({slot,q,cardId});
    if (process.env.MARKET_MAINTENANCE === "1")
      throw new HttpError(503,"market_unavailable","السوق في صيانة مؤقتة");
    const settings = await pool.query("SELECT 1 FROM page_settings WHERE company_id IS NULL AND page_key='public.medicine-market' AND NOT enabled");
    if (settings.rowCount) deny("صفحة السوق موقوفة");
    if (!market) return userLinkOptions(pool,input);
    const body = JSON.stringify(input);
    try {
      const reply = await fetch(new URL(internalUserLinkOptionsPath,market.url),{
        method:"POST",body,redirect:"error",signal:AbortSignal.timeout(3500),
        headers:{"content-type":"application/json",...signMarketRequest(market.secret,"POST",internalUserLinkOptionsPath,user,[],body)},
      });
      if (!reply.ok) throw new Error("unavailable");
      return userLinkResultSchema.parse(await reply.json());
    } catch {
      throw new HttpError(503,"market_unavailable","تعذر الوصول إلى كروت السوق. لم تُغيّر الروابط.");
    }
  }
  async function read(db: Database, userId: number): Promise<UserMarketLinksSnapshot> {
    const {rows} = await db.query("SELECT links,revision FROM user_market_links WHERE user_id=$1",[userId]);
    const links: UserMarketLinks = {...empty(),...rows[0]?.links};
    // The first version stored agent cards in the company slot. Project them
    // into the new slot on read and retain them on the next ordinary save.
    if (!links.agent && links.company?.kind === "agent") {
      links.agent = links.company;
      links.company = null;
    }
    return {links,revision:rows[0]?.revision??0};
  }
  router.get(bases,handler(async(req,res)=>{
    const {userId} = await authorize(pool,req);
    res.json(await read(pool,userId));
  }));
  router.get(bases.map(path=>path+"/options"),handler(async(req,res)=>{
    const {user} = await authorize(pool,req);
    const {slot,q} = parse(userLinkOptionsSchema,req.query);
    res.json(await find(user,slot,q));
  }));
  router.patch(bases,handler(async(req,res)=>{
    const input = parse(patchSchema,req.body);
    const {user,userId} = await authorize(pool,req);
    const before = await read(pool,userId);
    if (before.revision !== input.revision) throw conflict();
    const next: UserMarketLinks = {...before.links};
    for (const slot of userMarketLinkSlots) {
      const selected = input.changes[slot];
      if (selected === undefined || selected === (before.links[slot]?.id??null)) continue;
      if (selected === null) {next[slot]=null;continue;}
      const {items} = await find(user,slot,"",selected);
      if (!items[0] || items[0].id !== selected)
        throw new HttpError(400,"invalid_market_card","اختر كرتًا منشورًا من النوع المطلوب");
      next[slot] = items[0];
    }
    const result = await transaction(pool,async db=>{
      const fresh = await authorize(db,req,true);
      const snapshot = await read(db,userId);
      if (snapshot.revision !== input.revision) throw conflict();
      if (userMarketLinkSlots.every(slot=>(snapshot.links[slot]?.id??null)===(next[slot]?.id??null)))
        return snapshot;
      const saved = await db.query(`INSERT INTO user_market_links(user_id,links,revision) VALUES($1,$2::jsonb,1)
        ON CONFLICT(user_id) DO UPDATE SET links=excluded.links,revision=user_market_links.revision+1,updated_at=now()
        WHERE user_market_links.revision=$3 RETURNING links,revision`,[userId,JSON.stringify(next),input.revision]);
      if (!saved.rows[0]) throw conflict();
      await audit(db,fresh.user,"user.market-links","user",userId,snapshot.links,next,null);
      return saved.rows[0] as UserMarketLinksSnapshot;
    });
    res.json(result);
  }));
  return router;
}
