import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMarketMapPoint, readMarketMapPoint } from "../packages/contracts/src/market-address-map.ts";
import { marketTypes } from "../packages/contracts/src/medicine-market.ts";

test("map point is separate from address and limited to the five venue kinds", () => {
  const venueTypes = marketTypes.filter(type => type.fields.some(field => field.key === "addressMapPoint"));
  assert.deepEqual(venueTypes.map(type => type.key).sort(), ["agent","clinic","hospital","pharmacy","wholesaler"]);
  for (const {fields} of venueTypes) {
    assert.equal(fields.filter(field => field.key === "address").length, 1);
    assert.equal(fields.find(field => field.key === "addressMapPoint")?.visibility, "public");
  }
});
test("coordinate validation, bounds and canonical precision", () => {
  for (const invalid of [null, {}, "", "https://example.test", "91,44", "86,0", "15,181", "15,44,66", "NaN,0", "2e1,0", "1,Infinity"]) {
    assert.equal(readMarketMapPoint(invalid), null);
  }
  assert.deepEqual(readMarketMapPoint("15.369400, 44.191000"), {lat:15.3694,lng:44.191});
  assert.equal(formatMarketMapPoint({lat:15.3694001,lng:44.191}), "15.3694,44.191");
  assert.equal(formatMarketMapPoint({lat:0,lng:-180}), "0,-180");
});
