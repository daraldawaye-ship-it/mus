import type { MarketReferenceEntry } from "./medicine-market.ts";
const labels: Readonly<Record<string,string>> = {
  "YE-AMANA":"صنعاء",
  "YE-SANAA":"محافظة صنعاء",
  "YE-HADRAMAWT-SEIYUN":"حضرموت - سيئون",
  "YE-HADRAMAWT-MUKALLA":"حضرموت - المكلا",
};
export const marketLocationLabel = (entry:MarketReferenceEntry) => labels[entry.code] ?? entry.name;
export function marketCompactLocationLabel(entry:MarketReferenceEntry, references:readonly MarketReferenceEntry[]) {
  if (entry.kind === "city" && entry.parentCode?.startsWith("YE-") && !Object.hasOwn(labels,entry.code)) {
    const governorate=references.find(parent=>parent.kind==="governorate"&&parent.code===entry.parentCode);
    if (governorate) return marketLocationLabel(governorate);
  }
  return marketLocationLabel(entry);
}
