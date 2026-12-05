import assert from "node:assert/strict";
import { test } from "node:test";
import { marketCompactLocationLabel, marketLocationLabel } from "../packages/contracts/src/market-location-labels.ts";
import type { MarketReferenceEntry } from "../packages/contracts/src/medicine-market.ts";
const gov = (code:string,name:string):MarketReferenceEntry => ({kind:"governorate",code,name,parentCode:"YE"});
const city = (code:string,name:string,parentCode:string):MarketReferenceEntry => ({kind:"city",code,name,parentCode});
test("market displays the requested geography labels without changing codes or parents", () => {
  const entries=[
    gov("YE-ABYAN","أبين"),city("YE-ABYAN-ZINJIBAR","زنجبار","YE-ABYAN"),
    gov("YE-AMANA","أمانة العاصمة"),gov("YE-SANAA","صنعاء"),city("YE-AMANA-SANAA","صنعاء","YE-AMANA"),
    gov("YE-HADRAMAWT","حضرموت"),city("YE-HADRAMAWT-SEIYUN","سيئون","YE-HADRAMAWT"),city("YE-HADRAMAWT-MUKALLA","المكلا","YE-HADRAMAWT"),
  ];
  assert.deepEqual(entries.map(marketLocationLabel),["أبين","زنجبار","صنعاء","محافظة صنعاء","صنعاء","حضرموت","حضرموت - سيئون","حضرموت - المكلا"]);
  assert.equal(marketCompactLocationLabel(entries[1]!,entries),"أبين");
  assert.equal(marketCompactLocationLabel(entries[4]!,entries),"صنعاء");
  assert.equal(marketCompactLocationLabel(entries[6]!,entries),"حضرموت - سيئون");
  assert.equal(marketCompactLocationLabel(entries[7]!,entries),"حضرموت - المكلا");
  assert.equal(entries[1]?.name,"زنجبار");
});
