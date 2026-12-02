import test from "node:test";
import assert from "node:assert/strict";
import {
  marketNavigationPath, mergeMarketNavigationIds, uniqueMarketNavigationIds,
} from "../apps/web/src/pages/market-navigation";

test("opening a later catalog page keeps its previous page before it", () => {
  assert.deepEqual(mergeMarketNavigationIds([10, 9, 8, 7, 6, 5], [8, 7], 2), [10, 9, 8, 7, 6, 5]);
});

test("recording an open cannot move the visible page to the start of the navigation snapshot", () => {
  const visible = Array.from({ length: 18 }, (_, index) => index + 19);
  const changedSnapshot = [19, ...Array.from({ length: 18 }, (_, index) => index + 1),
    ...Array.from({ length: 17 }, (_, index) => index + 20), 37];
  const result = mergeMarketNavigationIds(changedSnapshot, visible, 18);
  assert.deepEqual(result, Array.from({ length: 37 }, (_, index) => index + 1));
  assert.equal(result[result.indexOf(19) - 1], 18);
  assert.equal(result[result.indexOf(19) + 1], 20);
});

test("an explicit page offset also anchors a single visible card", () => {
  assert.deepEqual(mergeMarketNavigationIds([8, 10, 9, 7], [8], 2), [10, 9, 8, 7]);
  // A direct link has no visible-page offset and follows the authoritative order.
  assert.deepEqual(mergeMarketNavigationIds([8, 10, 9, 7], [8]), [8, 10, 9, 7]);
});

test("related lists keep the entire displayed prefix, including order within groups", () => {
  assert.deepEqual(mergeMarketNavigationIds([6, 5, 9, 8, 3], [9, 8, 6, 5], 0), [9, 8, 6, 5, 3]);
});

test("snapshot membership drops removed IDs and never introduces duplicates", () => {
  const snapshot = [10, 9, 8, 8, 7, 6];
  const visible = [8, 20, 7, 8];
  assert.deepEqual(mergeMarketNavigationIds(snapshot, visible, 2), [10, 9, 8, 7, 6]);
  assert.deepEqual(snapshot, [10, 9, 8, 8, 7, 6]);
  assert.deepEqual(visible, [8, 20, 7, 8]);
  assert.deepEqual(uniqueMarketNavigationIds([2, 0, -1, 2, 1, NaN, 1.5]), [2, 1]);
});

test("catalog navigation retains the exact source query, kind, sort and archive filter", () => {
  const path = marketNavigationPath({
    type: "catalog", kind: "agent", q: "الرازي & المركز", sort: "opens", archived: true,
    ids: [42], offset: 18,
  });
  const parsed = new URL(path!, "https://example.test");
  assert.equal(parsed.pathname, "/medicine-market/cards");
  assert.equal(parsed.searchParams.get("kind"), "agent");
  assert.equal(parsed.searchParams.get("q"), "الرازي & المركز");
  assert.equal(parsed.searchParams.get("sort"), "opens");
  assert.equal(parsed.searchParams.get("archived"), "true");
  assert.equal(parsed.searchParams.get("navigation"), "true");
  assert.equal(parsed.searchParams.has("offset"), false);
});

test("related navigation retains its original card and view while fixed prescriptions make no list request", () => {
  assert.equal(marketNavigationPath({ type: "related", cardId: 1181 }),
    "/medicine-market/cards/1181/related-medicines?navigation=true");
  assert.equal(marketNavigationPath({ type: "related", cardId: 44773, view: "scientific-names" }),
    "/medicine-market/cards/44773/related-medicines?navigation=true&view=scientific-names");
  assert.equal(marketNavigationPath({ type: "fixed", ids: [8, 5, 2] }), null);
});
