import {canColorColumnValue,columnValueTone} from "../column-value-colors";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { noTableColumnDefaults, useTableColumnDefaults } from "../table-column-defaults";
import InteractiveColumnsTable, { type InteractiveTableColumn } from "../InteractiveColumnsTable";
import "./ItemOptionsListLayout.css";
import { useDockTableUpdate } from "../DockTableContext";
import { isDockRowClick } from "../dock-row-interaction";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import type { CompanyContext } from "../../../../packages/contracts/src/index.ts";
import { api, useSession } from "../api";
import { usePageDirectory } from "../page-directory";
import { errorMessage } from "../phase2";
import { Button, Card, Field, Notice, PageHeader, Select } from "../ui";
import { firstUnitStockText } from "../sale-stock-quantity";
import { rememberRecentEntity } from "../recent-entities";
import type { TemporaryChosenItem } from "../temporary-item-list";
import { useNumberedOrderDrafts } from "../numbered-order-drafts";
import type { OrderDraftItem } from "../numbered-order-drafts-core";
import { useSharedItemSelection } from "../shared-item-selection";
import { ItemReserveQuickEdit } from "../ItemReserveQuickEdit";
import { ItemMinOrderQuantityQuickEdit } from "../ItemMinOrderQuantityQuickEdit";
import { ItemReviewedQuickEdit } from "../ItemReviewedQuickEdit";
import { ItemSpecialOrderQuantityQuickEdit, ItemOrderStopQuickActions } from "../ItemSpecialOrderQuickActions";
import { ItemPurchaseFactorQuickEdit } from "../ItemPurchaseFactorQuickEdit";
import { createTwoColumnItemNamesPdf, exportPdfToDevice } from "../item-names-pdf";
import { itemOptionsPresetFiltersSchema, type ItemOptionsPreset, type ItemOptionsPresetFilters, type ItemOptionsPresetGroup } from "../../../../packages/contracts/src/item-options-presets.ts";

const ranges = [
  { key: "stockMin", label: "الكمية المتوفرة (بدون مخازن المرتجعات) من" },
  { key: "stockMax", label: "الكمية المتوفرة (بدون مخازن المرتجعات) إلى" },
  { key: "reserveMin", label: "الكمية احتياط من" },
  { key: "reserveMax", label: "الكمية احتياط إلى" },
  { key: "purchaseFactorMin", label: "عامل وحدة الشراء من" },
  { key: "purchaseFactorMax", label: "عامل وحدة الشراء إلى" },
  { key: "purchasePriceMin", label: "سعر الشراء من (بعملة الصنف)" },
  { key: "purchasePriceMax", label: "سعر الشراء إلى (بعملة الصنف)" },
  { key: "requiredPurchaseQuantityMin", label: "الكمية المطلوبة من (الوحدة الأولى)" },
  { key: "requiredPurchaseQuantityMax", label: "الكمية المطلوبة إلى (الوحدة الأولى)" },
  { key: "requiredPurchaseValueMin", label: "قيمة المطلوب من (بعملة الصنف)" },
  { key: "requiredPurchaseValueMax", label: "قيمة المطلوب إلى (بعملة الصنف)" },
  { key: "monthMin", label: "المبيعات مرات في شهر من" },
  { key: "monthMax", label: "المبيعات مرات في شهر إلى" },
  { key: "fourMonthsMin", label: "المبيعات مرات في 4 أشهر من" },
  { key: "fourMonthsMax", label: "المبيعات مرات في 4 أشهر إلى" },
  { key: "yearMin", label: "المبيعات مرات في عام من" },
  { key: "yearMax", label: "المبيعات مرات في عام إلى" },
  { key: "allTimeMin", label: "المبيعات مرات منذ البداية من" },
  { key: "allTimeMax", label: "المبيعات مرات منذ البداية إلى" },
  { key: "previousYearMin", label: "مرات عام السابق من" },
  { key: "previousYearMax", label: "مرات عام السابق إلى" },
  { key: "coverageMin", label: "الكفاية بدون الاحتياط من (يوم)" },
  { key: "coverageMax", label: "الكفاية بدون الاحتياط إلى (يوم)" },
  { key: "coverageWithReserveMin", label: "الكفاية مع الاحتياط من (يوم)" },
  { key: "coverageWithReserveMax", label: "الكفاية مع الاحتياط إلى (يوم)" },
  { key: "coverageWithRequiredMin", label: "الكفاية مع المطلوب من (يوم)" },
  { key: "coverageWithRequiredMax", label: "الكفاية مع المطلوب إلى (يوم)" },
  { key: "compositionCoverageMin", label: "الكفاية التقريبية للتركيب من (يوم)" },
  { key: "compositionCoverageMax", label: "الكفاية التقريبية للتركيب إلى (يوم)" },
  { key: "reserveCoverageMin", label: "كفاية الكمية الاحتياط من (يوم)" },
  { key: "reserveCoverageMax", label: "كفاية الكمية الاحتياط إلى (يوم)" },
  { key: "purchaseFactorCoverageMin", label: "كفاية عامل وحدة الشراء من (يوم)" },
  { key: "purchaseFactorCoverageMax", label: "كفاية عامل وحدة الشراء إلى (يوم)" },
] as const;
type RangeKey = (typeof ranges)[number]["key"];
type Draft = Record<RangeKey, string> & { orderTargetDays: string; excludeReviewed: boolean; excludeMarketLinked: boolean; excludeOrderStopped: boolean; excludeOrderDrafts: boolean };
function readDraft(params: URLSearchParams): Draft {
  return {
    stockMin: params.get("stockMin") ?? "", stockMax: params.get("stockMax") ?? "",
    reserveMin: params.get("reserveMin") ?? "", reserveMax: params.get("reserveMax") ?? "",
    purchaseFactorMin: params.get("purchaseFactorMin") ?? "", purchaseFactorMax: params.get("purchaseFactorMax") ?? "",
    purchasePriceMin: params.get("purchasePriceMin") ?? "", purchasePriceMax: params.get("purchasePriceMax") ?? "",
    requiredPurchaseQuantityMin: params.get("requiredPurchaseQuantityMin") ?? "", requiredPurchaseQuantityMax: params.get("requiredPurchaseQuantityMax") ?? "",
    requiredPurchaseValueMin: params.get("requiredPurchaseValueMin") ?? "", requiredPurchaseValueMax: params.get("requiredPurchaseValueMax") ?? "",
    monthMin: params.get("monthMin") ?? "", monthMax: params.get("monthMax") ?? "",
    fourMonthsMin: params.get("fourMonthsMin") ?? "", fourMonthsMax: params.get("fourMonthsMax") ?? "",
    yearMin: params.get("yearMin") ?? "", yearMax: params.get("yearMax") ?? "",
    allTimeMin: params.get("allTimeMin") ?? "", allTimeMax: params.get("allTimeMax") ?? "",
    previousYearMin: params.get("previousYearMin") ?? "", previousYearMax: params.get("previousYearMax") ?? "",
    coverageMin: params.get("coverageMin") ?? "", coverageMax: params.get("coverageMax") ?? "",
    coverageWithReserveMin: params.get("coverageWithReserveMin") ?? "",
    coverageWithReserveMax: params.get("coverageWithReserveMax") ?? "",
    coverageWithRequiredMin: params.get("coverageWithRequiredMin") ?? "", coverageWithRequiredMax: params.get("coverageWithRequiredMax") ?? "",
    compositionCoverageMin: params.get("compositionCoverageMin") ?? "", compositionCoverageMax: params.get("compositionCoverageMax") ?? "",
    orderTargetDays: params.get("orderTargetDays") ?? "1",
    reserveCoverageMin: params.get("reserveCoverageMin") ?? "", reserveCoverageMax: params.get("reserveCoverageMax") ?? "",
    purchaseFactorCoverageMin: params.get("purchaseFactorCoverageMin") ?? "", purchaseFactorCoverageMax: params.get("purchaseFactorCoverageMax") ?? "",
    excludeReviewed: params.get("excludeReviewed") === "true",
    excludeMarketLinked: params.get("excludeMarketLinked") === "true",
    excludeOrderStopped: params.get("excludeOrderStopped") !== "false",
    excludeOrderDrafts: params.get("excludeOrderDrafts") !== "false",
  };
}
/** Convert links created before sufficiency had two independent ranges.
 * Previously coverageMin/Max filtered the post-reserve value unless the
 * removed useReserve switch was false. Keep the old link's intended results.
 */
