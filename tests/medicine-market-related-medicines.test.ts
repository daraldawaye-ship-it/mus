import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import express, { type ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import { ZodError } from "zod";
import { medicineMarketRoutes, type MarketAccess } from "../apps/api/src/routes-medicine-market.ts";
import type { User } from "../packages/contracts/src/index.ts";
import { marketCardSortKeys, type MarketCard, type MarketCardSort, type MarketKind, type MarketRelatedMedicinesPage } from "../packages/contracts/src/medicine-market.ts";

test("related market cards page by exact relation and omit hidden cards and the current medicine", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  for (const file of ["001_market.sql", "20261116_card_statistics.sql", "20261117_card_rating_statistics.sql", "20261120_drug_classification.sql", "20261127_agent_manufacturer_statistics.sql", "20261130_market_questions.sql", "20261130_zz_market_private_notes.sql", "20261201_card_extended_relation_statistics.sql", "20261205_medicine_importance.sql"]) {
    await db.exec(await readFile("apps/api/market-migrations/" + file, "utf8"));
  }
  await db.exec("INSERT INTO users(id,display_name) VALUES(1,'Owner')");
  async function add(kind: MarketKind, name: string, data = {}, status = "published", archived = false) {
    const result = await db.query<{ id: number }>(
      `INSERT INTO medicine_market_cards(kind,name,normalized_name,data,status,archived,created_by,idempotency_key)
       VALUES($1,$2,$2,$3,$4,$5,1,$6) RETURNING id`,
      [kind, name, JSON.stringify(data), status, archived, randomUUID()],
    );
    return result.rows[0]!.id;
  }
  const agent = await add("agent", "Agent");
  const manufacturer = await add("manufacturer", "Manufacturer");
  const composition = await add("composition", "Composition");
  const otherComposition = await add("composition", "Other composition");
  const hiddenAgent = await add("agent", "Hidden agent", {}, "pending");
  const classification = await add("drug-classification", "Classification");
  const emptyClassification = await add("drug-classification", "Empty classification");
  const firstIngredient = await add("scientific-name", "First ingredient");
  const otherIngredient = await add("scientific-name", "Other ingredient");
  const hiddenIngredient = await add("scientific-name", "Archived ingredient", {}, "published", true);
  const classified = [];
  for (let i = 0; i < 23; i++) {
    classified.unshift(await add("composition", `Classified composition ${i}`, {
      drugClassificationId: i % 2 ? String(classification) : classification,
      ingredients: [{ scientificId: String(firstIngredient) }, { scientificId: hiddenIngredient }],
    }));
  }
  await add("composition", "Archived classification member", { drugClassificationId: classification,
    ingredients: [{ scientificId: otherIngredient }] }, "published", true);
  await add("composition", "Pending classification member", { drugClassificationId: classification,
    ingredients: [{ scientificId: otherIngredient }] }, "pending");
  await add("medicine", "Wrong kind for classification", { drugClassificationId: classification });
  const links = { agentId: agent, manufacturerId: manufacturer, compositionId: composition };
  const medicine = await add("medicine", "Current", { compositionId: String(composition) });
  const unlinked = await add("medicine", "Unlinked");
  const malformed = await add("medicine", "Malformed", { compositionId: [composition] });
  const agentOnly = await add("medicine", "Agent alone", { agentId: agent });
  const manufacturerOnly = await add("medicine", "Manufacturer alone", { manufacturerId: manufacturer });
  const anotherForm = await add("medicine", "Other form", { compositionId: otherComposition });
  const related: number[] = [];
  const image = "https://example.test/item.webp";
  for (let i = 0; i < 41; i++) {
    related.unshift(await add("medicine", `Item ${i}`, {
      ...links, agentId: String(agent), englishName: `Medicine ${i}`,
      image, purchasePrice: "600",
      accountingMappings: [{ system: "test", identifier: "private" }],
    }));
  }
  await add("medicine", "Archived", links, "published", true);
  await add("medicine", "Pending", links, "pending");
  await add("medicine", "Rejected", links, "rejected");
  await add("manufacturer", "Not a medicine", links);
  const sampleId = related[0]!;
  await db.query("INSERT INTO medicine_market_reactions(card_id,user_id,liked,rating) VALUES($1,1,true,4)", [sampleId]);
  await db.query(
    "INSERT INTO medicine_market_comments(card_id,author_id,text,status,idempotency_key) VALUES($1,1,'Comment','approved',$2)",
    [sampleId, randomUUID()],
  );
  await db.query("SELECT market_record_open($1,1,$2)", [sampleId, randomUUID()]);

  const app = express();
  const access: MarketAccess = {
    async viewer(_db, req) {
      return req.get("x-test-owner") === "true" ? { id: 1, owner: true, kind: "admin" } as User : null;
    },
    async enabled() {},
  };
  app.use(medicineMarketRoutes(db as unknown as Pool, access, true));
  app.use("/legacy", medicineMarketRoutes(db as unknown as Pool, access, false));
  app.use(((error, _req, res, _next) => {
    res.status(error.status ?? (error instanceof ZodError ? 400 : 500)).json({ message: error.message });
  }) as ErrorRequestHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const root = `http://127.0.0.1:${address.port}/medicine-market/cards`;
  const legacyRoot = `http://127.0.0.1:${address.port}/legacy/medicine-market/cards`;
  const request = (id: number, query = "") => fetch(`${root}/${id}/related-medicines${query}`);
  async function navigation(id: number, query = "") {
    const response = await request(id, `?navigation=true${query}`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(Object.keys(data), ["ids"]);
    return data.ids as number[];
  }
  async function get(id: number, cursor?: number) {
    const response = await request(id, cursor === undefined ? "" : `?cursor=${cursor}`);
    assert.equal(response.status, 200);
    return await response.json() as MarketRelatedMedicinesPage;
  }
  async function all(id: number) {
    const first = await get(id);
    assert.equal(first.items.length, 20);
    assert(first.nextCursor);
    const second = await get(id, first.nextCursor);
    assert.equal(second.items.length, 20);
    assert(second.nextCursor);
    const last = await get(id, second.nextCursor);
    assert.equal(last.nextCursor, null);
    return [...first.items, ...second.items, ...last.items].map(item => item.id);
  }

  const agentPage = await get(agent);
  assert(agentPage.nextCursor);
  const { englishName, ...card } = (await get(agent, agentPage.nextCursor)).items.find(item=>item.id===sampleId)!;
  const catalog = await fetch(`${root}?kind=medicine&q=${sampleId}`);
  assert.equal(catalog.status, 200);
  assert.deepEqual(card, (await catalog.json()).items[0]);
  assert.equal(englishName, "Medicine 40");
  assert.equal(card.data.image, image);
  assert.equal(card.data.purchasePrice, "600");
  assert.equal(card.data.accountingMappings, undefined);
  assert.equal(card.likes, 1);
  assert.equal(card.statistics?.comments, 1);
  assert.equal(card.statistics?.opens, 1);
  assert.equal(card.statistics?.ratingAverage, 4);
  assert.equal(card.statistics?.relations.alternatives, 42);
  const detail = async (id: number) => {
    const response = await fetch(`${root}/${id}`);
    assert.equal(response.status, 200);
    return (await response.json()).card;
  };
  const list = async (q: string, base = root, owner = false) => {
    const response = await fetch(`${base}?${q}`, { headers: owner ? { "x-test-owner": "true" } : {} });
    assert.equal(response.status, 200);
    return await response.json() as { items: (MarketCard & { statistics: NonNullable<MarketCard["statistics"]> })[] };
  };
  assert.equal((await detail(medicine)).statistics.relations.alternatives, (await detail(composition)).statistics.relations.medicines);
  assert.equal((await detail(malformed)).statistics.relations.alternatives, 0);
  assert.equal((await detail(anotherForm)).statistics.relations.alternatives, 1);
  assert.deepEqual((await list("kind=medicine&sort=alternatives&pageSize=1&page=2")).items.map(x=>x.id), [related[1]]);
  assert.equal((await list("kind=medicine&sort=alternatives&q="+medicine)).items[0].statistics.relations.alternatives,42);
  for (const sort of ["opens", "comments", "likes", "ratingAverage", "ratingCount"])
    assert.equal((await list("kind=medicine&pageSize=1&sort="+sort)).items[0].id,sampleId);
  // Snapshot the complete filtered order, even when opened from a later page.
  // Sort aliases must work in the lightweight ID query as in the full catalog.
  const navigationSortKinds: Record<MarketCardSort, MarketKind> = {
    updated: "medicine", created: "medicine", recommended: "medicine", classificationOrder: "drug-classification",
    opens: "medicine", comments: "medicine", likes: "medicine", ratingAverage: "medicine", ratingCount: "medicine",
    medicines: "composition", compositions: "scientific-name", scientificNames: "composition", agents: "composition",
    manufacturers: "agent", alternatives: "medicine", prescriptions: "medicine", questions: "composition",
  };
  for (const base of [root, legacyRoot]) for (const sort of marketCardSortKeys) for (const archived of [false, true]) {
    const query = `kind=${navigationSortKinds[sort]}&sort=${sort}&archived=${archived}`;
    const expected = (await list(query + "&pageSize=100", base, archived)).items.map(item => item.id);
    const response = await fetch(`${base}?${query}&pageSize=1&page=2&navigation=true`, {
      headers: archived ? { "x-test-owner": "true" } : {},
    });
    assert.equal(response.status, 200, `${base} ${query}`);
    assert.deepEqual(await response.json(), { ids: expected }, `${base} ${query}`);
  }
  for (const query of ["kind=composition&sort=medicines", "kind=drug-classification", "kind=medicine&q=Item%2040", "kind=medicine&q=" + sampleId]) {
    const response = await fetch(`${root}?${query}&navigation=true`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ids: (await list(query + "&pageSize=100")).items.map(item => item.id) });
  }
  assert.equal((await fetch(`${root}?archived=true&navigation=true`)).status, 403);
  assert.equal((await fetch(`${root}?navigation=invalid`)).status, 400);
  assert.equal((await list("kind=composition&sort=medicines&pageSize=1")).items[0].id,composition);
  const newAgent = await add("agent", "Second agent");
  await add("manufacturer", "Direct manufacturer", {agentId: agent});
  await add("manufacturer", "Other direct manufacturer", {agentId: agent}, "published", true);
  assert.equal((await list("kind=agent&sort=manufacturers&pageSize=1")).items[0].id,agent);
  assert.equal((await detail(newAgent)).statistics.relations.manufacturers,0);
  const alphabetic = [0,1,10,11,12,13,14,15,16,17,18,19,2,20,21,22,23,24,25,26,27,28,29,3,30,31,32,33,34,35,36,37,38,39,4,40,5,6,7,8,9];
  const agentRelated=alphabetic.map(i=>related[40-i]);
  assert.deepEqual(await all(agent), [...agentRelated, agentOnly]);
  assert.deepEqual(await all(manufacturer), [...related, manufacturerOnly]);
  assert.deepEqual(await all(composition), [...related, medicine]);
  assert.deepEqual(await all(medicine), related);
  assert.deepEqual(await navigation(agent), [...agentRelated, agentOnly]);
  assert.deepEqual(await navigation(manufacturer), [...related, manufacturerOnly]);
  assert.deepEqual(await navigation(composition), [...related, medicine]);
  assert.deepEqual(await navigation(medicine, `&cursor=${related[19]}`), related);
  // Higher IDs and item ranks must not place a different manufacturer in the
  // middle of a group, even when the group continues onto the next page.
  const firstMaker = await add("manufacturer", "Zeta", { displayOrder: 1 });
  const secondMaker = await add("manufacturer", "Alpha");
  const archivedMaker = await add("manufacturer", "Archived maker", {}, "published", true);
  const pendingMaker = await add("manufacturer", "Pending maker", {}, "pending");
  const longerGroup = [];
  for (let i = 0; i < 22; i++) {
    longerGroup.push(await add("medicine", `Group item ${String(i).padStart(2,"0")}`, {
      agentId: newAgent, manufacturerId: i % 2 ? firstMaker : String(firstMaker),
    }));
  }
  const secondGroup = await add("medicine", "Second group item", {
    agentId: newAgent, manufacturerId: secondMaker, displayOrder: -1,
  });
  const unassigned = await add("medicine", "Unassigned item", { agentId: newAgent, displayOrder: -2 });
  const unavailable = [];
  for (const manufacturerId of [archivedMaker, pendingMaker, newAgent, [firstMaker], "2147483648"]) {
    unavailable.push(await add("medicine", `Unavailable maker item ${unavailable.length}`, {
      agentId: newAgent, manufacturerId,
    }));
  }
  const ranked = await add("medicine","أول يدوي",{agentId:newAgent,manufacturerId:firstMaker,displayOrder:1,englishName:"Zulu"});
  const ranked2 = await add("medicine","ثان يدوي",{agentId:newAgent,manufacturerId:firstMaker,displayOrder:1,englishName:"Alpha"});
  const arabicZ = await add("medicine","يود",{agentId:newAgent,manufacturerId:firstMaker,englishName:" "});
  const arabicA = await add("medicine","ألف",{agentId:newAgent,manufacturerId:firstMaker});
  const eZulu=await add("medicine","اسم ي",{agentId:newAgent,manufacturerId:firstMaker,englishName:" zULU "});
  const eBravo=await add("medicine","باء",{agentId:newAgent,manufacturerId:firstMaker,englishName:"Bravo"});
  const eAlpha=await add("medicine","تاء",{agentId:newAgent,manufacturerId:firstMaker,englishName:"alpha"});
  const eAlphaTie=await add("medicine","ألف مطابق",{agentId:newAgent,manufacturerId:firstMaker,englishName:"ALPHA"});
  const firstMakerOrder=[ranked2,ranked,eAlphaTie,eAlpha,eBravo,eZulu,...longerGroup,arabicA,arabicZ];
  const groupedFirst = await get(newAgent);
  assert.deepEqual(groupedFirst.items.map(item => item.id), firstMakerOrder.slice(0, 20));
  assert.deepEqual(groupedFirst.manufacturers, [{ id: firstMaker, name: "Zeta" }]);
  assert.equal(groupedFirst.nextCursor, firstMakerOrder[19]);
  const groupedLast = await get(newAgent, groupedFirst.nextCursor!);
  assert.deepEqual(groupedLast.items.map(item => item.id), [...firstMakerOrder.slice(20), secondGroup, unassigned, ...unavailable]);
  assert.deepEqual(groupedLast.manufacturers, [{ id: firstMaker, name: "Zeta" }, { id: secondMaker, name: "Alpha" }]);
  assert.equal(groupedLast.nextCursor, null);
  assert.deepEqual(await navigation(newAgent), [...firstMakerOrder, secondGroup, unassigned, ...unavailable]);
  assert.deepEqual((await get(otherComposition)).items.map(item => item.id), [anotherForm]);
  const classifiedFirst = await get(classification);
  assert.deepEqual(classifiedFirst.items.map(item => item.id), classified.slice(0, 10));
  assert.equal(classifiedFirst.nextCursor, classified[9]);
  assert(classifiedFirst.items.every(item => item.kind === "composition"));
  const classifiedSecond = await get(classification, classifiedFirst.nextCursor!);
  assert.deepEqual(classifiedSecond.items.map(item => item.id), classified.slice(10, 20));
  assert.equal(classifiedSecond.nextCursor, classified[19]);
  const classifiedLast = await get(classification, classifiedSecond.nextCursor!);
  assert.deepEqual(classifiedLast.items.map(item => item.id), classified.slice(20));
  assert.equal(classifiedLast.nextCursor, null);
  assert.deepEqual(await get(emptyClassification), { items: [], nextCursor: null });
  assert.deepEqual(await navigation(classification), classified);
  assert.deepEqual(await navigation(firstIngredient), classified);
  assert.deepEqual(await navigation(emptyClassification), []);
  const readView = async (id: number, view: string) => {
    const response = await request(id, `?view=${view}`);
    assert.equal(response.status, 200);
    return (await response.json() as MarketRelatedMedicinesPage).items.map(item => item.id);
  };
  assert.deepEqual(await readView(classification, "scientific-names"), [firstIngredient]);
  assert.deepEqual(await readView(firstIngredient, "classifications"), [classification]);
  assert.deepEqual(await readView(otherIngredient, "classifications"), []);
  assert.deepEqual(await navigation(classification, "&view=scientific-names"), [firstIngredient]);
  assert.deepEqual(await navigation(firstIngredient, "&view=classifications"), [classification]);
  assert.deepEqual((await get(firstIngredient)).items.map(item => item.id), classified.slice(0, 10));
  assert.equal((await request(firstIngredient, "?view=scientific-names")).status, 400);
  for (const id of [unlinked, malformed, anotherForm]) {
    assert.deepEqual(await get(id), { items: [], nextCursor: null });
    assert.deepEqual(await navigation(id), []);
  }
  // A subsequent archive immediately changes the other medicines' statistic.
  await db.query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[sampleId]);
  assert.equal((await detail(medicine)).statistics.relations.alternatives,41);
  await db.query("UPDATE medicine_market_cards SET archived=true WHERE id=$1",[composition]);
  assert.equal((await detail(medicine)).statistics.relations.alternatives,0);
  assert.equal((await list("kind=medicine&sort=alternatives&q="+medicine)).items[0].statistics.relations.alternatives,0);
  assert.equal((await request(hiddenAgent)).status, 404);
  assert.equal((await request(hiddenAgent, "?navigation=true")).status, 404);
  assert.equal((await request(agent, "?cursor=0")).status, 400);
});
