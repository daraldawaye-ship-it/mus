import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import express, { type ErrorRequestHandler } from "express";
import type { Pool } from "pg";
import sharp from "sharp";
import { z } from "zod";
import type { User } from "../packages/contracts/src/index.ts";
import { medicineMarketRoutes, mcpBodySchemas } from "../apps/api/src/routes-medicine-market.ts";
import { apiCatalog } from "../apps/api/src/services/mcp-api.ts";
import { marketImageBackfillStatus, startMarketImageBackfill, validateModernProductImageUrl, downloadPublicImage } from "../apps/api/src/market/image-variants.ts";
import { HttpError } from "../apps/api/src/errors.ts";

// Real PostgreSQL semantics in an isolated WASM database. Serialize client
// acquisition, as PGlite has one connection; concurrent HTTP calls remain real.
function adapter(db: PGlite) {
  let tail = Promise.resolve();
  const acquire = async () => {
    const previous = tail; let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous; return release;
  };
  const query = async (sql: string, args?: unknown[]) => {
    const result = await db.query(sql, args);
    return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
  };
  return {
    async query(sql: string, args?: unknown[]) { const release = await acquire(); try { return await query(sql, args); } finally { release(); } },
    async connect() { const release = await acquire(); return { query, release }; },
  } as unknown as Pool;
}
const owner = { id: 1, name: "Owner", displayName: "Owner", owner: true, kind: "admin", suspended: false, archived: false } as User;
const member = { ...owner, id: 2, owner: false, kind: "member" } as User;
const admin = { ...member, id: 3, kind: "admin" } as User;
const monitor = { ...member, id: 4, monitor: true } as User;

function contribution(cardId: number, fieldKey: string, value: unknown, expectedValue: unknown = null) {
  return { cardId, fieldKey, value, expectedValue, source: "isolated test", idempotencyKey: randomUUID() };
}

test("Modern product image source rules reject unrelated URLs before any network request", async () => {
  const valid = "https://modernpharmaye.com/upload/products/packs/original/abc123.jpeg";
  assert.equal(validateModernProductImageUrl(valid).hostname, "modernpharmaye.com");
  for (const source of [
    "https://other.example/upload/products/packs/original/a.jpg",
    "http://modernpharmaye.com/upload/products/packs/original/a.jpg",
    "https://modernpharmaye.com.evil.example/upload/products/packs/original/a.jpg",
    "https://modernpharmaye.com/upload/products/packs/small/a.jpg",
    "https://modernpharmaye.com/upload/products/packs/original/a.jpg?next=https://127.0.0.1",
    "https://modernpharmaye.com/upload/products/packs/original/a.jpg#x",
    "https://u:p@modernpharmaye.com/upload/products/packs/original/a.jpg",
    "https://modernpharmaye.com:8080/upload/products/packs/original/a.jpg",
    "https://modernpharmaye.com/upload/products/packs/original/%2e%2e/a.jpg",
    "https://127.0.0.1/upload/products/packs/original/a.jpg",
  ]) {
    assert.throws(() => validateModernProductImageUrl(source), source);
    // The per-hop validator runs before DNS, so invalid imports cannot make a request.
    await assert.rejects(downloadPublicImage(source, validateModernProductImageUrl), source);
  }
});

