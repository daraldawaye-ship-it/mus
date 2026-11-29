import type { PoolClient } from "pg";
import { emitNotification } from "./notifications.ts";

import { ownerNoticeCodes } from "./owner-notice-codes.ts";
export function notifyOwnerNewUser(db: PoolClient, userId: number, displayName: string) {
  return emitNotification(db, {
    code: ownerNoticeCodes[0], companyId: null, subjectKey: `user:${userId}`,
    eventKey: `OWNER_USER_REGISTERED:${userId}`, streamKey: `user:${userId}`,
    message: `أُضيف مستخدم جديد: ${displayName.slice(0,120).trim() || "مستخدم"} (#${userId}).`,
    href: "/users",
  });
}
export function notifyOwnerMarketReferral(db: PoolClient, referralId: number, actorName: string) {
  return emitNotification(db, {
    code: ownerNoticeCodes[1], companyId: null, subjectKey: `market-friend-referral:${referralId}`,
    eventKey: `OWNER_MARKET_FRIEND_REFERRAL:${referralId}`, streamKey: `market-friend-referral:${referralId}`,
    message: `سجّل ${actorName.slice(0,120).trim() || "مستخدم"} تعريفًا جديدًا بالتطبيق (#${referralId}).`,
    href: "/medicine-market/friend-referrals",
  });
}
