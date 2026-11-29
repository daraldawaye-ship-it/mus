export const userMarketLinkSlots = ["pharmacy", "company", "agent", "wholesaler", "college"] as const;
export type UserMarketLinkSlot = typeof userMarketLinkSlots[number];

export const userMarketLinkLabels: Record<UserMarketLinkSlot, string> = {
  pharmacy: "صيدلية", company: "شركة", agent: "وكيل", wholesaler: "محل جملة", college: "جامعة",
};
export const userMarketLinkKinds = {
  pharmacy: ["pharmacy"], company: ["manufacturer"], agent: ["agent"],
  wholesaler: ["wholesaler"], college: ["college"],
} as const;

export interface UserMarketCardChoice {
  id: number;
  kind: string;
  name: string;
}
export type UserMarketLinks = Record<UserMarketLinkSlot, UserMarketCardChoice | null>;
export interface UserMarketLinksSnapshot {
  links: UserMarketLinks;
  revision: number;
}
