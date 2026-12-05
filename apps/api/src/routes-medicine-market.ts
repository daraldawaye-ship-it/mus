import { marketCompactLocationLabel } from "../../../packages/contracts/src/market-location-labels.ts";
import type { MarketReferenceEntry } from "../../../packages/contracts/src/medicine-market.ts";
import { formatMarketMapPoint, readMarketMapPoint } from "../../../packages/contracts/src/market-address-map.ts";
import { agentCatalogImagesRoutes } from "./market/agent-catalog-images.ts";
import { ownerMarketCardNotesRoutes } from "./market/owner-card-notes.ts";
import { readPublicDiscovery } from "./market/public-discovery.ts";
import { notifyOwnerMarketReferral } from "./services/owner-notices.ts";
import { hasMarketAdmin1 } from "./market/admin1.ts";
import type { MarketViewer } from "./market/transport.ts";
import { marketCardCoverage } from "./market/card-coverage.ts";
import { marketNotModified, sendMarketRead } from "./market/conditional-read.ts";
import { marketStagingRoutes } from "./routes-market-staging.ts";
import { buildAgentShareImage, buildMarketImageVariants, storeMarketImageVariants, readMarketImageVariant,
  startMarketImageBackfill, marketImageBackfillStatus, downloadPublicImage, ownerProductImageUrlPattern, validateOwnerProductImageUrl } from "./market/image-variants.ts";
import { Router, type Request } from "express";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { z } from "zod";
import {
  marketKinds,
  acceptsGenericMarketAgent,
  acceptsGenericMarketManufacturer,
  marketCardSortForKind,
  marketCardSortKeys,
  marketRelatedCardRules,
  marketRelatedViews,
  isMarketRelatedView,
  type MarketCardSort,
  marketTypes,
  isMarketAdministrativeKind,
  type MarketCard,
  type MarketComment,
  type MarketContribution,
  type MarketField,
  type MarketKind,
  type MarketPermissions,
  type MarketRelatedMedicinesPage,
} from "../../../packages/contracts/src/medicine-market.ts";
import { normalizeReferralCategory, userCategorySchema } from "../../../packages/contracts/src/user-category.ts";
import type { User } from "../../../packages/contracts/src/index.ts";
import { actor, handler, id, parse } from "./http.ts";
import { transaction, type Database } from "./db.ts";
import { currentActor } from "./policies/access.ts";
import { deny, HttpError, missing } from "./errors.ts";

const marketMedicineAdminQuery = z.object({
  sort: z.enum(["id","name","englishName","dosageForm","composition","classification","agent","manufacturer","hasImage","updatedAt","agentMedicines","agentManufacturers","compositionMedicines","manufacturerMedicines","manufacturerAgent","importance"]).default("updatedAt"),
  direction: z.enum(["asc","desc"]).default("desc"),
  image: z.enum(["all","present","missing"]).default("all"),
  agentLink: z.enum(["all","present","missing"]).default("all"),
  compositionLink: z.enum(["all","present","missing"]).default("all"),
  classificationLink: z.enum(["all","present","missing"]).default("all"),
  manufacturerLink: z.enum(["all","present","missing"]).default("all"),
});

const marketDefineAgentsBatchSchema = z.object({
  after:z.number().int().min(0).max(2147483647),
  maxId:z.number().int().min(0).max(2147483647),
  limit:z.number().int().min(1).max(50).default(30),
}).strict();

const root = "/medicine-market";
// Unset values sort last. Only validated signed integers can participate.
const unsetMarketDisplayOrder = "2147483648::bigint";
const displayOrder = (alias: string) =>
  `COALESCE(CASE WHEN ${alias}.data->>'displayOrder' ~ '^-?[0-9]{1,10}$' THEN
    CASE WHEN (${alias}.data->>'displayOrder')::bigint BETWEEN -2147483648 AND 2147483647
      THEN (${alias}.data->>'displayOrder')::bigint END END, ${unsetMarketDisplayOrder})`;

const json = (v: unknown) => JSON.stringify(v ?? null);
const norm = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v !== null && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, x]) => [k, canonical(x)]),
        )
      : (v ?? null);
const same = (a: unknown, b: unknown) =>
  json(canonical(a)) === json(canonical(b));
const trusted = (u: User | null) =>
  !!u &&
  (u.owner ||
    u.kind === "admin" ||
    u.kind === "supervisor" ||
    u.editor ||
    u.monitor);
const perms = (u: MarketViewer | null): MarketPermissions => ({
  canContribute: !!u && !u.suspended,
  canModerate: !!u && !u.suspended && (u.owner || u.kind === "admin"),
  canConfigure: !!u && !u.suspended && (u.owner || u.kind === "admin"),
  canArchive: !!u && !u.suspended && (u.owner || u.kind === "admin"),
  canSeeMinistry: !!u && (u.owner || u.kind === "admin" || u.monitor),
  canSeeAccounting: !!u && u.owner,
  canManageDisplayOrder: !!u && !u.suspended && !u.archived && (u.owner || u.marketAdmin1 === true),
});
const canField = (field: MarketField, p: MarketPermissions) =>
  field.visibility === "public" ||
  (field.visibility === "ministry" && p.canSeeMinistry) ||
  (field.visibility === "accounting" && p.canSeeAccounting) ||
  (field.visibility === "admin1" && p.canManageDisplayOrder === true);
/** Hide obsolete catalog fields without deleting historical source data. */
const medicineHiddenKeys = ["countryCode","governorateCode","cityCode","currency","barcode"] as const;
const placeKinds = ["pharmacy","wholesaler","agent","doctor","hospital","clinic","college"] as const;
const placeHiddenKeys = ["countryCode","governorateCode"] as const;
const isShownOnMarketCard = (kind:string, field:MarketField, p:MarketPermissions) =>
  canField(field,p) &&
  !(kind==="medicine" && (medicineHiddenKeys as readonly string[]).includes(field.key)) &&
  !((placeKinds as readonly string[]).includes(kind) &&
      (placeHiddenKeys as readonly string[]).includes(field.key));
const findType = (kind: string) =>
  marketTypes.find((t) => t.key === kind) ?? missing("نوع الكرت غير موجود");
const findField = (kind: string, key: string) =>
  findType(kind).fields.find((f) => f.key === key) ??
  missing("الحقل غير موجود");
const conflict = (
  message = "تغيّرت القيمة منذ فتحها؛ حدّث الكرت قبل المحاولة",
) => new HttpError(409, "conflict", message);
const decimal = z
  .string()
  .trim()
  .overwrite((s) =>
    s
      .replace(/[٠-٩]/g, (c) => String("٠١٢٣٤٥٦٧٨٩".indexOf(c)))
      .replace(/[۰-۹]/g, (c) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(c)))
      .replace(/٫/g, "."),
  )
  .regex(
    /^(?:0|[1-9]\d{0,11})(?:\.\d{1,6})?$/,
    "أدخل عددًا عشريًا موجبًا أو صفرًا دون فواصل آلاف",
  )
  .transform((s) =>
    s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s,
  );
const positive = decimal.refine(
  (s) => /[1-9]/.test(s),
  "القوة يجب أن تكون موجبة",
);
const text = z.string().trim().max(300);
const url = z
  .string()
  .trim()
  .max(2000)
  .refine((s) => {
    try {
      const u = new URL(s);
      return u.protocol === "https:" && !u.username && !u.password;
    } catch {
      return false;
    }
  }, "استخدم رابط HTTPS صالحًا");
/** Per-line search can target a commercial medicine or a generic composition.
 * Legacy number/null rows remain valid without a destructive migration. */
const prescriptionCardId = z.number().int().positive().max(2147483647);
const prescriptionLineSchema = z.union([
  prescriptionCardId.nullable(),
  z.object({
    kind: z.enum(["medicine","composition"]),
    id: prescriptionCardId.nullable(),
  }).strict(),
]);
const prescriptionLinesSchema = z.array(prescriptionLineSchema).min(1).max(20);
const prescriptionCreateSchema = z.object({
  idempotencyKey:z.string().uuid(),
  prescriptionLines:prescriptionLinesSchema,
  imageDataUrl:z.string().min(50).max(700000),
}).strict();
const ingredient = z
  .object({
    scientificId: z.number().int().positive(),
    strength: positive,
    unit: z.string().trim().min(1).max(30),
    denominator: positive.optional(),
    denominatorUnit: z.string().trim().min(1).max(30).optional(),
  })
  .strict()
  .refine(
    (x) => !!x.denominator === !!x.denominatorUnit,
    "أدخل مقدار التركيز ووحدته معًا",
  );
const contact = z
  .object({
    name: z.string().trim().min(1).max(150),
    role: z.string().trim().max(150).optional(),
    phone: z.string().trim().min(3).max(40),
  })
  .strict();
function normalizeValue(field: MarketField, value: unknown): unknown {
  if (field.key === "addressMapPoint" && value !== null && value !== "") {
    const point = readMarketMapPoint(value);
    if (!point) throw new HttpError(400, "validation", "أدخل إحداثيات موقع صحيحة");
    return formatMarketMapPoint(point);
  }
  if (value === null || value === "") {
    if (field.key === "name")
      throw new HttpError(400, "validation", "الاسم مطلوب");
    return null;
  }
  switch (field.type) {
    case "text":
      return parse(
        field.key === "name"
          ? text.min(1)
          : field.key === "currency"
            ? z
                .string()
                .trim()
                .regex(/^[A-Za-z]{3}$/, "رمز العملة من ثلاثة أحرف مثل YER")
                .transform((s) => s.toUpperCase())
            : text,
        value,
      );
    case "textarea":
      return parse(z.string().trim().max(5000), value);
    case "boolean":
      return parse(z.boolean(), value);
    case "integer": {
      const digits = typeof value === "string" ? value.trim().normalize("NFKC")
        .replace(/[٠-٩]/g, c => String("٠١٢٣٤٥٦٧٨٩".indexOf(c)))
        .replace(/[۰-۹]/g, c => String("۰۱۲۳۴۵۶۷۸۹".indexOf(c)))
        .replace(/^−/, "-") : value;
      const integer = z.number().int().min(-2147483648).max(2147483647);
      return parse(z.union([integer, z.string().regex(/^-?\d{1,10}$/).transform(Number).pipe(integer)]), digits);
    }
    case "decimal":
      return parse(decimal, value);
    case "percent":
      return parse(
        decimal.refine((s) => {
          const [a, b = ""] = s.split(".");
          return BigInt(a!) * 1000000n + BigInt(b.padEnd(6, "0")) <= 100000000n;
        }, "النسبة بين صفر و100"),
        value,
      );
    case "url":
      // Uploaded market photos use a same-origin image path. Existing HTTPS
      // images remain readable/editable until contributors replace them.
      if(field.key==="image" && typeof value==="string" &&
         /^\/api\/medicine-market\/images\/[a-f0-9-]{36}$/.test(value))
        return value;
      return parse(url, value);
    case "date":
      return parse(
        z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .refine((s) => {
            const d = new Date(s + "T00:00:00Z");
            return (
              Number.isFinite(d.getTime()) &&
              d.toISOString().slice(0, 10) === s &&
              s >= "0001-01-01"
            );
          }, "تاريخ غير صالح"),
        value,
      );
    case "relation":
      return parse(z.number().int().positive().max(2147483647), value);
    case "reference":
      return parse(z.string().trim().min(2).max(48).regex(/^[A-Za-z0-9_-]+$/), value);
    case "mobile-phone":
      return parse(z.string().trim().regex(/^7[0-9]{8}$/, "الموبايل يجب أن يبدأ بـ7 ويتكون من 9 أرقام"), value);
    case "landline-phone":
      // User's example 014322238 has 9 digits; other supplied local fixed
      // numbers have 8. Accept only exactly 8 digits, never truncate 9-digit examples.
      return parse(z.string().trim().regex(/^0[0-9]{7}$/, "الهاتف الثابت يبدأ بـ0 ويتكون من 8 أرقام فقط"), value);
    case "contacts":
      return parse(z.array(contact).max(30), value);
    case "ingredients":
      return parse(z.array(ingredient).min(1).max(20), value);
    case "prescription-lines":
      return parse(prescriptionLinesSchema, value);
    case "accounting":
      return parse(
        z
          .array(
            z
              .object({
                system: z.string().trim().min(1).max(100),
                identifier: z.string().trim().min(1).max(100),
              })
              .strict(),
          )
          .max(8),
        value,
      );
  }
}
async function validateReferences(
  db: Database,
  field: MarketField,
  value: unknown,
  source?: QueryResultRow,
) {
  if (value === null) return;
  if (field.key === "genericMedicineId") {
    if (source?.kind !== "composition" || source.status !== "published" || source.archived)
      throw new HttpError(400, "invalid_generic_composition", "عرّف الصنف العام من تركيب منشور وفعال.");
    // Lock the candidate before checking its links, including concurrent definitions.
    const candidate = (await db.query(
      "SELECT data FROM medicine_market_cards WHERE id=$1 AND kind='medicine' AND status='published' AND NOT archived FOR NO KEY UPDATE",
      [value],
    )).rows[0];
    if (!candidate)
      throw new HttpError(400, "invalid_reference", "اختر صنفًا منشورًا وفعالًا.");
    const { agentId, manufacturerId, compositionId } = candidate.data;
    if (!acceptsGenericMarketAgent(agentId) || !acceptsGenericMarketManufacturer(manufacturerId) || (compositionId && String(compositionId) !== String(source.id)))
      throw new HttpError(400, "invalid_generic_medicine", "اختر صنفًا بلا وكيل أو مصنع تجاري، وغير مرتبط بتركيب آخر. يسمح بتصنيف «صنف عام» و«تصنيع عام».");
    const definedElsewhere = await db.query(
      "SELECT id FROM medicine_market_cards WHERE kind='composition' AND status='published' AND NOT archived AND id<>$1 AND data->>'genericMedicineId'=$2 LIMIT 1",
      [source.id, String(value)],
    );
    if (definedElsewhere.rowCount)
      throw new HttpError(409, "generic_medicine_already_defined", "هذا الصنف معرّف كصنف عام لتركيب آخر.");
    return;
  }
  if (field.type === "prescription-lines") {
    const rows = value as z.infer<typeof prescriptionLinesSchema>;
    const links = rows.flatMap((line) => {
      if (line === null) return [];
      if (typeof line === "number") return [{kind:"medicine" as const,id:line}];
      return line.id === null ? [] : [{kind:line.kind,id:line.id}];
    });
    if (links.length) {
      const ids = [...new Set(links.map((line)=>line.id))];
      const found = await db.query<{id:number;kind:string}>(
        "SELECT id,kind FROM medicine_market_cards WHERE id=ANY($1::integer[])"+
        " AND kind=ANY($2::text[]) AND status='published' AND NOT archived FOR SHARE",
        [ids,["medicine","composition"]],
      );
      const actual = new Set(found.rows.map((row)=>row.kind+":"+row.id));
      if (links.some((line)=>!actual.has(line.kind+":"+line.id)))
        throw new HttpError(400,"invalid_prescription_reference",
          "اختر صنفًا أو تركيبًا منشورًا وصحيحًا لكل سطر، أو اترك السطر فارغًا");
    }
    return;
  }
  if (field.type === "reference") {
    const referenceKind =
      field.key === "countryCode" ? "country" :
      field.key === "governorateCode" ? "governorate" :
      field.key === "cityCode" ? "city" : null;
    if (!referenceKind) throw new HttpError(400, "invalid_reference", "حقل جغرافي غير معروف");
    const valid = await db.query(
      "SELECT 1 FROM market_reference_entries WHERE kind=$1 AND code=$2",
      [referenceKind, value],
    );
    if (!valid.rowCount)
      throw new HttpError(400, "invalid_reference", "الاسم غير موجود في القائمة الإدارية المعتمدة");
    return;
  }
  const refs =
    field.type === "relation"
      ? [{ id: value as number, kind: field.relationKind! }]
      : field.type === "ingredients"
        ? (value as { scientificId: number }[]).map((v) => ({
            id: v.scientificId,
            kind: "scientific-name",
          }))
        : [];
  for (const ref of refs) {
    const row = (
      await db.query(
        "SELECT id FROM medicine_market_cards WHERE id=$1 AND kind=$2 AND status='published' AND NOT archived FOR SHARE",
        [ref.id, ref.kind],
      )
    ).rows[0];
    if (!row)
      throw new HttpError(
        400,
        "invalid_reference",
        "اختر كرتًا منشورًا وفعالًا من النوع الصحيح",
      );
  }
}
async function defaultEnabled(
  db: Database,
  _req: Request,
  section = "medicine-market",
  lock = false,
) {
  const keys =
    section === "medicine-market"
      ? ["public.medicine-market"]
      : ["public.medicine-market", `public.${section}`];
  const rows = await db.query(
    `SELECT enabled FROM page_settings WHERE company_id IS NULL AND page_key=ANY($1::text[]) ${lock ? "FOR SHARE" : ""}`,
    [keys],
  );
  if (rows.rows.some((r) => !r.enabled)) deny("هذه الصفحة موقوفة حاليًا");
}
async function defaultViewer(
  db: Database,
  req: Request,
  write = false,
): Promise<MarketViewer | null> {
  const u = req.auth ? await currentActor(db, actor(req), write) : null;
  if (write && (!u || u.suspended)) {
    if (!u) actor(req);
    deny("الحساب موقوف عن المشاركة");
  }
  return u && !req.auth?.visitorOnly ? { ...u, marketAdmin1: await hasMarketAdmin1(db, u) } : u;
}
async function auditMarket(
  db: Database,
  u: User,
  action: string,
  targetId: number | null,
  before: object | null,
  after: object | null,
) {
  await db.query(
    "INSERT INTO audit_events(actor_id,actor_name,scope,company_id,action,target_type,target_id,before_value,after_value) VALUES($1,$2,'public',NULL,$3,'medicine-market',$4,$5,$6)",
    [
      u.id,
      u.displayName,
      `medicine-market.${action}`,
      targetId,
      before ? json(before) : null,
      after ? json(after) : null,
    ],
  );
}
function pagination(req: Request) {
  const q = parse(z.string().max(200), req.query.q ?? "");
  const page = parse(
      z.coerce.number().int().positive().max(1000000),
      req.query.page ?? 1,
    ),
    pageSize = parse(
      z.coerce.number().int().positive().max(100),
      req.query.pageSize ?? 20,
    );
  return { q, page, pageSize, offset: (page - 1) * pageSize };
}
function navigationRequested(req: Request) {
  return parse(z.enum(["true", "false"]), req.query.navigation ?? "false") === "true";
}
function cardData(
  row: QueryResultRow,
  p: MarketPermissions,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row.data as Record<string, unknown>).filter(([k]) => {
      const f = findType(row.kind).fields.find((x) => x.key === k);
      return f && isShownOnMarketCard(row.kind, f, p);
    }),
  );
}
export const guestMarketCardData = (row: QueryResultRow) => cardData(row, perms(null));
function cardOutput(row: QueryResultRow, p: MarketPermissions): MarketCard {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    data: cardData(row, p),
    status: row.status,
    archived: row.archived,
    revision: row.revision,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    likes: Number(row.likes ?? 0),
    ...(row.opens != null ? { statistics: {
      opens: Number(row.opens), comments: Number(row.comments), relations: {
        ...row.relations,
        ...(row.alternatives_count != null ? { alternatives: Number(row.alternatives_count) } : {}),
      },
      ratingAverage: row.rating_average == null ? null : Number(row.rating_average),
      ratingCount: Number(row.rating_count ?? 0),
    } } : {}),
    ratingAverage:
      row.rating_average == null ? null : Number(row.rating_average),
    ratingCount: Number(row.rating_count ?? 0),
    myLiked: row.my_liked ?? false,
    myRating: row.my_rating ?? null,
  };
}
/** Hydrate only the displayed page. Indexed public lookups per item in
 * one read, with no change to catalog count, sorting or pagination. */
