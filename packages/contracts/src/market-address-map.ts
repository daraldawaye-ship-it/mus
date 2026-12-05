export const marketAddressMapKinds = ["pharmacy", "wholesaler", "agent", "hospital", "clinic"] as const;
export const supportsMarketAddressMap = (kind: string) =>
  (marketAddressMapKinds as readonly string[]).includes(kind);
export type MarketMapPoint = { lat: number; lng: number };
export function readMarketMapPoint(value: unknown): MarketMapPoint | null {
  if (typeof value !== "string" || value.length > 48) return null;
  const match = value.trim().match(/^(-?\d{1,3}(?:\.\d{1,8})?)\s*,\s*(-?\d{1,3}(?:\.\d{1,8})?)$/);
  if (!match) return null;
  const lat = Number(match[1]), lng = Number(match[2]);
  if (Math.abs(lat) > 85.051128 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}
export const formatMarketMapPoint = ({lat, lng}: MarketMapPoint) =>
  [lat, lng].map(value => String(Number(value.toFixed(6)))).join(",");
