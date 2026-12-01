import type { PoolClient } from "pg";
import { accountMobileHint, accountPhoneAliases, canonicalAccountMobile } from "../../../../packages/contracts/src/account-phone.ts";
import { HttpError } from "../errors.ts";

/** Validate only phone fields being added or changed; keep legacy stored data unchanged. */
export function phoneForAccountWrite(phone: string): string {
  if (!phone) return phone;
  const canonical=canonicalAccountMobile(phone);
  if (!canonical) throw new HttpError(400,"invalid_account_mobile",accountMobileHint);
  return canonical;
}

/**
 * Phone is a login lookup, not an SMS verified assertion.
 * Preserve legacy email-only users; do not silently resolve legacy duplicate
 * phone numbers to any particular account.
 */
export async function assertPhoneAvailable(
  client: PoolClient,
  phone: string,
  exceptId: number | null = null,
): Promise<void> {
  if (!phone) return;
  const occupied = await client.query(
    "SELECT 1 FROM users WHERE (phone=ANY($1::text[]) OR phone_login_key=ANY($1::text[])) AND id IS DISTINCT FROM $2 LIMIT 1",
    [accountPhoneAliases(phone), exceptId],
  );
  if (occupied.rows.length)
    throw new HttpError(
      409, "phone_in_use", "رقم الهاتف مستخدم في حساب آخر. راجع البيانات أو استخدم حسابك الحالي",
    );
}
