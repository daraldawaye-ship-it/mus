export const ownerNoticeCodes = ["OWNER_USER_REGISTERED", "OWNER_MARKET_FRIEND_REFERRAL"] as const;
export const isOwnerOnlyNotice = (code: string) => (ownerNoticeCodes as readonly string[]).includes(code);
