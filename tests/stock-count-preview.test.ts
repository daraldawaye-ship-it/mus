import assert from "node:assert/strict";
import test from "node:test";
import { stockCountPreview, stockCountSmallestLabel } from "../apps/web/src/stock-count-preview";

const carton = { factor2: 12, factor3: 10, unit1Name: "كرتون", unit2Name: "علبة", unit3Name: "قطعة" };
const pieces = { ...carton, factor2: 1, factor3: 1, unit1Name: "حبة" };

test("same snapshot differentiates cartons, boxes and pieces with precise signed differences", () => {
  assert.deepEqual(stockCountPreview({ unit1: "١" }, carton, "110"), { counted: 120n, delta: 10n });
  assert.deepEqual(stockCountPreview({ unit1: "0", unit3: "1" }, carton, "110"), { counted: 1n, delta: -109n });
  assert.deepEqual(stockCountPreview({ unit1: "0", unit2: "11" }, carton, "110"), { counted: 110n, delta: 0n });
  assert.deepEqual(stockCountPreview({ unit1: "9007199254740999" }, pieces, "9007199254740998"), {
    counted: 9007199254740999n, delta: 1n,
  });
});

test("missing or refreshed snapshots and invalid counts do not invent a difference", () => {
  assert.deepEqual(stockCountPreview({ unit1: "3" }, pieces, null), { counted: 3n, delta: null });
  assert.deepEqual(stockCountPreview({ unit1: "3" }, pieces, "4"), { counted: 3n, delta: -1n });
  assert.deepEqual(stockCountPreview({ unit1: "3" }, pieces, "-4"), { counted: 3n, delta: 7n });
  assert.equal(stockCountPreview({ unit1: "-2" }, pieces, "4"), null);
  assert.equal(stockCountPreview({ unit1: "0x10" }, pieces, "4"), null);
});

test("unit label follows the smallest configured denomination", () => {
  assert.equal(stockCountSmallestLabel(carton), "قطعة");
  assert.equal(stockCountSmallestLabel({ ...carton, factor3: 1 }), "علبة");
  assert.equal(stockCountSmallestLabel(pieces), "حبة");
  assert.equal(stockCountSmallestLabel({ ...carton, unit3Name: "" }), "أصغر جزء");
});
