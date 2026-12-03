export const marketMissingFields = ["englishName", "compositionId", "agentId"] as const;
export type MarketMissingField = typeof marketMissingFields[number];
export const marketMissingFieldLabel: Record<MarketMissingField, string> = {
  englishName: "مطلوب إدخال الاسم الإنجليزي",
  compositionId: "مطلوب إدخال التركيب",
  agentId: "مطلوب إدخال الوكيل",
};
export function isMarketMissingField(value: unknown): value is MarketMissingField {
  return marketMissingFields.some(field => field === value);
}
export function marketMissingFieldPath(cardId: number, field: MarketMissingField, signedIn: boolean) {
  return signedIn
    ? "/medicine-market?" + new URLSearchParams({card: String(cardId), contribute: field})
    : "/login?" + new URLSearchParams({marketCard: String(cardId), marketField: field});
}
