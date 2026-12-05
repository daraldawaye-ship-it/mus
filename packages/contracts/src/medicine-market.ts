import { supportsMarketAddressMap } from "./market-address-map.ts";

export const marketKinds = [
  "medicine",
  "prescription",
  "question",
  "composition",
  "scientific-name",
  "drug-classification",
  "dosage-form",
  "pharmacy",
  "wholesaler",
  "agent",
  "manufacturer",
  "doctor",
  "hospital",
  "clinic",
  "college",
] as const;
export type MarketKind = (typeof marketKinds)[number];
/** The owner-designated catalog grouping for generic cards; not a commercial agent. */
export const marketGenericCollectionAgentId = 63344;
export const acceptsGenericMarketAgent = (id: unknown) =>
  id == null || id === "" || id === marketGenericCollectionAgentId || id === String(marketGenericCollectionAgentId);
/** The designated generic manufacturer is a grouping, not a commercial maker. */
export const marketGenericCollectionManufacturerId = 63573;
export const acceptsGenericMarketManufacturer = (id: unknown) =>
  id == null || id === "" || id === marketGenericCollectionManufacturerId || id === String(marketGenericCollectionManufacturerId);

/** Geographic values are managed as admin-owned reference rows, NOT as
 * individual card records for every city or governorate. */
export const marketAdministrativeKinds = ["dosage-form"] as const satisfies readonly MarketKind[];
export const isMarketAdministrativeKind = (kind: MarketKind): boolean =>
  (marketAdministrativeKinds as readonly string[]).includes(kind);
export const marketReferenceKinds = ["country", "governorate", "city"] as const;
export type MarketReferenceKind = typeof marketReferenceKinds[number];
export interface MarketReferenceEntry {
  kind: MarketReferenceKind;
  code: string;
  name: string;
  parentCode: string | null;
}
export type MarketVisibility = "public" | "ministry" | "accounting" | "admin1";
export type MarketFieldType =
  | "text"
  | "textarea"
  | "boolean"
  | "integer"
  | "decimal"
  | "percent"
  | "date"
  | "url"
  | "relation"
  | "reference"
  | "mobile-phone"
  | "landline-phone"
  | "contacts"
  | "ingredients"
  | "prescription-lines"
  | "accounting";