function migrateLegacyCoverageParams(params: URLSearchParams): URLSearchParams | null {
  if (params.get("coverageFilterVersion") === "2" ||
      params.has("coverageWithReserveMin") || params.has("coverageWithReserveMax") ||
      !["coverageMin","coverageMax","useReserve"].some(key => params.has(key))) return null;
  const migrated = new URLSearchParams(params);
  if (params.get("useReserve") !== "false") {
    if (params.has("coverageMin"))
      migrated.set("coverageWithReserveMin", params.get("coverageMin") ?? "");
    migrated.set("coverageWithReserveMax", params.get("coverageMax") ?? "1");
    migrated.delete("coverageMin");
    migrated.delete("coverageMax");
  } else {
    // Explicitly disabled reserve in an old link; preserve only its gross
    // sufficiency filter rather than imposing the new one-day net filter.
    migrated.set("coverageWithReserveMax", "");
  }
  migrated.delete("useReserve");
  migrated.set("coverageFilterVersion", "2");
  return migrated;
}
/** Preserve explicitly blank ranges, including user-cleared defaults. */
function appliedFilterParams(previous: URLSearchParams, values: Draft, query: string): URLSearchParams {
  const next = new URLSearchParams(previous);
  next.delete("excludeZero");
  for (const { key } of ranges) {
    const value = values[key].trim();
    if (value || key === "stockMin" || key === "stockMax" ||
        key === "monthMin" || key === "yearMin" || key === "coverageWithReserveMax")
      next.set(key, value);
    else next.delete(key);
  }
  // This target changes purchase quantities and their totals, not the
  // independent post-reserve sufficiency filter range.
  next.set("orderTargetDays", values.orderTargetDays.trim());
  if (query.trim()) next.set("q", query.trim()); else next.delete("q");
  if (values.excludeReviewed) next.set("excludeReviewed", "true"); else next.delete("excludeReviewed");
  if (values.excludeMarketLinked) next.set("excludeMarketLinked", "true"); else next.delete("excludeMarketLinked");
  if (!values.excludeOrderStopped) next.set("excludeOrderStopped", "false"); else next.delete("excludeOrderStopped");
  if (!values.excludeOrderDrafts) next.set("excludeOrderDrafts", "false"); else next.delete("excludeOrderDrafts");
  next.delete("useReserve");
  next.set("coverageFilterVersion", "2");
  next.delete("page");
  return next;
}
type PresetGroupRun = {
  id:number;name:string;totalUnique:number;
  stages:Array<{presetId:number;name:string;items:OrderDraftItem[]}>;
};
type DraftValue = {
  id: number; itemCount: number; pricedCount: number; missingCount: number;
  totals: Array<{ currencyCode: string; value: string }>;
};
type Row = {
  itemId: number; code: string; name: string; active: boolean;
  revision: number; reserveQuantity: string; purchaseFactor: number;
  requiredPurchaseQuantity: string;
  minOrderQuantity: string; orderAlertQuantity: string | null; orderStoppedUntil: string | null; reviewed: boolean;
  purchasePrice: string; purchaseCurrencyCode: string; purchaseNotes: string;
  requiredPurchaseValue: string; coverageWithRequiredDays: string;
  factor2: number; factor3: number; availableSmallest: string;
  availableUnit1: string; saleTimesMonth: string; saleQuantityMonth: string;
  marketOrder30Days: number; marketOrderAfterPurchase30Days: number;
  adjustmentQtySinceDisplay: string; adjustmentValueSinceDisplay: string;
  adjustmentQtySinceApproval: string; adjustmentValueSinceApproval: string;
  saleTimesFourMonths: string;
  compositionSaleUnit1Month: string | null; compositionAvailableUnit1: string | null;
  compositionCoverageDays: string | null; saleTimesYear: string;
  saleTimesAllTime: string; saleTimesPreviousYear: string;
  approximateCoverageDays: string | null;
  coverageAfterReserveDays: string | null;
  reserveCoverageDays: string | null;
  purchaseFactorCoverageDays: string | null;
};
type Response = {
  result: { rows: Row[]; total: number; page: number; pageSize: number; asOf: string;
    requiredPurchaseValueTotals: Array<{ currencyCode: string; value: string }> };
};
/** Group a PostgreSQL numeric string without losing large decimal precision. */
function formatAmountGroup(amount: string): string {
  const [whole, fraction = ""] = amount.split(".");
  const normalized = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const decimals = fraction.replace(/0+$/, "");
  return decimals ? `${normalized}.${decimals}` : normalized;
}
function formatSignedAmount(amount: string): string {
  const formatted = formatAmountGroup(amount);
  return amount.startsWith("-") || /^0(?:\.0+)?$/.test(amount)
    ? formatted : "+" + formatted;
}
const sortOptions = [
  ["code", "رمز الصنف"], ["name", "اسم الصنف"],
  ["stock", "الكمية المتوفرة"], ["reserve", "الكمية احتياط"],
  ["purchaseFactor", "عامل وحدة الشراء (الوحدة الأولى)"],
  ["month", "مرات المبيعات في شهر"], ["saleQuantityMonth", "الكمية المباعة في شهر"],
  ["marketOrder30Days", "مرات الطلب من السوق آخر 30 يوم"],
  ["marketOrderAfterPurchase30Days", "مرات الطلب من السوق آخر 30 يوم بعد آخر شراء"],
  ["fourMonths", "مرات المبيعات في 4 أشهر"], ["year", "مرات المبيعات في عام"], ["allTime", "مرات المبيعات منذ البداية"],
  ["previousYear", "مرات عام السابق"],
  ["requiredPurchaseQuantity", "الكمية المطلوبة"],
  ["purchasePrice", "سعر الشراء الافتراضي"],
  ["requiredPurchaseValue", "قيمة المطلوب"],
  ["coverageWithRequired", "الكفاية مع المطلوب"],
  ["coverage", "الكفاية بدون الاحتياط"], ["coverageWithReserve", "الكفاية مع الاحتياط"],
  ["reserveCoverage", "كفاية كمية الاحتياط وحدها"],
  ["purchaseFactorCoverage", "كفاية عامل وحدة الشراء"],
  ["compositionSaleMonth", "كمية التركيب المباعة في شهر"],
  ["compositionStock", "الكمية المتوفرة للتركيب"],
  ["compositionCoverage", "الكفاية التقريبية للتركيب"],
  ["adjustmentQtySinceDisplay", "صافي كمية الجرد منذ آخر عرض"],
  ["adjustmentValueSinceDisplay", "صافي قيمة الجرد منذ آخر عرض"],
  ["adjustmentQtySinceApproval", "صافي كمية الجرد منذ آخر اعتماد"],
  ["adjustmentValueSinceApproval", "صافي قيمة الجرد منذ آخر اعتماد"],
] as const;
const tableColumnOptions = [["choice","اختيار"],["stock","المتوفر دون المرتجعات (الوحدة الأولى)"],["saleQuantityMonth","الكمية المباعة في شهر (الوحدة الأولى)"],["name","اسم الصنف"],["reserve","كمية احتياط"],["purchaseFactor","عامل وحدة الشراء (الوحدة الأولى)"],["minOrderQuantity","أقل كمية طلب"],["orderAlertQuantity","كمية الطلب"],["orderStoppedUntil","إيقاف"],["reviewed","مراجع"],["month","مبيعات مرات في شهر"],["marketOrder30Days","مرات الطلب من السوق آخر 30 يوم"],["marketOrderAfterPurchase30Days","مرات الطلب من السوق آخر 30 يوم بعد آخر شراء"],["fourMonths","مبيعات مرات في 4 أشهر"],["allTime","مبيعات مرات منذ البداية"],["previousYear","مرات عام السابق"],["requiredPurchaseQuantity","الكمية المطلوبة (الوحدة الأولى)"],["purchasePrice","سعر الشراء الافتراضي (الوحدة الأولى)"],["requiredPurchaseValue","قيمة المطلوب"],["purchaseNotes","ملاحظات عند الشراء"],["coverage","الكفاية بدون الاحتياط (يوم)"],["coverageWithReserve","الكفاية مع الاحتياط (يوم)"],["coverageWithRequired","الكفاية مع المطلوب (يوم)"],["reserveCoverage","كفاية كمية الاحتياط وحدها (يوم)"],["purchaseFactorCoverage","كفاية عامل وحدة الشراء (يوم)"],["compositionSaleMonth","كمية التركيب المباعة في شهر (الوحدة الأولى)"],["compositionStock","الكمية المتوفرة للتركيب (الوحدة الأولى)"],["compositionCoverage","الكفاية التقريبية للتركيب (يوم)"],["adjustmentQtySinceDisplay","صافي كمية العجز والزيادة منذ آخر عرض"],["adjustmentValueSinceDisplay","صافي قيمة العجز والزيادة منذ آخر عرض"],["adjustmentQtySinceApproval","صافي كمية العجز والزيادة منذ آخر اعتماد"],["adjustmentValueSinceApproval","صافي قيمة العجز والزيادة منذ آخر اعتماد"]] as const;
const planningColumns = ["minOrderQuantity", "orderAlertQuantity", "orderStoppedUntil", "reviewed"] as const;
const marketOrderColumns = ["marketOrder30Days", "marketOrderAfterPurchase30Days"] as const;
const compositionColumns = ["compositionSaleMonth", "compositionStock", "compositionCoverage"] as const;
type TableColumn = (typeof tableColumnOptions)[number][0];
const allTableColumns = tableColumnOptions.map(([id]) => id);
const defaultHiddenTableColumns: ReadonlySet<TableColumn> = new Set([
  "reserve", "purchaseFactor", "orderStoppedUntil",
  "minOrderQuantity", "orderAlertQuantity", "reviewed",
  "adjustmentQtySinceDisplay", "adjustmentValueSinceDisplay",
  "adjustmentQtySinceApproval", "adjustmentValueSinceApproval",
]);
const defaultVisibleTableColumns = allTableColumns.filter(id => !defaultHiddenTableColumns.has(id));
const tableColumnWidths: Record<TableColumn, number> = {
  choice: 48,
  stock: 65,
  saleQuantityMonth: 77,
  name: 185,
  reserve: 116,
  purchaseFactor: 116,
  minOrderQuantity: 140,
  orderAlertQuantity: 140,
  orderStoppedUntil: 405,
  reviewed: 140,
  month: 67,
  marketOrder30Days: 67,
  marketOrderAfterPurchase30Days: 67,
  fourMonths: 67,
  allTime: 70,
  previousYear: 70,
  requiredPurchaseQuantity: 83,
  purchasePrice: 84,
  requiredPurchaseValue: 90,
  purchaseNotes: 210,
  coverage: 65,
  coverageWithReserve: 65,
  coverageWithRequired: 68,
  reserveCoverage: 72,
  purchaseFactorCoverage: 75,
  compositionSaleMonth: 77,
  compositionStock: 65,
  compositionCoverage: 65,
  adjustmentQtySinceDisplay: 92,
  adjustmentValueSinceDisplay: 105,
  adjustmentQtySinceApproval: 92,
  adjustmentValueSinceApproval: 105,
};
function readVisibleTableColumns(key: string): TableColumn[] | null {
  if (typeof window === "undefined") return null;
  try {
    const current = window.localStorage.getItem(key);
    const prior = (version: number) =>
      window.localStorage.getItem(key.replace(":v8:", `:v${version}:`));
    const versions = [7, 6, 5, 4, 3, 2, 1] as const;
    let priorVersion: number | null = null;
    let raw = current;
    if (raw === null) {
      for (const version of versions) {
        const saved = prior(version);
        if (saved !== null) { raw = saved; priorVersion = version; break; }
      }
    }
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const legacy = priorVersion === 1;
    const oldBeforePlanning = priorVersion !== null && priorVersion < 4;
    const valid = allTableColumns.filter(id => parsed.includes(id)
      || (legacy && id === "coverageWithReserve" && parsed.includes("coverage"))
      || (oldBeforePlanning && planningColumns.includes(id as typeof planningColumns[number]))
      || (oldBeforePlanning && compositionColumns.includes(id as typeof compositionColumns[number]))
      || (priorVersion !== null && priorVersion < 5 && id === "compositionCoverage")
      || (priorVersion !== null && priorVersion < 6 &&
          marketOrderColumns.includes(id as typeof marketOrderColumns[number])));
    if (!valid.length) return null;
    return valid;
  } catch { return null; }
}
export function ItemOptionsListPage({ context }: { context: CompanyContext }) {
  const companyId = context.company.id;
  const { user } = useSession();
  const updateDock = useDockTableUpdate();
  const temporarySelection = useSharedItemSelection(companyId, user?.id);
  const temporaryOrder = useNumberedOrderDrafts(companyId, user?.id);
  const [optionsCollapsed, setOptionsCollapsed] = useState(false);
  const [activeOrderDraftId, setActiveOrderDraftId] = useState<number | null>(null);
  const [addingUnselected, setAddingUnselected] = useState(false);
  const [bulkAddError, setBulkAddError] = useState("");
  const [printMode, setPrintMode] = useState<"selected" | number>("selected");
  const [exportingPdf, setExportingPdf] = useState(false);
  const [actionMessage, setActionMessage] = useState("");
  const columnsStorageKey = `alraesy:item-options-columns:v8:${companyId}:${user?.id ?? "guest"}`;
  const columnLayoutStorageKey = `alraesy:item-options-table-layout:v1:${companyId}:${user?.id ?? "guest"}`;
  const [visibleOverride, setVisibleColumns] = useState<TableColumn[] | null>(() => readVisibleTableColumns(columnsStorageKey));
  const [editingColumns, setEditingColumns] = useState<TableColumn[]>(() => visibleOverride ?? defaultVisibleTableColumns);
  const [columnsDialogOpen, setColumnsDialogOpen] = useState(false);
  const [purchaseNoteDialog, setPurchaseNoteDialog] = useState<{ name: string; notes: string } | null>(null);
  const directory = usePageDirectory(companyId);
  const itemListPage = directory.data?.find(row => row.key === "company.item-options-list");
  const canView = !!itemListPage?.enabled && !!itemListPage.actionAccess.view;
  const defaults = useTableColumnDefaults(companyId, "item-options-list", canView);
  const savedDefaults = (defaults.isError ? undefined : defaults.data?.columns) ?? noTableColumnDefaults;
  const defaultById = new Map(savedDefaults?.map(column => [column.id, column.visible]));
  const valueToneById = new Map(savedDefaults.map(column => [column.id,columnValueTone(column.color)]));
  const itemValueTone = (column:TableColumn) => canColorColumnValue("item-options-list",column) ? valueToneById.get(column) : undefined;
  const preferred = allTableColumns.filter(id => defaultById.get(id) ?? defaultVisibleTableColumns.includes(id));
  const visibleColumns = visibleOverride ?? (preferred.length ? preferred : defaultVisibleTableColumns);
  const canEditReserve = !!itemListPage?.enabled && !!itemListPage.actionAccess.edit;
  const [params, setParams] = useSearchParams();
  const [draft, setDraft] = useState<Draft>(() => readDraft(params));
  const [search, setSearch] = useState(params.get("q") ?? "");
  const [filterError, setFilterError] = useState("");
  const applyingFilterRef = useRef(false);
  const [applyingFilter, setApplyingFilter] = useState(false);
  const [autoFilterPending, setAutoFilterPending] = useState(false);
  const autoFilterTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoFilterSequence = useRef(0);
  const queuedFilterApplication = useRef<(() => void) | null>(null);
  const [presetName, setPresetName] = useState("");
  const [selectedPresetId, setSelectedPresetId] = useState("");
  const [presetBusy, setPresetBusy] = useState(false);
  const [groupName,setGroupName] = useState("");
  const [groupPresetIds,setGroupPresetIds] = useState<number[]>([]);
  const [groupStepChoice,setGroupStepChoice] = useState("");
  const [selectedGroupId,setSelectedGroupId] = useState("");
  const [groupBusy,setGroupBusy] = useState(false);
  const [groupMessage,setGroupMessage] = useState<{tone:"error"|"success";text:string}|null>(null);
  const [presetMessage, setPresetMessage] = useState<{tone:"error"|"success";text:string}|null>(null);
  const presetBase = `/companies/${companyId}/item-options-list/presets`;
  const groupBase = `/companies/${companyId}/item-options-list/preset-groups`;
  const presetsQuery = useQuery({
    queryKey: ["company-item-options-presets", companyId, user?.id],
    queryFn: ({signal}) => api<{items:ItemOptionsPreset[]}>(presetBase,{signal}),
    enabled: !!user && canView,
    staleTime: 0,
    refetchInterval: 60_000,
  });
  const presets = presetsQuery.data?.items ?? [];
  const selectedPreset = presets.find(row => String(row.id) === selectedPresetId);
  const groupsQuery = useQuery({
    queryKey:["company-item-options-preset-groups",companyId,user?.id],
    queryFn:({signal})=>api<{items:ItemOptionsPresetGroup[]}>(groupBase,{signal}),
    enabled:!!user && canView,
    staleTime:0,refetchInterval:60_000,
  });
  const savedGroups = groupsQuery.data?.items ?? [];
  const selectedGroup = savedGroups.find(row=>String(row.id)===selectedGroupId);
  const canDeletePresets = Boolean(user?.owner || canEditReserve);
  useEffect(() => {
    const next = readVisibleTableColumns(columnsStorageKey);
    setVisibleColumns(next);
    setEditingColumns(next ?? defaultVisibleTableColumns);
    setColumnsDialogOpen(false);
  }, [columnsStorageKey]);
  const hiddenColumnStyle = (column: string) =>
    visibleColumns.includes(column as TableColumn) ? undefined : { display: "none" as const };
  const openColumnsDialog = () => {
    setEditingColumns([...visibleColumns]);
    setColumnsDialogOpen(true);
  };
  const applyColumns = () => {
    if (!editingColumns.length) return;
    setVisibleColumns(editingColumns);
    try { window.localStorage.setItem(columnsStorageKey, JSON.stringify(editingColumns)); }
    catch { /* Private mode may disable local storage. */ }
    setColumnsDialogOpen(false);
  };

  const restoreSharedVisibility = () => {
    setVisibleColumns(null);
    try { window.localStorage.setItem(columnsStorageKey, "null"); }
    catch { /* Optional storage. */ }
    setColumnsDialogOpen(false);
  };

  const paramsKey = params.toString();
  useEffect(() => {
    const converted = migrateLegacyCoverageParams(new URLSearchParams(paramsKey));
    if (converted) setParams(converted, { replace: true });
  }, [paramsKey, setParams]);
  useEffect(() => {
    setDraft(readDraft(new URLSearchParams(paramsKey)));
    setSearch(new URLSearchParams(paramsKey).get("q") ?? "");
  }, [paramsKey]);
  const page = Math.max(1, Number(params.get("page") ?? "1") || 1);
  const pageSize = [20, 50, 100].includes(Number(params.get("pageSize")))
    ? Number(params.get("pageSize")) : 50;
  const numberPattern = /^-?\d{1,15}(?:\.\d{1,6})?$/;
  const active = (["active", "archived", "all"] as const).find(
    value => value === params.get("active")) ?? "active";
  const sortBy = sortOptions.find(([key]) => key === params.get("sortBy"))?.[0] ?? "allTime";
  const sortDir = params.get("sortDir") === "asc" ? "asc" : "desc";
  // Only forward fields supported by this list's API. URL parameters from
  // navigation, older links, and other pages must never turn the list into a 400.
  const request = new URLSearchParams();
  request.set("page", String(page));
  request.set("pageSize", String(pageSize));
  request.set("active", active);
  request.set("sortBy", sortBy);
  request.set("sortDir", sortDir);
  const q = params.get("q")?.trim();
  if (q) request.set("q", q.slice(0, 120));
  for (const { key } of ranges) {
    // Absent parameters get defaults; an explicitly blank value remains unbounded.
    const value = (params.get(key) ?? "").trim();
    if (value && numberPattern.test(value)) request.set(key, value);
  }
  // Always target a positive number of days, defaulting to one. It is not
  // inferred from coverageWithReserveMax (which is a filter only).
  const orderTargetDays = (params.get("orderTargetDays") ?? "1").trim();
  request.set("orderTargetDays",
    numberPattern.test(orderTargetDays) && Number(orderTargetDays) > 0
      ? orderTargetDays : "1");
  if (params.get("excludeReviewed") === "true") request.set("excludeReviewed", "true");
  if (params.get("excludeMarketLinked") === "true") request.set("excludeMarketLinked", "true");
  if (params.get("excludeOrderStopped") === "false") request.set("excludeOrderStopped", "false");
  if (params.get("excludeOrderDrafts") === "false") request.set("excludeOrderDrafts", "false");
  // The numbered drafts are intentionally device-local. Pass only their IDs,
  // so PostgreSQL filters ALL matching items before count, value totals, sort
  // and pagination. A POST avoids URL-length limits for larger saved drafts.
  const excludedDraftItemIds = params.get("excludeOrderDrafts") === "false" ? []
    : Array.from(new Set(temporaryOrder.drafts.flatMap(orderDraft =>
      orderDraft.items.map(item => item.id)))).sort((a, b) => a - b);
  const draftExclusionKey = excludedDraftItemIds.join(",");
  // Draft quantities are fixed first-unit snapshots stored on this device;
  // calculate each draft's value from today's item purchase prices, including
  // old drafts which predate storing price or currency information.
  const draftValueKey = JSON.stringify(temporaryOrder.drafts.map(draft => ({
    id: draft.id, items: draft.items.map(item =>
      ({ id: item.id, requiredQuantity: item.requiredQuantity ?? null })),
  })));
  const draftValueQuery = useQuery({
    queryKey: ["item-options-draft-values", user?.id, companyId, draftValueKey],
    queryFn: ({signal}) => api<{drafts: DraftValue[]}>(
      `/companies/${companyId}/item-options-list/draft-values`,
      {method:"POST", body:{drafts:temporaryOrder.drafts.map(draft => ({
        id:draft.id, items:draft.items.filter(item => !item.deleted).map(item => ({
          id:item.id, requiredQuantity:item.requiredQuantity ?? null,
        })),
      }))}, signal},
    ),
    enabled: !!user && canView && temporaryOrder.drafts.length > 0,
    staleTime: 0,
  });
  const draftValueById = new Map(draftValueQuery.data?.drafts.map(draft =>
    [draft.id, draft] as const) ?? []);
  const resultQuery = useQuery({
    queryKey: ["item-options-list", user?.id, companyId, request.toString(), draftExclusionKey],
    queryFn: ({ signal }) => api<Response>(
      `/companies/${companyId}/item-options-list/query?${request.toString()}`,
      { method: "POST", body: { excludedItemIds: excludedDraftItemIds }, signal }),
    enabled: !!user && canView,
    staleTime: 0,
  });
  const result = resultQuery.data?.result;
  const pages = Math.max(1, Math.ceil((result?.total ?? 0) / pageSize));
  const selectedIds = new Set(temporarySelection.items.map(row => row.id));
  const draftItems = (draftId: number) =>
    temporaryOrder.drafts.find(draft => draft.id === draftId)?.items.filter(item => !item.deleted) ?? [];
  const printItems = printMode === "selected" ? temporarySelection.items : draftItems(printMode);
  const savedRequiredQuantity = (item: TemporaryChosenItem | OrderDraftItem): string =>
    "requiredQuantity" in item && typeof item.requiredQuantity === "string"
      ? item.requiredQuantity : "—";
  function printSelection(mode: "selected" | number) {
    const list = mode === "selected" ? temporarySelection.items : draftItems(mode);
    if (!list.length) return;
    flushSync(() => setPrintMode(mode));
    window.print();
  }
  async function exportSelectionPdf(mode: "selected" | number) {
    if (exportingPdf) return;
    const list = mode === "selected" ? temporarySelection.items : draftItems(mode);
    if (!list.length) return;
    setExportingPdf(true);
    setActionMessage("");
    try {
      // Real PDF bytes, not the browser's print-to-PDF dialog; Arabic lettering
      // is shaped by the device and each A4 page has exactly two columns.
      const pdf = createTwoColumnItemNamesPdf(mode === "selected"
        ? list.map(item => item.name)
        : list.map(item => ({
            name: item.name,
            requiredQuantity: savedRequiredQuantity(item),
          })));
      const today = new Date().toLocaleDateString("en-CA");
      const filename = `${mode === "selected" ? "selected-items" : `item-order-draft-${mode}`}-${today}.pdf`;
      const result = await exportPdfToDevice(pdf, filename);
      if (result === "shared")
        setActionMessage("أُنشئ PDF وتم تسليمه إلى مشاركة الجهاز. يمكنك حفظه في الملفات أو إرساله.");
      else if (result === "downloaded")
        setActionMessage("تم تجهيز ملف PDF وتنزيله عبر المتصفح. تحقق من مجلد التنزيلات.");
    } catch (reason) {
      setActionMessage(`تعذر تصدير PDF: ${errorMessage(reason)}`);
    } finally {
      setExportingPdf(false);
    }
  }
  async function resetTemporarySelection() {
    if (!temporarySelection.items.length) return;
    if (!window.confirm(`سيتم تصفير جميع الاختيارات المؤقتة (${temporarySelection.items.length} صنف) لكل مستخدمي الشركة وعلى جميع الأجهزة. هل تريد المتابعة؟ مسودات الطلبيات المحلية لن تُحذف.`)) return;
    if (await temporarySelection.clear())
      setActionMessage("تم تصفير الاختيارات المشتركة على مستوى الشركة، ويمكن بدء مهمة جديدة من أي جهاز.");
  }
  // Reverse of the company-wide temporary checkmarks: collect every matching
  // UNSELECTED item, not just the 50 visible on the current page.
  async function addUnselectedToOrderDraft() {
    if (!canView || !result || addingUnselected || resultQuery.isFetching ||
        temporarySelection.updating || applyingFilter || autoFilterPending) return;
    setAddingUnselected(true);
    setBulkAddError("");
    setActionMessage("");
    try {
      const filters = new URLSearchParams(request);
      filters.delete("page");
      filters.delete("pageSize");
      const response = await api<{ result: { items: OrderDraftItem[]; total: number } }>(
        `/companies/${companyId}/item-options-list/unselected/query?${filters.toString()}`,
        { method: "POST", body: { excludedItemIds: excludedDraftItemIds } },
      );
      const candidates = response.result.items;
      if (!candidates.length) {
        setActionMessage("لا توجد أصناف غير مختارة خارج مسودات الطلبيات الحالية تطابق الخيارات.");
        return;
      }
      // Each transfer creates a new numbered draft only for items not already
      // present in ANY draft. If all incoming items are duplicates, do not
      // make an empty draft or change an existing draft.
      // Carry the selected named options into the draft and every item.
      const optionName = selectedPreset?.name ?? "الخيارات الحالية";
      const created = temporaryOrder.createDraft(candidates, optionName);
      if (!created) return;
      if (created.id === null) {
        setActionMessage("جميع الأصناف غير المختارة المطابقة موجودة بالفعل في مسودات أخرى؛ لم تُنشأ مسودة فارغة ولم يُكرر أي صنف.");
        return;
      }
      setActiveOrderDraftId(created.added <= 100 ? created.id : null);
      setActionMessage(
        `تم إنشاء مسودة الطلبية ${created.id} بعدد ${created.added.toLocaleString("en-US")} صنف جديد` +
        (created.skipped ? `؛ جرى تجاهل ${created.skipped.toLocaleString("en-US")} صنف مكرر موجود في مسودات سابقة.`
          : " دون أي تكرار.") +
        " لا تُنشأ طلبية شراء رسمية.",
      );
    } catch (reason) {
      setBulkAddError(`تعذر إضافة جميع الأصناف غير المختارة: ${errorMessage(reason)}`);
    } finally {
      setAddingUnselected(false);
    }
  }
  const change = (key: string, value: string) => {
    setParams(previous => {
      const next = new URLSearchParams(previous);
  next.delete("excludeZero");
      if (value) next.set(key, value); else next.delete(key);
      if (key !== "page") next.delete("page");
      return next;
    });
  };
  // Debounce typing; only committed changes clear company-wide selection.
  function cancelAutoFilter() {
    autoFilterSequence.current += 1;
    if (autoFilterTimer.current !== null) clearTimeout(autoFilterTimer.current);
    autoFilterTimer.current = null;
    setAutoFilterPending(false);
  }
  useEffect(() => () => {
    if (autoFilterTimer.current !== null) clearTimeout(autoFilterTimer.current);
  }, []);
  function scheduleAutoFilter(values: Draft, nextSearch: string) {
    const sequence = ++autoFilterSequence.current;
    if (autoFilterTimer.current !== null) clearTimeout(autoFilterTimer.current);
    setAutoFilterPending(true);
    setSelectedPresetId("");
    autoFilterTimer.current = setTimeout(() => {
      autoFilterTimer.current = null;
      const invalid = ranges.find(({ key }) =>
        values[key].trim() && !numberPattern.test(values[key].trim()));
      if (invalid) {
        setFilterError(`حقل «${invalid.label}» غير صالح. أدخل رقمًا أو اتركه فارغًا.`);
        if (sequence === autoFilterSequence.current) setAutoFilterPending(false);
        return;
      }
      if (!numberPattern.test(values.orderTargetDays.trim()) ||
          Number(values.orderTargetDays.trim()) <= 0) {
        setFilterError("حقل «مطلوب ما يكفينا إلى» يجب أن يكون أكبر من صفر.");
        if (sequence === autoFilterSequence.current) setAutoFilterPending(false);
        return;
      }
      void runFilterApplication(() => setParams(previous =>
        appliedFilterParams(previous, values, nextSearch))).finally(() => {
        if (sequence === autoFilterSequence.current) setAutoFilterPending(false);
      });
    }, 500);
  }
  // Both ad-hoc and named filters start a new company-wide selection round.
  // Keep deletion on the existing edit-authorized API; read-only employees may
  // still browse filters, but cannot modify the shared selection.
  async function runFilterApplication(applyFilters: () => void) {
    if (!canView) return;
    if (applyingFilterRef.current) {
      queuedFilterApplication.current = applyFilters;
      return;
    }
    if (temporarySelection.updating) {
      setFilterError("يوجد اختيار مؤقت قيد الحفظ. أعد تطبيق الفلتر بعد اكتماله.");
      return;
    }
    applyingFilterRef.current = true;
    setApplyingFilter(true);
    try {
      // Always clear in PostgreSQL even if this device currently shows zero:
      // another employee could have selected items since our last refresh.
      if (canEditReserve && !(await temporarySelection.clear())) {
        setFilterError("تعذر تصفير الاختيارات المشتركة؛ لم يُطبَّق الفلتر. حاول مجددًا.");
        return;
      }
      setFilterError("");
      setActionMessage("");
      applyFilters();
    } catch (cause) {
      setFilterError(`تعذر تطبيق الفلتر وتصفير المختار: ${errorMessage(cause)}`);
    } finally {
      applyingFilterRef.current = false;
      setApplyingFilter(false);
      const queued = queuedFilterApplication.current;
      queuedFilterApplication.current = null;
      if (queued) void runFilterApplication(queued);
    }
  }
  // Save draft controls, including un-applied range edits, but not page number.
  function currentPresetFilters(): ItemOptionsPresetFilters | null {
    const candidate = {
      q: search.trim(), active, sortBy, sortDir,
      ...Object.fromEntries(ranges.map(({key}) => [key,draft[key].trim()])),
      orderTargetDays: draft.orderTargetDays.trim(),
      excludeReviewed: draft.excludeReviewed,
      excludeMarketLinked: draft.excludeMarketLinked,
      excludeOrderStopped: draft.excludeOrderStopped,
      excludeOrderDrafts: draft.excludeOrderDrafts,
      coverageFilterVersion: 2 as const,
      coverageColumnsVersion: 2 as const,
      planningColumnsVersion: 1 as const,
      compositionColumnsVersion: 2 as const,
      marketOrderColumnsVersion: 1 as const,
      visibleColumns: [...visibleColumns],
    };
    const result = itemOptionsPresetFiltersSchema.safeParse(candidate);
    if (!result.success) {
      setPresetMessage({tone:"error",text:"تحقق من حدود الفلاتر (حتى 6 منازل عشرية) ثم أعد الحفظ."});
      return null;
    }
    return result.data;
  }
  async function savePreset() {
    if (!canView || presetBusy) return;
    const name = presetName.trim();
    if (!name || name.length > 80) {
      setPresetMessage({tone:"error",text:"اكتب اسمًا للفلتر المحفوظ لا يزيد عن 80 حرفًا."});
      return;
    }
    const filters = currentPresetFilters();
    if (!filters) return;
    setPresetBusy(true);
    setPresetMessage(null);
    try {
      const result = await api<{item:ItemOptionsPreset}>(presetBase,{
        method:"POST", body:{name,filters},
      });
      setPresetName("");
      setSelectedPresetId(String(result.item.id));
      setPresetMessage({tone:"success",text:`حُفظت الخيارات والأعمدة المحددة في «${result.item.name}» وأصبحت متاحة لجميع مستخدمي الشركة.`});
      await presetsQuery.refetch();
    } catch(cause) {
      setPresetMessage({tone:"error",text:errorMessage(cause)});
    } finally { setPresetBusy(false); }
  }
  function applyPreset(preset: ItemOptionsPreset) {
    const filters = itemOptionsPresetFiltersSchema.safeParse(preset.filters);
    if (!filters.success) {
      setPresetMessage({tone:"error",text:"الفلاتر المحفوظة غير صالحة. اختر مجموعة أخرى."});
      return;
    }
    const values = filters.data;
    void runFilterApplication(() => {
    // Older saved presets have no columns: retain the viewer's current selection.
    if (values.visibleColumns?.length) {
      const restoredColumns = allTableColumns.filter(id =>
        values.visibleColumns?.includes(id) ||
        (values.planningColumnsVersion !== 1 && planningColumns.includes(id as typeof planningColumns[number])) ||
        (values.compositionColumnsVersion === undefined && compositionColumns.includes(id as typeof compositionColumns[number])) ||
        (values.compositionColumnsVersion !== 2 && id === "compositionCoverage") ||
        (values.marketOrderColumnsVersion !== 1 &&
          marketOrderColumns.includes(id as typeof marketOrderColumns[number])) ||
        (values.coverageColumnsVersion !== 2 && id === "coverageWithReserve" &&
          values.visibleColumns?.includes("coverage")));
      if (restoredColumns.length) {
        setVisibleColumns(restoredColumns);
        setEditingColumns(restoredColumns);
        setColumnsDialogOpen(false);
        try { window.localStorage.setItem(columnsStorageKey, JSON.stringify(restoredColumns)); }
        catch { /* Private mode may disable local storage. */ }
      }
    }
    const next = new URLSearchParams();
    next.set("active",values.active);
    next.set("sortBy",values.sortBy);
    next.set("sortDir",values.sortDir);
    next.set("pageSize",String(pageSize));
    if(values.q) next.set("q",values.q);
    // Shared presets from the former single-switch UI must retain their old
    // range meaning; newly saved presets specify coverageFilterVersion=2.
    const legacy = values.coverageFilterVersion !== 2;
    const oldNetFilter = legacy && values.useReserve !== false;
    for(const {key} of ranges) {
      let value: string = values[key];
      if (legacy) {
        if (oldNetFilter && (key === "coverageMin" || key === "coverageMax")) value = "";
        if (key === "coverageWithReserveMin")
          value = oldNetFilter ? values.coverageMin : "";
        if (key === "coverageWithReserveMax")
          value = oldNetFilter ? values.coverageMax : "";
      }
      next.set(key, value);
    }
    next.set("orderTargetDays", values.orderTargetDays);
    if(values.excludeReviewed) next.set("excludeReviewed","true");
    if(values.excludeMarketLinked) next.set("excludeMarketLinked","true");
    if(!values.excludeOrderStopped) next.set("excludeOrderStopped","false");
    if(!values.excludeOrderDrafts) next.set("excludeOrderDrafts","false");
    next.set("coverageFilterVersion","2");
    setDraft(readDraft(next));
    setSearch(values.q);
    setFilterError("");
    setPresetMessage({tone:"success",text:`استُعيدت خيارات «${preset.name}»${values.visibleColumns ? " وأعمدتها المحددة" : ""}.`});
    setOptionsCollapsed(false);
    setParams(next);
    });
  }
  function moveGroupStep(index:number, direction:-1|1){
    const dest=index+direction;
    if(dest<0 || dest>=groupPresetIds.length) return;
    const next=[...groupPresetIds];
    [next[index],next[dest]]=[next[dest],next[index]];
    setGroupPresetIds(next);
  }
  async function savePresetGroup(){
    if(!canView || groupBusy) return;
    const name=groupName.trim();
    if(!name || name.length>80 || !groupPresetIds.length){
      setGroupMessage({tone:"error",text:"اكتب اسمًا للتجميع وأضف خيارًا محفوظًا واحدًا على الأقل."});
      return;
    }
    setGroupBusy(true);setGroupMessage(null);
    try{
      const saved=await api<{item:ItemOptionsPresetGroup}>(groupBase,{
        method:"POST",body:{name,presetIds:groupPresetIds},
      });
      setGroupName("");setGroupPresetIds([]);setGroupStepChoice("");
      setSelectedGroupId(String(saved.item.id));
      await groupsQuery.refetch();
      setGroupMessage({tone:"success",text:
        `حُفظ تجميع «${saved.item.name}» بالترتيب المحدد، وأصبح متاحًا لجميع مستخدمي الشركة. اختره لتشغيله.`});
    }catch(reason){setGroupMessage({tone:"error",text:errorMessage(reason)});}
    finally{setGroupBusy(false);}
  }
  async function deletePresetGroup(group:ItemOptionsPresetGroup){
    if(!canDeletePresets || groupBusy) return;
    if(!window.confirm(`هل تريد حذف تجميع الخيارات «${group.name}» فقط؟ لن تُحذف الخيارات الأصلية ولا المسودات.`))return;
    setGroupBusy(true);setGroupMessage(null);
    try{
      await api(`${groupBase}/${group.id}`,{method:"DELETE",body:{}});
      setSelectedGroupId("");
      await groupsQuery.refetch();
      setGroupMessage({tone:"success",text:`حُذف التجميع «${group.name}» دون حذف الخيارات المكوِّنة له.`});
    }catch(reason){setGroupMessage({tone:"error",text:errorMessage(reason)});}
    finally{setGroupBusy(false);}
  }
  async function runPresetGroup(group:ItemOptionsPresetGroup){
    if(!canView || groupBusy || !temporaryOrder.enabled) return;
    setGroupBusy(true);setGroupMessage(null);setActionMessage("");
    try{
      // Fetch ALL ordered groups on the server first. This does not change
      // the device's previous drafts, nor the company's shared selections.
      const prepared=await api<{result:PresetGroupRun}>(
        `${groupBase}/${group.id}/prepare`,{method:"POST",body:{}});
      const stages=prepared.result.stages;
      if(!prepared.result.totalUnique){
        setGroupMessage({tone:"error",text:"لا توجد أصناف مطابقة لأي خيار؛ لم تتغير المسودات السابقة."});
        return;
      }
      // A SINGLE browser storage write replaces every previous draft.
      // If saving fails, the existing drafts remain available.
      const written=temporaryOrder.replaceFromPresetGroup(
        stages.map(stage=>stage.items), stages.map(stage=>stage.name));
      if(!written){
        setGroupMessage({tone:"error",text:
          "لم تُحفظ مسودات التجميع على الجهاز. لم تُستبدل المسودات السابقة؛ راجع رسالة التخزين ومساحة الجهاز."});
        return;
      }
      setActiveOrderDraftId(null);
      const stageSummary=stages.map(stage=>`${stage.name}: ${stage.items.length}`).join("، ");
      setGroupMessage({tone:"success",text:
        `نُفّذ «${group.name}» بالترتيب، واستُبدلت جميع المسودات السابقة بـ ${written.drafts} مسودات جديدة تضم ${written.added} صنفًا دون تكرار. ${stageSummary}.`});
    }catch(reason){setGroupMessage({tone:"error",text:
      `تعذر تشغيل التجميع؛ لم تتغير المسودات السابقة. ${errorMessage(reason)}`});}
    finally{setGroupBusy(false);}
  }

  async function deletePreset(preset: ItemOptionsPreset) {
    if (!canDeletePresets || presetBusy) return;
    if (!window.confirm(`هل تريد حذف مجموعة الخيارات والأعمدة «${preset.name}» من الشركة للجميع؟`)) return;
    setPresetBusy(true);
    setPresetMessage(null);
    try {
      await api(`${presetBase}/${preset.id}`,{method:"DELETE",body:{}});
      setSelectedPresetId("");
      setPresetMessage({tone:"success",text:`حُذفت مجموعة «${preset.name}» من القوائم المشتركة.`});
      await presetsQuery.refetch();
    } catch(cause) {
      setPresetMessage({tone:"error",text:errorMessage(cause)});
    } finally { setPresetBusy(false); }
  }
  function reset() {
    cancelAutoFilter();
    setSelectedPresetId("");
    const defaults = new URLSearchParams({
      monthMin: "", yearMin: "", coverageWithReserveMax: "",
      orderTargetDays: "1",
      coverageFilterVersion: "2",
      sortBy: "allTime", sortDir: "desc",
    });
    void runFilterApplication(() => {
      setFilterError("");
      setDraft(readDraft(defaults));
      setSearch("");
      setParams(defaults);
    });
  }
  type SortColumn = (typeof sortOptions)[number][0];
  const activeSort = sortBy;
  const activeDirection = sortDir;
  function selectSortColumn(column: SortColumn) {
    setParams(previous => {
      const next = new URLSearchParams(previous);
  next.delete("excludeZero");
      next.set("sortBy", column);
      next.set("sortDir", column === "code" || column === "name" ? "asc" : "desc");
      next.delete("page");
      return next;
    });
  }
  function reverseSortDirection() {
    change("sortDir", activeDirection === "asc" ? "desc" : "asc");
  }
  function renderPurchaseNote(row: Row, fullText = false) {
    const notes = row.purchaseNotes?.trim() ?? "";
    if (!notes) return <span>—</span>;
    const preview = Array.from(notes).slice(0, 30).join("");
    const short = Array.from(notes).length > 30 ? preview + "…" : preview;
    return <button type="button" className="item-options-purchase-note"
      title={notes} aria-label={`عرض ملاحظات الشراء: ${row.name}`}
      onClick={event => { event.stopPropagation(); setPurchaseNoteDialog({ name: row.name, notes }); }}>
      {fullText ? notes : short}
    </button>;
  }
  const dockItemSource = (row: Row) => ({ companyId, itemId: row.itemId, itemName: row.name });
  function rememberItem(row: Row) {
    if (user) rememberRecentEntity(user.id, companyId, "item",
      { id: row.itemId, name: row.name });
  }
  function sortByColumn(column: SortColumn) {
    setParams(previous => {
      const next = new URLSearchParams(previous);
  next.delete("excludeZero");
      const isSameColumn = (previous.get("sortBy") ?? "allTime") === column;
      const currentDirection = previous.get("sortDir") ?? "desc";
      const nextDirection = isSameColumn
        ? (currentDirection === "asc" ? "desc" : "asc")
        : (column === "code" || column === "name" ? "asc" : "desc");
      next.set("sortBy", column);
      next.set("sortDir", nextDirection);
      next.delete("page");
      return next;
    });
  }
  const columnCells: Record<TableColumn, (row: Row) => ReactNode> = {
    choice: row => <><label className="item-options-table-choice">
                <input type="checkbox" aria-label={`اختيار الصنف ${row.name}`}
                  checked={selectedIds.has(row.itemId)}
                  disabled={!temporarySelection.enabled || temporarySelection.pendingIds.has(row.itemId)}
                  onChange={event => void temporarySelection.toggle(
                    { id: row.itemId, name: row.name, code: row.code }, event.target.checked)} />
              </label></>,
    stock: row => <><bdi>{firstUnitStockText(row.availableSmallest, row)}</bdi></>,
    saleQuantityMonth: row => <><bdi>{row.saleQuantityMonth}</bdi></>,
    name: row => <><span className="company-item-label">{row.name}</span>{!row.active && " (مؤرشف)"}</>,
    reserve: row => <><ItemReserveQuickEdit key={row.itemId} companyId={companyId}
                itemId={row.itemId} revision={row.revision}
                reserveQuantity={row.reserveQuantity} canEdit={canEditReserve} /></>,
    purchaseFactor: row => <><ItemPurchaseFactorQuickEdit key={row.itemId} companyId={companyId}
                 itemId={row.itemId} revision={row.revision}
                 purchaseFactor={row.purchaseFactor} canEdit={canEditReserve} /></>,
    minOrderQuantity: row => <><ItemMinOrderQuantityQuickEdit key={row.itemId} companyId={companyId} itemId={row.itemId} revision={row.revision} minOrderQuantity={row.minOrderQuantity} canEdit={canEditReserve} /></>,
    orderAlertQuantity: row => <><ItemSpecialOrderQuantityQuickEdit key={row.itemId} companyId={companyId} itemId={row.itemId} revision={row.revision} orderAlertQuantity={row.orderAlertQuantity} canEdit={canEditReserve} /></>,
    orderStoppedUntil: row => <><ItemOrderStopQuickActions key={row.itemId} companyId={companyId} itemId={row.itemId} revision={row.revision} itemName={row.name} orderStoppedUntil={row.orderStoppedUntil} canEdit={canEditReserve} inlineStatus /></>,
    reviewed: row => <><ItemReviewedQuickEdit key={row.itemId} companyId={companyId} itemId={row.itemId} revision={row.revision} reviewed={row.reviewed} canEdit={canEditReserve} /></>,
    month: row => <><bdi>{row.saleTimesMonth}</bdi></>,
    marketOrder30Days: row => <><bdi>{row.marketOrder30Days}</bdi></>,
    marketOrderAfterPurchase30Days: row => <><bdi>{row.marketOrderAfterPurchase30Days}</bdi></>,
    fourMonths: row => <><bdi>{row.saleTimesFourMonths}</bdi></>,
    allTime: row => <><bdi>{row.saleTimesAllTime}</bdi></>,
    previousYear: row => <><bdi>{row.saleTimesPreviousYear ?? "—"}</bdi></>,
    requiredPurchaseQuantity: row => <><bdi>{row.requiredPurchaseQuantity}</bdi></>,
    purchasePrice: row => <><bdi>{row.purchasePrice}</bdi>{row.purchaseCurrencyCode !== "YER" && <small className="item-options-currency">{row.purchaseCurrencyCode}</small>}</>,
    requiredPurchaseValue: row => <><bdi>{row.requiredPurchaseValue}</bdi>{row.purchaseCurrencyCode !== "YER" && <small className="item-options-currency">{row.purchaseCurrencyCode}</small>}</>,
    purchaseNotes: row => <>{renderPurchaseNote(row, true)}</>,
    coverage: row => <><bdi>{row.approximateCoverageDays ?? "—"}</bdi></>,
    coverageWithReserve: row => <><bdi>{row.coverageAfterReserveDays ?? "—"}</bdi></>,
    coverageWithRequired: row => <><bdi>{row.coverageWithRequiredDays}</bdi></>,
    reserveCoverage: row => <><bdi>{row.reserveCoverageDays ?? "—"}</bdi></>,
    purchaseFactorCoverage: row => <><bdi>{row.purchaseFactorCoverageDays ?? "—"}</bdi></>,
    compositionSaleMonth: row => <><bdi>{formatAmountGroup(row.compositionSaleUnit1Month ?? "0")}</bdi></>,
    compositionStock: row => <><bdi>{formatAmountGroup(row.compositionAvailableUnit1 ?? "0")}</bdi></>,
    compositionCoverage: row => <><bdi>{row.compositionCoverageDays ?? "0"}</bdi></>,
    adjustmentQtySinceDisplay: row => <bdi>{formatSignedAmount(row.adjustmentQtySinceDisplay)}</bdi>,
    adjustmentValueSinceDisplay: row => <><bdi>{formatSignedAmount(row.adjustmentValueSinceDisplay)}</bdi>{row.purchaseCurrencyCode !== "YER" && <small className="item-options-currency">{row.purchaseCurrencyCode}</small>}</>,
    adjustmentQtySinceApproval: row => <bdi>{formatSignedAmount(row.adjustmentQtySinceApproval)}</bdi>,
    adjustmentValueSinceApproval: row => <><bdi>{formatSignedAmount(row.adjustmentValueSinceApproval)}</bdi>{row.purchaseCurrencyCode !== "YER" && <small className="item-options-currency">{row.purchaseCurrencyCode}</small>}</>,
  };
  const columns: InteractiveTableColumn<Row, TableColumn>[] = tableColumnOptions.map(([key, label]) => ({
    key, label, width: tableColumnWidths[key], cell: columnCells[key],
    colorValue: canColorColumnValue("item-options-list",key) ? undefined : false,
    sortable: sortOptions.some(([sortKey]) => sortKey === key),
    className: key === "choice" ? "item-options-choice-cell" :
      key === "purchaseNotes" ? "item-options-purchase-notes-cell" : undefined,
  }));


  return <div className="wallet-page">
    <PageHeader title="قائمة الأصناف"
      description="تصفية الأصناف حسب المتوفر والاحتياطي ومرات المبيعات والسنة السابقة والكفاية — دون احتساب مخازن المرتجعات"
      actions={<>
        <Button onClick={() => printSelection("selected")}
          disabled={!canView || !temporarySelection.items.length}>
          طباعة الأصناف المختارة ({temporarySelection.items.length})
        </Button>
        <Button variant="secondary" onClick={() => void exportSelectionPdf("selected")}
          disabled={!canView || exportingPdf || !temporarySelection.items.length}>
          {exportingPdf ? "جارٍ تجهيز PDF…" : "تصدير PDF للمختارة"}
        </Button>
        <Button variant="secondary" onClick={() => setOptionsCollapsed(value => !value)}>
          {optionsCollapsed ? "إظهار الخيارات" : "تصغير الخيارات"}
        </Button>
        <Button variant="secondary" onClick={resetTemporarySelection}
          disabled={!temporarySelection.items.length || temporarySelection.updating}>تصفير الاختيار المؤقت للكل</Button>
        <Link className="button button-secondary" to={`/companies/${companyId}/item-order-drafts`}>متابعة مسودات الطلبيات</Link>
        <Link className="button button-secondary" to={`/companies/${companyId}/items`}>كروت الأصناف</Link>
        <Button variant="secondary" onClick={() => void resultQuery.refetch()}
          disabled={!canView || resultQuery.isFetching}>تحديث القائمة</Button>
      </>} />
    {directory.isPending && <Notice>جارٍ التحقق من صلاحيات القائمة…</Notice>}
    {!directory.isPending && !canView &&
      <Notice tone="warning">تحتاج الصفحة إلى صلاحيات الأصناف والمبيعات والمخزون والكفاية.</Notice>}
    {actionMessage && <Notice>{actionMessage}</Notice>}
    {temporarySelection.error && <Notice tone="error">{temporarySelection.error}</Notice>}
    {temporarySelection.updating && <small className="muted" role="status">جارٍ حفظ الاختيارات المشتركة…</small>}
    {temporaryOrder.error && <Notice tone="error">{temporaryOrder.error}</Notice>}
    {bulkAddError && <Notice tone="error">{bulkAddError}</Notice>}
    {!optionsCollapsed && <Card title="خيارات قائمة الأصناف" className="item-options-filters-card">
      <form onSubmit={event => event.preventDefault()}>
        <div className="item-options-filter-scroll" role="region"
          aria-label="مرر لعرض جميع خيارات تصفية الأصناف" tabIndex={0}>
          <div className="item-options-filter-grid">
            <label className="item-options-filter-field">
              <span className="item-options-filter-label" title="يمكن البحث باسم الصنف أو رمزه أو الباركود">بحث عن صنف</span>
              <input type="search" maxLength={120} value={search}
                placeholder="اكتب الاسم أو الرمز" onChange={event => {
                   setSearch(event.target.value);
                   scheduleAutoFilter(draft, event.target.value);
                 }} />
            </label>
            <label className="item-options-filter-field">
              <span className="item-options-filter-label">حالة الصنف</span>
              <select value={active} onChange={event => {
                   cancelAutoFilter();
                   void runFilterApplication(() => change("active", event.target.value));
                 }}>
                <option value="active">الفعال</option>
                <option value="archived">المؤرشف</option>
                <option value="all">الكل</option>
              </select>
            </label>
            {ranges.map(({ key, label }) =>
              <label className="item-options-filter-field" key={key}>
                <span className="item-options-filter-label" title={label}>{label}</span>
                <input type="text" inputMode="decimal"
                  value={draft[key]}
                  onChange={event => {
                     const next = { ...draft, [key]: event.target.value };
                     setDraft(next); scheduleAutoFilter(next, search);
                   }} />
              </label>
            )}
          </div>
        </div>
        <div className="form-actions item-options-filter-actions">
          <label className="checkbox">
            <input type="checkbox" checked={draft.excludeReviewed}
              onChange={event => {
                 const next = { ...draft, excludeReviewed: event.target.checked };
                 setDraft(next); scheduleAutoFilter(next, search);
               }} />
            استثناء الأصناف المراجعة
          </label>
          <label className="checkbox" title="يستبعد الأصناف التي لها معرّف سوق محفوظ في كرت الصنف.">
            <input type="checkbox" checked={draft.excludeMarketLinked}
              onChange={event => {
                 const next = { ...draft, excludeMarketLinked: event.target.checked };
                 setDraft(next); scheduleAutoFilter(next, search);
               }} />
            استثناء الأصناف المرتبطة بالسوق
          </label>
          <label className="checkbox" title="عند التفعيل تُستبعد الأصناف التي يكون تاريخ «يتوقف الطلب حتى تاريخ» في كرت الصنف بعد تاريخ اليوم، فلا تدخل في قائمة الطلب أو الإجمالي أو المسودات.">
            <input type="checkbox" checked={draft.excludeOrderStopped}
              onChange={event => {
                 const next = { ...draft, excludeOrderStopped: event.target.checked };
                 setDraft(next); scheduleAutoFilter(next, search);
               }} />
            إيقاف طلب الأصناف الموقوفة حتى تاريخ مستقبلي
          </label>
          <label className="checkbox" title="استبعاد الأصناف الموجودة في أي مسودة طلبية على هذا الجهاز من نتائج القائمة وإجمالي المطلوب والترحيل إلى مسودة جديدة.">
            <input type="checkbox" checked={draft.excludeOrderDrafts}
              onChange={event => {
                 const next = { ...draft, excludeOrderDrafts: event.target.checked };
                 setDraft(next); scheduleAutoFilter(next, search);
               }} />
            استثناء الأصناف المرحّلة إلى مسودات الطلبيات
          </label>
          
          <label className="item-options-filter-field" style={{minWidth:170, maxWidth:235}}
            title="المدة التي نريد أن تكفينا الكمية المطلوبة لها، مستقلة عن نطاق فلتر الكفاية مع الاحتياط.">
            <span className="item-options-filter-label">مطلوب ما يكفينا إلى (يوم)</span>
            <input type="text" inputMode="decimal" aria-label="مطلوب ما يكفينا إلى"
              value={draft.orderTargetDays}
              onChange={event => {
                const next = {...draft, orderTargetDays:event.target.value};
                setDraft(next); scheduleAutoFilter(next, search);
              }} />
          </label>
          <Button type="button" variant="secondary" onClick={reset}>إعادة الافتراضيات</Button>
        </div>
      </form>
    </Card>}
    {canEditReserve && <p className="muted">تُطبّق الخيارات تلقائيًا بعد التعديل، ويُصفَّر الاختيار المؤقت المشترك عند اعتماد الفلتر، دون حذف مسودات الطلبيات.</p>}
    {canView && <Card title="الخيارات والأعمدة المحفوظة للجميع" className="item-options-presets-card">
      <details className="item-options-explanation"><summary>شرح حفظ الخيارات والأعمدة</summary><p>يمكن حفظ الفلاتر وترتيب النتائج والأعمدة الظاهرة في مجموعة واحدة باسم، واستعادتها من أي جهاز لجميع مستخدمي الشركة. المجموعات القديمة دون إعداد أعمدة تحتفظ بالأعمدة الحالية عند فتحها. الحذف متاح لمن لديه صلاحية تعديل الصفحة.</p></details>
      <div className="form-actions">
        <label className="item-options-filter-field item-options-preset-field">
          <span className="item-options-filter-label">الخيارات والأعمدة المحفوظة</span>
          <select aria-label="الخيارات والأعمدة المحفوظة" value={selectedPresetId}
            onChange={event => {
               const id = event.target.value;
               setSelectedPresetId(id);
               const choice = presets.find(preset => String(preset.id) === id);
               if (choice) { cancelAutoFilter(); applyPreset(choice); }
             }}>
            <option value="">اختر مجموعة محفوظة</option>
            {presets.map(preset=><option key={preset.id} value={preset.id}>{preset.name}</option>)}
          </select>
        </label>
        
        {canDeletePresets && <Button type="button" variant="danger" disabled={!selectedPreset || presetBusy}
          onClick={()=>{if(selectedPreset) void deletePreset(selectedPreset);}}>
          حذف الفلتر
        </Button>}
        <Button type="button" variant="secondary" disabled={presetsQuery.isFetching}
          onClick={()=>void presetsQuery.refetch()}>تحديث المجموعات</Button>
      </div>
      {selectedPreset && <small className="muted">أضافه: {selectedPreset.createdByName}</small>}
      <form className="form-actions" onSubmit={event=>{event.preventDefault();void savePreset();}}>
        <label className="item-options-filter-field item-options-preset-field">
          <span className="item-options-filter-label">اسم المجموعة الجديدة</span>
          <input type="text" required maxLength={80} value={presetName}
            placeholder="مثال: أصناف تحتاج طلبية"
            onChange={event=>setPresetName(event.target.value)} />
        </label>
        <Button type="submit" disabled={presetBusy || !presetName.trim()}>
          {presetBusy?"جارٍ الحفظ…":"حفظ الخيارات والأعمدة المحددة باسم"}
        </Button>
      </form>
      {presetsQuery.error && <Notice tone="error">{errorMessage(presetsQuery.error)}</Notice>}
      {presetMessage && <Notice tone={presetMessage.tone}>{presetMessage.text}</Notice>}
    </Card>}
    {canView && <Card title="تجميع الخيارات المحفوظة بالترتيب" className="item-options-presets-card">
      <details className="item-options-explanation"><summary>شرح التجميع وطريقة تشغيله</summary><p>كوّن تسلسلًا من الخيارات المحفوظة أعلاه، ثم احفظه باسم مستقل. عند اختيار تجميع محفوظ يُطبّق الخيار الأول وينشئ مسودته، ثم الثاني والثالث بالترتيب. تُستبدل جميع مسودات هذا الجهاز دفعة واحدة بعد اكتمال الجلب، ويُمنع تكرار أي صنف؛ ولا تُنشأ طلبية رسمية.</p></details>
      <div className="form-actions">
        <label className="item-options-filter-field item-options-preset-field">
          <span className="item-options-filter-label">تجميع الخيارات المحفوظ</span>
          <select aria-label="اختيار تجميع خيارات" value={selectedGroupId}
            disabled={groupBusy || groupsQuery.isFetching}
            onChange={event=>{
              const id=event.target.value;
              setSelectedGroupId(id);
              const chosen=savedGroups.find(row=>String(row.id)===id);
              if(chosen) void runPresetGroup(chosen);
            }}>
            <option value="">اختر تجميعًا لتشغيله</option>
            {savedGroups.map(group=><option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </label>
        <Button type="button" variant="secondary" disabled={!selectedGroup || groupBusy}
          onClick={()=>{if(selectedGroup)void runPresetGroup(selectedGroup);}}>
          {groupBusy?"جارٍ تجهيز جميع المسودات…":"إعادة تشغيل التجميع"}
        </Button>
        {canDeletePresets && <Button type="button" variant="danger"
          disabled={!selectedGroup || groupBusy}
          onClick={()=>{if(selectedGroup)void deletePresetGroup(selectedGroup);}}>حذف التجميع</Button>}
        <Button type="button" variant="secondary" disabled={groupsQuery.isFetching || groupBusy}
          onClick={()=>void groupsQuery.refetch()}>تحديث التجميعات</Button>
      </div>
      {selectedGroup && <small className="muted">
        الترتيب المحفوظ: {selectedGroup.presetIds.map((id,index)=>
          `${index+1}. ${presets.find(p=>p.id===id)?.name ?? "خيار غير موجود"}`).join(" ← ")}
      </small>}
      <div className="form-actions">
        <label className="item-options-filter-field item-options-preset-field">
          <span className="item-options-filter-label">اسم التجميع الجديد</span>
          <input type="text" maxLength={80} value={groupName}
            placeholder="مثال: طلبيات الأسبوع حسب الأولوية"
            onChange={event=>setGroupName(event.target.value)} />
        </label>
        <label className="item-options-filter-field item-options-preset-field">
          <span className="item-options-filter-label">أضف خيارًا محفوظًا للتجميع</span>
          <select aria-label="إضافة خيار إلى التجميع" value={groupStepChoice}
            onChange={event=>setGroupStepChoice(event.target.value)}>
            <option value="">اختر الخيار</option>
            {presets.filter(p=>!groupPresetIds.includes(p.id)).map(p=>
              <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <Button type="button" variant="secondary"
          disabled={!groupStepChoice || groupPresetIds.length>=20}
          onClick={()=>{
            const id=Number(groupStepChoice);
            if(!id || groupPresetIds.includes(id))return;
            setGroupPresetIds(previous=>[...previous,id]);
            setGroupStepChoice("");
          }}>إضافة إلى التجميع</Button>
      </div>
      {!!groupPresetIds.length && <div className="item-options-order-draft-lines">
        {groupPresetIds.map((presetId,index)=><div key={presetId} className="form-actions">
          <strong>{index+1}. {presets.find(p=>p.id===presetId)?.name ?? "خيار غير موجود"}</strong>
          <Button type="button" size="compact" variant="secondary" disabled={index===0}
            onClick={()=>moveGroupStep(index,-1)}>↑ لأعلى</Button>
          <Button type="button" size="compact" variant="secondary"
            disabled={index===groupPresetIds.length-1}
            onClick={()=>moveGroupStep(index,1)}>↓ لأسفل</Button>
          <Button type="button" size="compact" variant="danger"
            onClick={()=>setGroupPresetIds(previous=>previous.filter(id=>id!==presetId))}>إزالة</Button>
        </div>)}
      </div>}
      <div className="form-actions">
        <Button type="button" disabled={groupBusy || !groupName.trim() || !groupPresetIds.length}
          onClick={()=>void savePresetGroup()}>
          {groupBusy?"جارٍ العمل…":"حفظ تجميع الخيارات بهذا الاسم والترتيب"}
        </Button>
      </div>
      {groupsQuery.error && <Notice tone="error">{errorMessage(groupsQuery.error)}</Notice>}
      {groupMessage && <Notice tone={groupMessage.tone}>{groupMessage.text}</Notice>}
    </Card>}
    {filterError && <Notice tone="error">{filterError}</Notice>}
    {resultQuery.error && <Notice tone="error">
      {errorMessage(resultQuery.error)}
      {" "}إذا استمرت المشكلة اضغط «إعادة الافتراضيات» ثم «تحديث القائمة».
    </Notice>}
    <Card title={`مسودات الطلبيات (${temporaryOrder.drafts.length})`}
      className="item-options-drafts-card">
      <Link className="button button-secondary" to={`/companies/${companyId}/item-order-drafts`}>فتح صفحة متابعة المسودات وتعديل الكميات</Link>
      <div className="item-options-order-draft">
        <p className="muted">مسودات الطلبيات محفوظة على هذا الجهاز فقط، وتُحذف كل مسودة تلقائيًا بعد 8 ساعات من إنشائها. كل ترحيل ناجح ينشئ مسودة جديدة، ولا يتكرر الصنف في أي مسودتين.</p>
        {!temporaryOrder.drafts.length && <p>لا توجد مسودات طلبية بعد.</p>}
        {temporaryOrder.drafts.map(orderDraft => <div key={orderDraft.id} className="item-options-order-draft-group">
          <div className="form-actions item-options-order-draft-actions">
            <div className="item-options-order-draft-meta">
              <strong title="قيمة المسودة = الكميات المطلوبة المحفوظة بالوحدة الأولى × أسعار شراء الوحدة الأولى الحالية؛ تُعرض كل عملة على حدة.">
                مسودة الطلبية {orderDraft.id} ({orderDraft.items.length.toLocaleString("en-US")} صنف)
                {" — قيمة المطلوب: "}
                {draftValueQuery.isPending && "جارٍ الحساب…"}
                {draftValueQuery.isError && "غير متاحة"}
                {draftValueQuery.data && (() => {
                  const value = draftValueById.get(orderDraft.id);
                  if (!value) return "غير متاحة";
                  if (!value.pricedCount && value.missingCount)
                    return `غير مكتملة (${value.missingCount} صنف دون كمية أو سعر)`;
                  return <>
                    {value.missingCount > 0 && "جزئي: "}
                    {value.totals.length ? value.totals.map((total, index) =>
                      <span key={total.currencyCode}>
                        {index > 0 ? " ؛ " : ""}
                        <bdi>{formatAmountGroup(total.value)} {total.currencyCode}</bdi>
                      </span>) : "0"}
                    {value.missingCount > 0 &&
                      ` (${value.missingCount} صنف دون كمية أو سعر)`}
                  </>;
                })()}
              </strong>
              <small className="muted" title="تنتهي المسودة بعد 8 ساعات من إنشائها">أُنشئت: {new Date(orderDraft.createdAt).toLocaleString("ar-YE")}</small>
            </div>
            <div className="item-options-order-draft-buttons">
            <Button size="compact" variant="secondary"
              onClick={() => setActiveOrderDraftId(current =>
                current === orderDraft.id ? null : orderDraft.id)}>
              {activeOrderDraftId === orderDraft.id ? "إخفاء الأصناف" : "عرض الأصناف"}
            </Button>
            <Button size="compact" variant="secondary" disabled={!orderDraft.items.length}
              onClick={() => printSelection(orderDraft.id)}>طباعة</Button>
            <Button size="compact" variant="secondary"
              disabled={exportingPdf || !orderDraft.items.length}
              onClick={() => void exportSelectionPdf(orderDraft.id)}>
              {exportingPdf ? "جارٍ تجهيز PDF…" : "تصدير PDF"}
            </Button>
            <Button size="compact" variant="danger"
              onClick={() => {
                if (!window.confirm(`هل تريد حذف مسودة الطلبية ${orderDraft.id} بكل أصنافها (${orderDraft.items.length}) من هذا الجهاز؟ لن تُحذف المسودات الأخرى.`))
                  return;
                if (temporaryOrder.deleteDraft(orderDraft.id)) {
                  if (activeOrderDraftId === orderDraft.id) setActiveOrderDraftId(null);
                  setActionMessage(`حُذفت مسودة الطلبية ${orderDraft.id} فقط. أصبح بالإمكان ترحيل أصنافها في مسودة جديدة.`);
                }
              }}>حذف المسودة</Button>
            </div>
          </div>
          {activeOrderDraftId === orderDraft.id && <div className="item-options-order-draft-lines">
            {orderDraft.items.map(item => <div key={item.id} className="item-options-order-row">
              <span className="item-options-order-item">
                <bdi className="item-options-order-quantity">{item.requiredQuantity ?? "—"}</bdi>
                <span>{item.name}{item.deleted ? " (محذوف)" : ""}</span>
                <small>{item.sourceOptionName ?? orderDraft.sourceOptionName ?? "خيار غير مسجل"}</small>
              </span>
              {item.deleted ? <Button size="compact" variant="secondary"
                onClick={() => temporaryOrder.setItemDeleted(orderDraft.id, item.id, false)}>إرجاع الحذف</Button>
                : <Button size="compact" variant="ghost"
                onClick={() => temporaryOrder.removeItem(orderDraft.id, item.id)}>حذف</Button>}
            </div>)}
            {!orderDraft.items.length && <p>هذه المسودة فارغة.</p>}
          </div>}
        </div>)}
      </div>
    </Card>
    <Card title="نتائج قائمة الأصناف">
      <div className="item-options-selection-tools item-options-inline-tools">
        <span>الاختيار المؤقت المشترك للشركة: <strong>{temporarySelection.items.length.toLocaleString("en-US")}</strong> صنف</span>
        <Button variant="secondary"
          disabled={!canView || !result || !result.total || addingUnselected ||
            resultQuery.isFetching || applyingFilter || autoFilterPending || temporarySelection.updating || !temporaryOrder.enabled}
          onClick={() => void addUnselectedToOrderDraft()}>
          {addingUnselected ? "جارٍ إضافة كل غير المختارة…" : "إضافة جميع الأصناف غير المختارة إلى مسودة طلبية"}
        </Button>
      {result && <p className="muted item-options-inline-summary">
        إجمالي الأصناف المطابقة: <bdi>{result.total.toLocaleString("en-US")}</bdi>
        {" "}· إجمالي قيمة المطلوب:{" "}
        {result.requiredPurchaseValueTotals.length ?
          result.requiredPurchaseValueTotals.map((entry, index) =>
            <span key={entry.currencyCode}>
              {index > 0 ? " ؛ " : ""}
              <bdi>{formatAmountGroup(entry.value)} {entry.currencyCode}</bdi>
            </span>) : <bdi>0</bdi>}
        {" "}· التاريخ: <bdi>{result.asOf}</bdi>
        {" "}· الصفحة <bdi>{page.toLocaleString("en-US")}</bdi> من <bdi>{pages.toLocaleString("en-US")}</bdi>
      </p>}
      </div>

      <div className="form-actions item-options-result-controls">
        <div className="item-options-mobile-sort-controls">
          <Select label="الترتيب حسب العمود" value={activeSort}
            onChange={event => selectSortColumn(event.target.value as SortColumn)}>
            {sortOptions.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </Select>
          <Button variant="secondary" type="button" onClick={reverseSortDirection}>
            {activeDirection === "asc" ? "▲ تصاعدي" : "▼ تنازلي"}
          </Button>
        </div>
        <Button type="button" variant="secondary" onClick={openColumnsDialog}>
          الأعمدة ({visibleColumns.length}/{tableColumnOptions.length})
        </Button>
        <Select label="الأصناف في الصفحة" value={String(pageSize)}
          onChange={event => change("pageSize", event.target.value)}>
          <option value="20">20</option><option value="50">50</option><option value="100">100</option>
        </Select>
      </div>
      {columnsDialogOpen && <div role="presentation" style={{
        position: "fixed", inset: 0, zIndex: 1200, display: "flex",
        alignItems: "center", justifyContent: "center", padding: 12,
        background: "rgba(0, 0, 0, 0.6)"
      }} onMouseDown={event => {
        if (event.target === event.currentTarget) setColumnsDialogOpen(false);
      }}>
        <div role="dialog" aria-modal="true" aria-labelledby="item-options-columns-heading"
          onKeyDown={event => { if (event.key === "Escape") setColumnsDialogOpen(false); }}
          style={{
            background: "var(--surface)",
            color: "inherit", border: "1px solid var(--border, #506070)",
            borderRadius: 12, padding: 16, width: "min(480px, 100%)",
            maxHeight: "min(85vh, 740px)", overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,.3)"
          }}>
          <h3 id="item-options-columns-heading" style={{ marginTop: 0 }}>الأعمدة الظاهرة</h3>
          <p className="muted">ضع علامة صح على الأعمدة المطلوبة ثم اضغط «موافق». تُحفظ اختياراتك على هذا الجهاز.</p>
          <div style={{ display: "grid", gap: 10, marginBlock: 16 }}>
            {tableColumnOptions.map(([key, label]) => <label key={key}
              style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
              <input type="checkbox" checked={editingColumns.includes(key)}
                onChange={event => setEditingColumns(previous =>
                  event.target.checked ? [...previous, key] : previous.filter(id => id !== key))} />
              <span>{label}</span>
            </label>)}
          </div>
          {!editingColumns.length && <Notice tone="warning">اختر عمودًا واحدًا على الأقل.</Notice>}
          <div className="form-actions">
            <Button variant="secondary" onClick={() => setEditingColumns([...allTableColumns])}>إظهار الكل</Button>
            {visibleOverride && <Button variant="secondary" onClick={restoreSharedVisibility}>افتراضي الشركة</Button>}
            <Button variant="secondary" onClick={() => setColumnsDialogOpen(false)}>إلغاء</Button>
            <Button disabled={!editingColumns.length} onClick={applyColumns}>موافق</Button>
          </div>
        </div>
      </div>}
      {purchaseNoteDialog && <div role="presentation"
        style={{
          position: "fixed", inset: 0, zIndex: 1210, background: "rgba(0,0,0,.65)",
          display: "flex", alignItems: "center", justifyContent: "center", padding: 12,
        }}
        onMouseDown={event => { if (event.target === event.currentTarget) setPurchaseNoteDialog(null); }}>
        <div role="dialog" aria-modal="true" aria-labelledby="item-purchase-note-title"
          onKeyDown={event => { if (event.key === "Escape") setPurchaseNoteDialog(null); }}
          style={{
            background: "var(--surface)", color: "var(--text)", border: "1px solid var(--border)",
            borderRadius: 10, padding: 16, width: "min(520px, 100%)",
            maxHeight: "80vh", overflowY: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere",
          }}>
          <h3 id="item-purchase-note-title">ملاحظات عند الشراء — {purchaseNoteDialog.name}</h3>
          <p style={{ marginBlock: 12 }}>{purchaseNoteDialog.notes}</p>
          <div className="form-actions">
            <Button variant="secondary" onClick={() => setPurchaseNoteDialog(null)}>إغلاق</Button>
          </div>
        </div>
      </div>}
      {resultQuery.isPending && canView && <Notice>جارٍ تحميل الأصناف المطابقة…</Notice>}
      {result && <>
        <div className="item-options-mobile-list" role="list" aria-label="قائمة الأصناف للهاتف">
          {result.rows.map(row => <article key={row.itemId} className={`item-options-mobile-entry${selectedIds.has(row.itemId) ? " item-options-chosen-row" : ""}`}
            role="listitem" onClick={event => {
              if (!isDockRowClick(event, ".item-options-mobile-entry")) return;
              rememberItem(row);
              updateDock?.(dockItemSource(row));
            }}>
            <div className="item-options-mobile-heading">
              <span className="company-item-label" data-column-value-tone={itemValueTone("name")} style={hiddenColumnStyle("name")}>{row.name}</span>
              {!row.active && <span style={hiddenColumnStyle("name")} className="item-options-mobile-inactive"> (مؤرشف)</span>}
              <label className="item-options-mobile-select" style={hiddenColumnStyle("choice")}>
                <input type="checkbox" aria-label={`اختيار الصنف ${row.name}`}
                  checked={selectedIds.has(row.itemId)}
                  disabled={!temporarySelection.enabled || temporarySelection.pendingIds.has(row.itemId)}
                  onChange={event => void temporarySelection.toggle(
                    { id: row.itemId, name: row.name, code: row.code }, event.target.checked)} />
              </label>
            </div>
            <div className="item-options-mobile-stats" aria-label="المتوفر ومرات البيع والكفاية">
              <div style={hiddenColumnStyle("stock")} className="item-options-mobile-stat">
                <span>المتوفر</span><bdi data-column-value-tone={itemValueTone("stock")}>{firstUnitStockText(row.availableSmallest, row)}</bdi>
              </div>
              <div style={hiddenColumnStyle("saleQuantityMonth")} className="item-options-mobile-stat">
                <span>كمية مباعة في شهر (الوحدة الأولى)</span><bdi data-column-value-tone={itemValueTone("saleQuantityMonth")}>{row.saleQuantityMonth}</bdi>
              </div>
              <div style={hiddenColumnStyle("requiredPurchaseQuantity")} className="item-options-mobile-stat">
                <span>الكمية المطلوبة (الوحدة الأولى)</span><bdi data-column-value-tone={itemValueTone("requiredPurchaseQuantity")}>{row.requiredPurchaseQuantity}</bdi>
              </div>
              <div style={hiddenColumnStyle("purchasePrice")} className="item-options-mobile-stat">
                <span>سعر الشراء الافتراضي (الوحدة الأولى)</span><bdi data-column-value-tone={itemValueTone("purchasePrice")}>{row.purchasePrice}{row.purchaseCurrencyCode !== "YER" && ` ${row.purchaseCurrencyCode}`}</bdi>
              </div>
              <div style={hiddenColumnStyle("requiredPurchaseValue")} className="item-options-mobile-stat">
                <span>قيمة المطلوب</span><bdi data-column-value-tone={itemValueTone("requiredPurchaseValue")}>{row.requiredPurchaseValue}{row.purchaseCurrencyCode !== "YER" && ` ${row.purchaseCurrencyCode}`}</bdi>
              </div>
              <div style={hiddenColumnStyle("purchaseNotes")} className="item-options-mobile-stat item-options-mobile-purchase-notes">
                <span>ملاحظات عند الشراء</span>{renderPurchaseNote(row)}
              </div>
              <div style={hiddenColumnStyle("reserve")} className="item-options-mobile-stat item-options-reserve-stat">
                <span>كمية احتياط</span>
                <ItemReserveQuickEdit key={row.itemId} companyId={companyId} itemId={row.itemId}
                  revision={row.revision} reserveQuantity={row.reserveQuantity}
                  canEdit={canEditReserve} />
              </div>
              <div style={hiddenColumnStyle("purchaseFactor")} className="item-options-mobile-stat item-options-reserve-stat">
                <span>عامل وحدة الشراء (الوحدة الأولى)</span>
                <ItemPurchaseFactorQuickEdit key={row.itemId} companyId={companyId} itemId={row.itemId}
                  revision={row.revision} purchaseFactor={row.purchaseFactor}
                  canEdit={canEditReserve} />
              </div>
              <div style={hiddenColumnStyle("minOrderQuantity")} className="item-options-mobile-stat"><span>أقل كمية طلب</span><ItemMinOrderQuantityQuickEdit key={row.itemId} companyId={companyId} itemId={row.itemId} revision={row.revision} minOrderQuantity={row.minOrderQuantity} canEdit={canEditReserve} /></div>
<div style={hiddenColumnStyle("orderAlertQuantity")} className="item-options-mobile-stat"><span>كمية الطلب</span><ItemSpecialOrderQuantityQuickEdit key={row.itemId} companyId={companyId} itemId={row.itemId} revision={row.revision} orderAlertQuantity={row.orderAlertQuantity} canEdit={canEditReserve} /></div>
<div style={hiddenColumnStyle("orderStoppedUntil")} className="item-options-mobile-stat"><span>إيقاف</span><ItemOrderStopQuickActions key={row.itemId} companyId={companyId} itemId={row.itemId} revision={row.revision} itemName={row.name} orderStoppedUntil={row.orderStoppedUntil} canEdit={canEditReserve} inlineStatus /></div>
<div style={hiddenColumnStyle("reviewed")} className="item-options-mobile-stat"><span>مراجع</span><ItemReviewedQuickEdit key={row.itemId} companyId={companyId} itemId={row.itemId} revision={row.revision} reviewed={row.reviewed} canEdit={canEditReserve} /></div>
<div style={hiddenColumnStyle("month")} className="item-options-mobile-stat">
                <span>شهر</span><bdi data-column-value-tone={itemValueTone("month")}>{row.saleTimesMonth}</bdi>
              </div>
              <div style={hiddenColumnStyle("marketOrder30Days")} className="item-options-mobile-stat">
                <span>مرات الطلب من السوق آخر 30 يوم</span><bdi data-column-value-tone={itemValueTone("marketOrder30Days")}>{row.marketOrder30Days}</bdi>
              </div>
              <div style={hiddenColumnStyle("marketOrderAfterPurchase30Days")} className="item-options-mobile-stat">
                <span>مرات الطلب من السوق آخر 30 يوم بعد آخر شراء</span><bdi data-column-value-tone={itemValueTone("marketOrderAfterPurchase30Days")}>{row.marketOrderAfterPurchase30Days}</bdi>
              </div>
              <div style={hiddenColumnStyle("fourMonths")} className="item-options-mobile-stat">
                <span>4 أشهر</span><bdi data-column-value-tone={itemValueTone("fourMonths")}>{row.saleTimesFourMonths}</bdi>
              </div>
              <div style={hiddenColumnStyle("allTime")} className="item-options-mobile-stat">
                <span>منذ البداية</span><bdi data-column-value-tone={itemValueTone("allTime")}>{row.saleTimesAllTime}</bdi>
              </div>
              <div style={hiddenColumnStyle("previousYear")} className="item-options-mobile-stat">
                <span>مرات عام السابق</span><bdi data-column-value-tone={itemValueTone("previousYear")}>{row.saleTimesPreviousYear}</bdi>
              </div>
              <div style={hiddenColumnStyle("coverage")} className="item-options-mobile-stat">
                <span>الكفاية بدون الاحتياط/يوم</span><bdi data-column-value-tone={itemValueTone("coverage")}>{row.approximateCoverageDays ?? "—"}</bdi>
              </div>
              <div style={hiddenColumnStyle("coverageWithReserve")} className="item-options-mobile-stat">
                <span>الكفاية مع الاحتياط/يوم</span><bdi data-column-value-tone={itemValueTone("coverageWithReserve")}>{row.coverageAfterReserveDays ?? "—"}</bdi>
              </div>
              <div style={hiddenColumnStyle("coverageWithRequired")} className="item-options-mobile-stat">
                <span>الكفاية مع المطلوب/يوم</span><bdi data-column-value-tone={itemValueTone("coverageWithRequired")}>{row.coverageWithRequiredDays}</bdi>
              </div>
              <div style={hiddenColumnStyle("reserveCoverage")} className="item-options-mobile-stat">
                <span>كفاية كمية الاحتياط وحدها/يوم</span><bdi data-column-value-tone={itemValueTone("reserveCoverage")}>{row.reserveCoverageDays ?? "—"}</bdi>
              </div>
              <div style={hiddenColumnStyle("purchaseFactorCoverage")} className="item-options-mobile-stat">
                <span>كفاية عامل الشراء/يوم</span><bdi data-column-value-tone={itemValueTone("purchaseFactorCoverage")}>{row.purchaseFactorCoverageDays ?? "—"}</bdi>
              </div>
              <div style={hiddenColumnStyle("compositionSaleMonth")} className="item-options-mobile-stat">
                <span>كمية التركيب المباعة في شهر</span><bdi data-column-value-tone={itemValueTone("compositionSaleMonth")}>{formatAmountGroup(row.compositionSaleUnit1Month ?? "0")}</bdi>
              </div>
              <div style={hiddenColumnStyle("compositionStock")} className="item-options-mobile-stat">
                <span>المتوفر للتركيب</span><bdi data-column-value-tone={itemValueTone("compositionStock")}>{formatAmountGroup(row.compositionAvailableUnit1 ?? "0")}</bdi>
              </div>
              <div style={hiddenColumnStyle("compositionCoverage")} className="item-options-mobile-stat">
                <span>الكفاية التقريبية للتركيب/يوم</span><bdi data-column-value-tone={itemValueTone("compositionCoverage")}>{row.compositionCoverageDays ?? "0"}</bdi>
              </div>
              <div style={hiddenColumnStyle("adjustmentQtySinceDisplay")} className="item-options-mobile-stat">
                <span>صافي كمية العجز والزيادة منذ آخر عرض</span><bdi data-column-value-tone={itemValueTone("adjustmentQtySinceDisplay")}>{formatSignedAmount(row.adjustmentQtySinceDisplay)}</bdi>
              </div>
              <div style={hiddenColumnStyle("adjustmentValueSinceDisplay")} className="item-options-mobile-stat">
                <span>صافي قيمة العجز والزيادة منذ آخر عرض</span><bdi data-column-value-tone={itemValueTone("adjustmentValueSinceDisplay")}>{formatSignedAmount(row.adjustmentValueSinceDisplay)}{row.purchaseCurrencyCode !== "YER" && ` ${row.purchaseCurrencyCode}`}</bdi>
              </div>
              <div style={hiddenColumnStyle("adjustmentQtySinceApproval")} className="item-options-mobile-stat">
                <span>صافي كمية العجز والزيادة منذ آخر اعتماد</span><bdi data-column-value-tone={itemValueTone("adjustmentQtySinceApproval")}>{formatSignedAmount(row.adjustmentQtySinceApproval)}</bdi>
              </div>
              <div style={hiddenColumnStyle("adjustmentValueSinceApproval")} className="item-options-mobile-stat">
                <span>صافي قيمة العجز والزيادة منذ آخر اعتماد</span><bdi data-column-value-tone={itemValueTone("adjustmentValueSinceApproval")}>{formatSignedAmount(row.adjustmentValueSinceApproval)}{row.purchaseCurrencyCode !== "YER" && ` ${row.purchaseCurrencyCode}`}</bdi>
              </div>
                      </div>
          </article>)}
          {!result.rows.length && <p className="muted">لا توجد أصناف تطابق الخيارات الحالية.</p>}
        </div>
      </>}
      {/* Keep the visit layout, but never show stale rows or controls while the query changes. */}
      <div hidden={!result}>
        <InteractiveColumnsTable<Row, TableColumn>
          key={columnLayoutStorageKey}
          className="item-options-desktop-table"
          ariaLabel="نتائج الأصناف حسب الخيارات"
          columns={columns} rows={result?.rows ?? []} rowKey={row => row.itemId}
          visibleColumns={visibleColumns} storageKey={columnLayoutStorageKey} sharedDefaults={savedDefaults} persistLayout={false}
          sortKey={activeSort} sortDirection={activeDirection}
          onSort={column => {
            const option = sortOptions.find(([key]) => key === column);
            if (option) sortByColumn(option[0]);
          }}
          rowClassName={row => selectedIds.has(row.itemId) ? "item-options-chosen-row" : undefined}
          onRowClick={rememberItem}
          dockRowSource={dockItemSource}
          emptyMessage="لا توجد أصناف تطابق الخيارات الحالية."
        />
      </div>
      {result && <div className="form-actions">
        <Button variant="secondary" disabled={resultQuery.isFetching || page <= 1}
          onClick={() => change("page", String(page - 1))}>السابق</Button>
        <span>صفحة <bdi>{page.toLocaleString("en-US")}</bdi> من <bdi>{pages.toLocaleString("en-US")}</bdi></span>
        <Button variant="secondary" disabled={resultQuery.isFetching || page >= pages}
          onClick={() => change("page", String(page + 1))}>التالي</Button>
      </div>}
      <small className="muted">
        الحقول الفارغة لا تضع أي حد أعلى أو أدنى، وتُحتسب مرات البيع صافي عدد فواتير البيع
        بعد طرح مرتجعات المبيعات. المتوفر يستبعد مخازن المرتجعات ويُعرض بالوحدة الأولى.
        «الكفاية بدون الاحتياط» تعتمد على المتوفر دون المرتجعات، و«الكفاية مع الاحتياط» تخصم كمية الاحتياط من هذا المتوفر.
        لكل منهما فلتر مستقل من/إلى. أما «مطلوب ما يكفينا إلى» فهو هدف مستقل للكمية المطلوبة،
         وافتراضيه يوم واحد؛ تغييره لا يغيّر نطاق فلتر الكفاية مع الاحتياط.
         تُحسب الكمية المطلوبة بالوحدة الأولى لتغطية المدة المحددة مع حماية الاحتياط دائمًا، وتُقرّب لأقرب مضاعف «لعامل وحدة الشراء بالوحدة الأولى». فالعامل 10 يعني 10 أو 20 أو 30 وحدات أولى، وليس 10 حبات داخل وحدة واحدة. وأقل كمية مطلوبة هي عامل وحدة الشراء نفسه، ولا تظهر صفرًا.
         قيمة المطلوب = الكمية المطلوبة بالوحدة الأولى × سعر الشراء الافتراضي للوحدة الأولى، وبعملة الصنف.
         «الكفاية مع المطلوب» هي الكفاية المتوقعة بعد إضافة هذه الكمية وخصم كمية الاحتياط من المتوفر.
         كفاية الاحتياط وعامل الشراء مؤشران للتخطيط فقط؛ لا يضيفان مخزونًا أو يغيران الفواتير.
         «الكفاية التقريبية للتركيب» بلا خصم احتياط: المتوفر المخزن للتركيب ÷ متوسط مبيعاته اليومي المخزن.
         تعتمد 30 يومًا لمبيعات الشهر، وإذا كانت أقل من وحدتين تعتمد 120 يومًا لمبيعات الأربعة أشهر؛
         وعند انعدام المبيعات تعرض 9999 يومًا، كما في كفاية الصنف بدون الاحتياط.
      </small>
    </Card>
    <section className="item-options-print-sheet" dir="rtl" aria-label="طباعة أصناف المسودة مع الكمية المطلوبة بالوحدة الأولى">
      <div className="item-options-print-columns">
        {printItems.map(item => <div className="item-options-print-row" key={item.id}>
          {printMode !== "selected" &&
            <bdi className="item-options-print-quantity">{
              savedRequiredQuantity(item)
            }</bdi>}
          <span className="item-options-print-name">{item.name}</span>
        </div>)}
      </div>
    </section>
  </div>;
}
