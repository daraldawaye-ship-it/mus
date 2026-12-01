export const accountMobileHint = "رقم الجوال اليمني يبدأ بـ7 ويتكوّن من 9 أرقام. لرقم من خارج اليمن، اكتب رمز الدولة.";
export function cleanAccountPhone(input: string): string {
  return input
    .replace(/[٠-٩]/g, digit => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 0x6f0))
    .replace(/[\s()\-‐‑‒–—\u061c\u200e\u200f]/g, "");
}
/** Return null for invalid new numbers; never remove or truncate subscriber digits. */
export function canonicalAccountMobile(input: string): string | null {
  const cleaned = cleanAccountPhone(input);
  const local = cleaned.replace(/^(?:\+967|00967)/, "");
  if (/^7[0-9]{8}$/.test(local)) return local;
  if (/^(?:\+967|00967)/.test(cleaned)) return null;
  return /^(?:\+|00)[1-9][0-9]{6,14}$/.test(cleaned) ? cleaned : null;
}
export function accountPhoneAliases(input: string): string[] {
  const cleaned = cleanAccountPhone(input);
  const canonical = canonicalAccountMobile(cleaned);
  return canonical && /^7[0-9]{8}$/.test(canonical)
    ? [...new Set([cleaned, canonical, "+967"+canonical, "00967"+canonical])]
    : [cleaned];
}
/** Keep exact legacy password login working; never choose an ambiguous alias. */
export function pickPhoneLogin<T extends { phone_login_key: string | null }>(rows: T[], entered: string): T | undefined {
  return rows.find(row => row.phone_login_key === entered) ?? (rows.length === 1 ? rows[0] : undefined);
}