async function medicineListFacts(db: Database, cards: MarketCard[], prescriptionLookup = false): Promise<MarketCard[]> {
  const medicines = cards.filter(card => card.kind === "medicine" && !card.archived && card.status === "published");
  if (!medicines.length) return cards;
  const ref = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 0 && v <= 2147483647 ? v : null;
  const {rows} = await db.query<{
    id: number; composition: string | null; "dosageForm": string | null;
    classification: string | null; agent: string | null; manufacturer: string | null;
    prescriptionRelationTerms?: string[];
  }>(`
    SELECT i.id, comp.name composition, form.name "dosageForm", cls.name classification, agent.name agent, maker.name manufacturer${prescriptionLookup ? `,
      array_remove(ARRAY[comp.data->>'keywords',comp.data->>'arabicSearchKey',
        comp.data->>'englishName',agent.data->>'englishName',agent.data->>'arabicSearchKey'],NULL)
        AS "prescriptionRelationTerms"` : ""}
    FROM unnest($1::int[], $2::int[], $3::int[], $4::int[]) i(id, composition_id, agent_id, manufacturer_id)
    LEFT JOIN medicine_market_cards comp ON comp.id=i.composition_id AND comp.kind='composition'
      AND comp.status='published' AND NOT comp.archived
    LEFT JOIN medicine_market_cards form ON form.id=(CASE WHEN comp.data->>'dosageFormId' ~ '^[0-9]{1,10}$' THEN (comp.data->>'dosageFormId')::bigint END)
      AND form.kind='dosage-form' AND form.status='published' AND NOT form.archived
    LEFT JOIN medicine_market_cards cls ON cls.id=(CASE WHEN comp.data->>'drugClassificationId' ~ '^[0-9]{1,10}$' THEN (comp.data->>'drugClassificationId')::bigint END)
      AND cls.kind='drug-classification' AND cls.status='published' AND NOT cls.archived
    LEFT JOIN medicine_market_cards agent ON agent.id=i.agent_id AND agent.kind='agent'
      AND agent.status='published' AND NOT agent.archived
    LEFT JOIN medicine_market_cards maker ON maker.id=i.manufacturer_id AND maker.kind='manufacturer'
      AND maker.status='published' AND NOT maker.archived
  `, [medicines.map(c => c.id), medicines.map(c => ref(c.data.compositionId)),
    medicines.map(c => ref(c.data.agentId)), medicines.map(c => ref(c.data.manufacturerId))]);
  const byId = new Map(rows.map(({id, ...facts}) => [id, facts]));
  return cards.map(card => {
    const facts=byId.get(card.id);
    return facts ? {...card, medicineListFacts: facts} : card;
  });
}
const marketRelationsSql = "COALESCE(s.relations,market_relation_counts(c.id))";
function marketAlternativesSql() {
  const ref = "market_ref(c.data->>'compositionId')";
  // Mirror the composition's own statistics unchanged; no separate count
  // or sibling writes when a medicine is added, moved or archived.
  return `CASE WHEN c.kind='medicine' THEN COALESCE(
    (SELECT (COALESCE(cs.relations,market_relation_counts(comp.id))->>'medicines')::int
      FROM medicine_market_cards comp JOIN market_card_statistics cs ON cs.card_id=comp.id
      WHERE comp.id=${ref} AND comp.kind='composition' AND comp.status='published' AND NOT comp.archived),
    0) END`;
}
function marketCardOrder(sort: MarketCardSort, isolated: boolean) {
  const fallback = "c.updated_at DESC,c.id DESC";
  switch (sort) {
    case "classificationOrder": return "c.id ASC";
    case "updated": case "recommended": return fallback;
    case "created": return "c.created_at DESC,c.id DESC";
    case "ratingAverage": return `rating_average DESC NULLS LAST,rating_count DESC,${fallback}`;
    case "ratingCount": return `rating_count DESC NULLS LAST,${fallback}`;
    case "likes": return `likes DESC NULLS LAST,${fallback}`;
    case "opens": return isolated ? `s.opens DESC,${fallback}` : fallback;
    case "comments": return isolated ? `s.comments DESC,${fallback}` : fallback;
    case "alternatives": return isolated ? `alternatives_count DESC NULLS LAST,${fallback}` : fallback;
    default: return isolated ? `COALESCE((${marketRelationsSql}->>'${sort}')::integer,0) DESC,${fallback}` : fallback;
  }
}
function marketCardSelect(isolated: boolean, extraColumns = "") {
  // The company database can still serve the legacy embedded catalog in development.
  const counters = isolated
    ? `s.likes, s.opens, s.comments, ${marketRelationsSql} relations, ${marketAlternativesSql()} alternatives_count`
    : "(SELECT count(*) FROM medicine_market_reactions r WHERE r.card_id=c.id AND r.liked) likes";
  const ratings = isolated
    ? "s.rating_average AS rating_average, s.rating_count AS rating_count"
    : "(SELECT avg(r.rating) FROM medicine_market_reactions r WHERE r.card_id=c.id) rating_average, " +
      "(SELECT count(r.rating) FROM medicine_market_reactions r WHERE r.card_id=c.id) rating_count";
  return `SELECT c.*, ${counters}, ${ratings},
    COALESCE((SELECT r.liked FROM medicine_market_reactions r WHERE r.card_id=c.id AND r.user_id=$1),false) my_liked,
    (SELECT r.rating FROM medicine_market_reactions r WHERE r.card_id=c.id AND r.user_id=$1) my_rating${extraColumns}
    FROM medicine_market_cards c ${isolated ? "JOIN market_card_statistics s ON s.card_id=c.id" : ""}`;
}

function marketNavigationSelect(sort: MarketCardSort, isolated: boolean) {
  // Navigation snapshots need IDs and only the columns used by their sort.
  // Keep the same statistics join as the paged catalog, without card JSON,
  // images, personal reactions, or unrelated relation-count calculations.
  const columns = ["c.id"];
  if (sort === "likes") columns.push(isolated ? "s.likes AS likes"
    : "(SELECT count(*) FROM medicine_market_reactions r WHERE r.card_id=c.id AND r.liked) likes");
  if (sort === "ratingAverage") columns.push(isolated ? "s.rating_average AS rating_average"
    : "(SELECT avg(r.rating) FROM medicine_market_reactions r WHERE r.card_id=c.id) rating_average");
  if (sort === "ratingAverage" || sort === "ratingCount") columns.push(isolated ? "s.rating_count AS rating_count"
    : "(SELECT count(r.rating) FROM medicine_market_reactions r WHERE r.card_id=c.id) rating_count");
  if (sort === "alternatives" && isolated) columns.push(`${marketAlternativesSql()} alternatives_count`);
  return `SELECT ${columns.join(", ")} FROM medicine_market_cards c
    ${isolated ? "JOIN market_card_statistics s ON s.card_id=c.id" : ""}`;
}

function relatedManufacturerJoin(medicine: string, manufacturer: string, isolated: boolean) {
  const ref = `${medicine}.data->>'manufacturerId'`;
  const manufacturerId = isolated
    ? `market_ref(${ref})`
    : `CASE WHEN ${ref} ~ '^[1-9][0-9]{0,9}$' THEN (${ref})::bigint END`;
  return `LEFT JOIN medicine_market_cards ${manufacturer} ON ${manufacturer}.id=${manufacturerId}
    AND ${manufacturer}.kind='manufacturer' AND ${manufacturer}.status='published' AND NOT ${manufacturer}.archived`;
}

function agentMedicineOrder(medicine: string, manufacturer: string, itemId = `${medicine}.id`) {
  const rank = displayOrder(medicine);
  const unranked = `(${rank}=${unsetMarketDisplayOrder})`;
  const english = `NULLIF(lower(btrim(${medicine}.data->>'englishName')),'')`;
  // Explicit ranks (including ties) keep the existing order. Only unranked
  // medicines use English first, Arabic as fallback or tie-breaker.
  // Keep every component non-null so the same tuple works for the seek cursor.
  return `${manufacturer}.id IS NULL, ${displayOrder(manufacturer)}, COALESCE(${manufacturer}.name,''),
    COALESCE(${manufacturer}.id,0), ${rank},
    (${unranked} AND ${english} IS NULL),
    (CASE WHEN ${unranked} THEN COALESCE(${english},'') ELSE '' END) COLLATE "C",
    (CASE WHEN ${unranked} THEN COALESCE(${medicine}.normalized_name,'') ELSE '' END) COLLATE "C",
    -${itemId}`;
}

async function readCard(
  cardSelect: string,
  db: Database,
  cardId: number,
  u: User | null,
  lock = false,
) {
  const row = (
    await db.query(
      `${cardSelect} WHERE c.id=$2 ${lock ? "FOR UPDATE OF c" : ""}`,
      [u?.id ?? null, cardId],
    )
  ).rows[0];
  if (
    !row ||
    ((row.status !== "published" || row.archived) &&
      !(perms(u).canModerate || u?.id === row.created_by))
  )
    missing();
  return row;
}
function contributionOutput(row: QueryResultRow): MarketContribution {
  return {
    id: row.id,
    cardId: row.card_id,
    cardName: row.card_name,
    kind: row.kind,
    fieldKey: row.field_key,
    fieldLabel: findField(row.kind, row.field_key).label,
    previousValue: row.previous_value,
    value: row.proposed_value,
    source: row.source,
    authorId: row.author_id,
    authorName: row.author_name,
    status: row.status,
    published: row.published,
    awardedPoints: row.awarded_points,
    reviewerId: row.reviewer_id,
    reason: row.reason,
    createdAt: row.created_at.toISOString(),
    reviewedAt: row.reviewed_at?.toISOString() ?? null,
  };
}
const contributionSelect =
  "SELECT p.*,c.name card_name,c.kind,u.display_name author_name FROM medicine_market_contributions p JOIN medicine_market_cards c ON c.id=p.card_id JOIN users u ON u.id=p.author_id";
function commentOutput(row: QueryResultRow): MarketComment {
  return {
    id: row.id,
    cardId: row.card_id,
    cardName: row.card_name,
    authorId: row.author_id,
    authorName: row.author_name,
    text: row.text,
    status: row.status,
    createdAt: row.created_at.toISOString(),
  };
}
const commentSelect =
  "SELECT p.*,c.name card_name,u.display_name author_name FROM medicine_market_comments p JOIN medicine_market_cards c ON c.id=p.card_id JOIN users u ON u.id=p.author_id";
async function contributionById(db: Database, contributionId: number) {
  return (
    (await db.query(contributionSelect + " WHERE p.id=$1", [contributionId]))
      .rows[0] ?? missing()
  );
}
function readableKeys(p: MarketPermissions) {
  return marketTypes
    .flatMap((t) => t.fields.filter((f) => canField(f, p)).map((f) => f.key))
    .filter((x, i, a) => a.indexOf(x) === i);
}
async function points(db: Database, userId: number | null): Promise<string> {
  if (!userId) return "0";
  return (
    await db.query(
      "SELECT COALESCE(sum(points),0)::text points FROM medicine_market_points WHERE user_id=$1",
      [userId],
    )
  ).rows[0].points;
}
function isMarketNameConflict(cause: unknown): boolean {
  const pg = cause as { code?: string; constraint?: string } | null;
  return pg?.code === "23505" && pg.constraint === "medicine_market_name_unique";
}

async function applyField(
  db: Database,
  row: QueryResultRow,
  field: MarketField,
  value: unknown,
) {
  if (field.key === "name") {
    try {
      await db.query(
        "UPDATE medicine_market_cards SET name=$2,normalized_name=$3,status='published',revision=revision+1,updated_at=now() WHERE id=$1",
        [row.id, value, norm(value as string)],
      );
    } catch (cause) {
      if (isMarketNameConflict(cause))
        throw new HttpError(409, "market_duplicate_name", "هذا الاسم موجود في كرت آخر من النوع نفسه. ابحث عن الاسم لفتح الكرت الموجود، أو اختر اسمًا مختلفًا.");
      throw cause;
    }
  }
  else
    await db.query(
      "UPDATE medicine_market_cards SET data=jsonb_set(data,ARRAY[$2]::text[],$3::jsonb,true),revision=revision+1,updated_at=now() WHERE id=$1",
      [row.id, field.key, json(value)],
    );
}
const friendReferralSchema=z.object({
  phone:z.string().trim().regex(/^\+?[0-9]{6,20}$/,"أدخل رقم هاتف صالحًا بالأرقام، ويمكن أن يبدأ بعلامة +"),
  note:z.string().trim().max(1000).default(""),
  category:z.string().transform(normalizeReferralCategory).pipe(userCategorySchema),
  cardId:z.number().int().positive().nullable(),
  idempotencyKey:z.string().uuid(),
}).strict();
const createCardSchema = z
  .object({
    kind: z.enum(marketKinds),
    name: text.min(1),
    idempotencyKey: z.string().uuid(),
  })
  .strict();

const scientificNamesBatchSchema = z.object({
  dryRun: z.boolean().default(true),
  source: z.string().trim().min(1).max(1000),
  items: z.array(z.object({
    arabicName: text.min(1).optional(),
    englishName: text.min(1),
    source: z.string().trim().min(1).max(1000).optional(),
    idempotencyKey: z.string().uuid(),
    englishIdempotencyKey: z.string().uuid(),
  }).strict()).min(1).max(400),
}).strict();

const questionContentSchema = z.object({
  options: z.array(z.string().trim().min(1).max(300)).min(2).max(4).refine(v=>new Set(v.map(norm)).size===v.length,"الخيارات يجب أن تكون مختلفة"),
  correctAnswer: z.number().int().min(1).max(4),
  explanation: z.string().trim().max(5000).default(""),
  source: z.string().trim().max(1000).default(""),
}).strict();
const questionCreateSchema = questionContentSchema.extend({ name:text.min(1), idempotencyKey:z.string().uuid(), targetId:z.number().int().positive().max(2147483647).optional() }).strict().refine(v=>v.correctAnswer<=v.options.length,"الإجابة خارج الخيارات");
const questionEditSchema = questionContentSchema.extend({ name:text.min(1), revision:z.number().int().positive() }).strict().refine(v=>v.correctAnswer<=v.options.length,"الإجابة خارج الخيارات");
const questionBatchSchema=z.object({items:z.array(questionCreateSchema).min(1).max(20)}).strict();
const questionLinkSchema = z.object({ questionId:z.number().int().positive().max(2147483647), linked:z.boolean() }).strict();
const questionLinkBatchSchema=z.object({items:z.array(z.object({questionId:z.number().int().positive().max(2147483647),targetId:z.number().int().positive().max(2147483647)}).strict()).min(1).max(100)}).strict();
const questionAnswerSchema = z.object({ selected:z.number().int().min(1).max(4), revision:z.number().int().positive() }).strict();
const questionTargets = ["composition","scientific-name","drug-classification"];
const contributionSchema = z
  .object({
    fieldKey: z.string().min(1).max(100),
    value: z.unknown(),
    expectedValue: z.unknown(),
    source: z.string().trim().max(1000).default(""),
    idempotencyKey: z.string().uuid(),
    publishPrescriptionImage: z.literal(true).optional(),
  })
  .strict();

// Owner enrichment deliberately excludes prices, accounting mappings and names.
const ownerContributionFields = [
  "image", "compositionId", "dosageFormId", "drugClassificationId", "agentId", "manufacturerId",
  "ingredients", "englishName", "keywords", "country", "countryCode",
] as const;
const ownerContributionsBatchSchema = z.object({
  items: z.array(contributionSchema.omit({ publishPrescriptionImage: true }).extend({
    cardId: z.number().int().positive().max(2147483647),
    fieldKey: z.enum(ownerContributionFields),
  }).strict()).min(1).max(50),
}).strict();

const pharmacyBatchFields = ["address", "cityCode", "sourceNotes"] as const;
const pharmacyBatchValues = {
  address: z.string().trim().min(1).max(5000),
  cityCode: z.string().trim().min(1).max(100).optional(),
  sourceNotes: z.string().trim().min(1).max(5000).optional(),
};
export const ownerPharmacyBatchSchema = z.object({
  dryRun: z.boolean(),
  items: z.array(z.discriminatedUnion("action", [
    z.object({
      action: z.literal("create"), name: text.min(1), idempotencyKey: z.string().uuid(),
      ...pharmacyBatchValues,
    }).strict(),
    z.object({
      action: z.literal("update"), cardId: z.number().int().positive().max(2147483647),
      expectedRevision: z.number().int().positive(), ...pharmacyBatchValues,
    }).strict(),
  ])).min(1).max(50),
}).strict();

const reviewContributionSchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    reason: z.string().trim().max(1000).default(""),
    prescriptionImageReviewed: z.boolean().optional(),
    reviewedImageUrl: z.string().max(120).optional(),
  })
  .strict();

const pointPolicySchema = z
  .object({
    kind: z.enum(marketKinds),
    fieldKey: z.string(),
    addPoints: z.number().int().min(0).max(100000),
    editPoints: z.number().int().min(0).max(100000),
    revision: z.number().int().min(0),
  })
  .strict();

const archiveMarketCardSchema = z
  .object({
    archived: z.boolean(),
    revision: z.number().int().positive(),
    requireUnusedComposition: z.boolean().optional(),
  })
  .strict();

const commentMarketCardSchema = z
  .object({
    text: z.string().trim().min(1).max(2000),
    idempotencyKey: z.string().uuid(),
  })
  .strict();

const reviewMarketCommentSchema = z
  .object({ decision: z.enum(["approve", "reject"]) })
  .strict();

const reactionMarketSchema = z
  .object({
    liked: z.boolean().optional(),
    rating: z.number().int().min(1).max(5).nullable().optional(),
  })
  .strict()
  .refine((x) => x.liked !== undefined || x.rating !== undefined);

const marketImageUploadSchema=z.object({
  dataUrl:z.string().min(50).max(700000),
  cropWhitespace:z.boolean().default(false),
}).strict();
const ownerImagesBatchSchema = z.object({
  items: z.array(z.union([
    marketImageUploadSchema.extend({
      cardId: z.number().int().positive().max(2147483647),
    }).strict(),
    z.object({
      cardId: z.number().int().positive().max(2147483647),
      sourceUrl: z.string().max(2000).regex(ownerProductImageUrlPattern),
      cropWhitespace: z.boolean().default(true),
    }).strict(),
  ])).min(1).max(10),
}).strict().describe("Owner-only medicine image uploads. Exactly one of dataUrl or the whitelisted Modern Pharma or Button Click original sourceUrl per item. Total encoded JSON body is limited to 768 KiB; all images save atomically. This does not link the image field.");
const backfillMarketImagesSchema = z.object({ retryFailed: z.boolean().default(false) }).strict();

export const mcpBodySchemas = {
  questionCreateSchema, questionEditSchema, questionLinkSchema, questionAnswerSchema, questionBatchSchema, questionLinkBatchSchema,
  marketImageUploadSchema,
  ownerImagesBatchSchema,
  backfillMarketImagesSchema,
  createCardSchema,
  scientificNamesBatchSchema,
  prescriptionCreateSchema,
  contributionSchema,
  ownerContributionsBatchSchema,
  reviewContributionSchema,
  pointPolicySchema,
  archiveMarketCardSchema,
  commentMarketCardSchema,
  reviewMarketCommentSchema,
  reactionMarketSchema,
};

export interface MarketAccess {
  viewer: typeof defaultViewer;
  enabled: typeof defaultEnabled;
}


