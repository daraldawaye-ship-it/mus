import { countedStockSmallest, stockExpectedQuantitySchema } from "../../../packages/contracts/src/inventory";
import { itemWholeQuantitySchema } from "../../../packages/contracts/src/items";

type CountUnits = { unit1: string; unit2?: string; unit3?: string };
type ItemUnits = { factor2: number; factor3: number; unit1Name: string; unit2Name: string; unit3Name: string };

export function stockCountSmallestLabel(item: ItemUnits): string {
  const name = item.factor3 > 1 ? item.unit3Name : item.factor2 > 1 ? item.unit2Name : item.unit1Name;
  return name.trim() || "أصغر جزء";
}

export function stockCountPreview(counts: CountUnits, item: ItemUnits, current: string | null) {
  const a = itemWholeQuantitySchema.safeParse(counts.unit1);
  const b = itemWholeQuantitySchema.safeParse(item.factor2 > 1 ? counts.unit2 ?? "0" : "0");
  const c = itemWholeQuantitySchema.safeParse(item.factor3 > 1 ? counts.unit3 ?? "0" : "0");
  if (!a.success || !b.success || !c.success) return null;
  const counted = countedStockSmallest({ unit1: a.data, unit2: b.data, unit3: c.data }, item);
  const previous = stockExpectedQuantitySchema.safeParse(current);
  const delta = previous.success ? counted - BigInt(previous.data) : null;
  return { counted, delta };
}