export interface MarketField {
  key: string;
  label: string;
  type: MarketFieldType;
  relationKind?: MarketKind;
  options?: string[];
  visibility: MarketVisibility;
  price?: boolean;
}
export interface MarketType {
  key: MarketKind;
  label: string;
  fields: MarketField[];
}
const f = (
  key: string,
  label: string,
  type: MarketFieldType = "text",
  extra: Partial<MarketField> = {},
): MarketField => ({ key, label, type, visibility: "public", ...extra });
const name = f("name", "الاسم");
const image = f("image", "الصورة", "url");
const address = f("address", "العنوان", "textarea");
const phone = f("phone", "رقم التواصل");
const mobilePhone = f("phone", "رقم الموبايل", "mobile-phone");
const landlinePhone = f("landlinePhone", "الهاتف الثابت", "landline-phone");
const contacts = f("contacts", "أرقام المسؤولين", "contacts");
const keywords = f("keywords", "مفاتيح البحث");
const locationRelations = [
  f("countryCode", "الدولة", "reference"),
  f("governorateCode", "المحافظة", "reference"),
  f("cityCode", "المدينة", "reference"),
];
const directory = [name, image, phone, address, ...locationRelations, contacts, keywords];
export const marketTypes: MarketType[] = [
  { key: "question", label: "الأسئلة", fields: [f("name", "السؤال"), keywords] },
  {
    key: "prescription",
    label: "الوصفات الطبية",
    fields: [
      f("name", "الوصفة الطبية"),
      image,
      f("prescriptionLines", "أدوية الوصفة وعدد الأسطر", "prescription-lines"),
    ],
  },
  {
    key: "medicine",
    label: "الأصناف",
    fields: [
      f("name", "اسم الصنف بالعربي"),
      f("englishName", "اسم الصنف بالإنجليزي"),
      f("productDetails", "تفاصيل الصنف", "textarea"),
      f("displayOrder", "ترتيب الصنف", "integer", { visibility: "admin1" }),
      ...locationRelations,
      f("dosageFormId", "الشكل الصيدلاني", "relation", {
        relationKind: "dosage-form",
      }),
      f("compositionId", "التركيب", "relation", {
        relationKind: "composition",
      }),
      f("purchasePrice", "سعر الشراء من الوكيل", "decimal", { price: true }),
      f("defaultSalePrice", "سعر البيع الافتراضي", "decimal", { price: true }),
      f("currency", "العملة", "text", { price: true }),
      f("agentBonus", "بونص الوكيل %", "percent", { price: true }),
      image,
      f("agentId", "الوكيل", "relation", { relationKind: "agent" }),
      f("manufacturerId", "الشركة المصنّعة", "relation", {
        relationKind: "manufacturer",
      }),
      f("barcode", "الباركود"),
      keywords,
      f("ministryPrice", "سعر البيع في الصيدليات", "decimal", {
        visibility: "ministry",
        price: true,
      }),
      f("ministryNotes", "ملاحظة رسمية", "textarea", {
        visibility: "ministry",
      }),
      f("ministryNoticeUntil", "تاريخ انتهاء الملاحظة الرسمية", "date", {
        visibility: "ministry",
      }),
      f(
        "accountingMappings",
        "معرفات الأنظمة المحاسبية — حتى 8",
        "accounting",
        { visibility: "accounting" },
      ),
    ],
  },
  {
    key: "composition",
    label: "التركيبات",
    fields: [
      f("name", "اسم التركيب"),
      f("compositionDescription", "وصف التركيب", "textarea"),
      f("genericMedicineId", "تعريف الصنف العام", "relation", {
        relationKind: "medicine",
        visibility: "admin1",
      }),
      f("dosageFormId", "الشكل الصيدلاني", "relation", {
        relationKind: "dosage-form",
      }),
      f("drugClassificationId", "التصنيف الدوائي", "relation", { relationKind: "drug-classification" }),
      f("ingredients", "الأسماء العلمية والقوة", "ingredients"),
      f("hasExpiry", "له تاريخ انتهاء", "boolean"),
      f("requiresRefrigeration", "يُحفظ في الثلاجة", "boolean"),
      f("protectFromLight", "يُحفظ بعيدًا عن الضوء", "boolean"),
      image,
      keywords,
    ],
  },
  {
    key: "scientific-name",
    label: "الأسماء العلمية",
    fields: [
      f("name", "الاسم العلمي بالعربي"),
      f("englishName", "الاسم العلمي بالإنجليزي"),
      image,
      f("details", "التفاصيل", "textarea"),
      f("wikipediaEn", "ويكيبيديا الإنجليزية", "url"),
      f("wikipediaAr", "ويكيبيديا العربية", "url"),
      keywords,
    ],
  },
  {
    key: "drug-classification",
    label: "التصانيف الدوائية",
    fields: [f("name", "الاسم بالعربي"), f("englishName", "الاسم بالإنجليزي"), keywords],
  },
  {
    key: "dosage-form",
    label: "الأشكال الصيدلانية",
    fields: [name, image, f("englishName", "الاسم الإنجليزي"), keywords],
  },
  { key: "pharmacy", label: "الصيدليات", fields: [
    name, image, mobilePhone, landlinePhone, address, ...locationRelations,
    keywords, f("sourceNotes", "مصدر البيانات وملاحظات التحقق", "textarea"),
  ] },
  { key: "wholesaler", label: "محلات الجملة", fields: [
    name, image, mobilePhone, landlinePhone, address, ...locationRelations, keywords,
  ] },
  { key: "agent", label: "الوكلاء", fields: directory },
  {
    key: "manufacturer",
    label: "الشركات المصنّعة",
    fields: [
      name,
      f("displayOrder", "ترتيب الشركة المصنّعة", "integer", { visibility: "admin1" }),
      f("country", "البلد"),
      f("countryCode", "الدولة (المرجع الإداري)", "reference"),
      f("agentId", "الوكيل", "relation", { relationKind: "agent" }),
      image,
      keywords,
    ],
  },
  {
    key: "doctor",
    label: "الأطباء",
    fields: [...directory, f("specialty", "التخصص")],
  },
  { key: "hospital", label: "المستشفيات والمراكز", fields: directory },
  { key: "clinic", label: "العيادات", fields: directory },
  { key: "college", label: "الكليات", fields: directory },
];
// The address text is independent from the map point.
for (const type of marketTypes) {
  if (supportsMarketAddressMap(type.key)) type.fields = [...type.fields, f("addressMapPoint", "الموقع على الخريطة")];
}
export interface MarketPermissions {
  canContribute: boolean;
  canModerate: boolean;
  canConfigure: boolean;
  canSeeMinistry: boolean;
  canSeeAccounting: boolean;
  canManageDisplayOrder?: boolean;
  canArchive: boolean;
}
export interface MarketFieldMeta extends MarketField {
  points: { add: number; edit: number };
  policyRevision: number;
}
export interface MarketMeta {
  types: (Omit<MarketType, "fields"> & { fields: MarketFieldMeta[] })[];
  permissions: MarketPermissions;
  references: MarketReferenceEntry[];
  userPoints: string;
}
export const marketRelationLabels = {
  medicines: "الأصناف", compositions: "التراكيب", scientificNames: "الأسماء العلمية",
  agents: "الوكلاء", manufacturers: "الشركات المصنّعة", alternatives: "أصناف التركيب",
  prescriptions: "الوصفات", questions: "الأسئلة",
} as const;
export type MarketRelationCount = keyof typeof marketRelationLabels;
export const marketRelationKeys: Partial<Record<MarketKind, readonly MarketRelationCount[]>> = {
  medicine: ["alternatives", "prescriptions"],
  composition: ["medicines", "scientificNames", "agents", "manufacturers", "questions"],
  agent: ["medicines", "compositions", "manufacturers"],
  "scientific-name": ["compositions", "medicines", "questions"],
  "drug-classification": ["compositions", "medicines", "questions"],
  manufacturer: ["medicines"],
};
export const marketCommonStatistics = ["opens", "comments", "likes", "ratingAverage", "ratingCount"] as const;
export const marketCardSortKeys = ["updated", "created", "recommended", "classificationOrder", ...marketCommonStatistics,
  "medicines", "compositions", "scientificNames", "agents", "manufacturers", "alternatives", "prescriptions", "questions"] as const;