const marketImagePath=(id:string)=>`/api/medicine-market/images/${id}`;
/** Validate compressed WebP dimensions without trusting browser metadata. */
function validateMarketImage(dataUrl:string, _profile:'medicine'|'prescription'='medicine'):{bytes:Buffer;width:number;height:number} {
  const match=/^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if(!match)throw new HttpError(400,"image_format","يجب أن تكون الصورة بصيغة WebP");
  const bytes=Buffer.from(match[1],"base64");
  if(bytes.length<30 || bytes.length>204800 ||
     bytes.subarray(0,4).toString("ascii")!=="RIFF" ||
     bytes.subarray(8,12).toString("ascii")!=="WEBP" ||
     bytes.readUInt32LE(4)+8!==bytes.length)
    throw new HttpError(400,"image_size","الصورة غير صالحة أو تتجاوز 200 كيلوبايت");
  const codec=bytes.subarray(12,16).toString("ascii");
  let width=0,height=0;
  if(codec==="VP8 " && bytes.length>=30){
    if(bytes[23]!==0x9d || bytes[24]!==0x01 || bytes[25]!==0x2a)
      throw new HttpError(400,"image_format","بيانات WebP غير صالحة");
    width=bytes.readUInt16LE(26)&0x3fff;
    height=bytes.readUInt16LE(28)&0x3fff;
  }else if(codec==="VP8X" && bytes.length>=30){
    width=1+bytes[24]+bytes[25]*256+bytes[26]*65536;
    height=1+bytes[27]+bytes[28]*256+bytes[29]*65536;
  }else if(codec==="VP8L" && bytes.length>=25 && bytes[20]===0x2f){
    const bits=bytes.readUInt32LE(21);
    width=1+(bits&0x3fff);
    height=1+((bits>>>14)&0x3fff);
  }
  if(width<1||height<1||width>1200||height>1200)
    throw new HttpError(400,"image_dimensions","الضلع الأكبر للصورة لا يتجاوز 1200 بكسل");
  if(codec==="VP8X" && (bytes[20]&2)!==0)
    throw new HttpError(400,"image_animation","حوّل GIF إلى صورة WebP ثابتة قبل الرفع");
  return {bytes,width,height};
}

