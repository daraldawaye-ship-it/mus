import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { marketGatewayOptions } from "./gateway.ts";
import { signMarketRequest } from "./transport.ts";

export const marketImportancePharmacyPath = "/api/internal/market-importance/pharmacy";
export const marketImportancePharmacySchema = z.object({
  cardIds: z.array(z.number().int().positive().max(2147483647)).max(100000),
  takenAt: z.iso.datetime(),
}).strict();

export function startMarketImportanceRefresh(pool: Pool) {
  let stopped = false;
  let timer: NodeJS.Timeout;
  async function tick() {
    let delay = 2500;
    try {
      const {rows} = await pool.query("SELECT market_importance_refresh(96) AS done");
      if (rows[0].done > 0) delay = 500;
    } catch (error) {
      console.error("MARKET_IMPORTANCE_REFRESH_FAILED", (error as {code?: string}).code ?? "internal");
      delay = 10000;
    }
    if (!stopped) timer = setTimeout(tick, delay);
  }
  timer = setTimeout(tick, 1000);
  return () => { stopped = true; clearTimeout(timer); };
}

/** Sync only destination IDs from Dar Al-Dawa. No inventory data or user data. */
export function startMarketImportancePharmacySync(pool: Pool) {
  const options = marketGatewayOptions();
  if (!options) return () => {};
  let stopped = false;
  let timer: NodeJS.Timeout;
  let lastHash = "", lastSent = 0;
  const abort = new AbortController();
  async function tick() {
    try {
      const {rows:[result]} = await pool.query<{ids:number[]; taken_at:Date}>(`
        SELECT COALESCE(array_agg(DISTINCT market_card_id ORDER BY market_card_id),ARRAY[]::int[]) ids,
          statement_timestamp() AS taken_at FROM items
        WHERE company_id=2 AND market_card_id>0
      `);
      const hash = createHash("sha256").update(JSON.stringify(result.ids)).digest("hex");
      if (hash !== lastHash || Date.now() - lastSent >= 900000) {
        const body = JSON.stringify({ cardIds: result.ids, takenAt: result.taken_at.toISOString() });
        const response = await fetch(new URL(marketImportancePharmacyPath,options!.url),{
          method:"POST",body,redirect:"error",
          headers:{...signMarketRequest(options!.secret,"POST",marketImportancePharmacyPath,null,[],body),"content-type":"application/json"},
          signal:AbortSignal.any([AbortSignal.timeout(4000),abort.signal]),
        });
        if (!response.ok) throw new Error("snapshot rejected");
        await response.body?.cancel();
        lastHash=hash; lastSent=Date.now();
      }
    } catch {
      if (!stopped) console.error("MARKET_IMPORTANCE_PHARMACY_SYNC_FAILED");
    }
    if (!stopped) timer = setTimeout(tick,30000);
  }
  timer=setTimeout(tick,5000);
  return () => { stopped=true; abort.abort(); clearTimeout(timer); };
}