export type MarketCardSort = typeof marketCardSortKeys[number];
export function marketCardSortForKind(sort: string | null, kind: string | null): MarketCardSort {
  if (sort === "recommended" && (!kind || kind === "medicine")) return "recommended";
  if (sort === "updated" || sort === "created" || (marketCommonStatistics as readonly string[]).includes(sort ?? ""))
    return sort as MarketCardSort;
  if (kind === "drug-classification" && (!sort || sort === "classificationOrder")) return "classificationOrder";
  const relations = marketKinds.includes(kind as MarketKind) ? marketRelationKeys[kind as MarketKind] : undefined;
  return relations?.includes(sort as MarketRelationCount) ? sort as MarketRelationCount : "updated";
}
export interface MarketCardStatistics {
  opens: number;
  comments: number;
  ratingAverage: number | null;
  ratingCount: number;
  relations: Partial<Record<MarketRelationCount, number>>;
}
export interface MarketMedicineListFacts {
  composition: string | null;
  dosageForm: string | null;
  classification: string | null;
  agent: string | null;
  manufacturer?: string | null;
  /** Public aliases from the related cards, for cached prescription searches. */
  prescriptionRelationTerms?: string[];
}
export interface MarketCard {
  id: number;
  kind: MarketKind;
  name: string;
  data: Record<string, unknown>;
  status: "pending" | "published" | "rejected";
  archived: boolean;
  revision: number;
  createdAt: string;
  updatedAt: string;
  likes: number;
  statistics?: MarketCardStatistics;
  medicineListFacts?: MarketMedicineListFacts;
  ratingAverage: number | null;
  ratingCount: number;
  myLiked: boolean;
  myRating: number | null;
  createdBy: number;
}
export interface MarketContribution {
  id: number;
  cardId: number;
  cardName: string;
  kind: MarketKind;
  fieldKey: string;
  fieldLabel: string;
  previousValue: unknown;
  value: unknown;
  source: string;
  authorId: number;
  authorName: string;
  status: "pending" | "approved" | "rejected" | "conflict";
  published: boolean;
  awardedPoints: number;
  reviewerId: number | null;
  reason: string;
  createdAt: string;
  reviewedAt: string | null;
}
export interface MarketComment {
  id: number;
  cardId: number;
  cardName: string;
  authorId: number;
  authorName: string;
  text: string;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
}
export interface MarketDetail {
  card: MarketCard;
  comments: MarketComment[];
  contributions: MarketContribution[];
  linkedManufacturers?: { id: number; name: string }[];
}
export type MarketRelatedMedicinesPage = {
  items: (MarketCard & { englishName: string | null })[];
  nextCursor: number | null;
  manufacturers?: NonNullable<MarketDetail["linkedManufacturers"]>;
};

export const marketRelatedCardRules: Partial<Record<MarketKind, {
  field: "agentId" | "manufacturerId" | "compositionId" | "drugClassificationId" | "ingredients";
  kind: "medicine" | "composition";
  pageSize: number;
}>> = {
  agent: { field: "agentId", kind: "medicine", pageSize: 20 },
  manufacturer: { field: "manufacturerId", kind: "medicine", pageSize: 20 },
  composition: { field: "compositionId", kind: "medicine", pageSize: 20 },
  medicine: { field: "compositionId", kind: "medicine", pageSize: 20 },
  "drug-classification": { field: "drugClassificationId", kind: "composition", pageSize: 10 },
  "scientific-name": { field: "ingredients", kind: "composition", pageSize: 10 },
};

export const marketRelatedViews = {
  "scientific-names": { sourceKind: "drug-classification", kind: "scientific-name", pageSize: 10 },
  classifications: { sourceKind: "scientific-name", kind: "drug-classification", pageSize: 10 },
} as const;
export type MarketRelatedView = keyof typeof marketRelatedViews;

export function isMarketRelatedView(value: unknown): value is MarketRelatedView {
  return typeof value === "string" && Object.hasOwn(marketRelatedViews, value);
}