export function medicineMarketRoutes(pool: Pool, access?: MarketAccess, stagingIsolated = false): Router {
  const cardSelect = marketCardSelect(stagingIsolated);
  const getCard = (db: Database, cardId: number, user: User | null, lock = false) =>
    readCard(cardSelect, db, cardId, user, lock);
  const baseViewer = access?.viewer ?? defaultViewer;
  // A phone-only visitor session never acquires administrative market rights
  // just because the account is later promoted or linked to a company.
  const viewer: typeof defaultViewer = async (db, req, write = false) => {
    const u = await baseViewer(db, req, write);
    return u && req.auth?.visitorOnly
      ? { ...u, owner: false, kind: "member" as const, editor: false, monitor: false, marketAdmin1: false }
      : u;
  };
  const enabled = access?.enabled ?? defaultEnabled;
  const router = Router();
  router.use(ownerMarketCardNotesRoutes(pool,viewer,enabled));
  if(stagingIsolated)router.use(agentCatalogImagesRoutes(pool,viewer,enabled));
  router.use(marketStagingRoutes(pool, {viewer, enabled}, stagingIsolated));
  if (stagingIsolated) router.get(root + "/discovery/:resource/:value", handler(async (req,res)=>{
    await enabled(pool,req);
    const result=await readPublicDiscovery(pool,String(req.params.resource),Number(req.params.value),guestMarketCardData,true);
    if(!result)missing();
    res.json(result);
  }));

  if (stagingIsolated) router.post(root + "/cards/:cardId/open", handler(async (req,res) => {
    const {idempotencyKey} = parse(z.object({idempotencyKey: z.string().uuid()}).strict(), req.body);
    const cardId = id(req.params.cardId);
    const user = await viewer(pool, req);
    if (!user) throw new HttpError(401,"unauthenticated","يرجى تسجيل الدخول");
    await enabled(pool, req);
    const opens = await transaction(pool, async db => {
      await getCard(db, cardId, user);
      const {rows} = await db.query("SELECT market_record_open($1,$2,$3) AS opens", [cardId,user.id,idempotencyKey]);
      return Number(rows[0].opens);
    });
    res.json({opens});
  }));

  router.get(root + "/owner/card-coverage", handler(async (req, res) => {
    const user = await viewer(pool, req);
    if (!user?.owner || user.suspended || user.archived) deny();
    await enabled(pool, req);
    const kind = parse(z.enum(marketKinds), req.query.kind);
    res.set("Cache-Control", "no-store").json(await marketCardCoverage(pool, kind));
  }));

  if (stagingIsolated) router.get(root + "/owner/medicines/:cardId/importance", handler(async(req,res) => {
    const user = await viewer(pool,req);
    if (!user?.owner || user.suspended || user.archived || req.auth?.visitorOnly) deny();
    await enabled(pool,req);
    const {rows:[value]} = await pool.query("SELECT score AS importance FROM market_importance_values(ARRAY[$1::integer])",[id(req.params.cardId)]);
    if (!value) missing();
    res.set("Cache-Control","private, no-store").vary("Cookie").json(value);
  }));

  router.get(root + "/owner/medicines", handler(async (req, res) => {
    const user = await viewer(pool, req);
    if (!user?.owner || user.suspended || user.archived) deny();
    await enabled(pool, req);
    const v = pagination(req);
    const archived = parse(z.enum(["true", "false"]), req.query.archived ?? "false") === "true";
    const { sort, direction, image, agentLink, compositionLink, classificationLink, manufacturerLink } = parse(marketMedicineAdminQuery, {
      sort: req.query.sort, direction: req.query.direction, image: req.query.image,
      agentLink: req.query.agentLink, compositionLink: req.query.compositionLink,
      manufacturerLink: req.query.manufacturerLink, classificationLink: req.query.classificationLink,
    });
    const english = "NULLIF(btrim(c.data->>'englishName'),'')";
    const imageRef = (alias: "c" | "a") =>
      `COALESCE(NULLIF(btrim(${alias}.data->>'image'),''),NULLIF(btrim(${alias}.data->>'imageUrl'),''))`;
    const hasImage = `${imageRef("c")} IS NOT NULL`;
    // Reuse the same relation totals that power the linked market cards.
    const statistics = stagingIsolated
      ? " LEFT JOIN market_card_statistics ast ON ast.card_id=a.id LEFT JOIN market_card_statistics pst ON pst.card_id=p.id LEFT JOIN market_card_statistics mst ON mst.card_id=m.id"
      : "";
    const relationTotal = (alias: "a" | "p" | "m", key: "medicines" | "manufacturers", kind: "medicine" | "manufacturer", field: "agentId" | "compositionId" | "manufacturerId") => {
      const statistic = {a:"ast",p:"pst",m:"mst"}[alias];
      const count = stagingIsolated
        ? `COALESCE((${statistic}.relations->>'${key}')::int,(market_relation_counts(${alias}.id)->>'${key}')::int,0)`
        : `(SELECT count(*)::int FROM medicine_market_cards counted WHERE counted.kind='${kind}'
             AND counted.status='published' AND NOT counted.archived AND counted.data->>'${field}'=${alias}.id::text)`;
      return `CASE WHEN ${alias}.id IS NOT NULL THEN ${count} END`;
    };
    const agentMedicines = relationTotal("a","medicines","medicine","agentId");
    const agentManufacturers = relationTotal("a","manufacturers","manufacturer","agentId");
    const compositionMedicines = relationTotal("p","medicines","medicine","compositionId");
    const manufacturerMedicines = relationTotal("m","medicines","medicine","manufacturerId");
    const importance = stagingIsolated ? "mi.score" : "NULL::smallint";
    const importanceJoin = stagingIsolated ? " LEFT JOIN market_medicine_importance mi ON mi.card_id=c.id" : "";
    const order = {
      importance,
      id: "c.id", name: "c.normalized_name", englishName: "lower(" + english + ")",
      dosageForm: "f.normalized_name", composition: "p.normalized_name", classification: "dc.normalized_name",
      agent: "a.normalized_name", manufacturer: "m.normalized_name",
      manufacturerAgent: "ma.normalized_name", hasImage, updatedAt: "c.updated_at", agentMedicines, agentManufacturers, compositionMedicines, manufacturerMedicines,
    }[sort];
    const relation = (alias: string, kind: string, key: string, source: "c" | "m" | "p" = "c") => `
      LEFT JOIN medicine_market_cards ${alias}
        ON ${alias}.id=CASE WHEN ${source}.data->>'${key}' ~ '^[0-9]{1,10}$'
          THEN (${source}.data->>'${key}')::bigint END
        AND ${alias}.kind='${kind}' AND ${alias}.status='published' AND NOT ${alias}.archived`;
    const from = " FROM medicine_market_cards c"
      + relation("f", "dosage-form", "dosageFormId") + relation("p", "composition", "compositionId")
      + relation("dc", "drug-classification", "drugClassificationId", "p")
      + relation("a", "agent", "agentId") + relation("m", "manufacturer", "manufacturerId")
      + relation("ma", "agent", "agentId", "m");
    const fields = ["c.normalized_name","c.data->>'arabicSearchKey'","lower(" + english + ")",
      "lower(c.data->>'keywords')","lower(c.data->>'productDetails')","f.normalized_name","p.normalized_name","dc.normalized_name","a.normalized_name","m.normalized_name","ma.normalized_name"];
    const patterns = [...new Set(norm(v.q).split(/\s+/).filter(Boolean))]
      .map(word => `%${word.replace(/[\\%_]/g, "\\$&")}%`);
    const args: (string | boolean | number)[] = [archived];
    let where = " WHERE c.kind='medicine' AND c.status='published' AND c.archived=$1";
    if (image !== "all") {
      args.push(image === "present");
      where += ` AND (${hasImage})=$${args.length}`;
    }
    // The visible linked cards, not merely stored IDs (which can be stale),
    // are the source of truth for the independent filters.
    for (const [filter, column] of [[agentLink,"a.id"],[compositionLink,"p.id"],[classificationLink,"dc.id"],[manufacturerLink,"m.id"]] as const) {
      if (filter !== "all") where += ` AND ${column} IS ${filter === "present" ? "NOT " : ""}NULL`;
    }
    if (patterns.length) {
      args.push(v.q.trim());
      const idParam = args.length;
      const words = patterns.map(pattern => {
        args.push(pattern);
        return "(" + fields.map(field => `(${field}) LIKE $${args.length} ESCAPE '\\'`).join(" OR ") + ")";
      });
      where += ` AND (c.id::text=$${idParam} OR (${words.join(" AND ")}))`;
    }
    const [rows, count] = await Promise.all([
      pool.query(`SELECT c.id,c.name,c.archived,${english} AS "englishName",f.name AS "dosageForm",
        p.name AS composition,dc.name AS classification,a.name AS agent,m.name AS manufacturer,ma.name AS "manufacturerAgent",
        (${hasImage}) AS "hasImage",c.updated_at AS "updatedAt",
        c.revision,${imageRef("c")} AS "medicineImage",${importance} AS importance,
        a.id AS "agentId",a.revision AS "agentRevision",${imageRef("a")} AS "agentImage",
        m.id AS "manufacturerId",
        ${agentMedicines} AS "agentMedicines",${agentManufacturers} AS "agentManufacturers",
        ${compositionMedicines} AS "compositionMedicines", ${manufacturerMedicines} AS "manufacturerMedicines"${from}${statistics}${importanceJoin}${where}
        ORDER BY ${order} ${direction === "asc" ? "ASC" : "DESC"} NULLS LAST,c.id DESC
        LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args,v.pageSize,v.offset]),
      pool.query("SELECT count(*)::int AS total" + from + where, args),
    ]);
    res.set("Cache-Control", "private, no-store").json({
      items: rows.rows, total: count.rows[0].total, page: v.page, pageSize: v.pageSize,
    });
  }));

  type AgentAssignment = { id:number; manufacturer_id:number; agent_id:number };
  async function saveAgentAssignments(db:PoolClient, user:User, eligible:AgentAssignment[], reverse=false) {
    const records = eligible.map(row=>({...row, request_id:randomUUID()}));
    const batch = JSON.stringify(records);
    const mapping = "jsonb_to_recordset($1::jsonb) AS x(id int,manufacturer_id int,agent_id int,request_id uuid)";
    const changed = await db.query(`UPDATE medicine_market_cards c
      SET data=jsonb_set(c.data,'{agentId}',to_jsonb(x.agent_id),true),revision=c.revision+1,updated_at=now()
      FROM ${mapping} WHERE c.id=x.id AND c.kind=$2 AND c.status='published'
        AND NOT c.archived AND c.data->>'agentId' IS NULL RETURNING c.id`,[batch,reverse?"manufacturer":"medicine"]);
    if(changed.rowCount!==eligible.length) throw new HttpError(409,"agent_definition_conflict","تغيرت بيانات الدفعة");
    const {rows:contributions} = await db.query<{id:number;card_id:number}>(`
      INSERT INTO medicine_market_contributions(card_id,field_key,previous_value,proposed_value,source,
        author_id,idempotency_key,published,status,reviewer_id,reviewed_at,reason)
      SELECT x.id,'agentId','null'::jsonb,to_jsonb(x.agent_id),
        concat($3::text,x.manufacturer_id,'؛ الوكيل #',x.agent_id,'.'),
        $2,x.request_id,true,'approved',$2,now(),'مساهمة المالك معتمدة تلقائيًا'
      FROM ${mapping} RETURNING id,card_id`,[batch,user.id,
        reverse?"تعريف وكيل المصنّع باتفاق وكلاء أصنافه المنشورة؛ المصنّع #":"تعريف الوكلاء من الربط الحالي للمصنّع #"]);
    const contributionIds = new Map(contributions.map(r=>[r.card_id,r.id]));
    const items = eligible.map(r=>({cardId:r.id,manufacturerId:r.manufacturer_id,
      agentId:r.agent_id,contributionId:contributionIds.get(r.id)!}));
    await db.query(`
      INSERT INTO audit_events(actor_id,actor_name,scope,company_id,action,target_type,target_id,before_value,after_value)
      SELECT $2,$3,'public',NULL,'medicine-market.contribute','medicine-market', x."cardId",
        jsonb_build_object('field','agentId','value',NULL),
        jsonb_build_object('contributionId',x."contributionId",'field','agentId','value',x."agentId",'published',true)
      FROM jsonb_to_recordset($1::jsonb) AS x("cardId" int,"contributionId" int,"agentId" int)
    `,[JSON.stringify(items),user.id,user.displayName]);
    return items;
  }

  // A stored manufacturer-agent link is the only source. No guess from a
  // similar name, previous transaction, or an archived card.
  const agentDefinitionCandidates = `
    FROM medicine_market_cards c
    JOIN medicine_market_cards m ON m.id=CASE WHEN c.data->>'manufacturerId' ~ '^[1-9][0-9]{0,9}$' THEN (c.data->>'manufacturerId')::bigint END
      AND m.kind='manufacturer' AND m.status='published' AND NOT m.archived
    JOIN medicine_market_cards a ON a.id=CASE WHEN m.data->>'agentId' ~ '^[1-9][0-9]{0,9}$' THEN (m.data->>'agentId')::bigint END
      AND a.kind='agent' AND a.status='published' AND NOT a.archived
    WHERE c.kind='medicine' AND c.status='published' AND NOT c.archived
      AND c.data->>'agentId' IS NULL`;
  router.get(root + "/owner/define-agents", handler(async (req,res) => {
    const user = await viewer(pool,req);
    if (!user?.owner || user.suspended || user.archived) deny("هذه العملية لمالك الموقع فقط");
    await enabled(pool,req);
    const {rows:[summary]} = await pool.query(
      "SELECT count(*)::int AS total,COALESCE(max(c.id),0)::int AS \"maxId\"" + agentDefinitionCandidates,
    );
    res.set("Cache-Control","private, no-store").json(summary);
  }));
  router.post(root + "/owner/define-agents", handler(async (req,res) => {
    const input = parse(marketDefineAgentsBatchSchema,req.body);
    const result = await transaction(pool,async db => {
      const user = await viewer(db,req,true);
      if (!user?.owner || user.suspended || user.archived) deny("هذه العملية لمالك الموقع فقط");
      await enabled(db,req,"medicine-market",true);
      await db.query("SET LOCAL statement_timeout='6000ms'");
      const select = "SELECT c.id,m.id AS manufacturer_id,a.id AS agent_id" + agentDefinitionCandidates;
      const {rows:initial} = await db.query<AgentAssignment>(
        select + " AND c.id>$1 AND c.id<=$2 ORDER BY c.id LIMIT $3",
        [input.after,input.maxId,input.limit],
      );
      if (!initial.length) return {items:[],nextCursor:null,skipped:0};
      const nextCursor = initial.at(-1)!.id;
      const ids = [...new Set(initial.flatMap(r=>[r.id,r.manufacturer_id,r.agent_id]))].sort((l,r)=>l-r);
      await db.query("SELECT id FROM medicine_market_cards WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE",[ids]);
      const {rows:refreshed} = await db.query<AgentAssignment>(select+" AND c.id=ANY($1::int[])",[initial.map(r=>r.id)]);
      const byId = new Map(refreshed.map(r=>[r.id,r]));
      const eligible = initial.filter(row => {
        const latest = byId.get(row.id);
        return latest?.manufacturer_id===row.manufacturer_id && latest.agent_id===row.agent_id;
      });
      if (!eligible.length) return {items:[],nextCursor,skipped:initial.length};
      const items = await saveAgentAssignments(db,user,eligible);
      return {items,nextCursor,skipped:initial.length-items.length};
    });
    res.json(result);
  }));

  // Reverse direction: infer no exclusive agent from a mixed set, a broken
  // reference or an archived product. Ignore genuinely empty product fields.
  const reverseManufacturerRef = stagingIsolated?"market_ref(c.data->>'manufacturerId')":
    "CASE WHEN c.data->>'manufacturerId' ~ '^[1-9][0-9]{0,9}$' THEN (c.data->>'manufacturerId')::bigint END";
  const reverseSource = `
    FROM medicine_market_cards m
    JOIN LATERAL (
      SELECT count(DISTINCT c.data->>'agentId')::int AS sources,min(c.data->>'agentId') AS first
      FROM medicine_market_cards c
      WHERE c.kind='medicine' AND c.status='published' AND NOT c.archived
        AND ${reverseManufacturerRef}=m.id AND c.data->>'agentId' IS NOT NULL
    ) src ON src.sources>0
    LEFT JOIN medicine_market_cards a ON a.id=CASE WHEN src.first ~ '^[1-9][0-9]{0,9}$' THEN src.first::bigint END
      AND a.kind='agent' AND a.status='published' AND NOT a.archived
    WHERE m.kind='manufacturer' AND m.status='published' AND NOT m.archived
      AND m.data->>'agentId' IS NULL`;
  // Confirmed nonexclusive local distributor evidence: Medawee manufacturer
  // catalogue 64506b6c5f9d103c42e7d641 shows Abu Jareer and Alam Al Musanada
  // on different Cachet products. The one published local product here would
  // otherwise incorrectly suggest the sole manufacturer-level link.
  const reverseKnownConflict = "trim(m.name) IN ('كاشت للأدوية المحدودة')";
  const reverseEligible = "SELECT m.id,m.id AS manufacturer_id,a.id AS agent_id"+reverseSource+
    " AND src.sources=1 AND a.id IS NOT NULL AND NOT ("+reverseKnownConflict+")";
  router.get(root + "/owner/define-manufacturer-agents", handler(async (req,res) => {
    const user = await viewer(pool,req);
    if (!user?.owner || user.suspended || user.archived) deny("هذه العملية لمالك الموقع فقط");
    await enabled(pool,req);
    const sourceEligible = `src.sources=1 AND a.id IS NOT NULL AND NOT (${reverseKnownConflict})`;
    const {rows:[summary]} = await pool.query(`SELECT
      count(*) FILTER(WHERE ${sourceEligible})::int AS total,
      COALESCE(max(m.id) FILTER(WHERE ${sourceEligible}),0)::int AS "maxId",
      count(*) FILTER(WHERE src.sources>1 OR (${reverseKnownConflict}))::int AS conflicts,
      count(*) FILTER(WHERE src.sources=1 AND a.id IS NULL AND NOT (${reverseKnownConflict}))::int AS "invalidSources"`+reverseSource);
    res.set("Cache-Control","private, no-store").json(summary);
  }));
  router.post(root + "/owner/define-manufacturer-agents", handler(async (req,res) => {
    const input = parse(marketDefineAgentsBatchSchema,req.body);
    const result = await transaction(pool,async db => {
      await db.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
      const user = await viewer(db,req,true);
      if (!user?.owner || user.suspended || user.archived) deny("هذه العملية لمالك الموقع فقط");
      await enabled(db,req,"medicine-market",true);
      await db.query("SET LOCAL statement_timeout='6000ms'");
      const {rows:initial} = await db.query<AgentAssignment>(
        reverseEligible+" AND m.id>$1 AND m.id<=$2 ORDER BY m.id LIMIT $3",[input.after,input.maxId,input.limit]);
      if (!initial.length) return {items:[],nextCursor:null,skipped:0};
      const nextCursor = initial.at(-1)!.id;
      const ids = [...new Set(initial.flatMap(r=>[r.id,r.agent_id]))].sort((l,r)=>l-r);
      // Preserve source cards. This operation only writes manufacturer rows.
      await db.query("SELECT id FROM medicine_market_cards WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE",[ids]);
      const {rows:eligible} = await db.query<AgentAssignment>(
        reverseEligible+" AND m.id=ANY($1::int[]) ORDER BY m.id",[initial.map(r=>r.id)]);
      const items = eligible.length?await saveAgentAssignments(db,user,eligible,true):[];
      return {items,nextCursor,skipped:initial.length-items.length};
    });
    res.json(result);
  }));

  // Derivatives share the source card visibility, including private prescriptions.
  router.get(root + "/cards/:cardId/image-variants/:variant", handler(async (req,res) => {
    await enabled(pool,req);
    if(!stagingIsolated)missing();
    const u=await viewer(pool,req);
    const card=await getCard(pool,id(req.params.cardId),u);
    if(card.kind==="composition")missing();
    const variant=parse(z.enum(["icon","preview","main"]),req.params.variant);
    const source=card.data.image??card.data.imageUrl;
    if(typeof source!=="string"||!source)missing();
    const local=/^\/api\/medicine-market\/images\/([a-f0-9-]{36})$/.exec(source);
    // Never expose another card's private photo through a cached derivative.
    if(local && !(await pool.query("SELECT 1 FROM market_image_uploads WHERE id=$1 AND card_id=$2",[local[1],card.id])).rowCount)
      missing();
    let bytes=await readMarketImageVariant(pool,source,variant);
    if(!bytes&&local){
      const original=(await pool.query("SELECT image_bytes FROM market_image_uploads WHERE id=$1 AND card_id=$2",[local[1],card.id])).rows[0]?.image_bytes;
      if(original){
        const versions=await buildMarketImageVariants(original, { medicine: card.kind === "medicine" });
        await storeMarketImageVariants(pool,source,versions);
        bytes=versions[variant==="icon"?"icon":"preview"];
      }
    }
    if(!bytes)missing("الصورة المصغرة غير جاهزة");
    res.set("Cache-Control",card.status==="published"&&!card.archived?"private, max-age=3600":"no-store");
    res.set("Content-Security-Policy","default-src 'none'; sandbox");
    if (!marketNotModified(req, res, bytes)) res.type("image/webp").send(bytes);
  }));
  router.get(root + "/image-variants/status",handler(async(req,res)=>{
    const u=await viewer(pool,req);
    if(!u?.owner)deny("هذه العملية لمالك الموقع فقط");
    await enabled(pool,req);
    if(!stagingIsolated)missing();
    res.json(await marketImageBackfillStatus(pool));
  }));
  router.post(root + "/image-variants/backfill",handler(async(req,res)=>{
    const input=parse(backfillMarketImagesSchema,req.body);
    const u=(await viewer(pool,req,true))!;
    if(!u.owner)deny("هذه العملية لمالك الموقع فقط");
    await enabled(pool,req);
    if(!stagingIsolated)missing();
    await auditMarket(pool,u,"image_variants_backfill",null,null,{retryFailed:input.retryFailed});
    const started=startMarketImageBackfill(pool,input.retryFailed);
    res.status(202).json({started,...await marketImageBackfillStatus(pool)});
  }));


  // Atomic public prescription creation: the image and 1-20 editable medicine
  // slots are saved with the card, never a half-created public placeholder.
  router.post(root+"/prescriptions",handler(async(req,res)=>{
    const input=parse(prescriptionCreateSchema,req.body);
    const photo=validateMarketImage(input.imageDataUrl,'prescription');
    const result=await transaction(pool,async db=>{
      const u=(await viewer(db,req,true))!,p=perms(u);
      if(!p.canContribute)deny();
      await enabled(db,req,"medicine-market",true);
      const existing=(await db.query(
        "SELECT id FROM medicine_market_cards WHERE kind='prescription' AND created_by=$1 AND idempotency_key=$2",
        [u.id,input.idempotencyKey],
      )).rows[0];
      if(existing){
        return {card:cardOutput(await getCard(db,existing.id,u),p)};
      }
      if(!u.owner){
        const count=await db.query(
          "SELECT count(*)::integer AS total FROM market_image_uploads WHERE uploaded_by=$1 AND created_at>now()-interval '24 hours'",
          [u.id],
        );
        if(Number(count.rows[0]?.total??0)>=100)
          throw new HttpError(429,"upload_limit","الحد اليومي لرفع الصور 100 صورة");
      }
      await validateReferences(db,findField('prescription','prescriptionLines'),input.prescriptionLines);
      const variants=stagingIsolated?await buildMarketImageVariants(photo.bytes):null;
      const imageId=randomUUID();
      const placeholder="وصفة طبية "+input.idempotencyKey;
      const row=(await db.query(
        "INSERT INTO medicine_market_cards(kind,name,normalized_name,status,created_by,idempotency_key)"+
        " VALUES('prescription',$1,$2,$3,$4,$5) RETURNING id",
        [placeholder,norm(placeholder),"pending",u.id,input.idempotencyKey],
      )).rows[0];
      const name="وصفة طبية #"+row.id;
      const imageUrl=marketImagePath(imageId);
      const card=(await db.query(
        "UPDATE medicine_market_cards SET name=$2,normalized_name=$3,data=$4::jsonb,updated_at=now() WHERE id=$1 RETURNING *",
        [row.id,name,norm(name),json({image:imageUrl,prescriptionLines:input.prescriptionLines})],
      )).rows[0];
      await db.query(
        "INSERT INTO market_image_uploads(id,card_id,uploaded_by,byte_size,image_bytes,width,height)"+
        " VALUES($1,$2,$3,$4,$5,$6,$7)",
        [imageId,card.id,u.id,photo.bytes.length,photo.bytes,photo.width,photo.height],
      );
      if(variants)await storeMarketImageVariants(db,imageUrl,variants);
      await db.query(
        "INSERT INTO medicine_market_contributions(card_id,field_key,previous_value,proposed_value,author_id,idempotency_key,published)"+
        " VALUES($1,'name','null'::jsonb,$2,$3,$4,$5)",
        [card.id,json(name),u.id,input.idempotencyKey,false],
      );
      await auditMarket(db,u,'prescription_create',card.id,null,
        {rows:input.prescriptionLines.length,identified:input.prescriptionLines.filter(Boolean).length,
         imageBytes:photo.bytes.length,moderationRequired:true});
      return {card:cardOutput(await getCard(db,card.id,u),p)};
    });
    res.status(201).json(result);
  }));

  async function prepareImageUpload(input: z.infer<typeof marketImageUploadSchema>, kind: string) {
    const source = validateMarketImage(input.dataUrl, kind === "prescription" ? "prescription" : "medicine");
    const medicine = kind === "medicine";
    if (!stagingIsolated && !medicine && !input.cropWhitespace) return { image: source, variants: null };
    const variants = await buildMarketImageVariants(source.bytes, { medicine, cropWhitespace: input.cropWhitespace });
    const image = { bytes: variants.preview, width: variants.previewWidth, height: variants.previewHeight };
    return { image, variants: stagingIsolated ? variants : null };
  }
  async function saveImageUpload(
    db: Database, user: User, cardId: number,
    input: Pick<z.infer<typeof marketImageUploadSchema>, "cropWhitespace"> & { sourceUrl?: string },
    prepared: Awaited<ReturnType<typeof prepareImageUpload>>,
  ) {
    const { image, variants } = prepared;
    const assetId = randomUUID();
    const card=await getCard(db,cardId,user);
    if(card.archived||card.status==="rejected"||
       (card.status!=="published" && card.created_by!==user.id && !perms(user).canModerate))missing();
    if(!findType(card.kind).fields.some(f=>f.key==="image"))
      throw new HttpError(400,"image_field","هذا النوع من الكروت لا يدعم الصورة");
    // Limit stored unreviewed uploads by one participant without burdening sales.
    if(!user.owner){
      const count=await db.query(
        "SELECT count(*)::integer AS total FROM market_image_uploads WHERE uploaded_by=$1 AND created_at>now()-interval '24 hours'",
        [user.id],
      );
      if(Number(count.rows[0]?.total??0)>=100)
        throw new HttpError(429,"upload_limit","الحد اليومي لرفع الصور 100 صورة");
    }
    await db.query(
      "INSERT INTO market_image_uploads(id,card_id,uploaded_by,byte_size,image_bytes,width,height) VALUES($1,$2,$3,$4,$5,$6,$7)",
      [assetId,cardId,user.id,image.bytes.length,image.bytes,image.width,image.height],
    );
    if(variants)await storeMarketImageVariants(db,marketImagePath(assetId),variants);
    await auditMarket(db,user,"image_upload",cardId,null,{imageId:assetId,size:image.bytes.length,format:"webp",width:image.width,height:image.height,cropWhitespace:input.cropWhitespace,...(input.sourceUrl?{sourceUrl:input.sourceUrl}:{})});
    return {url:marketImagePath(assetId),bytes:image.bytes.length,width:image.width,height:image.height,
      ...(variants?{iconUrl:marketImagePath(assetId)+"?variant=icon",mainUrl:marketImagePath(assetId),iconBytes:variants.icon.length,mainBytes:variants.preview.length}:{})};
  }

  // Market uploads are isolated from all pharmacy/company images and ledgers.
  router.post(root+"/cards/:cardId/images",handler(async(req,res)=>{
    const user=(await viewer(pool,req,true))!;
    if(!perms(user).canContribute)deny();
    await enabled(pool,req);
    const cardId=id(req.params.cardId);
    const input=parse(marketImageUploadSchema,req.body);
    const cardPreview=await getCard(pool,cardId,user);
    if(isMarketAdministrativeKind(cardPreview.kind)&&!perms(user).canConfigure)deny();
    if(!findType(cardPreview.kind).fields.some(field=>field.key==="image"))
      throw new HttpError(400,"image_field","هذا النوع من الكروت لا يدعم الصورة");
    const prepared = await prepareImageUpload(input, cardPreview.kind);
    const result = await transaction(pool, db => saveImageUpload(db, user, cardId, input, prepared));
    res.status(201).json(result);
  }));
  router.post(root + "/owner/images-batch", handler(async (req, res) => {
    const input = parse(ownerImagesBatchSchema, req.body);
    if (Buffer.byteLength(JSON.stringify(req.body), "utf8") > 768 * 1024)
      throw new HttpError(413, "image_batch_size", "حجم دفعة الصور يتجاوز 768 كيلوبايت");
    for (const item of input.items) if ("sourceUrl" in item) validateOwnerProductImageUrl(item.sourceUrl);
    const result = await transaction(pool, async db => {
      const user = await viewer(db, req, true);
      if (!user?.owner || user.suspended || user.archived) deny("هذه العملية لمالك الموقع فقط");
      await enabled(db, req, "medicine-market", true);
      const cardIds = [...new Set(input.items.map(item => item.cardId))].sort((a, b) => a - b);
      await db.query("SELECT id FROM medicine_market_cards WHERE id=ANY($1::integer[]) ORDER BY id FOR UPDATE", [cardIds]);
      const items = [];
      for (const item of input.items) {
        const card = await getCard(db, item.cardId, user);
        if (card.kind !== "medicine")
          throw new HttpError(400, "image_batch_kind", "دفعات الصور مخصصة لكروت الأصناف فقط");
        // Sequential preparation keeps batch processing within the existing
        // global transform limit; any decode/store failure rolls back all rows.
        let prepared: Awaited<ReturnType<typeof prepareImageUpload>>;
        if ("sourceUrl" in item) {
          let bytes: Buffer;
          try { bytes = await downloadPublicImage(item.sourceUrl, validateOwnerProductImageUrl); }
          catch { throw new HttpError(400, "image_source", "تعذر تنزيل صورة المنتج الأصلية من المصدر المعتمد"); }
          const variants = await buildMarketImageVariants(bytes, {
            medicine: true, cropWhitespace: item.cropWhitespace,
            buttonClickProduct: /^(?:www\.)?button-click\.com$/.test(new URL(item.sourceUrl).hostname),
          });
          prepared = { image: { bytes: variants.preview, width: variants.previewWidth, height: variants.previewHeight },
            variants: stagingIsolated ? variants : null };
        } else prepared = await prepareImageUpload(item, card.kind);
        items.push({ cardId: item.cardId, ...await saveImageUpload(db, user, item.cardId, item, prepared) });
      }
      return { items };
    });
    res.status(201).json(result);
  }));
  router.get(root+"/images/:imageId",handler(async(req,res)=>{
    await enabled(pool,req);
    const imageId=parse(z.string().uuid(),req.params.imageId);
    const variant=parse(z.enum(["main","original","icon","preview","share"]),req.query.variant??"main");
    const u=await viewer(pool,req);
    const result=await pool.query(
      "SELECT i.image_bytes,i.uploaded_by,c.created_by,c.kind,c.status,c.archived,"+
      "c.data->>'image' AS published_image FROM market_image_uploads i"+
      " JOIN medicine_market_cards c ON c.id=i.card_id WHERE i.id=$1",
      [imageId],
    );
    if(!result.rowCount)missing();
    const item=result.rows[0];
    const publicImage=item.status==='published'&&!item.archived &&
      item.published_image===marketImagePath(imageId);
    if(variant==="share"&&(!publicImage||item.kind!=="agent"))missing();
    if(!publicImage && !(u && (u.id===item.uploaded_by || u.id===item.created_by || perms(u).canModerate)))missing();
    res.set("Cache-Control",publicImage?"private, max-age=86400":"no-store");
    res.set("Content-Security-Policy","default-src 'none'; sandbox");
    let bytes:Buffer=item.image_bytes;
    if(variant==="share"){
      bytes=await buildAgentShareImage(item.image_bytes);
    } else if(variant==="icon"){
      if(!stagingIsolated)missing();
      const source=marketImagePath(imageId);
      const cached=await readMarketImageVariant(pool,source,variant);
      if(cached)bytes=cached;
      else {
        const versions=await buildMarketImageVariants(item.image_bytes, { medicine: item.kind === "medicine" });
        await storeMarketImageVariants(pool,source,versions);
        bytes=versions[variant==="icon"?"icon":"preview"];
      }
    }
    if (!marketNotModified(req, res, bytes)) res.type("image/webp").send(bytes);
  }));
  // User initiated referral log only; sending messages remains external/manual.
  router.post(root+"/friend-referrals",handler(async(req,res)=>{
    const input=parse(friendReferralSchema,req.body);
    const result=await transaction(pool,async db=>{
      const u=(await viewer(db,req,true))!;
      await enabled(db,req,"medicine-market",true);
      const existing=await db.query(
        "SELECT id FROM market_friend_referrals WHERE referred_by=$1 AND idempotency_key=$2",
        [u.id,input.idempotencyKey],
      );
      if(existing.rows[0]){
        const id = Number(existing.rows[0].id);
        if (!stagingIsolated) await notifyOwnerMarketReferral(db, id, u.displayName);
        return {id,duplicate:true};
      }
      let cardName:string|null=null;
      if(input.cardId!==null){
        const card=await db.query(
          "SELECT name FROM medicine_market_cards WHERE id=$1 AND status='published' AND NOT archived",
          [input.cardId],
        );
        if(!card.rows[0])throw new HttpError(400,"invalid_card","الكرت المفتوح غير متاح");
        cardName=String(card.rows[0].name);
      }
      const saved=await db.query(
        `INSERT INTO market_friend_referrals
          (referred_by,target_phone,note,category,card_id,card_name_at_creation,idempotency_key)
          VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [u.id,input.phone,input.note,input.category,input.cardId,cardName,input.idempotencyKey],
      );
      await auditMarket(db,u,"friend-referral",null,null,
        {referralId:Number(saved.rows[0].id),category:input.category,cardId:input.cardId});
      const id = Number(saved.rows[0].id);
      if (!stagingIsolated) await notifyOwnerMarketReferral(db, id, u.displayName);
      return {id,duplicate:false};
    });
    res.status(result.duplicate?200:201).json(result);
  }));
  router.get(root+"/friend-referrals",handler(async(req,res)=>{
    const u=(await viewer(pool,req))??actor(req);
    await enabled(pool,req);
    const page=parse(z.coerce.number().int().min(1).max(1000000),req.query.page??1);
    const all=u.owner && req.query.all==="true";
    const limit=30,offset=(page-1)*limit;
    const condition=all?"":"WHERE r.referred_by=$1";
    const args=all?[]:[u.id];
    const rows=await pool.query(
      `SELECT r.id,r.target_phone AS "phone",r.note,r.category,r.card_id AS "cardId",
        r.card_name_at_creation AS "cardName",r.created_at AS "createdAt",
        u.display_name AS "referredBy"
        FROM market_friend_referrals r JOIN users u ON u.id=r.referred_by
        ${condition} ORDER BY r.created_at DESC,r.id DESC
        LIMIT $${args.length+1} OFFSET $${args.length+2}`,
      [...args,limit,offset],
    );
    const count=await pool.query(
      `SELECT count(*)::int AS total FROM market_friend_referrals r ${condition}`,args,
    );
    res.json({items:rows.rows.map(row=>({...row,category:normalizeReferralCategory(row.category)})),total:count.rows[0].total,page,pageSize:limit});
  }));
  // Market audit stays with market data after isolation; never joins a company ledger.
  router.get(root + "/audit", handler(async (req, res) => {
    const u = (await viewer(pool, req)) ?? actor(req);
    if (!(u.owner || u.kind === "admin" || u.monitor)) deny();
    await enabled(pool, req);
    const v = pagination(req);
    const rows = await pool.query("SELECT id,actor_id,actor_name,action,target_id,created_at FROM audit_events WHERE target_type='medicine-market' ORDER BY id DESC LIMIT $1 OFFSET $2", [v.pageSize, v.offset]);
    // A transport timeout may lose the reply after uploads commit. Recover the
    // existing assets for the owner instead of uploading duplicates. Never
    // expose raw audit JSON or trust an image ID without its card/uploader.
    const uploadEvents = u.owner && !u.suspended && !u.archived
      ? rows.rows.filter(row => row.action === "medicine-market.image_upload").map(row => row.id) : [];
    const receipts = uploadEvents.length ? (await pool.query(
      `SELECT a.id AS "auditId",i.id AS "imageId",i.card_id AS "cardId",
        i.created_at AS "createdAt",i.byte_size AS bytes,i.width,i.height
       FROM audit_events a JOIN market_image_uploads i
         ON i.id::text=a.after_value->>'imageId' AND i.card_id=a.target_id AND i.uploaded_by=a.actor_id
       WHERE a.id=ANY($1::bigint[]) AND a.target_type='medicine-market'
         AND a.action='medicine-market.image_upload'`, [uploadEvents],
    )).rows : [];
    const imageUploads = new Map(receipts.map(({ auditId, ...receipt }) =>
      [String(auditId), { ...receipt, url: marketImagePath(receipt.imageId) }]));
    const total = (await pool.query("SELECT count(*)::int total FROM audit_events WHERE target_type='medicine-market'")).rows[0].total;
    res.set("Cache-Control", "no-store").json({ items: rows.rows.map(row => {
      const imageUpload = imageUploads.get(String(row.id));
      return imageUpload ? { ...row, imageUpload } : row;
    }), total, page: v.page, pageSize: v.pageSize });
  }));
  router.get(
    root + "/meta",
    handler(async (req, res) => {
      const u = await viewer(pool, req),
        p = perms(u);
      await enabled(pool, req);
      const policies = (
        await pool.query("SELECT * FROM medicine_market_policies")
      ).rows;
      sendMarketRead(req, res, {
        types: marketTypes.map((t) => ({
          ...t,
          fields: t.fields
            .filter((f) => isShownOnMarketCard(t.key, f, p))
            .map((f) => {
              const v = policies.find(
                (v) => v.kind === t.key && v.field_key === f.key,
              );
              return {
                ...f,
                points: { add: v?.add_points ?? 0, edit: v?.edit_points ?? 0 },
                policyRevision: v?.revision ?? 0,
              };
            }),
        })),
        permissions: p,
        references: (await pool.query(
          "SELECT kind,code,name,parent_code AS \"parentCode\" FROM market_reference_entries ORDER BY CASE kind WHEN 'country' THEN 1 WHEN 'governorate' THEN 2 ELSE 3 END,name",
        )).rows.map((entry:MarketReferenceEntry,_index:number,entries:MarketReferenceEntry[])=>({
          ...entry,name:marketCompactLocationLabel(entry,entries),
        })),
        userPoints: await points(pool, u?.id ?? null),
      });
    }),
  );
  router.get(
    root + "/cards",
    handler(async (req, res) => {
      const u = await viewer(pool, req),
        p = perms(u),
        v = pagination(req);
      await enabled(pool, req);
      const kind =
        req.query.kind === undefined || req.query.kind === ""
          ? null
          : parse(z.enum(marketKinds), req.query.kind);
      const archived = req.query.archived === "true";
      if (archived && !p.canModerate) deny();
      const prescriptionLookup = req.query.lookup === "prescription" && kind === "medicine" && !archived;
      const sort = prescriptionLookup ? "recommended" : marketCardSortForKind(req.query.sort === undefined
        ? (kind === "medicine" ? "updated" : null)
        : parse(z.enum(marketCardSortKeys), req.query.sort), kind);
      const words = [...new Set(norm(v.q).split(/\s+/).filter(Boolean))];
      const patterns = words.map(word => `%${word.replace(/[\\%_]/g, "\\$&")}%`);
      if (prescriptionLookup && patterns.length) {
        // Build each searchable document once, and derive the count and
        // ranked page from the same matched IDs. Broad Arabic searches must
        // not normalize every related field separately for every query word.
        const hasArabic = words.some(word => /[\u0600-\u06ff]/.test(word));
        const searchText = (fields: string[]) => {
          const text = `concat_ws(chr(1),${fields.join(",")})`;
          return hasArabic
            // Titles are already normalized when saved. Fold common Arabic
            // letter variants in aliases without a full Unicode pass per row.
            ? `translate(lower(${text}),'أإآٱى','ااااي')`
            : `lower(${text})`;
        };
        const reference = (key: string) => stagingIsolated ? `market_ref(c.data->>'${key}')`
          : `CASE WHEN c.data->>'${key}' ~ '^[0-9]{1,10}$' THEN (c.data->>'${key}')::bigint END`;
        const navigation = navigationRequested(req);
        const ordered = `SELECT m.id FROM matched m
          ${stagingIsolated ? "LEFT JOIN market_medicine_importance mi ON mi.card_id=m.id" : ""}
          ORDER BY ${stagingIsolated ? "COALESCE(mi.score,0) DESC," : ""}m.updated_at DESC,m.id DESC`;
        const page = navigation ? ordered : ordered + ` LIMIT $${patterns.length + 2} OFFSET $${patterns.length + 3}`;
        const {rows:[selection]} = await pool.query<{ids:number[];total:number}>(`
          WITH relations AS MATERIALIZED (
            SELECT id,kind,${searchText(["normalized_name","data->>'englishName'","data->>'arabicSearchKey'",
              "CASE WHEN kind='composition' THEN data->>'keywords' END"])} AS text
            FROM medicine_market_cards WHERE kind IN ('agent','composition') AND status='published' AND NOT archived
          ), medicines AS MATERIALIZED (
            SELECT c.id,c.updated_at,${searchText(["c.normalized_name","c.data->>'arabicSearchKey'",
              "c.data->>'englishName'","c.data->>'keywords'","c.data->>'productDetails'"])} AS text,
              ${reference("agentId")} AS agent_id,${reference("compositionId")} AS composition_id
            FROM medicine_market_cards c WHERE c.kind='medicine' AND c.status='published' AND NOT c.archived
          ), matched AS MATERIALIZED (
            SELECT c.id,c.updated_at FROM medicines c
            LEFT JOIN relations a ON a.id=c.agent_id AND a.kind='agent'
            LEFT JOIN relations p ON p.id=c.composition_id AND p.kind='composition'
            WHERE c.id::text=$1 OR (${patterns.map((_, i) => {
              const key = `$${i + 2}`;
              return `(c.text LIKE ${key} ESCAPE '\\' OR a.text LIKE ${key} ESCAPE '\\' OR p.text LIKE ${key} ESCAPE '\\')`;
            }).join(" AND ")})
          )
          SELECT ARRAY(${page}) AS ids,${navigation ? "0" : "(SELECT count(*)::int FROM matched)"} AS total`,
        [v.q,...patterns,...(navigation?[]:[v.pageSize,v.offset])]);
        const ids = selection?.ids ?? [];
        if (navigation) { sendMarketRead(req,res,{ids}); return; }
        const {rows} = ids.length ? await pool.query(
          `${cardSelect} WHERE c.id=ANY($2::integer[]) AND c.status='published' AND NOT c.archived
            ORDER BY array_position($2::int[],c.id)`, [u?.id??null,ids],
        ) : {rows:[]};
        sendMarketRead(req,res,{items:await medicineListFacts(pool,rows.map(row=>cardOutput(row,p)),true),
          total:selection?.total ?? 0,page:v.page,pageSize:v.pageSize});
        return;
      }
      // Fixed dosage forms stay available by explicit lookup for medicine
      // relations, but are never catalog tiles or user-create choices.
      const referenceFilter = kind === null
        ? " AND c.kind <> 'dosage-form'"
        : "";
      const wordMatches = patterns.map((_, index) => {
        const parameter = `$${index + 5}`;
        return `(c.normalized_name LIKE ${parameter} ESCAPE '\\' OR COALESCE(c.data->>'arabicSearchKey','') LIKE ${parameter} ESCAPE '\\' OR lower(COALESCE(c.data->>'englishName','')) LIKE ${parameter} ESCAPE '\\' OR lower(COALESCE(CASE c.kind WHEN 'medicine' THEN c.data->>'productDetails' WHEN 'composition' THEN c.data->>'compositionDescription' END,'')) LIKE ${parameter} ESCAPE '\\' OR lower(COALESCE(c.data->>'keywords','')) LIKE ${parameter} ESCAPE '\\')`;
      });
      const searchFilter = wordMatches.length ? ` AND (c.id::text=$4 OR (${wordMatches.join(" AND ")}))` : "";
      const condition =
        "c.status='published' AND c.archived=$2 AND ($3::text IS NULL OR c.kind=$3)" + searchFilter + referenceFilter;
      const args = [u?.id ?? null, archived, kind, ...(patterns.length ? [v.q, ...patterns] : [])];
      if (stagingIsolated && sort === "recommended") {
        const names = ["c.normalized_name","COALESCE(c.data->>'arabicSearchKey','')","lower(COALESCE(c.data->>'englishName',''))"];
        const rank = patterns.length && !prescriptionLookup ? (() => {
          const i = args.push(norm(v.q));
          const exact=names.map(name=>`${name}=$${i}`).join(" OR ");
          const starts=names.map(name=>`starts_with(${name}, $${i})`).join(" OR ");
          const all=patterns.map((_, j)=>`(${names.map(name=>`${name} LIKE $${j+5} ESCAPE '\\'`).join(" OR ")})`).join(" AND ");
          return `CASE WHEN c.id::text=$4 THEN 0 WHEN (${exact}) THEN 1 WHEN (${starts}) THEN 2
            WHEN (${all}) THEN 3 ELSE 4 END,`;
        })() : "";
        const ordered = `SELECT c.id FROM medicine_market_cards c LEFT JOIN market_medicine_importance mi ON mi.card_id=c.id
          WHERE ($1::int IS NULL OR $1::int IS NOT NULL) AND ${condition}
          ORDER BY ${rank}COALESCE(mi.score,0) DESC,c.updated_at DESC,c.id DESC`;
        if (navigationRequested(req)) {
          const {rows} = await pool.query<{id:number}>(ordered,args);
          sendMarketRead(req,res,{ids:rows.map(row=>row.id)});
          return;
        }
        // Rank light IDs first. Hydrate relationship counts, JSON, ratings and
        // images only for the page, not for all the matches.
        const {rows: ids} = await pool.query<{id:number}>(ordered
          + ` LIMIT $${args.length+1} OFFSET $${args.length+2}`,[...args,v.pageSize,v.offset]);
        const orderedIds = ids.map(row=>row.id);
        const {rows} = orderedIds.length ? await pool.query(
          `${cardSelect} WHERE c.id=ANY($2::integer[]) AND c.status='published' AND c.archived=$3 ORDER BY array_position($2::int[],c.id)`,[u?.id??null,orderedIds,archived])
          : {rows:[]};
        const countArgs = patterns.length && !prescriptionLookup ? args.slice(0,-1) : args;
        const count = await pool.query(
          `SELECT count(*)::int total FROM medicine_market_cards c WHERE ($1::int IS NULL OR $1::int IS NOT NULL) AND ${condition}`,countArgs);
        sendMarketRead(req,res,{items:await medicineListFacts(pool,rows.map(row=>cardOutput(row,p)),prescriptionLookup),
          total:count.rows[0].total,page:v.page,pageSize:v.pageSize});
        return;
      }
      // Rank the viewer's unanswered questions before pagination; other kinds
      // and anonymous results retain the usual catalog sort.
      const responseOrder = kind === "question" && u
        ? "EXISTS (SELECT 1 FROM market_question_answers a WHERE a.question_id=c.id AND a.user_id=$1) ASC, "
        : "";
      if (navigationRequested(req)) {
        const { rows } = await pool.query<{ id: number }>(
          `${marketNavigationSelect(sort, stagingIsolated)}
            WHERE ($1::integer IS NULL OR $1::integer IS NOT NULL) AND ${condition}
            ORDER BY ${responseOrder}${marketCardOrder(sort, stagingIsolated)}`,
          args,
        );
        sendMarketRead(req, res, { ids: rows.map(row => row.id) });
        return;
      }
      const rows = await pool.query(
        `${cardSelect} WHERE ${condition} ORDER BY ${responseOrder}${marketCardOrder(sort, stagingIsolated)} LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
        [...args, v.pageSize, v.offset],
      );
      const count = await pool.query(
        `SELECT count(*)::int total FROM medicine_market_cards c WHERE ($1::integer IS NULL OR $1::integer IS NOT NULL) AND ${condition}`,
        [...args],
      );
      sendMarketRead(req, res, {
        items: await medicineListFacts(pool, rows.rows.map((r) => cardOutput(r, p)), prescriptionLookup),
        total: count.rows[0].total,
        page: v.page,
        pageSize: v.pageSize,
      });
    }),
  );
  router.get(
    root + "/cards/:cardId",
    handler(async (req, res) => {
      const u = await viewer(pool, req),
        p = perms(u);
      await enabled(pool, req);
      const card = await getCard(pool, id(req.params.cardId), u);
      const comments = await pool.query(
        commentSelect +
          " WHERE p.card_id=$1 AND (p.status='approved' OR p.author_id=$2 OR $3) ORDER BY p.id DESC LIMIT 100",
        [card.id, u?.id ?? null, p.canModerate],
      );
      const contributions = await pool.query(
        contributionSelect +
          " WHERE p.card_id=$1 AND p.field_key=ANY($2::text[]) AND (p.status='approved' OR p.author_id=$3 OR $4) ORDER BY p.id DESC LIMIT 100",
        [card.id, readableKeys(p), u?.id ?? null, p.canModerate],
      );
      const linkedManufacturers = card.kind === "agent"
        ? (await pool.query<{ id: number; name: string }>(stagingIsolated
          ? `SELECT c.id,c.name FROM market_agent_manufacturers($1) m
               JOIN medicine_market_cards c ON c.id=m.id ORDER BY ${displayOrder("c")},c.name,c.id`
          : `SELECT c.id,c.name FROM medicine_market_cards c WHERE c.kind='manufacturer' AND c.status='published'
               AND NOT c.archived AND c.data->>'agentId'=$1::text ORDER BY ${displayOrder("c")},c.name,c.id`,
          [card.id])).rows
        : undefined;
      const detailCard = cardOutput(card, p);
      if (linkedManufacturers !== undefined && detailCard.statistics) {
        detailCard.statistics.relations = { ...detailCard.statistics.relations, manufacturers: linkedManufacturers.length };
      }
      sendMarketRead(req, res, {
        card: detailCard,
        ...(linkedManufacturers !== undefined ? { linkedManufacturers } : {}),
        comments: comments.rows.map(commentOutput),
        contributions: contributions.rows.map(contributionOutput),
      });
    }),
  );
  router.get(
    root + "/cards/:cardId/related-medicines",
    handler(async (req, res) => {
      const user = await viewer(pool, req);
      const permissions = perms(user);
      await enabled(pool, req);
      const source = await getCard(pool, id(req.params.cardId), user);
      const navigation = navigationRequested(req);
      const cursor = req.query.cursor === undefined
        ? null : id(typeof req.query.cursor === "string" ? req.query.cursor : undefined);
      const view = req.query.view;
      if (view !== undefined && (!isMarketRelatedView(view) || marketRelatedViews[view].sourceKind !== source.kind)) {
        throw new HttpError(400, "invalid_related_view", "عرض الروابط غير متاح لهذا الكرت");
      }
      const alternate = isMarketRelatedView(view) ? marketRelatedViews[view] : undefined;
      const rule = marketRelatedCardRules[source.kind as MarketKind];
      const relationId = source.kind === "medicine" ? source.data.compositionId : source.id;
      if ((!rule && !alternate) ||
          ((alternate || rule?.field === "ingredients") && (source.archived || source.status !== "published")) ||
          (typeof relationId !== "number" && typeof relationId !== "string") ||
          !/^[1-9][0-9]{0,9}$/.test(String(relationId)) || Number(relationId) > 2147483647) {
        sendMarketRead(req, res, navigation ? { ids: [] }
          : { items: [], nextCursor: null } satisfies MarketRelatedMedicinesPage);
        return;
      }
      const { kind, pageSize } = alternate ?? rule!;
      const activeCompositions = "FROM medicine_market_cards comp WHERE comp.kind='composition' AND comp.status='published' AND NOT comp.archived";
      const ingredients = (alias: "c" | "comp") => `jsonb_array_elements(
        CASE WHEN jsonb_typeof(${alias}.data->'ingredients')='array' THEN ${alias}.data->'ingredients' ELSE '[]'::jsonb END)`;
      const includesIngredient = (alias: "c" | "comp") => stagingIsolated
        ? `market_ingredient_ids(${alias}.data) @> ARRAY[$2::integer]`
        : `EXISTS (SELECT 1 FROM ${ingredients(alias)} ingredient WHERE ingredient->>'scientificId'=$2::text)`;
      const classification = "comp.data->>'drugClassificationId'";
      const compositionInClass = stagingIsolated
        ? `market_ref(${classification})=$2::integer` : `${classification}=$2::text`;
      const relation = `c.data->>'${rule?.field}'`;
      let relationFilter: string;
      if (view === "scientific-names") {
        relationFilter = stagingIsolated
          ? `c.id IN (SELECT unnest(market_ingredient_ids(comp.data)) ${activeCompositions} AND ${compositionInClass})`
          : `c.id::text IN (SELECT ingredient->>'scientificId' FROM medicine_market_cards comp
              CROSS JOIN LATERAL ${ingredients("comp")} ingredient
              WHERE comp.kind='composition' AND comp.status='published' AND NOT comp.archived AND ${compositionInClass})`;
      } else if (view === "classifications") {
        relationFilter = stagingIsolated
          ? `c.id IN (SELECT market_ref(${classification}) ${activeCompositions} AND ${includesIngredient("comp")})`
          : `c.id::text IN (SELECT ${classification} ${activeCompositions} AND ${includesIngredient("comp")})`;
      } else if (rule?.field === "ingredients") {
        relationFilter = includesIngredient("c");
      } else {
        relationFilter = stagingIsolated ? `market_ref(${relation})=$2::integer` : `${relation}=$2::text`;
      }
      const groupByManufacturer = source.kind === "agent";
      const orderByDisplay = source.kind === "manufacturer";
      // The cursor is still the last medicine's ID. Use its full sort key for the next page.
      const agentOrder = agentMedicineOrder("c", "m");
      const seek = groupByManufacturer
        ? `(${agentOrder}) > (
            SELECT ${agentMedicineOrder("prev", "pm", "cursor.id")}
            FROM (SELECT $4::integer AS id) cursor
            LEFT JOIN medicine_market_cards prev ON prev.id=cursor.id
            ${relatedManufacturerJoin("prev", "pm", stagingIsolated)}
          )`
        : orderByDisplay
        ? `(${displayOrder("c")}, -c.id) > (
            COALESCE((SELECT ${displayOrder("prev")} FROM medicine_market_cards prev WHERE prev.id=$4), 2147483648::bigint), -$4::integer
          )`
        : "c.id<$4";
      const order = groupByManufacturer ? agentOrder
        : orderByDisplay ? `${displayOrder("c")}, c.id DESC` : "c.id DESC";
      if (navigation) {
        const { rows } = await pool.query<{ id: number }>(
          `${marketNavigationSelect("updated", stagingIsolated)}
            ${groupByManufacturer ? relatedManufacturerJoin("c", "m", stagingIsolated) : ""}
            WHERE ($1::integer IS NULL OR $1::integer IS NOT NULL)
              AND c.kind='${kind}' AND c.status='published' AND NOT c.archived
              AND ${relationFilter} AND c.id<>$3 ORDER BY ${order}`,
          [user?.id ?? null, relationId, source.id],
        );
        sendMarketRead(req, res, { ids: rows.map(row => row.id) });
        return;
      }
      const select = groupByManufacturer
        ? `${marketCardSelect(stagingIsolated, ", m.id AS manufacturer_id, m.name AS manufacturer_name")}
           ${relatedManufacturerJoin("c", "m", stagingIsolated)}`
        : cardSelect;
      const { rows } = await pool.query(
        `${select} WHERE c.kind='${kind}' AND c.status='published' AND NOT c.archived
          AND ${relationFilter} AND c.id<>$3 AND ($4::integer IS NULL OR ${seek})
          ORDER BY ${order} LIMIT $5`,
        [user?.id ?? null, relationId, source.id, cursor, pageSize + 1],
      );
      const manufacturers = new Map<number, string>();
      const cards = await medicineListFacts(pool, rows.slice(0, pageSize).map(row => {
        if (row.manufacturer_id != null) manufacturers.set(row.manufacturer_id, row.manufacturer_name);
        return cardOutput(row, permissions);
      }));
      const items = cards.map(card => ({
        ...card, englishName: typeof card.data.englishName === "string" ? card.data.englishName : null,
      }));
      sendMarketRead(req, res, {
        items,
        nextCursor: rows.length > pageSize ? items[pageSize - 1]!.id : null,
        ...(groupByManufacturer && { manufacturers: [...manufacturers].map(([id, name]) => ({ id, name })) }),
      } satisfies MarketRelatedMedicinesPage);
    }),
  );
  async function createMarketCard(db: Database, req: Request, u: User, input: z.infer<typeof createCardSchema>) {
    const old = (
      await db.query(
        "SELECT * FROM medicine_market_cards WHERE created_by=$1 AND idempotency_key=$2",
        [u.id, input.idempotencyKey],
      )
    ).rows[0];
    if (old) {
      const original = (
        await db.query(
          "SELECT proposed_value FROM medicine_market_contributions WHERE card_id=$1 AND author_id=$2 AND idempotency_key=$3 AND field_key='name' AND previous_value='null'::jsonb",
          [old.id, u.id, input.idempotencyKey],
        )
      ).rows[0];
      if (
        old.kind !== input.kind ||
        !original ||
        original.proposed_value !== input.name
      )
        throw conflict("مفتاح الطلب مرتبط بكرت مختلف");
      return { row: old, created: false };
    }
    await enabled(db, req, "medicine-market", true);
    const duplicate = (
      await db.query(
        "SELECT id FROM medicine_market_cards WHERE kind=$1 AND normalized_name=$2 AND status<>'rejected' AND (kind<>'composition' OR NOT archived)",
        [input.kind, norm(input.name)],
      )
    ).rows[0];
    const duplicateMessage = input.kind === "composition"
      ? "يوجد تركيب غير مؤرشف بالاسم نفسه؛ استخدم كرت التركيب القائم."
      : "يوجد كرت بالاسم نفسه؛ ابحث عنه قبل إنشاء كرت جديد، أو وضّح العبوة في الاسم";
    if (duplicate) throw conflict(duplicateMessage);
    let row: QueryResultRow;
    try {
      row = (
        await db.query(
          "INSERT INTO medicine_market_cards(kind,name,normalized_name,status,created_by,idempotency_key) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
          [input.kind, input.name, norm(input.name), trusted(u) ? "published" : "pending", u.id, input.idempotencyKey],
        )
      ).rows[0];
    } catch (cause) {
      if (isMarketNameConflict(cause)) throw conflict(duplicateMessage);
      throw cause;
    }
    await db.query(
      "INSERT INTO medicine_market_contributions(card_id,field_key,previous_value,proposed_value,author_id,idempotency_key,published,status,reviewer_id,reviewed_at,reason)"+
      " VALUES($1,'name','null'::jsonb,$2,$3,$4,$5,$6,$7,CASE WHEN $6='approved' THEN now() ELSE NULL END,$8)",
      [row.id, json(input.name), u.id, input.idempotencyKey, trusted(u),
       u.owner ? "approved" : "pending",u.owner ? u.id : null,
       u.owner ? "مساهمة المالك معتمدة تلقائيًا" : ""],
    );
    await auditMarket(db, u, "create", row.id, null, {
      kind: row.kind,
      name: row.name,
      status: row.status,
    });
    return { row, created: true };
  }

  router.post(root + "/cards", handler(async (req, res) => {
    const input = parse(createCardSchema, req.body);
    if (input.kind === "question") throw new HttpError(400, "use_question_create", "أنشئ السؤال مع خياراته من نموذج السؤال");
    if (input.kind === "prescription")
      throw new HttpError(400, "use_prescription_upload", "الوصفة الطبية تُنشأ من نموذج رفع الصورة وتحديد الأسطر");
    const result = await transaction(pool, async db => {
      const u = (await viewer(db, req, true))!, p = perms(u);
      if (isMarketAdministrativeKind(input.kind) && !p.canConfigure)
        deny("الكروت المرجعية ثابتة؛ لا يمكن إضافتها من واجهة المستخدم");
      const { row, created } = await createMarketCard(db, req, u, input);
      return { card: cardOutput(created ? row : await getCard(db, row.id, u), p) };
    });
    res.status(201).json(result);
  }));

  router.post(root + "/owner/scientific-names-batch", handler(async (req, res) => {
    const input = parse(scientificNamesBatchSchema, req.body);
    const result = await transaction(pool, async db => {
      const requireOwner = (user: MarketViewer | null) => {
        if (!user) actor(req);
        if (!user?.owner || user.suspended || user.archived || req.auth?.visitorOnly)
          deny("هذه العملية لمالك الموقع فقط");
        return user;
      };
      let u = requireOwner(await viewer(db, req));
      await enabled(db, req, "medicine-market", !input.dryRun);
      if (!input.dryRun) {
        const { rows: [lock] } = await db.query<{ acquired: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired", ["medicine-market/scientific-names-batch"],
        );
        if (!lock?.acquired) throw new HttpError(409, "scientific_names_batch_busy", "توجد دفعة قيد الحفظ؛ أعد المحاولة بعد اكتمالها");
        u = requireOwner(await viewer(db, req, true));
      }

      const keys = input.items.flatMap(item => [item.idempotencyKey.toLowerCase(), item.englishIdempotencyKey.toLowerCase()]);
      if (new Set(keys).size !== keys.length)
        throw new HttpError(400, "duplicate_batch_item", "تكرر مفتاح الطلب في الدفعة");

      const { rows } = await db.query(
        `SELECT id, normalized_name, data->>'englishName' AS english_name, archived, status
         FROM medicine_market_cards WHERE kind='scientific-name' AND status<>'rejected' ORDER BY id`,
      );
      const byName = new Map<string, typeof rows>();
      for (const row of rows) {
        const names = new Set([row.normalized_name, typeof row.english_name === "string" ? norm(row.english_name) : ""]);
        for (const key of names) {
          if (!key) continue;
          const matches = byName.get(key) ?? [];
          matches.push(row);
          byName.set(key, matches);
        }
      }
      const seenEnglish = new Set<string>();
      const seenTitles = new Set<string>();
      const items: { englishName: string; status: string; cardIds: number[] }[] = [];
      const creates: { index: number; name: string; normalized_name: string; english_name: string; source: string; create_key: string; english_key: string }[] = [];
      for (const item of input.items) {
        const name = item.arabicName ?? item.englishName;
        const english = norm(item.englishName);
        const title = norm(name);
        if (seenEnglish.has(english) || seenTitles.has(title)) {
          items.push({ englishName: item.englishName, status: "duplicate-input", cardIds: [] });
          continue;
        }
        seenEnglish.add(english);
        seenTitles.add(title);
        const matches = [...new Map([
          ...(byName.get(english) ?? []),
          ...(byName.get(title) ?? []).filter(row => row.normalized_name === title),
        ].map(row => [row.id, row])).values()].sort((a, b) => a.id - b.id);
        if (matches.length) {
          const match = matches[0];
          const existingEnglish = typeof match.english_name === "string" ? norm(match.english_name) : "";
          const status = matches.length !== 1 || (existingEnglish && existingEnglish !== english) ||
            (!existingEnglish && match.normalized_name !== english)
            ? "review" : match.archived ? "archived" : match.status === "published" ? "existing" : "review";
          items.push({ englishName: item.englishName, status, cardIds: matches.map(row => row.id) });
          continue;
        }
        if (input.dryRun) {
          items.push({ englishName: item.englishName, status: "ready", cardIds: [] });
          continue;
        }
        creates.push({
          index: items.length, name, normalized_name: title, english_name: item.englishName,
          source: item.source ?? input.source,
          create_key: item.idempotencyKey.toLowerCase(), english_key: item.englishIdempotencyKey.toLowerCase(),
        });
        items.push({ englishName: item.englishName, status: "created", cardIds: [] });
      }
      if (creates.length) {
        // An owner creates a published title, then contributes the English name.
        // Persist the same final revision, receipts and audit in one statement.
        try {
          const { rows: saved } = await db.query<{ id: number; item_index: number }>(
            `WITH planned AS (
               SELECT * FROM jsonb_to_recordset($1::jsonb) AS input(
                 "index" integer, name text, normalized_name text, english_name text, source text, create_key uuid, english_key uuid)
             ), created AS (
               INSERT INTO medicine_market_cards(kind,name,normalized_name,data,status,revision,created_by,idempotency_key)
               SELECT 'scientific-name', name, normalized_name, jsonb_build_object('englishName',english_name),
                 'published', 2, $2, create_key FROM planned ORDER BY "index"
               RETURNING id, name, idempotency_key
             ), contributions AS (
               INSERT INTO medicine_market_contributions(card_id,field_key,previous_value,proposed_value,source,
                 author_id,idempotency_key,published,status,reviewer_id,reviewed_at,reason)
               SELECT c.id, f.field_key, 'null'::jsonb, to_jsonb(f.value), f.source,
                 $2, f.request_key, true, 'approved', $2, now(), 'مساهمة المالك معتمدة تلقائيًا'
               FROM planned p JOIN created c ON c.idempotency_key=p.create_key
               CROSS JOIN LATERAL (VALUES
                 (0, 'name', p.name, '', p.create_key),
                 (1, 'englishName', p.english_name, p.source, p.english_key)
               ) AS f(step,field_key,value,source,request_key)
               ORDER BY c.id, f.step
               RETURNING id, card_id, field_key, proposed_value
             ), audit AS (
               INSERT INTO audit_events(actor_id,actor_name,scope,company_id,action,target_type,target_id,before_value,after_value)
               SELECT $2, $3, 'public', NULL, e.action, 'medicine-market', c.id, e.before_value, e.after_value
               FROM created c JOIN contributions n ON n.card_id=c.id AND n.field_key='englishName'
               CROSS JOIN LATERAL (VALUES
                 (0, 'medicine-market.create', NULL::jsonb,
                   jsonb_build_object('kind','scientific-name','name',c.name,'status','published')),
                 (1, 'medicine-market.contribute', jsonb_build_object('field','englishName','value',NULL::text),
                   jsonb_build_object('contributionId',n.id,'field','englishName','value',n.proposed_value,'published',true))
               ) AS e(step,action,before_value,after_value)
               ORDER BY c.id, e.step
             )
             SELECT c.id, p."index" AS item_index FROM created c JOIN planned p ON c.idempotency_key=p.create_key`,
            [json(creates), u.id, u.displayName],
          );
          for (const row of saved) items[row.item_index]!.cardIds = [row.id];
        } catch (cause) {
          if ((cause as { code?: string } | null)?.code === "23505")
            throw conflict("يتعارض اسم أو مفتاح طلب مع كرت أو مساهمة محفوظة؛ أعد المعاينة");
          throw cause;
        }
      }
      return { dryRun: input.dryRun, items };
    });
    res.json(result);
  }));

  const questionAnswerColumns = `a.revision,a.selected,a.correct,a.correct_answer AS "correctAnswer",
    a.correct_text AS "correctText",a.selected_text AS "selectedText",a.explanation,a.source,
    a.created_at AS "answeredAt", a.created_at + $3::int * interval '24 hours' AS "nextAnswerAt"`;
  const questionAnswerSelect = `SELECT ${questionAnswerColumns} FROM market_question_answers a
    WHERE a.question_id=$1 AND a.user_id=$2`;
  // Only the latest answer per member for this revision contributes to the
  // audience counts, and the current viewer is never included.
  type Audience = {correct:number;incorrect:number};
  async function questionAudience(db:Database,userId:number,questions:{id:number;revision:number}[]){
    const result=new Map<number,Audience>(questions.map(q=>[q.id,{correct:0,incorrect:0}]));
    if(!questions.length)return result;
    const stats=await db.query(`SELECT a.question_id,
      count(*) FILTER (WHERE a.correct)::int AS correct,
      count(*) FILTER (WHERE NOT a.correct)::int AS incorrect
      FROM market_question_answers a
      JOIN unnest($1::int[],$2::int[]) requested(id,revision)
        ON requested.id=a.question_id AND requested.revision=a.revision
      WHERE a.user_id<>$3 GROUP BY a.question_id`,
      [questions.map(q=>q.id),questions.map(q=>q.revision),userId]);
    for(const row of stats.rows)result.set(row.question_id,{correct:row.correct,incorrect:row.incorrect});
    return result;
  }
  const questionControlSelect = 'SELECT repeat_days AS days, revision FROM market_question_control WHERE singleton';
  router.get(root+"/owner/question-control",handler(async(req,res)=>{
    const u=await viewer(pool,req);
    if(!u?.owner||!perms(u).canConfigure||u.archived)deny();
    await enabled(pool,req);
    res.set("Cache-Control","private, no-store").json((await pool.query(questionControlSelect)).rows[0]);
  }));
  router.patch(root+"/owner/question-control",handler(async(req,res)=>{
    const input=parse(z.object({days:z.number().int().min(1).max(365),revision:z.number().int().positive()}).strict(),req.body);
    const saved=await transaction(pool,async db=>{
      const u=(await viewer(db,req,true))!;
      if(!u.owner||!perms(u).canConfigure||u.archived)deny();
      await enabled(db,req,"medicine-market",true);
      const previous=(await db.query(questionControlSelect+" FOR UPDATE")).rows[0];
      if(input.revision!==previous.revision)throw conflict("تغيّر كنترول الأسئلة؛ أعد تحميل الإعداد");
      if(input.days===previous.days)return previous;
      const next=(await db.query('UPDATE market_question_control SET repeat_days=$1, revision=revision+1 WHERE singleton RETURNING repeat_days AS days, revision',[input.days])).rows[0];
      await auditMarket(db,u,"question.control",null,previous,next);
      return next;
    });
    res.set("Cache-Control","private, no-store").json(saved);
  }));
  async function checkQuestionTarget(db:Database,targetId:number,u:User|null) {
    const target=await getCard(db,targetId,u,true);
    if(!questionTargets.includes(target.kind)||target.archived||target.status!=="published")
      throw new HttpError(400,"invalid_question_target","اختر تركيبًا أو اسمًا علميًا أو تصنيفًا دوائيًا منشورًا");
    return target;
  }
  async function saveQuestion(db:Database,req:Request,u:MarketViewer,input:z.infer<typeof questionCreateSchema>){
      const p=perms(u);
      if(!p.canModerate)deny("إضافة الأسئلة للإدارة");
      await enabled(db,req,"medicine-market",true);
      if(input.targetId)await checkQuestionTarget(db,input.targetId,u);
      const {row,created}=await createMarketCard(db,req,u,{kind:"question",name:input.name,idempotencyKey:input.idempotencyKey});
      if(created){
        await db.query("INSERT INTO market_question_content(card_id,options,correct_answer,explanation,source) VALUES($1,$2::jsonb,$3,$4,$5)",
          [row.id,json(input.options),input.correctAnswer,input.explanation,input.source]);
        if(input.targetId)await db.query("INSERT INTO market_question_links(question_id,target_id) VALUES($1,$2)",[row.id,input.targetId]);
      }
      if(!created){
        const content=(await db.query("SELECT options,correct_answer,explanation,source FROM market_question_content WHERE card_id=$1",[row.id])).rows[0];
        const linked=!input.targetId||(await db.query("SELECT 1 FROM market_question_links WHERE question_id=$1 AND target_id=$2",[row.id,input.targetId])).rowCount;
        if(!content||!same(content.options,input.options)||content.correct_answer!==input.correctAnswer||
          content.explanation!==input.explanation||content.source!==input.source||!linked)throw conflict("مفتاح الطلب مرتبط بسؤال مختلف أو تغير السؤال");
      }
      return {card:cardOutput(row,p),created};
  }
  router.post(root+"/questions",handler(async(req,res)=>{
    const input=parse(questionCreateSchema,req.body);
    const result=await transaction(pool,async db=>saveQuestion(db,req,(await viewer(db,req,true))!,input));
    res.status(201).json(result);
  }));
  router.post(root+"/owner/questions-batch",handler(async(req,res)=>{
    const input=parse(questionBatchSchema,req.body);
    const result=await transaction(pool,async db=>{
      const u=(await viewer(db,req,true))!;
      if(!u.owner||!perms(u).canModerate)deny("استيراد الأسئلة للمالك");
      const items=[];
      for(const q of input.items)items.push(await saveQuestion(db,req,u,q));
      return {items};
    });
    res.status(201).json(result);
  }));
  router.get(root+"/cards/:cardId/questions",handler(async(req,res)=>{
    const u=await viewer(pool,req),p=perms(u);
    await enabled(pool,req);
    const card=await getCard(pool,id(req.params.cardId),u);
    if(card.kind==="question"){
      const content=(await pool.query("SELECT options,correct_answer,explanation,source,revision FROM market_question_content WHERE card_id=$1",[card.id])).rows[0];
      if(!content)missing();
      const {days}=(await pool.query(questionControlSelect)).rows[0];
      const answer=u?(await pool.query(questionAnswerSelect,[card.id,u.id,days])).rows[0]??null:null;
      const linked=req.query.limit!==undefined?[]:(await pool.query("SELECT c.id,c.name,c.kind FROM market_question_links l JOIN medicine_market_cards c ON c.id=l.target_id WHERE l.question_id=$1 AND c.status='published' AND NOT c.archived ORDER BY c.name,c.id",[card.id])).rows;
      const counts=answer?(await pool.query("SELECT selected,count(*)::int AS total FROM market_question_answers WHERE question_id=$1 AND revision=$2 AND user_id<>$3 GROUP BY selected",[card.id,content.revision,u!.id])).rows:[];
      const audience=answer?(await questionAudience(pool,u!.id,[{id:card.id,revision:content.revision}])).get(card.id):undefined;
      res.set("Cache-Control","private, no-store").json({items:linked,question:{options:content.options,revision:content.revision,answer,counts,audience,
        ...(p.canModerate?{editor:{correctAnswer:content.correct_answer,explanation:content.explanation,source:content.source}}:{})}});
      return;
    }
    if(!questionTargets.includes(card.kind))throw new HttpError(400,"invalid_question_target","نوع الكرت لا يدعم الأسئلة");
    const base="FROM market_question_links l JOIN medicine_market_cards c ON c.id=l.question_id";
    const filter="WHERE l.target_id=$1 AND c.status='published' AND NOT c.archived";
    if(req.query.limit===undefined){
      const items=(await pool.query(`SELECT c.id,c.name,c.kind ${base} ${filter} ORDER BY c.id DESC`,[card.id])).rows;
      res.set("Cache-Control","private, no-store").json({items});
      return;
    }
    const limit=parse(z.coerce.number().int().min(2).max(100),req.query.limit);
    const cursor=parse(z.string().regex(/^[0-2]:[1-9][0-9]{0,9}$/).optional(),req.query.cursor);
    const [rank,beforeId]=cursor?cursor.split(":").map(Number):[-1,0];
    const {days}=(await pool.query(questionControlSelect)).rows[0];
    const rows=(await pool.query(`SELECT * FROM (
      SELECT c.id,c.name,c.kind,q.options,q.revision,q.source,creator.display_name AS creator,
        CASE WHEN a.user_id IS NULL THEN NULL ELSE row_to_json(own) END AS answer,
        CASE WHEN a.user_id IS NULL THEN 0 WHEN own."nextAnswerAt"<=statement_timestamp() THEN 1 ELSE 2 END AS rank
      ${base} JOIN market_question_content q ON q.card_id=c.id
      LEFT JOIN users creator ON creator.id=c.created_by
      LEFT JOIN market_question_answers a ON a.question_id=c.id AND a.user_id=$2
      LEFT JOIN LATERAL (SELECT ${questionAnswerColumns}) own ON true
      ${filter}
      ) eligible WHERE rank>$5::int OR (rank=$5::int AND id<$6::bigint)
      ORDER BY rank, id DESC LIMIT $4`,[card.id,u?.id??null,days,limit+1,rank,beforeId])).rows;
    const page=rows.slice(0,limit);
    const audience=u?await questionAudience(pool,u.id,page.filter(q=>q.answer)):undefined;
    const items=page.map(({id,name,kind,options,revision,answer,source,creator})=>{
      // Preserve the credited author of imported questions, not the importer.
      const credit=/(?:^|[·؛\n—]\s*)(?:المنشئ|بواسطة)\s*:\s*([^·؛\n—]+)/.exec(source);
      const author=credit?.[1]?.trim()||creator||null;
      const citation=credit?source.replace(credit[0],"").trim():source;
      return {id,name,kind,question:{options,revision,answer,author,citation,audience:audience?.get(id)}};
    });
    const last=page.at(-1);
    res.set("Cache-Control","private, no-store").json({items,nextCursor:rows.length>limit&&last?`${last.rank}:${last.id}`:null});
  }));
  // Owner bulk linking uses the same published-card, permission and audit rules as the single-link route.
  router.post(root+"/owner/question-links-batch",handler(async(req,res)=>{
    const input=parse(questionLinkBatchSchema,req.body);
    const result=await transaction(pool,async db=>{
      const u=(await viewer(db,req,true))!;
      if(!u.owner||!perms(u).canModerate)deny("الربط الجماعي للأسئلة للمالك");
      await enabled(db,req,"medicine-market",true);
      const unique=[...new Map(input.items.map(x=>[x.questionId+":"+x.targetId,x])).values()];
      const ids=[...new Set(unique.flatMap(x=>[x.questionId,x.targetId]))].sort((a,b)=>a-b);
      const cards=(await db.query("SELECT id,kind,status,archived FROM medicine_market_cards WHERE id=ANY($1::int[]) ORDER BY id FOR SHARE",[ids])).rows;
      const byId=new Map(cards.map(c=>[c.id,c]));
      for(const link of unique){
        const question=byId.get(link.questionId),target=byId.get(link.targetId);
        if(!question||question.kind!=="question"||question.archived||question.status!=="published"||
           !target||!questionTargets.includes(target.kind)||target.archived||target.status!=="published")
          throw new HttpError(400,"invalid_question_target","الربط يتطلب سؤالًا منشورًا وكرت تركيب أو اسم علمي أو تصنيف منشورًا");
      }
      const {rows}=await db.query("INSERT INTO market_question_links(question_id,target_id) SELECT * FROM unnest($1::int[],$2::int[]) ON CONFLICT DO NOTHING RETURNING question_id,target_id",
        [unique.map(x=>x.questionId),unique.map(x=>x.targetId)]);
      for(const row of rows)await auditMarket(db,u,"question.link",row.question_id,{targetId:row.target_id,linked:false},{targetId:row.target_id,linked:true});
      return {requested:unique.length,created:rows.length,items:unique};
    });
    res.json(result);
  }));
  router.put(root+"/cards/:cardId/questions",handler(async(req,res)=>{
    const input=parse(questionLinkSchema,req.body);
    await transaction(pool,async db=>{
      const u=(await viewer(db,req,true))!;
      if(!perms(u).canModerate)deny("ربط الأسئلة للإدارة");
      await enabled(db,req,"medicine-market",true);
      const target=await checkQuestionTarget(db,id(req.params.cardId),u);
      const question=await getCard(db,input.questionId,u,true);
      if(question.kind!=="question"||question.archived||question.status!=="published")throw new HttpError(400,"invalid_question","اختر سؤالًا منشورًا");
      const changed=input.linked
        ?await db.query("INSERT INTO market_question_links(question_id,target_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[question.id,target.id])
        :await db.query("DELETE FROM market_question_links WHERE question_id=$1 AND target_id=$2",[question.id,target.id]);
      if(changed.rowCount)await auditMarket(db,u,"question.link",question.id,{targetId:target.id,linked:!input.linked},{targetId:target.id,linked:input.linked});
    });
    res.json({ok:true});
  }));
  router.patch(root+"/cards/:cardId/question",handler(async(req,res)=>{
    const input=parse(questionEditSchema,req.body);
    await transaction(pool,async db=>{
      const u=(await viewer(db,req,true))!;
      if(!perms(u).canModerate)deny("تحرير السؤال للإدارة");
      await enabled(db,req,"medicine-market",true);
      const card=await getCard(db,id(req.params.cardId),u,true);
      if(card.kind!=="question"||card.archived||card.status!=="published")deny();
      const saved=await db.query("UPDATE market_question_content SET options=$2::jsonb,correct_answer=$3,explanation=$4,source=$5,revision=revision+1 WHERE card_id=$1 AND revision=$6 RETURNING revision",
        [card.id,json(input.options),input.correctAnswer,input.explanation,input.source,input.revision]);
      if(!saved.rowCount)throw conflict();
      if((await db.query("SELECT 1 FROM medicine_market_cards WHERE kind='question' AND normalized_name=$1 AND id<>$2 AND status<>'rejected'",[norm(input.name),card.id])).rowCount)throw conflict("يوجد سؤال بالاسم نفسه");
      await db.query("UPDATE medicine_market_cards SET name=$2,normalized_name=$3,revision=revision+1,updated_at=now() WHERE id=$1",[card.id,input.name,norm(input.name)]);
      await auditMarket(db,u,"question.edit",card.id,{revision:input.revision,name:card.name},{revision:saved.rows[0].revision,name:input.name});
    });
    res.json({ok:true});
  }));
  router.post(root+"/cards/:cardId/answer",handler(async(req,res)=>{
    const input=parse(questionAnswerSchema,req.body);
    const result=await transaction(pool,async db=>{
      const u=(await viewer(db,req,true))!;
      await enabled(db,req,"medicine-market",true);
      const card=await getCard(db,id(req.params.cardId),u,true);
      if(card.kind!=="question"||card.archived||card.status!=="published")deny();
      if(!perms(u).canContribute||u.archived)deny();
      // The question row is already locked: submissions from separate tabs serialize.
      const {days}=(await db.query(questionControlSelect+" FOR SHARE")).rows[0];
      const previous=(await db.query(`SELECT a.created_at + $3::int * interval '24 hours' > statement_timestamp() AS locked
        FROM market_question_answers a WHERE a.question_id=$1 AND a.user_id=$2`,[card.id,u.id,days])).rows[0];
      if(previous?.locked)throw new HttpError(409,"question_answer_cooldown","إجابتك محفوظة؛ لم تنتهِ مدة الانتظار للإجابة من جديد.");
      const content=(await db.query("SELECT * FROM market_question_content WHERE card_id=$1",[card.id])).rows[0];
      if(!content)missing();
      if(content.revision!==input.revision)throw conflict("تغير السؤال؛ حدّث الكرت");
      if(input.selected>content.options.length)throw new HttpError(400,"invalid_option","اختر إجابة من الخيارات المتاحة");
      if(previous)await db.query(`INSERT INTO market_question_answer_history
        (question_id,user_id,revision,selected,correct,correct_answer,correct_text,selected_text,explanation,source,created_at)
        SELECT question_id,user_id,revision,selected,correct,correct_answer,correct_text,selected_text,explanation,source,created_at
        FROM market_question_answers WHERE question_id=$1 AND user_id=$2`,[card.id,u.id]);
      await db.query(`INSERT INTO market_question_answers(question_id,user_id,revision,selected,correct,correct_answer,correct_text,selected_text,explanation,source,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,statement_timestamp())
        ON CONFLICT (question_id,user_id) DO UPDATE SET revision=EXCLUDED.revision,selected=EXCLUDED.selected,
        correct=EXCLUDED.correct,correct_answer=EXCLUDED.correct_answer,correct_text=EXCLUDED.correct_text,
        selected_text=EXCLUDED.selected_text,explanation=EXCLUDED.explanation,source=EXCLUDED.source,created_at=EXCLUDED.created_at`,
        [card.id,u.id,content.revision,input.selected,input.selected===content.correct_answer,content.correct_answer,content.options[content.correct_answer-1],content.options[input.selected-1],content.explanation,content.source]);
      const saved=(await db.query(questionAnswerSelect,[card.id,u.id,days])).rows[0];
      const audience=(await questionAudience(db,u.id,[{id:card.id,revision:content.revision}])).get(card.id);
      return {...saved,audience};
    });
    res.set("Cache-Control","private, no-store").json(result);
  }));

  async function saveContribution(
    db: Database, req: Request, u: MarketViewer, cardId: number,
    input: z.infer<typeof contributionSchema>,
  ) {
    const p = perms(u),
      card = await getCard(db, cardId, u, true),
      field = findField(card.kind, input.fieldKey);
    if (card.kind === "question" && (!p.canModerate||field.key==="name")) deny("استخدم محرر السؤال لتغيير نصه وخياراته");
    if (isMarketAdministrativeKind(card.kind) && !p.canConfigure)
      deny("لا يمكن للمستخدمين تعديل الكروت الإدارية المرجعية");
    if (!isShownOnMarketCard(card.kind, field, p)) deny();
    const value = normalizeValue(field, input.value),
      expected = normalizeValue(
        { ...field, key: field.key === "name" ? "oldName" : field.key },
        input.expectedValue,
      );
    const publishOwnerPhoto=input.publishPrescriptionImage===true;
    if(publishOwnerPhoto){
      if(!u.owner||u.suspended||u.archived||req.auth?.visitorOnly)deny();
      if(card.kind!=="prescription"||field.key!=="image"||card.status!=="published"||card.archived)
        throw new HttpError(400,"prescription_image_not_publishable","النشر المباشر متاح للصورة البديلة لوصفة منشورة فقط");
      if(typeof value!=="string"||!/^\/api\/medicine-market\/images\/[a-f\d-]{36}$/.test(value))
        throw new HttpError(400,"prescription_image_missing","اختر صورة محفوظة لهذا الكرت أولًا");
      const stored=await db.query(
        "SELECT 1 FROM market_image_uploads WHERE id=$1 AND card_id=$2 AND uploaded_by=$3",
        [value.split("/").at(-1),card.id,u.id],
      );
      if(!stored.rowCount)
        throw new HttpError(400,"prescription_image_missing","لم توجد صورة رفعتها لهذا الكرت");
    }
    const old = (
      await db.query(
        "SELECT id,card_id,field_key,proposed_value,previous_value,source FROM medicine_market_contributions WHERE author_id=$1 AND idempotency_key=$2",
        [u.id, input.idempotencyKey],
      )
    ).rows[0];
    if (old) {
      if (
        old.card_id !== card.id ||
        old.field_key !== field.key ||
        !same(old.proposed_value, value) ||
        !same(old.previous_value, expected) ||
        old.source !== input.source
      )
        throw conflict("مفتاح الطلب مرتبط بمساهمة مختلفة");
      return {
        contribution: contributionOutput(
          await contributionById(db, old.id),
        ),
        card: cardOutput(card, p),
      };
    }
    await enabled(db, req, "medicine-market", true);
    if (card.archived || card.status === "rejected")
      deny("هذا الكرت مؤرشف أو مرفوض");
    const previous =
      field.key === "name" ? card.name : (card.data[field.key] ?? null);
    if (!same(previous, expected))
      throw new HttpError(409, "market_field_changed", "تغيّرت قيمة الحقل منذ فتحه. راجع القيمة الحالية قبل الحفظ.");
    if (same(previous, value))
      throw new HttpError(400, "unchanged", "لم تتغير قيمة الحقل");
    if (
      field.key === "name" &&
      norm(previous as string) === norm(value as string)
    )
      throw new HttpError(400, "unchanged", "التعديل شكلي ولا يغيّر الاسم");
    await validateReferences(db, field, value, card);
    const pendingPrescriptionDraft =
      card.kind === "prescription" && card.status === "pending" &&
      (field.key === "image" || field.key === "prescriptionLines") &&
      (card.created_by === u.id || p.canModerate);
    const published = publishOwnerPhoto || pendingPrescriptionDraft ||
      ((trusted(u) || field.visibility === "admin1") && (u.owner || !field.price) && card.status === "published" &&
       !(card.kind==="prescription" && field.key==="image"));
    // Owner's published contributions are final immediately, not queued for review.
    // Prescription images and pending prescription publication retain photo checks.
    const ownerApproved = publishOwnerPhoto || ((u.owner || field.visibility === "admin1") && published &&
      !(card.kind==="prescription" && field.key==="image"));
    const contribution = (
      await db.query(
        "INSERT INTO medicine_market_contributions(card_id,field_key,previous_value,proposed_value,source,author_id,idempotency_key,published,status,reviewer_id,reviewed_at,reason)"+
        " VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $9='approved' THEN now() ELSE NULL END,$11) RETURNING id",
        [
          card.id,
          field.key,
          json(previous),
          json(value),
          input.source,
          u.id,
          input.idempotencyKey,
          published,
          ownerApproved ? "approved" : "pending",
          ownerApproved ? u.id : null,
          publishOwnerPhoto ? "نشر المالك الصورة البديلة مباشرة بعد معاينتها" :
            ownerApproved ? (field.visibility === "admin1" ? "ترتيب إداري معتمد" : "مساهمة المالك معتمدة تلقائيًا") : "",
        ],
      )
    ).rows[0];
    if(published) {
      await applyField(db,card,field,value);
      if(pendingPrescriptionDraft && field.key==="image" &&
         typeof previous==="string" && previous.startsWith("/api/medicine-market/images/")){
        // Once a pending prescription is corrected, remove the replaced
        // original image bytes so unredacted copies are not retained.
        const oldId=previous.split("/").at(-1);
        await db.query(
          "DELETE FROM market_image_uploads WHERE id=$1 AND card_id=$2",
          [oldId,card.id],
        );
      }
    }
    const protectedValue = field.visibility !== "public";
    await auditMarket(
      db,
      u,
      "contribute",
      card.id,
      { field: field.key, value: protectedValue ? "[محمي]" : previous },
      {
        contributionId: contribution.id,
        field: field.key,
        value: protectedValue ? "[محمي]" : value,
        published,
      },
    );
    return {
      contribution: contributionOutput(
        await contributionById(db, contribution.id),
      ),
      card: cardOutput(await getCard(db, card.id, u), p),
    };
  }

  router.post(
    root + "/cards/:cardId/contributions",
    handler(async (req, res) => {
      const input = parse(contributionSchema, req.body);
      if (
        !Object.hasOwn(req.body, "value") ||
        !Object.hasOwn(req.body, "expectedValue")
      )
        throw new HttpError(
          400,
          "validation",
          "قيمة الحقل وقيمته السابقة مطلوبتان",
        );
      const result = await transaction(pool, async (db) =>
        saveContribution(db, req, (await viewer(db, req, true))!, id(req.params.cardId), input),
      );
      res.status(201).json(result);
    }),
  );
  router.post(root + "/owner/contributions-batch", handler(async (req, res) => {
    const input = parse(ownerContributionsBatchSchema, req.body);
    if (input.items.some(item => !Object.hasOwn(item, "value") || !Object.hasOwn(item, "expectedValue")))
      throw new HttpError(400, "validation", "قيمة الحقل وقيمته السابقة مطلوبتان");
    const result = await transaction(pool, async db => {
      const u = await viewer(db, req, true);
      if (!u?.owner || u.suspended || u.archived) deny("هذه العملية لمالك الموقع فقط");
      await enabled(db, req, "medicine-market", true);
      // Acquire every target lock in a fixed order before writing any field.
      // Separate fields on the same card still compare their own expected value.
      const cardIds = [...new Set(input.items.map(item => item.cardId))].sort((a, b) => a - b);
      await db.query("SELECT id FROM medicine_market_cards WHERE id=ANY($1::integer[]) ORDER BY id FOR UPDATE", [cardIds]);
      const items = [];
      for (const item of input.items) {
        const saved = await saveContribution(db, req, u, item.cardId, item);
        items.push({
          cardId: saved.card.id, contributionId: saved.contribution.id,
          published: saved.contribution.published, status: saved.contribution.status,
        });
      }
      const cards = [];
      for (const cardId of cardIds) {
        const card = cardOutput(await getCard(db, cardId, u), perms(u));
        cards.push({ id: card.id, kind: card.kind, name: card.name, data: card.data,
          status: card.status, archived: card.archived, revision: card.revision });
      }
      return { items, cards };
    });
    res.status(201).json(result);
  }));

  router.post(root + "/owner/pharmacies-batch", handler(async (req, res) => {
    const input = parse(ownerPharmacyBatchSchema, req.body);
    const result = await transaction(pool, async db => {
      const u = await viewer(db, req, true);
      if (!u?.owner || u.suspended || u.archived) deny("هذه العملية لمالك الموقع فقط");
      await enabled(db, req, "medicine-market", true);
      const ids = input.items.flatMap(item => item.action === "update" ? [item.cardId] : []);
      const creates = input.items.filter(item => item.action === "create");
      const names = creates.map(item => norm(item.name));
      const keys = creates.map(item => item.idempotencyKey);
      if ([ids, names, keys].some(values => new Set<string | number>(values).size !== values.length))
        throw new HttpError(400, "duplicate_batch_item", "ورد الكرت أو مفتاح الإنشاء أكثر من مرة في الدفعة");
      const existing = await db.query(
        `SELECT * FROM medicine_market_cards
         WHERE id=ANY($1::integer[]) OR (created_by=$2 AND idempotency_key=ANY($3::uuid[]))
         OR (kind='pharmacy' AND status<>'rejected' AND normalized_name=ANY($4::text[]))
         ORDER BY id ${input.dryRun ? "" : "FOR UPDATE"}`,
        [ids, u.id, keys, names],
      );
      const byId = new Map(existing.rows.map(row => [row.id, row]));
      const byRequest = new Map(existing.rows.filter(row => row.created_by === u.id)
        .map(row => [row.idempotency_key, row]));
      const pharmacyNames = new Set(existing.rows.filter(row => row.kind === "pharmacy" && row.status !== "rejected")
        .map(row => row.normalized_name));
      const plannedIds = new Set<number>();
      const items = [];
      for (const item of input.items) {
        const row = item.action === "update" ? byId.get(item.cardId) : byRequest.get(item.idempotencyKey);
        if (item.action === "update" && !row) missing("كرت الصيدلية غير موجود");
        if (row) {
          if (row.kind !== "pharmacy" || row.archived || row.status !== "published")
            throw conflict("الكرت ليس صيدلية منشورة أو أنه مؤرشف");
          if (plannedIds.has(row.id))
            throw conflict("استهدفت الدفعة كرت الصيدلية مرتين");
          plannedIds.add(row.id);
        }
        if (item.action === "create" && !row && pharmacyNames.has(norm(item.name)))
          throw conflict("يوجد كرت صيدلية بهذا الاسم؛ طابق الفرع قبل إعادة المحاولة");
        const changes = [];
        for (const key of pharmacyBatchFields) {
          if (item[key] === undefined) continue;
          const field = findField("pharmacy", key);
          const value = normalizeValue(field, item[key]);
          const previous = row?.data[key] ?? null;
          if (same(previous, value)) continue;
          await validateReferences(db, field, value);
          changes.push({ key, value, previous });
        }
        if (item.action === "update" && changes.length && row?.revision !== item.expectedRevision)
          throw conflict("تغير كرت الصيدلية منذ المعاينة");
        if (item.action === "create" && row && (row.name !== item.name || changes.length))
          throw conflict("مفتاح الإنشاء مستخدم وبيانات الكرت مختلفة؛ راجع الكرت");
        let cardId = row?.id ?? null;
        if (!input.dryRun) {
          if (!cardId && item.action === "create") {
            const created = await createMarketCard(db, req, u, {
              kind: "pharmacy", name: item.name, idempotencyKey: item.idempotencyKey,
            });
            if (!created.created) throw conflict("حُفظ الطلب بالتزامن؛ أعد قراءة الكرت");
            cardId = created.row.id;
          }
          for (const change of changes) {
            const saved = await saveContribution(db, req, u, cardId!, {
              fieldKey: change.key, value: change.value, expectedValue: change.previous,
              source: "ترحيل صيدليات دليل السوق", idempotencyKey: randomUUID(),
            });
            if (!saved.contribution.published) throw conflict("تعذر نشر بيانات كرت الصيدلية");
          }
        }
        items.push({ cardId, name: row?.name ?? (item.action === "create" ? item.name : null),
          result: !row ? "created" : changes.length ? "updated" : "unchanged" });
      }
      return { dryRun: input.dryRun, items };
    });
    res.json(result);
  }));

  router.get(
    root + "/contributions",
    handler(async (req, res) => {
      const u = (await viewer(pool, req)) ?? actor(req),
        p = perms(u),
        v = pagination(req);
      const mine = req.query.mine === "true" || !p.canModerate;
      await enabled(
        pool, req,
        mine ? "medicine-market-contributions" : "medicine-market-review",
      );
      const status = req.query.status
        ? parse(
            z.enum(["pending", "approved", "rejected", "conflict"]),
            req.query.status,
          )
        : null;
      const args = [
        mine ? u.id : null,status,readableKeys(p),
        [...medicineHiddenKeys],[...placeKinds],[...placeHiddenKeys],
      ];
      const condition =
        "($1::integer IS NULL OR p.author_id=$1) AND ($2::text IS NULL OR p.status=$2)" +
        " AND p.field_key=ANY($3::text[])" +
        " AND NOT (c.kind='medicine' AND p.field_key=ANY($4::text[]))" +
        " AND NOT (c.kind=ANY($5::text[]) AND p.field_key=ANY($6::text[]))";
      const rows = await pool.query(
        contributionSelect +
          ` WHERE ${condition} ORDER BY p.id DESC LIMIT $7 OFFSET $8`,
        [...args, v.pageSize, v.offset],
      );
      const count = await pool.query(
        `SELECT count(*)::int total FROM medicine_market_contributions p JOIN medicine_market_cards c ON c.id=p.card_id WHERE ${condition}`,
        args,
      );
      res.json({
        items: rows.rows.map(contributionOutput),
        total: count.rows[0].total,
        page: v.page,
        pageSize: v.pageSize,
      });
    }),
  );
  // One-time owner-only reconciliation for older contributions already published.
  // The owner id comes exclusively from the signed current session; no hardcoded user IDs.
  // Outdated proposals cannot silently overwrite newer data or bypass prescription-image review.
  router.post(
    root + "/owner/approve-existing",
    handler(async (req, res) => {
      const result = await transaction(pool, async (db) => {
        const u = (await viewer(db, req, true))!;
        if (!u.owner) deny("هذه العملية لمالك الموقع فقط");
        await enabled(db, req, "medicine-market-review", true);
        const approved = await db.query(
          `UPDATE medicine_market_contributions p SET
             status='approved', reviewer_id=$1, reviewed_at=now(),
             reason='اعتماد تلقائي لمساهمة المالك المنشورة مسبقًا'
            FROM medicine_market_cards c
           WHERE p.card_id=c.id AND p.author_id=$1 AND p.status='pending'
             AND p.published AND NOT c.archived
             AND ((c.kind<>'prescription' AND c.status='published')
               OR (c.kind='prescription' AND p.field_key='prescriptionLines'
                   AND c.status IN ('pending','published')))
             AND (CASE WHEN p.field_key='name' THEN to_jsonb(c.name)
                   ELSE COALESCE(c.data->p.field_key, 'null'::jsonb) END) = p.proposed_value
         RETURNING p.id`,
          [u.id],
        );
        // Older published owner proposals superseded by newer values are
        // no longer a review task. Mark conflict without touching card data.
        const superseded = await db.query(
          `UPDATE medicine_market_contributions p SET
             status='conflict', reviewer_id=$1, reviewed_at=now(),
             reason='تجاوزت المساهمة تعديلات أحدث؛ لا تحتاج مصادقة'
            FROM medicine_market_cards c
           WHERE p.card_id=c.id AND p.author_id=$1 AND p.status='pending'
             AND p.published
             AND (c.kind<>'prescription'
               OR (c.kind='prescription' AND p.field_key='prescriptionLines'))
             AND (c.archived OR c.status='rejected'
               OR (CASE WHEN p.field_key='name' THEN to_jsonb(c.name)
                        ELSE COALESCE(c.data->p.field_key,'null'::jsonb) END)
                  IS DISTINCT FROM p.proposed_value)
         RETURNING p.id`,
          [u.id],
        );
        const remaining = await db.query(
          "SELECT c.kind,p.field_key,p.published,count(*)::int AS total FROM medicine_market_contributions p JOIN medicine_market_cards c ON c.id=p.card_id WHERE p.author_id=$1 AND p.status='pending' GROUP BY c.kind,p.field_key,p.published ORDER BY total DESC",
          [u.id],
        );
        await auditMarket(db, u, "owner_auto_approve_existing", null, null,
          { approved: approved.rowCount ?? 0, superseded: superseded.rowCount ?? 0,
            remaining: remaining.rows.reduce((sum, r) => sum + Number(r.total), 0) });
        return {approved: approved.rowCount ?? 0,
          superseded: superseded.rowCount ?? 0, remaining: remaining.rows};
      });
      res.json(result);
    }),
  );
  router.post(
    root + "/contributions/:contributionId/review",
    handler(async (req, res) => {
      const input = parse(reviewContributionSchema, req.body);
      const result = await transaction(pool, async (db) => {
        const u = (await viewer(db, req, true))!,
          p = perms(u);
        if (!p.canModerate) deny();
        await enabled(db, req, "medicine-market-review", true);
        const targetId = id(req.params.contributionId),
          hint =
            (
              await db.query(
                "SELECT card_id FROM medicine_market_contributions WHERE id=$1",
                [targetId],
              )
            ).rows[0] ?? missing();
        const card = await getCard(db, hint.card_id, u, true);
        const c =
          (
            await db.query(
              "SELECT * FROM medicine_market_contributions WHERE id=$1 FOR UPDATE",
              [targetId],
            )
          ).rows[0] ?? missing();
        const field = findField(card.kind, c.field_key);
        if (!isShownOnMarketCard(card.kind, field, p)) deny();
        if (c.status !== "pending") {
          if (
            (c.status === "approved" && input.decision === "approve") ||
            (c.status === "rejected" && input.decision === "reject")
          )
            return {
              contribution: contributionOutput(
                await contributionById(db, c.id),
              ),
              card: cardOutput(card, p),
            };
          throw conflict("انتهت مراجعة هذه المساهمة");
        }
        if (card.kind==="prescription" && input.decision==="approve" &&
           (c.field_key==="image" || (c.field_key==="name" && card.status==="pending"))) {
          // Review the exact current/proposed photo before publishing the
          // prescription or any replacement image, even from a trusted editor.
          if(input.prescriptionImageReviewed!==true)
            throw new HttpError(400,"prescription_image_not_reviewed","تحتاج صورة الوصفة إلى مراجعة الإدارة قبل نشرها");
          const photo=c.field_key==="image" && !c.published
            ?c.proposed_value:(card.data as Record<string,unknown>)?.image;
          if(typeof photo!=="string" || !/^\/api\/medicine-market\/images\/[a-f\d-]{36}$/.test(photo))
            throw new HttpError(400,"prescription_image_missing","صورة الوصفة غير محفوظة");
          if(input.reviewedImageUrl!==photo)
            throw new HttpError(409,"prescription_image_changed","تغيرت صورة الوصفة منذ مراجعتها؛ افتح الصورة الحالية وراجعها مجددًا");
          const stored=await db.query(
            "SELECT 1 FROM market_image_uploads WHERE id=$1 AND card_id=$2",
            [photo.split("/").at(-1),card.id],
          );
          if(!stored.rowCount)throw new HttpError(400,"prescription_image_missing","صورة الوصفة غير موجودة");
        }
        let status = input.decision === "approve" ? "approved" : "rejected",
          awarded = 0;
        const nowValue =
          field.key === "name" ? card.name : (card.data[field.key] ?? null);
        if (input.decision === "approve") {
          if (
            card.archived ||
            card.status === "rejected" ||
            !(c.published
              ? same(nowValue, c.proposed_value)
              : field.key === "name" && card.status === "pending"
                ? same(nowValue, c.proposed_value)
                : same(nowValue, c.previous_value))
          )
            status = "conflict";
          else {
            await validateReferences(db, field, c.proposed_value, card);
            if (!c.published)
              await applyField(db, card, field, c.proposed_value);
            const policy = (
              await db.query(
                "SELECT * FROM medicine_market_policies WHERE kind=$1 AND field_key=$2 FOR SHARE",
                [card.kind, field.key],
              )
            ).rows[0];
            const action = c.previous_value === null ? "add" : "edit";
            awarded =
              c.author_id === u.id
                ? 0
                : ((action === "add"
                    ? policy?.add_points
                    : policy?.edit_points) ?? 0);
            await db.query(
              "INSERT INTO medicine_market_points(contribution_id,user_id,points,policy_snapshot) VALUES($1,$2,$3,$4)",
              [
                c.id,
                c.author_id,
                awarded,
                json({
                  kind: card.kind,
                  fieldKey: field.key,
                  action,
                  revision: policy?.revision ?? 0,
                  addPoints: policy?.add_points ?? 0,
                  editPoints: policy?.edit_points ?? 0,
                  selfReview: c.author_id === u.id,
                }),
              ],
            );
          }
        } else if (
          !c.published &&
          field.key === "name" &&
          card.status === "pending"
        )
          await db.query(
            "UPDATE medicine_market_cards SET status='rejected',revision=revision+1,updated_at=now() WHERE id=$1",
            [card.id],
          );
        // Rejected directly-published proposals retain the current value; a corrective
        // field proposal is explicit and revision checked, never silently reverts newer work.
        await db.query(
          "UPDATE medicine_market_contributions SET status=$2,awarded_points=$3,reviewer_id=$4,reviewed_at=now(),reason=$5 WHERE id=$1",
          [
            c.id,
            status,
            awarded,
            u.id,
            status === "conflict"
              ? "تغيرت القيمة أو حالة الكرت قبل الاعتماد"
              : input.reason,
          ],
        );
        await auditMarket(
          db,
          u,
          "review",
          card.id,
          { contributionId: c.id, status: "pending" },
          { contributionId: c.id, status, awardedPoints: awarded },
        );
        return {
          contribution: contributionOutput(await contributionById(db, c.id)),
          card: cardOutput(await getCard(db, card.id, u), p),
        };
      });
      res.json(result);
    }),
  );
  router.put(
    root + "/policies",
    handler(async (req, res) => {
      const input = parse(pointPolicySchema, req.body);
      const result = await transaction(pool, async (db) => {
        const u = (await viewer(db, req, true))!;
        if (!perms(u).canConfigure) deny();
        await enabled(db, req, "medicine-market-points", true);
        const field = findField(input.kind, input.fieldKey);
        if (field.visibility === "admin1" && !perms(u).canManageDisplayOrder) deny();
        await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          `medicine-market-policy:${input.kind}:${input.fieldKey}`,
        ]);
        const old = (
          await db.query(
            "SELECT * FROM medicine_market_policies WHERE kind=$1 AND field_key=$2 FOR UPDATE",
            [input.kind, input.fieldKey],
          )
        ).rows[0];
        if ((old?.revision ?? 0) !== input.revision)
          throw conflict("تغيرت سياسة النقاط؛ حدّث الصفحة");
        const row = (
          await db.query(
            "INSERT INTO medicine_market_policies(kind,field_key,add_points,edit_points) VALUES($1,$2,$3,$4) ON CONFLICT(kind,field_key) DO UPDATE SET add_points=EXCLUDED.add_points,edit_points=EXCLUDED.edit_points,revision=medicine_market_policies.revision+1 RETURNING *",
            [input.kind, input.fieldKey, input.addPoints, input.editPoints],
          )
        ).rows[0];
        await auditMarket(
          db,
          u,
          "policy",
          null,
          old
            ? {
                kind: old.kind,
                fieldKey: old.field_key,
                addPoints: old.add_points,
                editPoints: old.edit_points,
                revision: old.revision,
              }
            : null,
          { ...input, revision: row.revision },
        );
        return { revision: row.revision };
      });
      res.json(result);
    }),
  );
  router.patch(
    root + "/cards/:cardId/archive",
    handler(async (req, res) => {
      const input = parse(archiveMarketCardSchema, req.body);
      const result = await transaction(pool, async (db) => {
        const u = (await viewer(db, req, true))!;
        if (!perms(u).canArchive) deny();
        await enabled(db, req, "medicine-market", true);
        const card = await getCard(db, id(req.params.cardId), u, true);
        if (card.revision !== input.revision) throw conflict();
        if (input.requireUnusedComposition) {
          if (!u.owner || !input.archived || card.kind !== "composition") deny();
          const { rows: [usage] } = await db.query<{ used: boolean }>(`
            SELECT EXISTS(
              SELECT 1 FROM medicine_market_cards m WHERE m.kind='medicine' AND m.data->>'compositionId'=$1::text
            ) OR EXISTS(
              SELECT 1 FROM medicine_market_cards p
              CROSS JOIN LATERAL jsonb_array_elements(CASE
                WHEN jsonb_typeof(p.data->'prescriptionLines')='array' THEN p.data->'prescriptionLines'
                ELSE '[]'::jsonb END) AS x(line)
              WHERE p.kind='prescription' AND x.line->>'kind'='composition' AND x.line->>'id'=$1::text
            ) OR EXISTS(
              SELECT 1 FROM medicine_market_cards c WHERE c.id=$1::integer AND NULLIF(c.data->>'genericMedicineId','') IS NOT NULL
            ) AS used
          `, [card.id]);
          if (usage?.used !== false)
            throw new HttpError(409, "market_composition_in_use", "هذا التركيب مرتبط بصنف أو وصفة أو تعريف صنف عام؛ لم يُؤرشف.");
        }
        try {
          await db.query(
            "UPDATE medicine_market_cards SET archived=$2,revision=revision+1,updated_at=now() WHERE id=$1",
            [card.id, input.archived],
          );
        } catch (cause) {
          if (!input.archived && card.kind === "composition" && isMarketNameConflict(cause))
            throw new HttpError(409, "market_duplicate_name", "لا يمكن استعادة هذا التركيب لوجود تركيب غير مؤرشف بالاسم نفسه. استخدم الكرت القائم أو غيّر اسم المؤرشف قبل استعادته.");
          throw cause;
        }
        await auditMarket(
          db,
          u,
          "archive",
          card.id,
          { archived: card.archived },
          { archived: input.archived },
        );
        return { card: cardOutput(await getCard(db, card.id, u), perms(u)) };
      });
      res.json(result);
    }),
  );
  router.post(
    root + "/cards/:cardId/comments",
    handler(async (req, res) => {
      const input = parse(commentMarketCardSchema, req.body);
      const result = await transaction(pool, async (db) => {
        const u = (await viewer(db, req, true))!,
          card = await getCard(db, id(req.params.cardId), u, true);
        if (card.status !== "published" || card.archived) deny();
        const old = (
          await db.query(
            commentSelect + " WHERE p.author_id=$1 AND p.idempotency_key=$2",
            [u.id, input.idempotencyKey],
          )
        ).rows[0];
        if (old) {
          if (old.card_id !== card.id || old.text !== input.text)
            throw conflict();
          return { comment: commentOutput(old) };
        }
        await enabled(db, req, "medicine-market", true);
        const row = (
          await db.query(
            "INSERT INTO medicine_market_comments(card_id,author_id,text,status,idempotency_key) VALUES($1,$2,$3,$4,$5) RETURNING id",
            [
              card.id,
              u.id,
              input.text,
              trusted(u) ? "approved" : "pending",
              input.idempotencyKey,
            ],
          )
        ).rows[0];
        await auditMarket(db, u, "comment", card.id, null, {
          commentId: row.id,
          status: trusted(u) ? "approved" : "pending",
        });
        return {
          comment: commentOutput(
            (await db.query(commentSelect + " WHERE p.id=$1", [row.id]))
              .rows[0],
          ),
        };
      });
      res.status(201).json(result);
    }),
  );
  router.get(
    root + "/comments",
    handler(async (req, res) => {
      const u = (await viewer(pool, req)) ?? actor(req);
      if (!perms(u).canModerate) deny();
      await enabled(pool, req, "medicine-market-review");
      const v = pagination(req),
        status = parse(
          z.enum(["pending", "approved", "rejected"]),
          req.query.status ?? "pending",
        );
      const rows = await pool.query(
        commentSelect +
          " WHERE p.status=$1 ORDER BY p.id DESC LIMIT $2 OFFSET $3",
        [status, v.pageSize, v.offset],
      );
      const total = (
        await pool.query(
          "SELECT count(*)::int total FROM medicine_market_comments WHERE status=$1",
          [status],
        )
      ).rows[0].total;
      res.json({
        items: rows.rows.map(commentOutput),
        total,
        page: v.page,
        pageSize: v.pageSize,
      });
    }),
  );
  router.post(
    root + "/comments/:commentId/review",
    handler(async (req, res) => {
      const input = parse(reviewMarketCommentSchema, req.body);
      const result = await transaction(pool, async (db) => {
        const u = (await viewer(db, req, true))!;
        if (!perms(u).canModerate) deny();
        await enabled(db, req, "medicine-market-review", true);
        const c =
          (
            await db.query(
              "SELECT * FROM medicine_market_comments WHERE id=$1 FOR UPDATE",
              [id(req.params.commentId)],
            )
          ).rows[0] ?? missing();
        const status = input.decision === "approve" ? "approved" : "rejected";
        if (c.status !== "pending") {
          if (c.status !== status) throw conflict("سبق مراجعة التعليق");
          return {
            comment: commentOutput(
              (await db.query(commentSelect + " WHERE p.id=$1", [c.id]))
                .rows[0],
            ),
          };
        }
        await db.query(
          "UPDATE medicine_market_comments SET status=$2,reviewer_id=$3,reviewed_at=now() WHERE id=$1",
          [c.id, status, u.id],
        );
        await auditMarket(
          db,
          u,
          "review-comment",
          c.card_id,
          { commentId: c.id, status: c.status },
          { commentId: c.id, status },
        );
        return {
          comment: commentOutput(
            (await db.query(commentSelect + " WHERE p.id=$1", [c.id])).rows[0],
          ),
        };
      });
      res.json(result);
    }),
  );
  router.put(
    root + "/cards/:cardId/reaction",
    handler(async (req, res) => {
      const input = parse(reactionMarketSchema, req.body);
      const result = await transaction(pool, async (db) => {
        const u = (await viewer(db, req, true))!;
        await enabled(db, req, "medicine-market", true);
        const card = await getCard(db, id(req.params.cardId), u, true);
        if (card.status !== "published" || card.archived) deny();
        const old = (
          await db.query(
            "SELECT * FROM medicine_market_reactions WHERE card_id=$1 AND user_id=$2",
            [card.id, u.id],
          )
        ).rows[0];
        const before = {
          liked: old?.liked ?? false,
          rating: old?.rating ?? null,
        };
        const after = {
          liked: input.liked ?? before.liked,
          rating: input.rating === undefined ? before.rating : input.rating,
        };
        await db.query(
          "INSERT INTO medicine_market_reactions(card_id,user_id,liked,rating) VALUES($1,$2,$3,$4) ON CONFLICT(card_id,user_id) DO UPDATE SET liked=EXCLUDED.liked,rating=EXCLUDED.rating",
          [card.id, u.id, after.liked, after.rating],
        );
        if (!same(before, after))
          await auditMarket(db, u, "reaction", card.id, before, after);
        return { card: cardOutput(await getCard(db, card.id, u), perms(u)) };
      });
      res.json(result);
    }),
  );
  router.get(
    root + "/me",
    handler(async (req, res) => {
      const u = (await viewer(pool, req)) ?? actor(req);
      await enabled(pool, req, "medicine-market-contributions");
      const rows = (
        await pool.query(
          "SELECT status,count(*)::int total FROM medicine_market_contributions WHERE author_id=$1 GROUP BY status",
          [u.id],
        )
      ).rows;
      res.json({
        points: await points(pool, u.id),
        approved: rows.find((r) => r.status === "approved")?.total ?? 0,
        pending: rows.find((r) => r.status === "pending")?.total ?? 0,
      });
    }),
  );
  return router;
}