test("owner enrichment batches preserve atomic contributions and medicine image boundaries", async t => {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(await readFile("apps/api/market-migrations/001_market.sql", "utf8"));
  await db.exec(`INSERT INTO users(id,display_name) VALUES(1,'Owner'),(2,'Member');
    CREATE TABLE market_reference_entries(kind text,code text);
    INSERT INTO market_reference_entries VALUES('country','YE');
    CREATE TABLE market_image_uploads(id uuid PRIMARY KEY,card_id integer REFERENCES medicine_market_cards(id),
      uploaded_by integer REFERENCES users(id),byte_size integer,image_bytes bytea,width integer,height integer,
      created_at timestamptz DEFAULT now());`);
  await db.exec(await readFile("apps/api/market-migrations/20261112_market_image_variants.sql", "utf8"));
  await db.exec(await readFile("apps/api/market-migrations/20261112_market_images_two_copies.sql", "utf8"));
  for (const file of ["20261116_card_statistics.sql", "20261117_card_rating_statistics.sql", "20261120_drug_classification.sql"])
    await db.exec("BEGIN;\n" + await readFile("apps/api/market-migrations/" + file, "utf8") + "\nCOMMIT;");
  const ids: Record<string, number> = {};
  for (const [key, kind] of [["medicine", "medicine"], ["second", "medicine"], ["composition", "composition"], ["scientific", "scientific-name"], ["form", "dosage-form"], ["agent", "agent"], ["classification", "drug-classification"]]) {
    const row = await db.query<{ id: number }>("INSERT INTO medicine_market_cards(kind,name,normalized_name,status,created_by,idempotency_key) VALUES($1,$2,$2,'published',1,$3) RETURNING id", [kind, key, randomUUID()]);
    ids[key!] = row.rows[0]!.id;
  }
  const pool = adapter(db), app = express();
  app.use(express.json({ limit: "768kb" }));
  app.use((req, _res, next) => {
    if (req.get("x-test-user") === "visitor") req.auth = { user: owner, visitorOnly: true, tokenHash: "", csrf: "" };
    next();
  });
  const router = medicineMarketRoutes(pool, {
    async viewer(_db, req, write = false) {
      const who = req.get("x-test-user");
      const user = who === "owner" || who === "visitor" ? owner : who === "member" ? member :
        who === "admin" ? admin : who === "monitor" ? monitor :
        who === "suspended" ? { ...owner, suspended: true } : who === "archived" ? { ...owner, archived: true } : null;
      if (write && !user) throw new HttpError(401, "unauthenticated", "test login required");
      return user;
    },
    async enabled(_db, req) { if (req.get("x-test-disabled")) throw new HttpError(403, "disabled", "test page disabled"); },
  }, true);
  app.use(router);
  app.use(((error, _req, res, _next) => {
    res.status(error instanceof z.ZodError ? 400 : error.status ?? 500).json({ error: { code: error.code ?? "test_error", message: error.message } });
  }) as ErrorRequestHandler);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address(); assert(address && typeof address !== "string");
  const root = `http://127.0.0.1:${address.port}/medicine-market`;
  const call = async (path: string, body: unknown, who = "owner", disabled = false) => {
    const response = await fetch(root + path, { method: "POST", headers: { "content-type": "application/json", "x-test-user": who,
      ...(disabled ? { "x-test-disabled": "1" } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, data: await response.json() as any };
  };
  const count = async (table: string) => (await db.query<{ n: number }>(`SELECT count(*)::int n FROM ${table}`)).rows[0]!.n;
  const snapshot = async () => ({
    contributions: await count("medicine_market_contributions"), audit: await count("audit_events"),
    uploads: await count("market_image_uploads"), variants: await count("market_image_variants"),
    cards: (await db.query("SELECT id,data,revision FROM medicine_market_cards ORDER BY id")).rows,
  });
  const art = await sharp({ create: { width: 80, height: 40, channels: 3, background: "#203040" } }).png().toBuffer();
  const bytes = await sharp({ create: { width: 200, height: 120, channels: 3, background: "white" } })
    .composite([{ input: art, left: 60, top: 40 }]).webp({ lossless: true }).toBuffer();
  const photo = { cardId: ids.medicine, dataUrl: `data:image/webp;base64,${bytes.toString("base64")}`, cropWhitespace: true };

  await t.test("catalog exposes both exact strict schemas and non-owners cannot write", async () => {
    for (const [path, schema] of [["contributions-batch", "ownerContributionsBatchSchema"], ["images-batch", "ownerImagesBatchSchema"]] as const) {
      const entry = apiCatalog(router, { operation: `POST /medicine-market/owner/${path}` }).operations[0];
      assert(entry); assert("bodySchema" in entry); assert.deepEqual(entry.bodySchema, z.toJSONSchema(mcpBodySchemas[schema]));
    }
    const before = await snapshot();
    for (const who of ["member", "visitor", "suspended", "archived", ""]) {
      const expected = who ? 403 : 401;
      assert.equal((await call("/owner/contributions-batch", { items: [contribution(ids.medicine!, "englishName", "Test")] }, who)).status, expected);
      assert.equal((await call("/owner/images-batch", { items: [photo] }, who)).status, expected);
    }
    assert.equal((await call("/owner/contributions-batch", { items: [contribution(ids.medicine!, "englishName", "Test")] }, "owner", true)).status, 403);
    assert.equal((await call("/owner/images-batch", { items: [photo] }, "owner", true)).status, 403);
    assert.deepEqual(await snapshot(), before);
  });
  await t.test("batch bounds, financial/name exclusion and explicit expected values reject without writes", async () => {
    const before = await snapshot();
    for (const field of ["name", "purchasePrice", "defaultSalePrice", "accountingMappings", "ministryNotes"])
      assert.equal((await call("/owner/contributions-batch", { items: [contribution(ids.medicine!, field, "ignored")] })).status, 400);
    const missing = contribution(ids.medicine!, "englishName", "Test"); delete (missing as any).expectedValue;
    assert.equal((await call("/owner/contributions-batch", { items: [missing] })).status, 400);
    assert.equal((await call("/owner/contributions-batch", { items: Array.from({ length: 51 }, () => contribution(ids.medicine!, "englishName", "Test")) })).status, 400);
    assert.equal((await call("/owner/images-batch", { items: Array.from({ length: 11 }, () => photo) })).status, 400);
    assert.equal((await call("/owner/images-batch", { items: [photo, { ...photo, sourceUrl: "https://modernpharmaye.com/upload/products/packs/original/a.jpg" }] })).status, 400);
    assert.equal((await call("/owner/images-batch", { items: [{ cardId: ids.medicine, sourceUrl: "https://127.0.0.1/a.jpg" }] })).status, 400);
    assert.equal((await call("/owner/images-batch", { items: Array.from({ length: 10 }, () => ({ ...photo, dataUrl: "x".repeat(80000) })) })).status, 413);
    assert.deepEqual(await snapshot(), before);
  });
  const successful = { items: [
    contribution(ids.medicine!, "englishName", " Test Medicine "),
    contribution(ids.medicine!, "dosageFormId", ids.form),
    contribution(ids.composition!, "ingredients", [{ scientificId: ids.scientific, strength: "500.00", unit: "mg" }]),
    contribution(ids.composition!, "drugClassificationId", ids.classification),
  ] };
  let saved: any;
  await t.test("normalization, references, field audit and automatic owner approval match single writes", async () => {
    saved = await call("/owner/contributions-batch", successful);
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.equal(saved.data.items.length, 4);
    assert(saved.data.items.every((item: any) => item.published && item.status === "approved"));
    assert.equal(saved.data.cards.find((card: any) => card.id === ids.medicine).data.englishName, "Test Medicine");
    const composition = saved.data.cards.find((card: any) => card.id === ids.composition);
    assert.equal(composition.data.ingredients[0].strength, "500");
    assert.equal(composition.data.drugClassificationId, ids.classification);
    assert.equal(await count("medicine_market_contributions"), 4); assert.equal(await count("audit_events"), 4);
    const approvals = (await db.query<{ reviewer_id: number; reviewed_at: Date | null }>("SELECT reviewer_id,reviewed_at FROM medicine_market_contributions")).rows;
    assert(approvals.every(row => row.reviewer_id === owner.id && row.reviewed_at));
    const single = contribution(ids.second!, "keywords", "single path");
    const { cardId, ...body } = single;
    assert.equal((await call(`/cards/${cardId}/contributions`, body)).status, 201);
  });
  await t.test("invalid references and late expected-value conflicts roll back earlier items and audits", async () => {
    const before = await snapshot();
    const invalid = await call("/owner/contributions-batch", { items: [
      contribution(ids.medicine!, "keywords", "must roll back"),
      contribution(ids.medicine!, "compositionId", ids.agent),
    ] });
    assert.equal(invalid.status, 400, JSON.stringify(invalid.data));
    assert.deepEqual(await snapshot(), before);
    const stale = await call("/owner/contributions-batch", { items: [
      contribution(ids.medicine!, "keywords", "must roll back"),
      contribution(ids.medicine!, "englishName", "outdated update", null),
    ] });
    assert.equal(stale.status, 409); assert.deepEqual(await snapshot(), before);
  });
  await t.test("UUID replay is unchanged and competing expected-value updates cannot overwrite", async () => {
    const before = await snapshot(), replay = await call("/owner/contributions-batch", successful);
    assert.equal(replay.status, 201); assert.deepEqual(replay.data.items, saved.data.items);
    assert.deepEqual(await snapshot(), before);
    const altered = structuredClone(successful); altered.items[0]!.value = "different";
    assert.equal((await call("/owner/contributions-batch", altered)).status, 409);
    assert.deepEqual(await snapshot(), before);
    const competing = await Promise.all(["winner A", "winner B"].map(value => call("/owner/contributions-batch", {
      items: [contribution(ids.medicine!, "keywords", value)],
    })));
    assert.deepEqual(competing.map(result => result.status).sort(), [201, 409]);
    assert.equal(await count("medicine_market_contributions"), before.contributions + 1);
    assert.equal(await count("audit_events"), before.audit + 1);
  });
  await t.test("pharmacy import previews, replays, and updates only matching pharmacy cards", async () => {
    const path = "/owner/pharmacies-batch";
    const entry = apiCatalog(router, { operation: "POST /medicine-market" + path }).operations[0];
    assert(entry && "bodySchema" in entry);
    const address = "شارع الزبيري\nالهاتف 01234567";
    const create = {
      action: "create", name: "صيدلية الاختبار", address,
      sourceNotes: "بيانات تجارية منشورة", idempotencyKey: randomUUID(),
    };
    const initial = await snapshot();
    assert.equal((await call(path, { dryRun: false, items: [create] }, "admin")).status, 403);
    const preview = await call(path, { dryRun: true, items: [create] });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.items[0].result, "created");
    assert.deepEqual(await snapshot(), initial);
    const created = await call(path, { dryRun: false, items: [create] });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const cardId = created.data.items[0].cardId;
    const card = (await db.query<{ data: Record<string, string>; revision: number }>(
      "SELECT data,revision FROM medicine_market_cards WHERE id=$1", [cardId],
    )).rows[0]!;
    assert.equal(card.data.address, address);
    assert.equal(card.data.sourceNotes, create.sourceNotes);
    const saved = await snapshot();
    assert.equal((await call(path, { dryRun: false, items: [create] })).data.items[0].result, "unchanged");
    assert.deepEqual(await snapshot(), saved);
    const changed = { action: "update", cardId, expectedRevision: card.revision, address: address + " / 777123456" };
    const wrongKind = { ...changed, cardId: ids.medicine, expectedRevision: 1 };
    assert.equal((await call(path, { dryRun: false, items: [changed, wrongKind] })).status, 409);
    assert.deepEqual(await snapshot(), saved);
    assert.equal((await call(path, { dryRun: false, items: [changed] })).data.items[0].result, "updated");
    assert.equal((await call(path, { dryRun: false, items: [changed] })).data.items[0].result, "unchanged");
    const duplicate = { ...create, idempotencyKey: randomUUID() };
    assert.equal((await call(path, { dryRun: false, items: [duplicate] })).status, 409);
  });

  await t.test("image storage is atomic, medicine-only and does not link the card image", async () => {
    const before = await snapshot();
    const crossKind = await call("/owner/images-batch", { items: [photo, { ...photo, cardId: ids.agent }] });
    assert.equal(crossKind.status, 400); assert.equal(crossKind.data.error.code, "image_batch_kind");
    assert.deepEqual(await snapshot(), before);
    const badDecode = await call("/owner/images-batch", { items: [photo, { ...photo, dataUrl: "data:image/webp;base64," + "A".repeat(60) }] });
    assert.equal(badDecode.status, 400); assert.deepEqual(await snapshot(), before);
    const uploaded = await call("/owner/images-batch", { items: [photo, { ...photo, cardId: ids.second }] });
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.data));
    assert.equal(uploaded.data.items.length, 2);
    assert(uploaded.data.items.every((image: any) => image.width < 200 && image.height < 120 && image.bytes <= 204800 && image.iconBytes <= 16384));
    assert.equal(await count("market_image_uploads"), before.uploads + 2);
    assert.equal(await count("market_image_variants"), before.variants + 2);
    assert.equal(await count("audit_events"), before.audit + 2);
    assert.deepEqual((await snapshot()).cards, before.cards, "upload must not set image fields or revisions");
    const stored = (await db.query<{ preview_bytes: Uint8Array | null; storage_version: number }>("SELECT preview_bytes,storage_version FROM market_image_variants")).rows;
    assert(stored.every(row => row.preview_bytes === null && row.storage_version === 2), "main+icon only; no third persisted copy");
  });
  await t.test("only an active owner can recover matching stored image receipts from audit", async () => {
    const uploads = (await db.query<{
      id: string; card_id: number; uploaded_by: number; byte_size: number;
      width: number; height: number; created_at: Date;
    }>("SELECT id,card_id,uploaded_by,byte_size,width,height,created_at FROM market_image_uploads ORDER BY card_id")).rows;
    assert.equal(uploads.length, 2, "the preceding image batch created real stored uploads");
    const first = uploads[0]!, second = uploads[1]!;
    const privateMarker = "private-source-url-must-not-be-returned";
    // Receipt dimensions and bytes must come from the stored upload, not untrusted audit metadata.
    await db.query("UPDATE audit_events SET after_value=after_value || $1::jsonb WHERE action='image_upload'", [
      { size: -1, width: 99999, height: 99999, sourceUrl: privateMarker, rawMetadata: privateMarker },
    ]);
    const invalidEvents: number[] = [];
    for (const [cardId, actorId, imageId, action] of [
      [first.card_id, first.uploaded_by, second.id, "image_upload"],
      [first.card_id, member.id, first.id, "image_upload"],
      [first.card_id, first.uploaded_by, randomUUID(), "image_upload"],
      [first.card_id, first.uploaded_by, "not-a-uuid", "image_upload"],
      [first.card_id, first.uploaded_by, first.id, "field_change"],
    ] as const) {
      const result = await db.query<{ id: number }>(
        "INSERT INTO audit_events(actor_id,actor_name,scope,action,target_type,target_id,after_value) " +
        "VALUES($1,'Test','public',$2,'medicine-market',$3,$4) RETURNING id",
        [actorId, action, cardId, { imageId, sourceUrl: privateMarker }],
      );
      invalidEvents.push(Number(result.rows[0]!.id));
    }
    const before = await snapshot();
    const audit = async (who: string) => {
      const response = await fetch(root + "/audit?pageSize=100", { headers: { "x-test-user": who } });
      return { status: response.status, data: await response.json() as any };
    };
    const recovered = await audit("owner");
    assert.equal(recovered.status, 200, JSON.stringify(recovered.data));
    const receipts = recovered.data.items.filter((item: any) => item.imageUpload != null);
    assert.equal(receipts.length, uploads.length, "only matching image-upload events expose receipts");
    for (const upload of uploads) {
      const event = receipts.find((item: any) => item.imageUpload.imageId === upload.id);
      assert(event, "a stored upload remains recoverable even before it is linked to the card");
      const receipt = event.imageUpload;
      assert.deepEqual(Object.keys(receipt).sort(), ["imageId", "cardId", "url", "createdAt", "bytes", "width", "height"].sort());
      assert.equal(receipt.cardId, upload.card_id);
      assert.equal(Number(event.target_id), upload.card_id);
      assert.equal(receipt.url, `/api/medicine-market/images/${upload.id}`);
      assert.equal(receipt.bytes, upload.byte_size);
      assert.equal(receipt.width, upload.width);
      assert.equal(receipt.height, upload.height);
      assert.equal(new Date(receipt.createdAt).getTime(), new Date(upload.created_at).getTime());
    }
    for (const eventId of invalidEvents) {
      const event = recovered.data.items.find((item: any) => Number(item.id) === eventId);
      assert(event, "unmatched events remain visible as ordinary audit rows");
      assert.equal(event.imageUpload == null, true, "a wrong card, actor, action or missing image cannot produce a receipt");
    }
    assert(!JSON.stringify(recovered.data).includes(privateMarker));
    assert(recovered.data.items.every((item: any) => !Object.hasOwn(item, "after_value") && !Object.hasOwn(item, "before_value")));
    assert.equal((await audit("member")).status, 403);
    for (const who of ["admin", "monitor"]) {
      const result = await audit(who);
      assert.equal(result.status, 200, who);
      assert(result.data.items.every((item: any) => !Object.hasOwn(item, "imageUpload")), who + " may inspect audit, not upload receipts");
      assert(!JSON.stringify(result.data).includes(privateMarker));
    }
    for (const who of ["visitor", "suspended", "archived"]) {
      const result = await audit(who);
      assert([200, 401, 403].includes(result.status), who);
      if (result.status === 200) assert(result.data.items.every((item: any) => item.imageUpload == null), who + " has no active owner authority");
    }
    assert.deepEqual(await snapshot(), before, "receipt recovery only reads existing uploads and audit events");
  });
  await t.test("scientific name import previews, keeps existing IDs and can be retried", async () => {
    const path = "/owner/scientific-names-batch";
    const entry = (englishName: string, arabicName?: string) => ({
      englishName, arabicName, idempotencyKey: randomUUID(), englishIdempotencyKey: randomUUID(),
    });
    const sodium = { ...entry("Example sodium", "مثال صوديوم"), source: "WHO recommended list 96" };
    const input = { source: "isolated test", items: [entry("Scientific"), sodium, entry("Example calcium")] };
    const before = await snapshot();
    assert.equal((await call(path, input, "member")).status, 403);
    assert.equal((await call(path, input, "visitor")).status, 403);
    const preview = await call(path, input);
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.deepEqual(preview.data.items.map((row: {status: string}) => row.status), ["existing", "ready", "ready"]);
    assert.deepEqual(await snapshot(), before);
    const apply = { ...input, dryRun: false };
    const imported = await call(path, apply);
    assert.equal(imported.status, 200, JSON.stringify(imported.data));
    assert.deepEqual(imported.data.items.map((row: {status: string}) => row.status), ["existing", "created", "created"]);
    assert.equal(imported.data.items[0].cardIds[0], ids.scientific);
    const sodiumId = imported.data.items[1].cardIds[0];
    const card = (await db.query<{ name: string; data: { englishName: string }; revision: number; status: string }>(
      "SELECT name,data,revision,status FROM medicine_market_cards WHERE id=$1", [sodiumId],
    )).rows[0];
    assert.equal(card?.name, "مثال صوديوم");
    assert.equal(card?.data.englishName, "Example sodium");
    assert.equal(card?.revision, 2);
    assert.equal(card?.status, "published");
    const { rows: receipts } = await db.query<{ id: number; field_key: string; source: string }>(
      `SELECT id,field_key,previous_value,proposed_value,source,idempotency_key,published,status,reviewer_id
       FROM medicine_market_contributions WHERE card_id=$1 ORDER BY id`, [sodiumId],
    );
    assert.deepEqual(receipts.map(({ id: _id, ...row }) => row), [
      { field_key: "name", previous_value: null, proposed_value: "مثال صوديوم", source: "",
        idempotency_key: sodium.idempotencyKey, published: true, status: "approved", reviewer_id: owner.id },
      { field_key: "englishName", previous_value: null, proposed_value: "Example sodium", source: sodium.source,
        idempotency_key: sodium.englishIdempotencyKey, published: true, status: "approved", reviewer_id: owner.id },
    ]);
    const { rows: auditRows } = await db.query(
      "SELECT action,before_value,after_value FROM audit_events WHERE target_id=$1 ORDER BY id", [sodiumId],
    );
    assert.deepEqual(auditRows, [
      { action: "medicine-market.create", before_value: null,
        after_value: { kind: "scientific-name", name: "مثال صوديوم", status: "published" } },
      { action: "medicine-market.contribute", before_value: { field: "englishName", value: null },
        after_value: { contributionId: receipts[1]!.id, field: "englishName", value: "Example sodium", published: true } },
    ]);
    const after = await snapshot();
    const replay = await call(path, apply);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data.items.map((row: {cardIds: number[]}) => row.cardIds),
      imported.data.items.map((row: {cardIds: number[]}) => row.cardIds));
    assert.deepEqual(await snapshot(), after);
    const collision = { ...entry("Example late UUID collision"), englishIdempotencyKey: sodium.englishIdempotencyKey };
    assert.equal((await call(path, { ...apply, items: [entry("Example rolled-back name"), collision] })).status, 409);
    assert.deepEqual(await snapshot(), after, "a late contribution collision rolls back cards, receipts and audit");

    const many = { ...apply, items: Array.from({ length: 400 }, (_, i) => entry(`Example bulk ingredient ${i}`)) };
    const bulk = await call(path, many);
    assert.equal(bulk.status, 200, JSON.stringify(bulk.data));
    assert.equal(bulk.data.items.length, 400);
    assert(bulk.data.items.every((row: {status: string; cardIds: number[]}) => row.status === "created" && row.cardIds.length === 1));
    assert.equal((await call(path, { ...many, items: [...many.items, entry("Example 401st name")] })).status, 400);
  });
  await t.test("only the active owner can explicitly publish a new photo on an already public prescription", async () => {
    const makeCard = async (name: string, status: string) =>
      (await db.query<{ id: number }>(
        "INSERT INTO medicine_market_cards(kind,name,normalized_name,status,created_by,idempotency_key) VALUES('prescription',$1,$1,$2,$3,$4) RETURNING id",
        [name, status, owner.id, randomUUID()],
      )).rows[0]!.id;
    const cardId = await makeCard("Synthetic published prescription", "published");
    const draftId = await makeCard("Synthetic private prescription", "pending");
    const publicPath = `/cards/${cardId}/contributions`;
    async function upload(to: number, who = "owner") {
      const saved = await call(`/cards/${to}/images`, { dataUrl: photo.dataUrl }, who);
      assert.equal(saved.status, 201, JSON.stringify(saved.data));
      return saved.data.url as string;
    }
    const old = await upload(cardId);
    await db.query("UPDATE medicine_market_cards SET data=jsonb_build_object('image',$1::text) WHERE id=$2", [old, cardId]);
    const next = await upload(cardId);
    const earlier = await upload(cardId);
    const otherCard = await upload(draftId);
    const fromMember = await upload(cardId, "member");
    const data = (value: string, publish = true, expected = old) => ({
      fieldKey: "image", value, expectedValue: expected, idempotencyKey: randomUUID(),
      ...(publish ? { publishPrescriptionImage: true } : {}),
    });
    const pending = await call(publicPath, data(earlier, false));
    assert.equal(pending.status, 201, JSON.stringify(pending.data));
    assert.equal(pending.data.contribution.status, "pending");
    assert.equal(pending.data.card.data.image, old);
    const publicAssetStatus = async (url: string) => {
      const response = await fetch(root + url.replace("/api/medicine-market", ""));
      await response.arrayBuffer();
      return response.status;
    };
    assert.equal(await publicAssetStatus(next), 404);
    for (const who of ["admin", "member", "visitor", "archived", "suspended"]) {
      assert.equal((await call(publicPath, data(next), who)).status, 403, who);
    }
    for (const value of [otherCard, fromMember, "https://example.test/other.webp"]) {
      assert.equal((await call(publicPath, data(value))).status, 400);
    }
    assert.equal((await call(`/cards/${draftId}/contributions`, data(otherCard))).status, 400);
    assert.equal((await call(publicPath, data(next, true, earlier))).status, 409);
    assert.equal((await call("/owner/contributions-batch", { items: [{ cardId, ...data(next) }] })).status, 400);
    const input = data(next);
    const saved = await call(publicPath, input);
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.equal(saved.data.card.data.image, next);
    assert.equal(saved.data.contribution.status, "approved");
    assert.equal(saved.data.contribution.published, true);
    assert.equal(saved.data.contribution.reviewerId, owner.id);
    assert.equal(saved.data.contribution.awardedPoints, 0);
    assert.equal(await publicAssetStatus(next), 200);
    assert.equal(await publicAssetStatus(old), 404);
    assert.equal(await publicAssetStatus(earlier), 404);
    assert.deepEqual((await db.query("SELECT status,published FROM medicine_market_contributions WHERE id=$1",
      [pending.data.contribution.id])).rows, [{ status: "pending", published: false }]);
    const replay = await call(publicPath, input);
    assert.equal(replay.status, 201);
    assert.equal(replay.data.contribution.id, saved.data.contribution.id);
    assert.equal(replay.data.card.revision, saved.data.card.revision);
    // A non-owner still saves to review even after owner direct publishing.
    const memberProposal = await call(publicPath, data(fromMember, false, next), "member");
    assert.equal(memberProposal.status, 201, JSON.stringify(memberProposal.data));
    assert.equal(memberProposal.data.contribution.status, "pending");
    assert.equal(memberProposal.data.card.data.image, next);
    assert.equal(await publicAssetStatus(fromMember), 404);
    assert.equal(await publicAssetStatus(otherCard), 404);
  });

  await t.test("medicine byte cap applies to uploads and the idempotent backfill only for product assets", async () => {
    const large = await sharp(randomBytes(480 * 360 * 3), { raw: { width: 480, height: 360, channels: 3 } })
      .webp({ quality: 82 }).toBuffer();
    assert.ok(large.length > 50_000 && large.length <= 204800);
    const dataUrl = "data:image/webp;base64," + large.toString("base64");
    const single = await call(`/cards/${ids.medicine}/images`, { dataUrl });
    const batch = await call("/owner/images-batch", { items: [{ cardId: ids.second, dataUrl }] });
    const nonMedicine = await call(`/cards/${ids.agent}/images`, { dataUrl });
    for (const response of [single, batch, nonMedicine]) assert.equal(response.status, 201, JSON.stringify(response.data));
    const product = single.data, otherProduct = batch.data.items[0];
    for (const upload of [product, otherProduct]) {
      assert.ok(upload.bytes > 0 && upload.bytes <= 50_000);
      assert.equal(upload.bytes, upload.mainBytes);
      assert.ok(upload.iconBytes > 0 && upload.iconBytes <= 16384);
    }
    assert.equal(nonMedicine.data.bytes, large.length);
    const uploadId = product.url.split("/").at(-1);
    const asset = async (url: string) => (await db.query<{ length: number; icon: string; main: string; extra: boolean }>(
      `SELECT octet_length(i.image_bytes) AS length,md5(v.icon_bytes) AS icon,md5(i.image_bytes) AS main,
        v.preview_bytes IS NOT NULL AS extra FROM market_image_uploads i JOIN market_image_variants v ON v.image_id=i.id
        WHERE v.source_url=$1`, [url])).rows[0]!;
    const standard = await asset(nonMedicine.data.url), unchanged = await asset(otherProduct.url);
    const historical = await asset(product.url);
    // A version-two upload that is no longer the card's displayed photo, plus a legacy third copy.
    await db.query("UPDATE market_image_uploads SET image_bytes=$2, byte_size=1 WHERE id=$1", [uploadId, large]);
    await db.query("UPDATE market_image_variants SET preview_bytes=$2 WHERE image_id=$1", [uploadId, large]);
    // A legacy cross-card reference must not turn another card's upload into a medicine photo.
    await db.query("UPDATE medicine_market_cards SET data=data||jsonb_build_object('image',$2::text) WHERE id=$1",
      [ids.medicine, nonMedicine.data.url]);
    const before = await marketImageBackfillStatus(pool);
    assert.equal(before.oversizedMedicine, 1);
    assert.equal(before.pending, 1);
    assert.ok(startMarketImageBackfill(pool));
    const after = await marketImageBackfillStatus(pool);
    assert.equal(after.run?.failed, 0); assert.equal(after.run?.processed, 1);
    assert.equal(after.oversizedMedicine, 0); assert.equal(after.pending, 0);
    const saved = await asset(product.url);
    assert.ok(saved.length <= 50_000);
    assert.equal(saved.icon, historical.icon);
    assert.equal(saved.extra, false);
    assert.deepEqual(await asset(nonMedicine.data.url), standard);
    assert.deepEqual(await asset(otherProduct.url), unchanged);
    assert.ok(startMarketImageBackfill(pool));
    assert.equal((await marketImageBackfillStatus(pool)).run?.processed, 0);
  });

});
