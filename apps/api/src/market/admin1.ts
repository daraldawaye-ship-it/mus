import type { User } from "../../../../packages/contracts/src/index.ts";
import type { Database } from "../db.ts";

// Read the site-wide trait, not a similarly named company position or the legacy role.
export async function hasMarketAdmin1(db: Database, user: User) {
  if (user.owner || user.suspended || user.archived) return false;
  const result = await db.query<{ allowed: boolean }>(
    "SELECT 'admin1'=ANY(traits) AS allowed FROM user_site_traits WHERE user_id=$1", [user.id],
  );
  return result.rows[0]?.allowed === true;
}
