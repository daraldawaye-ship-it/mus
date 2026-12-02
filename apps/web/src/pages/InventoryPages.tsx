import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { Link, useBlocker, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { connectionSnapshot, subscribeConnection } from "../connection-mode";
import { ChevronLeft, ChevronRight } from "lucide-react";
import InteractiveColumnsTable, { type InteractiveTableColumn } from "../InteractiveColumnsTable";
import {
  convertItemQuantity,
  type Account,
  type CompanyContext,
  type Item,
  type ItemComposition,
  type Location,
  type MemoList,
  type Page,
} from "../../../../packages/contracts/src/index";
import {
  inventorySettingsSchema,
  stockAdjustmentSchema,
  stockMovementKinds,
  stockMovementKindLabels,
  stockTransferSchema,
  type InventorySettings,
  type InventorySettingsInput,
  type StockAdjustmentInput,
  type StockBalance,
  type ItemLocationBalances,
  type StockMovement,
  type StockOperation,
  type StockTransferInput,
} from "../../../../packages/contracts/src/inventory";
import {
  api,
  ApiFailure,
  usePagedQuery,
  useScopeGuard,
  useSession,
} from "../api";
import { errorMessage, ServerLookup } from "../phase2";
import { CompositionAlternativeLookup } from "../CompositionAlternativeLookup";
import { ExpiryMonthField } from "../ExpiryMonthField";
import { StagedMovementsPanel } from "../StagedInvoiceViews";
import { formatMoney } from "../format-money";
import { usePageDirectory } from "../page-directory";
import { firstUnitStockText, invoiceSearchStock } from "../sale-stock-quantity";
import { signedStockMovementQuantity, stockMovementOperationReference } from "../stock-movement-display";
import { adenInvoiceToday } from "../invoice-save-date";
import { stockCountPreview, stockCountSmallestLabel } from "../stock-count-preview";
import {
  Button,
  Card,
  Dialog,
  Field,
  Notice,
  PageHeader,
  Select,
  ValueCell,
} from "../ui";

type Reference = { id: number; code: string; name: string };
type ReferenceType = "accounts" | "items" | "locations";
const referenceLabel = (value: Reference) => `${value.code} — ${value.name}`;
const exact = (value: string | null) => (
  <bdi className="inventory-exact">{value ?? "—"}</bdi>
);
const quantityText = (quantity: StockBalance["quantityUnit1"]) =>
  quantity.decimal ?? `${quantity.numerator}/${quantity.denominator}`;
const today = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Aden" });

export function inventoryAccess(
  context: CompanyContext,
  action: "view" | "manage" | "post" = "view",
) {
  return (
    context.general ||
    context.permissions.some(
      (permission) =>
        permission === `inventory.${action}` ||
        (action === "view" &&
          (permission === "inventory.manage" ||
            permission === "inventory.post")),
    )
  );
}
const adjustmentAccess = (context: CompanyContext) =>
  inventoryAccess(context, "post") &&
  (context.general || context.permissions.includes("finance.post"));

function useInventoryChanges(companyId: number) {
  const client = useQueryClient();
  const { user } = useSession();
  return () =>
    client.invalidateQueries({
      predicate: ({ queryKey }) =>
        queryKey[1] === user?.id &&
        ((["inventory", "finance", "commerce"].includes(String(queryKey[0])) &&
          queryKey[2] === companyId) ||
          (queryKey[0] === "list" &&
            String(queryKey[2]).startsWith(`company:${companyId}:`))),
    });
}

function useInventoryNavigation(
  dirty: boolean,
  saving: boolean,
  unknown: boolean,
) {
  useEffect(() => {
    if (!dirty && !saving && !unknown) return;
    const leaving = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", leaving);
    return () => window.removeEventListener("beforeunload", leaving);
  }, [dirty, saving, unknown]);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      (dirty || saving || unknown) &&
      (currentLocation.pathname !== nextLocation.pathname ||
        currentLocation.search !== nextLocation.search),
  );
  return (
    <Dialog
      open={blocker.state === "blocked"}
      title="مغادرة عملية المخزون"
      onClose={() => {
        if (blocker.state === "blocked") blocker.reset();
      }}
    >
      <p>
        {unknown
          ? "لم تتأكد نتيجة الترحيل. قد تكون العملية محفوظة؛ أعد تأكيد الطلب نفسه قبل إنشاء عملية جديدة."
          : saving
            ? "جارٍ حفظ العملية. انتظر تأكيد النتيجة."
            : "توجد بيانات غير محفوظة. مغادرة الصفحة ستترك هذه البيانات."}
      </p>
      <div className="form-actions">
        <Button
          variant="secondary"
          onClick={() => {
            if (blocker.state === "blocked") blocker.reset();
          }}
        >
          البقاء
        </Button>
        <Button
          variant="danger"
          disabled={saving}
          onClick={() => {
            if (blocker.state === "blocked") blocker.proceed();
          }}
        >
          مغادرة الصفحة
        </Button>
      </div>
    </Dialog>
  );
}

function ReferenceField<T extends Reference>({
  companyId,
  type,
  label,
  id,
  value,
  onChange,
  disabled = false,
  category,
  nullable = true,
}: {
  companyId: number;
  type: ReferenceType;
  label: string;
  id?: number | null;
  value?: T | null;
  onChange: (value: T | null) => void;
  disabled?: boolean;
  category?: "asset" | "income" | "expense";
  nullable?: boolean;
}) {
  const { user } = useSession();
  const [open, setOpen] = useState(false);
  const selectedId = value?.id ?? id ?? null;
  const resource = `/companies/${companyId}/commerce-options?type=${type}${category ? `&category=${category}` : ""}`;
  const selected = useQuery({
    queryKey: [
      "inventory",
      user?.id,
      companyId,
      "reference",
      type,
      selectedId,
      category,
    ],
    queryFn: ({ signal }) =>
      api<Page<T>>(`${resource}&id=${selectedId}&page=1&pageSize=20`, {
        signal,
      }),
    enabled: !!user && !!selectedId && !value,
  });
  const resolved =
    value ??
    selected.data?.items.find((option) => option.id === selectedId) ??
    null;
  return (
    <div className="field">
      <span className="field-label">{label}</span>
      <div className="item-reference-field">
        <Button
          variant="secondary"
          disabled={disabled}
          aria-label={`${label}: ${resolved ? referenceLabel(resolved) : selectedId ? `السجل رقم ${selectedId}` : "اختيار"}`}
          onClick={() => setOpen(true)}
        >
          {resolved
            ? referenceLabel(resolved)
            : selectedId
              ? `السجل رقم ${selectedId}`
              : `اختيار ${label}`}
        </Button>
        {nullable && selectedId && (
          <Button
            variant="ghost"
            disabled={disabled}
            aria-label={`إزالة ${label}`}
            onClick={() => onChange(null)}
          >
            ×
          </Button>
        )}
      </div>
      {selected.error && (
        <small className="text-error">{errorMessage(selected.error)}</small>
      )}
      <Dialog
        open={open}
        title={`اختيار ${label}`}
        onClose={() => setOpen(false)}
      >
        <ServerLookup<T>
          companyId={companyId}
          resource={resource}
          label={label}
          value={resolved}
          display={referenceLabel}
          disabled={disabled}
          onChange={(option) => {
            if (!option) return;
            onChange(option);
            setOpen(false);
          }}
        />
      </Dialog>
    </div>
  );
}

function InventoryLinks({
  companyId,
  operations = false,
}: {
  companyId: number;
  operations?: boolean;
}) {
  return (
    <>
      <Link
        className="button button-secondary"
        to={`/companies/${companyId}/stock-balances`}
      >
        أرصدة المخزون
      </Link>
      <Link
        className="button button-secondary"
        to={`/companies/${companyId}/stock-movements`}
      >
        حركات المخزون
      </Link>
      {operations && (
        <Link
          className="button button-primary"
          to={`/companies/${companyId}/stock-operations`}
        >
          المناقلات
        </Link>
      )}
      {operations && (
        <Link className="button button-primary" to={`/companies/${companyId}/stock-adjustments`}>
          تسوية الأصناف
        </Link>
      )}
    </>
  );
}

function updateFilter(
  setParams: ReturnType<typeof useSearchParams>[1],
  key: string,
  value: string,
) {
  setParams((previous) => {
    const next = new URLSearchParams(previous);
    // An explicitly cleared date removes its bound; it must not revert to today's default.
    if (key === "dateFrom" || key === "dateTo") next.set(key, value);
    else if (value) next.set(key, value);
    else next.delete(key);
    next.delete("page");
    return next;
  });
}
function filterId(params: URLSearchParams, key: string) {
  const text = params.get(key) ?? "";
  return /^[1-9][0-9]*$/.test(text) && Number(text) <= 2_147_483_647
    ? Number(text)
    : null;
}
function StockFilters({
  companyId,
  list,
  movements = false,
}: {
  companyId: number;
  list: { query: string; setQuery: (value: string) => void };
  movements?: boolean;
}) {
  const [params, setParams] = useSearchParams();
  return (
    <div className="table-filters">
      <Field
        label="بحث في المخزون" data-operator-search={movements ? undefined : "lists.search"}
        type="search"
        value={list.query}
        placeholder={movements ? "الصنف أو الموقع أو الملاحظات" : "رمز الصنف أو اسمه أو الموقع"}
        onChange={(event) => list.setQuery(event.target.value)}
      />
      <ReferenceField<Item>
        companyId={companyId}
        type="items"
        label="الصنف"
        id={filterId(params, "itemId")}
        onChange={(value) =>
          updateFilter(setParams, "itemId", value ? String(value.id) : "")
        }
      />
      <ReferenceField<Location>
        companyId={companyId}
        type="locations"
        label="الموقع"
        id={filterId(params, "locationId")}
        onChange={(value) =>
          updateFilter(setParams, "locationId", value ? String(value.id) : "")
        }
      />
      {movements && (
        <>
          <ReferenceField<Account>
            companyId={companyId}
            type="accounts"
            label="مورد الصنف وقت الحركة"
            id={filterId(params, "supplierAccountId")}
            onChange={(value) =>
              updateFilter(setParams, "supplierAccountId", value ? String(value.id) : "")
            }
          />
          <Select
            label="نوع الحركة"
            value={params.get("kind") ?? ""}
            onChange={(event) =>
              updateFilter(setParams, "kind", event.target.value)
            }
          >
            <option value="">كل الأنواع</option>
            {stockMovementKinds.map((kind) => (
              <option key={kind} value={kind}>
                {stockMovementKindLabels[kind]}
              </option>
            ))}
          </Select>
          <Field
            label="من تاريخ"
            type="date"
            value={params.has("dateFrom") ? params.get("dateFrom") ?? "" : adenInvoiceToday()}
            onChange={(event) =>
              updateFilter(setParams, "dateFrom", event.target.value)
            }
          />
          <Field
            label="إلى تاريخ"
            type="date"
            value={params.has("dateTo") ? params.get("dateTo") ?? "" : adenInvoiceToday()}
            onChange={(event) =>
              updateFilter(setParams, "dateTo", event.target.value)
            }
          />
        </>
      )}
    </div>
  );
}

export function InventoryBalancesPage({
  context,
}: {
  context: CompanyContext;
}) {
  const { user } = useSession();
  const [params] = useSearchParams();
  if (!inventoryAccess(context))
    return <Notice tone="warning">ليس لديك صلاحية عرض المخزون.</Notice>;
  // Explicit lot links remain detailed; ordinary visits show one net row
  // per item with its card's nearest expiry date.
  const lots = params.get("view") === "lots" || params.has("expiryDate");
  return lots
    ? <BalancesList key={`${user?.id}:${context.company.id}:lots`} context={context} />
    : <BalancesSummaryList key={`${user?.id}:${context.company.id}:summary`} context={context}/>;
}
type InventoryColumn<Row> = (
  | { accessorKey: Extract<keyof Row, string>; id?: never }
  | { id: string; accessorKey?: never }
) & {
  header: string;
  size: number;
  enableSorting?: false;
  sortable?: true;
  cell?: (context: { row: { original: Row } }) => ReactNode;
};

const balancePageSizes = [20, 50, 100] as const;
const movementPageSizes = [10, 20, 50, 100] as const;
const balanceSummaryKey = (row: BalanceSummaryRow) => row.itemId;
const balanceKey = (row: StockBalance) => row.id;
const movementKey = (row: StockMovement) => row.id;

// Only the row's explicit company-scoped identity reaches the WorkPanel.
const summaryDockSource = (companyId: number, row: BalanceSummaryRow) => ({
  companyId, itemId: row.itemId, itemName: row.itemName,
});
const balanceDockSource = (row: StockBalance) => ({
  companyId: row.companyId, itemId: row.itemId, itemName: row.itemName,
});
const movementDockSource = (row: StockMovement) => ({
  companyId: row.companyId, itemId: row.itemId, itemName: row.itemName,
  ...(row.supplierInferenceSource === "invoice" ? {
    supplierAccountId: row.supplierAccountId,
    supplierAccountName: row.supplierAccountName,
    supplierInferenceSource: row.supplierInferenceSource,
  } : {}),
});

function InventoryD13<Row>({
  columns, list, rowKey, dockRowSource, storageKey, pageSizes, ariaLabel,
}: {
  columns: readonly InventoryColumn<Row>[];
  list: ReturnType<typeof usePagedQuery<Row>>;
  rowKey: (row: Row) => string | number;
  dockRowSource: (row: Row) => unknown;
  storageKey: string;
  pageSizes: readonly number[];
  ariaLabel: string;
}) {
  const extendSort = useRef(false);
  const d13Columns = useMemo<InteractiveTableColumn<Row>[]>(() => columns.map(column => ({
    key: column.accessorKey ?? column.id!,
    label: column.header,
    width: column.size,
    sortable: column.accessorKey !== undefined ? column.enableSorting !== false : column.sortable === true,
    cell: row => column.cell
      ? column.cell({ row: { original: row } })
      : String(column.accessorKey === undefined ? "" : row[column.accessorKey] ?? ""),
  })), [columns]);
  const visibleColumns = useMemo(() => d13Columns.map(column => column.key), [d13Columns]);
  const total = list.data?.total ?? 0;
  const primarySort = list.sorting[0];

  function sortBy(key: string) {
    const multi = extendSort.current;
    extendSort.current = false;
    // Delegate to the original server-backed URL sort, including its existing
    // three-state cycle, page reset, and Shift support for multiple sort keys.
    list.setSorting(previous => {
      const index = previous.findIndex(entry => entry.id === key);
      const nextEntry = index < 0 ? { id: key, desc: false }
        : previous[index].desc ? null : { id: key, desc: true };
      if (!multi) return nextEntry ? [nextEntry] : [];
      const next = [...previous];
      if (index < 0 && nextEntry) next.push(nextEntry);
      else if (nextEntry) next[index] = nextEntry;
      else if (index >= 0) next.splice(index, 1);
      return next;
    });
  }
  return (
    <div className="data-table" aria-busy={list.loading || undefined}
      onClickCapture={event => { extendSort.current = event.shiftKey; }}>
      <div className="table-tools">
        <span>{list.dataLoaded ? `${total.toLocaleString("ar")} سجل` : "جارٍ حساب العدد…"}</span>
        <span className="muted">Shift لإضافة ترتيب آخر</span>
      </div>
      <InteractiveColumnsTable<Row>
        columns={d13Columns}
        rows={list.data?.items ?? []}
        rowKey={rowKey}
        dockRowSource={dockRowSource}
        storageKey={storageKey}
        visibleColumns={visibleColumns}
        sortKey={primarySort?.id}
        sortDirection={primarySort ? (primarySort.desc ? "desc" : "asc") : undefined}
        onSort={sortBy}
        ariaLabel={ariaLabel}
        emptyMessage={list.loading ? "جارٍ تحميل السجلات…" : "لا توجد سجلات تطابق البحث"}
        allowColumnVisibility
      />
      <div className="pagination">
        <label>سجلات الصفحة{" "}
          <Select aria-label="عدد سجلات الصفحة" value={list.pageSize}
            onChange={event => list.setPageSize(Number(event.target.value))}>
            {pageSizes.map(size => <option key={size} value={size}>{size}</option>)}
          </Select>
        </label>
        <span>{list.dataLoaded
          ? `الإجمالي: ${total.toLocaleString("ar")} سجل · صفحة ${list.page.toLocaleString("ar")} من ${Math.max(1, Math.ceil(total / list.pageSize)).toLocaleString("ar")}`
          : "جارٍ حساب إجمالي السجلات…"}</span>
        <div>
          <Button type="button" variant="secondary" size="compact" aria-label="الصفحة السابقة"
            disabled={!list.dataLoaded || list.page <= 1 || list.loading}
            onClick={() => list.setPage(list.page - 1)}><ChevronRight size={16} /></Button>
          <Button type="button" variant="secondary" size="compact" aria-label="الصفحة التالية"
            disabled={!list.dataLoaded || list.page * list.pageSize >= total || list.loading}
            onClick={() => list.setPage(list.page + 1)}><ChevronLeft size={16} /></Button>
        </div>
      </div>
    </div>
  );
}

type BalanceSummaryRow = {
  itemId: number;itemCode: string;itemName: string;
  nearestExpiryDate: string|null;unit1Name: string;
  quantityUnit1: string;quantitySmallest: string;
  locationsCount: number;batchesCount: number;
};
function BalancesSummaryList({context}: {context: CompanyContext}) {
  const companyId=context.company.id;
  const { user } = useSession();
  const [params]=useSearchParams();
  const filters=new URLSearchParams();
  for(const key of ["itemId","locationId"])
    if(params.get(key))filters.set(key,params.get(key)!);
  const list=usePagedQuery<BalanceSummaryRow>(
    `/companies/${companyId}/stock-balances/summary?${filters}`,
    `company:${companyId}:inventory:balances:summary`,
    "itemCode:asc",
    {pageSizes:balancePageSizes,staleTime:60_000},
  );
  const columns=useMemo<InventoryColumn<BalanceSummaryRow>[]>(()=>[
    {accessorKey:"itemCode",header:"رمز الصنف",size:110,
      cell:({row})=>exact(row.original.itemCode)},
    {accessorKey:"itemName",header:"الصنف",size:220,
      cell:({row})=><span className="company-item-label">{row.original.itemName}</span>},
    {accessorKey:"quantityUnit1",header:"صافي الرصيد بالوحدة الأولى",size:205,
      cell:({row})=><ValueCell><bdi>{row.original.quantityUnit1}</bdi> {row.original.unit1Name}</ValueCell>},
    {accessorKey:"quantitySmallest",header:"الصافي بأصغر جزء",size:145,
      cell:({row})=>exact(row.original.quantitySmallest)},
    {accessorKey:"nearestExpiryDate",header:"أقرب تاريخ انتهاء (كرت الصنف)",size:175,
      cell:({row})=>exact(row.original.nearestExpiryDate)},
    {accessorKey:"locationsCount",header:"المواقع",size:82,
      cell:({row})=>exact(String(row.original.locationsCount))},
    {accessorKey:"batchesCount",header:"الدفعات",size:82,
      cell:({row})=>exact(String(row.original.batchesCount))},
    {id:"batchDetails",header:"التفاصيل",size:130,enableSorting:false,
      cell:({row})=><Link className="button button-secondary"
        to={`/companies/${companyId}/stock-balances?view=lots&itemId=${row.original.itemId}${
          params.get("locationId") ? "&locationId="+params.get("locationId") : ""
        }`}
      >عرض الدفعات</Link>},
  ],[companyId,params]);
  const detailParams=new URLSearchParams(params);
  detailParams.set("view","lots");
  return <>
    <PageHeader
      title="أرصدة المخزون"
      description="ملخص الصنف في سطر واحد: صافي الرصيد لجميع دفعات المواقع المحددة، وأقرب انتهاء من كرت الصنف."
      actions={<>
        <Link className="button button-secondary"
          to={`?${detailParams.toString()}`}>تفاصيل الدفعات</Link>
        <InventoryLinks companyId={companyId} operations={inventoryAccess(context,"post")}/>
      </>}
    />
    <Card>
      <StockFilters companyId={companyId} list={list}/>
      <p className="muted">تجمع الكميات الموجبة والسالبة في صافي واحد لكل صنف؛
        أقرب انتهاء مأخوذ من كرت الصنف ولا يعني أن جميع الدفعات تحمل التاريخ نفسه.
        افتح «عرض الدفعات» للتدقيق بتاريخ كل دفعة على حدة.</p>
      {list.error&&<Notice tone="error">{errorMessage(list.error)}
        <Button variant="ghost" onClick={()=>void list.refetch()}>إعادة المحاولة</Button>
      </Notice>}
      <InventoryD13 columns={columns} list={list} rowKey={balanceSummaryKey}
        dockRowSource={row => summaryDockSource(companyId, row)}
        storageKey={`alraesy:inventory-d13:v1:${user?.id ?? "guest"}:${companyId}:summary`}
        pageSizes={balancePageSizes} ariaLabel="ملخص أرصدة المخزون بحسب الصنف" />
    </Card>
  </>;
}
function BalancesList({ context }: { context: CompanyContext }) {
  const companyId = context.company.id;
  const { user } = useSession();
  const [params] = useSearchParams();
  const filters = new URLSearchParams();
  for (const key of ["itemId", "locationId", "expiryDate"])
    if (params.get(key)) filters.set(key, params.get(key)!);
  const list = usePagedQuery<StockBalance>(
    `/companies/${companyId}/stock-balances?${filters}`,
    `company:${companyId}:inventory:balances`,
    "id:asc",
    { pageSizes: balancePageSizes, staleTime: 60_000 },
  );
  const columns = useMemo<InventoryColumn<StockBalance>[]>(
    () => [
      {
        accessorKey: "itemCode",
        header: "رمز الصنف",
        size: 115,
        cell: ({ row }) => exact(row.original.itemCode),
      },
      {
        accessorKey: "itemName",
        header: "الصنف",
        size: 210,
        cell: ({ row }) => <span className="company-item-label">{row.original.itemName}</span>,
      },
      {
        accessorKey: "branchName",
        header: "الفرع",
        size: 155,
        cell: ({ row }) => <ValueCell>{row.original.branchName}</ValueCell>,
      },
      {
        accessorKey: "locationName",
        header: "الموقع",
        size: 155,
        cell: ({ row }) => <ValueCell>{row.original.locationName}</ValueCell>,
      },
      {
        accessorKey: "expiryDate",
        header: "انتهاء الدفعة",
        size: 125,
        cell: ({ row }) => exact(row.original.expiryDate),
      },
      {
        accessorKey: "quantityUnit1",
        header: "الرصيد بالوحدة الأولى",
        size: 185,
        cell: ({ row }) => (
          <ValueCell
            value={`${quantityText(row.original.quantityUnit1)} ${row.original.unit1Name}`}
          >
            {exact(quantityText(row.original.quantityUnit1))}{" "}
            {row.original.unit1Name}
          </ValueCell>
        ),
      },
      {
        accessorKey: "quantitySmallest",
        header: "الرصيد بأصغر جزء",
        size: 160,
        cell: ({ row }) => exact(row.original.quantitySmallest),
      },
      {
        id: "pooledQuantityUnit1",
        sortable: true,
        header: "إجمالي المتوفر بالوحدة الأولى",
        size: 195,
        cell: ({ row }) => <ValueCell>
          <bdi>{firstUnitStockText(row.original.pooledQuantitySmallest, row.original)}</bdi>
        </ValueCell>,
      },
      {
        accessorKey: "pooledQuantitySmallest",
        header: "إجمالي الصنف بأصغر جزء",
        size: 185,
        cell: ({ row }) => exact(row.original.pooledQuantitySmallest),
      },
      {
        accessorKey: "approximateCoverageDays",
        header: "الكفاية التقريبية (يوم)",
        size: 180,
        cell: ({ row }) => <ValueCell><bdi>{row.original.approximateCoverageDays ?? "—"}</bdi></ValueCell>,
      },
      {
        accessorKey: "coverageAfterReserveDays",
        header: "الكفاية بعد الاحتياط (يوم)",
        size: 198,
        cell: ({ row }) => <ValueCell><bdi>{row.original.coverageAfterReserveDays ?? "—"}</bdi></ValueCell>,
      },
      {
        accessorKey: "pooledValueBase",
        header: "إجمالي قيمة الصنف",
        size: 175,
        cell: ({ row }) => (
          <ValueCell
            value={`${formatMoney(row.original.pooledValueBase)} ${row.original.baseCurrencyCode}`}
          >
            {formatMoney(row.original.pooledValueBase)}{" "}
            {row.original.baseCurrencyCode}
          </ValueCell>
        ),
      },
    ],
    [],
  );
  return (
    <>
      <PageHeader
        title="أرصدة المخزون — تفاصيل الدفعات"
        description="كل تاريخ دفعة وموقع برصيد مستقل، للمراجعة التفصيلية دون تغيير البيانات."
        actions={<>
          <Link className="button button-secondary"
            to={`?${new URLSearchParams([...params].filter(([key])=>key!=="view"&&key!=="expiryDate")).toString()}`}>ملخص الأصناف</Link>
          <InventoryLinks
            companyId={companyId}
            operations={inventoryAccess(context, "post")}
          />
        </>}
      />
      <Card>
        <StockFilters companyId={companyId} list={list} />
        <p className="muted">
          إجمالي كمية الصنف وكفايته وقيمته تشمل جميع المواقع والدفعات، وتتكرر للعرض؛
          لا تُجمع هذه القيم بين الصفوف. اضغط عنوان العمود للفرز التصاعدي أو التنازلي.
        </p>
        {list.error && (
          <Notice tone="error">
            {errorMessage(list.error)}{" "}
            <Button variant="ghost" onClick={() => void list.refetch()}>
              إعادة المحاولة
            </Button>
          </Notice>
        )}
        <InventoryD13 columns={columns} list={list} rowKey={balanceKey}
          dockRowSource={balanceDockSource}
          storageKey={`alraesy:inventory-d13:v1:${user?.id ?? "guest"}:${companyId}:lots`}
          pageSizes={balancePageSizes} ariaLabel="أرصدة المخزون" />
      </Card>
    </>
  );
}

export function InventoryMovementsPage({
  context,
}: {
  context: CompanyContext;
}) {
  const { user } = useSession();
  if (!inventoryAccess(context))
    return <Notice tone="warning">ليس لديك صلاحية عرض حركات المخزون.</Notice>;
  return (
    <MovementsList
      key={`${user?.id}:${context.company.id}`}
      context={context}
    />
  );
}
function MovementsList({ context }: { context: CompanyContext }) {
  const companyId = context.company.id;
  const { user } = useSession();
  const [params] = useSearchParams();
  const connection = useSyncExternalStore(subscribeConnection, connectionSnapshot);
  const filters = new URLSearchParams(connection === "online" ? { includeNotes: "1" } : {});
  for (const key of ["itemId", "locationId", "kind", "supplierAccountId", "doctorId"])
    if (params.get(key)) filters.set(key, params.get(key)!);
  const dateFrom = params.has("dateFrom") ? params.get("dateFrom") ?? "" : adenInvoiceToday();
  const dateTo = params.has("dateTo") ? params.get("dateTo") ?? "" : adenInvoiceToday();
  if(dateFrom) filters.set("dateFrom",dateFrom);
  if(dateTo) filters.set("dateTo",dateTo);
  const list = usePagedQuery<StockMovement>(
    `/companies/${companyId}/stock-movements?${filters}`,
    `company:${companyId}:inventory:movements`,
    "documentDate:desc,createdAt:desc,id:desc",
  );
  const columns = useMemo<InventoryColumn<StockMovement>[]>(
    () => [
      { accessorKey: "documentDate", header: "التاريخ", size: 120 },
      {
        accessorKey: "kind",
        header: "نوع الحركة",
        size: 145,
        cell: ({ row }) => stockMovementKindLabels[row.original.kind],
      },
      {
        accessorKey: "itemName",
        header: "الصنف",
        size: 200,
        cell: ({ row }) => <span className="company-item-label">{row.original.itemName}</span>,
      },
      {
        accessorKey: "supplierAccountName",
        header: "مورد الصنف وقت الحركة",
        size: 185,
        enableSorting: false,
        cell: ({ row }) => <ValueCell>
          {row.original.supplierAccountName ?? "—"}
          {["prior_purchase","item_estimate"].includes(row.original.supplierInferenceSource ?? "") &&
            <small className="muted"> (تقديري)</small>}
        </ValueCell>,
      },
      {
        accessorKey: "expiryDate",
        header: "انتهاء الدفعة",
        size: 120,
        cell: ({ row }) => exact(row.original.expiryDate),
      },
      {
        accessorKey: "quantitySmallest",
        header: "الكمية (+ دخول / − خروج) — أصغر جزء",
        size: 195,
        cell: ({ row }) => exact(signedStockMovementQuantity(row.original.quantitySmallest)),
      },
      {
        accessorKey: "costBase",
        header: "تغير القيمة بالأساسية",
        size: 175,
        cell: ({ row }) => <bdi>{formatMoney(row.original.costBase)}</bdi>,
      },
      {
        accessorKey: "invoiceTotal",
        header: "إجمالي الفاتورة",
        size: 165,
        enableSorting: false,
        cell: ({ row }) => row.original.invoiceTotal !== null
          ? <ValueCell><bdi>{formatMoney(row.original.invoiceTotal)} {row.original.invoiceCurrencyCode??""}</bdi></ValueCell>
          : "—",
      },
      {
        id: "source",
        header: "المصدر",
        size: 135,
        enableSorting: false,
        cell: ({ row }) =>
          row.original.invoiceId ? (
            <Link
              to={`/companies/${companyId}/invoices/${row.original.invoiceId}`}
            >
              فاتورة {row.original.invoiceId}
            </Link>
          ) : row.original.operationId ? (
            stockMovementOperationReference(row.original)
          ) : (
            "—"
          ),
      },
      {
        accessorKey: "createdAt",
        header: "وقت التسجيل",
        size: 175,
        cell: ({ row }) => (
          <ValueCell>
            {new Date(row.original.createdAt).toLocaleString("ar-YE", {
              timeZone: "Asia/Aden",
            })}
          </ValueCell>
        ),
      },
      {
        accessorKey: "createdByName",
        header: "بواسطة من",
        size: 165,
        cell: ({ row }) => <ValueCell>{row.original.createdByName || "—"}</ValueCell>,
      },
      { accessorKey: "id", header: "الحركة", size: 85 },
      {
        accessorKey: "itemCode",
        header: "رمز الصنف",
        size: 115,
        cell: ({ row }) => exact(row.original.itemCode),
      },
      {
        accessorKey: "doctorName",
        header: "الطبيب أو الجهة",
        size: 170,
        enableSorting: false,
        cell: ({ row }) => row.original.doctorName
          ? row.original.doctorId
            ? <Link to={`/companies/${companyId}/doctors?focus=${row.original.doctorId}`}>
                {row.original.doctorName}
              </Link>
            : <ValueCell>{row.original.doctorName}</ValueCell>
          : "—",
      },
      {
        accessorKey: "notes",
        header: "ملاحظات",
        size: 205,
        enableSorting: false,
        cell: ({ row }) => row.original.notes?.trim() ? (
          <span data-no-interest=""><ValueCell>{row.original.notes.trim()}</ValueCell></span>
        ) : "—",
      },
      {
        accessorKey: "locationName",
        header: "الموقع",
        size: 165,
        cell: ({ row }) => <ValueCell>{row.original.locationName}</ValueCell>,
      },
    ],
    [companyId],
  );
  return (
    <>
      <PageHeader
        title="حركة الأصناف"
        description="جميع حركات الأصناف المرحلة من مبيعات ومشتريات وتسويات ومناقلات؛ الدخول موجب والخروج سالب، مع التصفية من تاريخ إلى تاريخ."
        actions={
          <InventoryLinks
            companyId={companyId}
            operations={inventoryAccess(context, "post")}
          />
        }
      />
      <Card>
        <StockFilters companyId={companyId} list={list} movements />
        {list.error && (
          <Notice tone="error">
            {errorMessage(list.error)}{" "}
            <Button variant="ghost" onClick={() => void list.refetch()}>
              إعادة المحاولة
            </Button>
          </Notice>
        )}
        <InventoryD13 columns={columns} list={list} rowKey={movementKey}
          dockRowSource={movementDockSource}
          storageKey={`alraesy:inventory-d13:v1:${user?.id ?? "guest"}:${companyId}:movements`}
          pageSizes={movementPageSizes} ariaLabel="حركة الأصناف" />
      </Card>
      <StagedMovementsPanel companyId={companyId} q={list.query}
        dateFrom={dateFrom} dateTo={dateTo}
        itemId={params.get("itemId")??""} locationId={params.get("locationId")??""}
        kind={params.get("kind")??""} supplierAccountId={params.get("supplierAccountId")??""}
        doctorId={params.get("doctorId")??""} />
    </>
  );
}

const settingsFields = [
  ["inventoryAccountId", "حساب المخزون", "asset"],
  ["salesAccountId", "حساب إيرادات المبيعات", "income"],
  ["cogsAccountId", "حساب تكلفة المبيعات", "expense"],
  ["surplusAccountId", "حساب زيادة الجرد", "income"],
  ["shortageAccountId", "حساب عجز الجرد", "expense"],
] as const;
type AccountFields = Record<(typeof settingsFields)[number][0], number | null>;
function initialAccountFields(
  settings: InventorySettings | null,
): AccountFields {
  return {
    inventoryAccountId: settings?.inventoryAccountId ?? null,
    salesAccountId: settings?.salesAccountId ?? null,
    cogsAccountId: settings?.cogsAccountId ?? null,
    surplusAccountId: settings?.surplusAccountId ?? null,
    shortageAccountId: settings?.shortageAccountId ?? null,
  };
}
export function InventorySettingsPage({
  context,
}: {
  context: CompanyContext;
}) {
  const { user } = useSession();
  if (!inventoryAccess(context))
    return <Notice tone="warning">ليس لديك صلاحية عرض إعدادات المخزون.</Notice>;
  return (
    <SettingsLoader
      key={`${user?.id}:${context.company.id}`}
      context={context}
    />
  );
}
function SettingsLoader({ context }: { context: CompanyContext }) {
  const { user } = useSession();
  const companyId = context.company.id;
  const [loaded, setLoaded] = useState<{
    settings: InventorySettings | null;
  } | null>(null);
  const [message, setMessage] = useState("");
  const query = useQuery({
    queryKey: ["inventory", user?.id, companyId, "settings"],
    queryFn: ({ signal }) =>
      api<{ settings: InventorySettings | null }>(
        `/companies/${companyId}/inventory-settings`,
        { signal },
      ),
  });
  useEffect(() => {
    if (!loaded && query.data) setLoaded(query.data);
  }, [loaded, query.data]);
  if (!loaded)
    return (
      <>
        <PageHeader title="إعدادات المخزون" />
        {query.error ? (
          <Notice tone="error">
            {errorMessage(query.error)}{" "}
            <Button variant="ghost" onClick={() => void query.refetch()}>
              إعادة المحاولة
            </Button>
          </Notice>
        ) : (
          <Notice>جارٍ تحميل الإعدادات…</Notice>
        )}
      </>
    );
  return (
    <>
      {message && <Notice tone="success">{message}</Notice>}
      <SettingsEditor
        key={loaded.settings?.revision ?? "new"}
        context={context}
        settings={loaded.settings}
        onSaved={(settings, text) => {
          setLoaded({ settings });
          setMessage(text);
        }}
      />
    </>
  );
}
function SettingsEditor({
  context,
  settings,
  onSaved,
}: {
  context: CompanyContext;
  settings: InventorySettings | null;
  onSaved: (settings: InventorySettings | null, message: string) => void;
}) {
  const companyId = context.company.id;
  const guard = useScopeGuard(`company:${companyId}:inventory-settings`);
  const changed = useInventoryChanges(companyId);
  const [fields, setFields] = useState(() => initialAccountFields(settings));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  const [error, setError] = useState("");
  const submitted = useRef<InventorySettingsInput | null>(null);
  const manage = inventoryAccess(context, "manage");
  const disabled = !manage || saving || unknown;
  const navigation = useInventoryNavigation(dirty, saving, unknown);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!manage || saving || unknown) return;
    setError("");
    const parsed = inventorySettingsSchema.safeParse({
      ...fields,
      revision: settings?.revision ?? null,
      costingMethod: "weighted_average",
      allowNegative: settings?.allowNegative ?? true,
    });
    if (!parsed.success) {
      setError("اختر حسابًا فعالًا لكل وظيفة قبل الحفظ.");
      return;
    }
    submitted.current = parsed.data;
    setSaving(true);
    try {
      const result = await api<{ settings: InventorySettings }>(
        `/companies/${companyId}/inventory-settings`,
        { method: "PUT", body: parsed.data, signal: guard.signal },
      );
      if (!guard.isCurrent()) return;
      setDirty(false);
      onSaved(result.settings, "تم حفظ إعدادات المخزون.");
      void changed();
    } catch (reason) {
      if (guard.isCurrent()) {
        setUnknown(!(reason instanceof ApiFailure) || reason.status >= 500);
        setConflict(reason instanceof ApiFailure && reason.status === 409);
        setError(errorMessage(reason));
      }
    } finally {
      if (guard.isCurrent()) setSaving(false);
    }
  }
  async function verifyOrReload(verify: boolean) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await api<{ settings: InventorySettings | null }>(
        `/companies/${companyId}/inventory-settings`,
        { signal: guard.signal },
      );
      if (!guard.isCurrent()) return;
      if (verify && submitted.current) {
        const body = submitted.current;
        const matches =
          result.settings &&
          result.settings.revision === (body.revision ?? 0) + 1 &&
          settingsFields.every(([key]) => result.settings![key] === body[key]);
        if (matches) {
          setDirty(false);
          setUnknown(false);
          onSaved(result.settings, "تم تأكيد حفظ إعدادات المخزون.");
          void changed();
        } else if ((result.settings?.revision ?? null) === body.revision) {
          setUnknown(false);
          setError("لم يُحفظ التعديل. بياناتك باقية؛ يمكنك إعادة الحفظ.");
        } else {
          setUnknown(false);
          setConflict(true);
          setError(
            "توجد نسخة مختلفة في الخادم. بياناتك باقية؛ راجع النسخة الحالية قبل الحفظ.",
          );
        }
      } else {
        setDirty(false);
        setUnknown(false);
        setConflict(false);
        setConfirmReload(false);
        setFields(initialAccountFields(result.settings));
        onSaved(result.settings, "تم تحميل الإعدادات الحالية.");
      }
    } catch (reason) {
      if (guard.isCurrent()) setError(errorMessage(reason));
    } finally {
      if (guard.isCurrent()) setSaving(false);
    }
  }
  return (
    <>
      <PageHeader
        title="إعدادات المخزون"
        description="حسابات الترحيل والتكلفة المستخدمة في حركة المخزون والفواتير."
        actions={<InventoryLinks companyId={companyId} />}
      />
      {error && <Notice tone="error">{error}</Notice>}
      {unknown && (
        <Notice tone="warning">
          لم تتأكد نتيجة الحفظ. البيانات مثبتة حتى التحقق.{" "}
          <Button
            variant="ghost"
            disabled={saving}
            onClick={() => void verifyOrReload(true)}
          >
            التحقق من نتيجة الحفظ
          </Button>
        </Notice>
      )}
      {conflict && (
        <Notice tone="warning">
          عدّل شخص آخر الإعدادات. تعديلاتك باقية.{" "}
          <Button
            variant="ghost"
            disabled={saving}
            onClick={() => setConfirmReload(true)}
          >
            تحميل النسخة الحالية
          </Button>
        </Notice>
      )}
      <form onSubmit={(event) => void save(event)}>
        <Card title="حسابات المخزون">
          <div className="form-grid">
            {settingsFields.map(([key, label, category]) => (
              <ReferenceField<Account>
                key={key}
                companyId={companyId}
                type="accounts"
                label={label}
                category={category}
                id={fields[key]}
                nullable={false}
                disabled={disabled}
                onChange={(value) => {
                  setFields((current) => ({
                    ...current,
                    [key]: value?.id ?? null,
                  }));
                  setDirty(true);
                }}
              />
            ))}
            <Field
              label="طريقة التكلفة"
              value="المتوسط المرجح للصنف"
              readOnly
            />
            <Field
              label="سياسة المخزون السالب"
              value="منع الرصيد السالب"
              readOnly
            />
            <Notice>
              حدد حسابات حركية فعالة من دليل شركتك. لا تنشئ هذه الصفحة حسابات
              تلقائية. التكلفة في هذه الدفعة بالعملة الأساسية، والمخزون السالب
              ممنوع.
            </Notice>
          </div>
          {manage && (
            <div className="form-actions">
              <Button
                type="submit"
                disabled={saving || unknown || !dirty || conflict}
              >
                {saving ? "جارٍ الحفظ…" : "حفظ إعدادات المخزون"}
              </Button>
            </div>
          )}
        </Card>
      </form>
      <Dialog
        open={confirmReload}
        title="تحميل إعدادات المخزون الحالية"
        onClose={() => setConfirmReload(false)}
      >
        <p>
          سيستبدل التحميل تعديلاتك غير المحفوظة بالإعدادات الحالية في الخادم.
        </p>
        <div className="form-actions">
          <Button variant="secondary" onClick={() => setConfirmReload(false)}>
            إلغاء
          </Button>
          <Button disabled={saving} onClick={() => void verifyOrReload(false)}>
            تحميل النسخة الحالية
          </Button>
        </div>
      </Dialog>
      {navigation}
    </>
  );
}

type OperationMode = "transfer" | "adjustment";
type ReturnsReminderContext = {
  itemId: number;
  itemName: string;
  operationId: number;
  fromName: string;
  toName: string;
  documentDate: string;
};
interface OperationFields {
  documentDate: string;
  quantity: string;
  countedQuantity: string;
  countUnit1: string;
  countUnit2: string;
  countUnit3: string;
  nearestExpiryDate: string;
  unit: 1 | 2 | 3;
  unitCostBase: string;
  description: string;
}
const initialOperationFields = (): OperationFields => ({
  documentDate: today(),
  quantity: "1",
  countedQuantity: "0",
  countUnit1: "0",
  countUnit2: "0",
  countUnit3: "0",
  nearestExpiryDate: "",
  unit: 1,
  unitCostBase: "0",
  description: "",
});


/** Post-transfer reminder only; deliberately does not mutate any memo/notification. */
function ReturnsTransferReminder({
  context, transfer, onIgnore, onNext,
}: {
  context: CompanyContext;
  transfer: ReturnsReminderContext;
  onIgnore: () => void;
  onNext: () => void;
}) {
  const companyId = context.company.id;
  const { user } = useSession();
  const directory = usePageDirectory(companyId);
  const parent = directory.data?.find(entry => entry.key === "company.memos");
  const details = directory.data?.find(entry => entry.key === "company.memo-detail");
  const canRead = Boolean(parent?.enabled && parent.actionAccess.view);
  const canCreate = Boolean(canRead && parent?.actionAccess.create);
  const canOpen = Boolean(canRead && details?.enabled && details.actionAccess.view);
  const [page, setPage] = useState(1);
  const box = context.general ? "all" : "following";
  const base = `/companies/${companyId}`;
  const query = useQuery({
    queryKey: ["returns-memos", user?.id, companyId, transfer.itemId, box, page],
    enabled: Boolean(user && canRead),
    queryFn: ({ signal }) => api<MemoList>(
      `${base}/memos?${new URLSearchParams({
        itemId: String(transfer.itemId), box,
        page: String(page), pageSize: "20", sort: "createdAt:desc,id:desc",
      })}`, { signal },
    ),
  });
  const followupParams = new URLSearchParams({
    transferId: String(transfer.operationId),
    fromName: transfer.fromName,
    toName: transfer.toName,
    itemName: transfer.itemName,
    transferDate: transfer.documentDate,
  });
  const newMemoParams = new URLSearchParams({
    new: "1", itemId: String(transfer.itemId),
    ...Object.fromEntries(followupParams.entries()),
  });
  return (
    <section className="form-stack" aria-label="متابعة مناقلة المرتجعات">
      <PageHeader
        title="متابعة مناقلة المرتجعات"
        description="تذكير اختياري لمراجعة التقارير والمذكرات المرتبطة بالصنف بعد إتمام المناقلة."
      />
      <Card title={`تم ترحيل المناقلة رقم ${transfer.operationId}`}>
        <p>الصنف: <strong>{transfer.itemName}</strong></p>
        <p>من: <strong>{transfer.fromName}</strong> — إلى: <strong>{transfer.toName}</strong></p>
        <p>تاريخ المناقلة: <bdi>{transfer.documentDate}</bdi></p>
        <Notice>المناقلة محفوظة بالفعل. الرد أو إنشاء تقرير جديد أو تجاهل التذكير كلها خيارات؛ لن يُرسل شيء ولن تُنجز أي مذكرة أو إشعار تلقائيًا.</Notice>
      </Card>
      <Card title="التقارير والمذكرات المرتبطة بهذا الصنف">
        {!canRead && directory.isLoading && <p>جارٍ التحقق من صلاحية عرض المذكرات…</p>}
        {!canRead && !directory.isLoading && <Notice tone="warning">
          ليست لديك صلاحية عرض المذكرات المرتبطة بالصنف. يمكنك متابعة العمل دون تقرير.
        </Notice>}
        {canRead && query.isLoading && <p>جارٍ تحميل المذكرات المرتبطة بالصنف…</p>}
        {query.error && <Notice tone="error">{errorMessage(query.error)}{" "}
          <Button variant="secondary" onClick={() => void query.refetch()}>إعادة المحاولة</Button>
        </Notice>}
        {canRead && query.data?.items.length === 0 && <p className="muted">
          لا توجد مذكرات مرتبطة بهذا الصنف ومتاح لك الاطلاع عليها.
        </p>}
        {(query.data?.items ?? []).map(memo => (
          <div key={memo.id} className="inventory-returns-memo-row">
            <div className="form-stack">
              <strong>{memo.title}</strong>
              <span className="muted">
                {memo.status === "completed" ? "منجزة" :
                  memo.status === "awaiting_approval" ? "بانتظار الاعتماد" : "معلقة"}
                {" · "}المرسل: {memo.senderName} · المسؤول: {memo.currentName}
              </span>
            </div>
            {canOpen && <Link className="button button-secondary button-compact"
              to={`${base}/memos/${memo.id}?${followupParams}`}>
              فتح والرد مع ذكر المناقلة
            </Link>}
          </div>
        ))}
        {query.data && query.data.total > 20 && (
          <div className="form-actions">
            <Button variant="secondary" disabled={page <= 1 || query.isFetching}
              onClick={() => setPage(value => Math.max(1, value - 1))}>السابق</Button>
            <span>الصفحة {page} من {Math.ceil(query.data.total / 20)}</span>
            <Button variant="secondary"
              disabled={page * 20 >= query.data.total || query.isFetching}
              onClick={() => setPage(value => value + 1)}>التالي</Button>
          </div>
        )}
      </Card>
      <div className="form-actions">
        {canCreate && <Link className="button button-primary"
          to={`${base}/memos?${newMemoParams}`}>إضافة تقرير / مذكرة جديدة للصنف</Link>}
        <Button variant="secondary" onClick={onIgnore}>متابعة دون رد أو تقرير</Button>
        <Button variant="secondary" onClick={onNext}>مناقلة جديدة</Button>
      </div>
    </section>
  );
}

export function InventoryOperationsPage({ context }: { context: CompanyContext }) {
  const { user } = useSession();
  if (!inventoryAccess(context, "post"))
    return <Notice tone="warning">ليس لديك صلاحية ترحيل المناقلات.</Notice>;
  return <OperationEditor key={`${user?.id}:${context.company.id}:transfer`}
    context={context} initialMode="transfer" lockedMode />;
}
export function InventoryAdjustmentsPage({ context }: { context: CompanyContext }) {
  const { user } = useSession();
  if (!adjustmentAccess(context))
    return <Notice tone="warning">تسوية الأصناف تحتاج صلاحية ترحيل المخزون والترحيل المالي.</Notice>;
  return <OperationEditor key={`${user?.id}:${context.company.id}:adjustment`}
    context={context} initialMode="adjustment" lockedMode />;
}
export function InventoryTransferSheet({
  context, item, onClose, onPosted,
}: {
  context: CompanyContext;
  item: Item;
  onClose: () => void;
  onPosted?: () => void;
}) {
  const { user } = useSession();
  if (!inventoryAccess(context, "post"))
    return <Notice tone="warning">ليس لديك صلاحية ترحيل المناقلات.</Notice>;
  return <OperationEditor
    key={`${user?.id}:${context.company.id}:transfer:${item.id}`}
    context={context} initialMode="transfer" lockedMode preselectedItem={item}
    onClose={onClose} onTransferPosted={onPosted}
  />;
}

export function InventoryAdjustmentSheet({
  context, item, onClose, onSaved, fromRequiredPage = false,
}: {
  context: CompanyContext;
  item: Item;
  onClose: () => void;
  fromRequiredPage?: boolean;
  onSaved?: (nearestExpiryDate: string | null, shelf: {shelfId:number|null;shelf:string},
    metadata: {compositionId:number|null;cardUpdated:boolean}) => void;
}) {
  const { user } = useSession();
  if (!adjustmentAccess(context))
    return <Notice tone="warning">ليس لديك صلاحية تسوية الصنف.</Notice>;
  return <OperationEditor key={`${user?.id}:${context.company.id}:adjust:${item.id}`}
    context={context} initialMode="adjustment" lockedMode preselectedItem={item}
    fromRequiredPage={fromRequiredPage}
    onClose={onClose} onSaved={onSaved} />;
}
function OperationEditor({
  context, initialMode = "transfer", lockedMode = false,
  preselectedItem = null, onClose, onSaved, onTransferPosted,
  fromRequiredPage = false,
}: {
  context: CompanyContext;
  fromRequiredPage?: boolean;
  initialMode?: OperationMode;
  lockedMode?: boolean;
  preselectedItem?: Item | null;
  onClose?: () => void;
  onSaved?: (nearestExpiryDate: string | null, shelf: {shelfId:number|null;shelf:string},
    metadata: {compositionId:number|null;cardUpdated:boolean}) => void;
  onTransferPosted?: () => void;
}) {
  const companyId = context.company.id;
  const [routeParams] = useSearchParams();
  const fromRequiredTask = fromRequiredPage || routeParams.get("taskSource") === "required-count";
  const { user } = useSession();
  const guard = useScopeGuard(`company:${companyId}:stock-operation`);
  const queryClient = useQueryClient();
  const changed = useInventoryChanges(companyId);
  const [mode, setMode] = useState<OperationMode>(initialMode);
  const [fields, setFields] = useState(() => ({
    ...initialOperationFields(),
    nearestExpiryDate: preselectedItem?.nearestExpiryDate ?? "",
  }));
  const [item, setItem] = useState<Item | null>(preselectedItem);
  // Require an intentional shelf choice for each standard count.
  const [selectedShelf, setSelectedShelf] = useState<{id:number;name:string}|null>(null);
  const [selectedComposition, setSelectedComposition] = useState<ItemComposition|null>(null);
  const [fromLocation, setFromLocation] = useState<Location | null>(null);
  const locationManuallyChosen = useRef(false);
  const [toLocation, setToLocation] = useState<Location | null>(null);
  const [createKey, setCreateKey] = useState(() => crypto.randomUUID());
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<StockOperation | null>(null);
  const [returnsReminder, setReturnsReminder] = useState<ReturnsReminderContext | null>(null);
  const submitted = useRef<{
    mode: OperationMode;
    body: StockTransferInput | StockAdjustmentInput;
  } | null>(null);
  const allowed =
    mode === "transfer"
      ? inventoryAccess(context, "post")
      : adjustmentAccess(context);
  const disabled = saving || unknown || !!result || !allowed;
  const navigation = useInventoryNavigation(dirty, saving, unknown);
  const settings = useQuery({
    queryKey: ["inventory", user?.id, companyId, "stock-operation-readiness"],
    queryFn: ({ signal }) =>
      api<{ configured: boolean }>(
        `/companies/${companyId}/stock-operations/readiness`,
        { signal },
      ),
  });
  const showroomQuery = useQuery({
    queryKey: ["inventory", user?.id, companyId, "default-showroom"],
    queryFn: ({signal}) => api<Page<Location>>(
      `/companies/${companyId}/commerce-options?type=locations&pageSize=100&sort=code:asc`,
      {signal},
    ),
    enabled: mode === "adjustment" && !!user,
    staleTime: 60_000,
  });
  const defaultShowroom = showroomQuery.data?.items.find(location =>
    location.kind === "showroom" && location.code === "SHOWROOM" &&
    location.active && location.effectiveActive,
  ) ?? showroomQuery.data?.items.find(location =>
    location.kind === "showroom" && location.active && location.effectiveActive,
  );
  useEffect(() => {
    if (mode !== "adjustment" || fromLocation || locationManuallyChosen.current ||
        !defaultShowroom) return;
    setFromLocation(defaultShowroom);
  }, [mode,fromLocation,defaultShowroom]);
  const targetReady = !!item && !!fromLocation;
  const batch = useQuery({
    queryKey: [
      "inventory", user?.id, companyId, "count-batch",
      item?.id, fromLocation?.id,
    ],
    queryFn: ({ signal }) =>
      api<{ quantitySmallest: string; batchCount: number }>(
        `/companies/${companyId}/stock-count-snapshot?${new URLSearchParams({
          itemId: String(item!.id),
          locationId: String(fromLocation!.id),
        })}`,
        { signal },
      ),
    enabled: mode === "adjustment" && targetReady && !unknown && !result,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
  const locationBalances = useQuery({
    queryKey: ["inventory", user?.id, companyId, "item-location-balances", item?.id],
    queryFn: ({ signal }) => api<ItemLocationBalances>(
      `/companies/${companyId}/item-location-balances?itemId=${item!.id}`,
      { signal },
    ),
    enabled: mode === "transfer" && !!user && !!item,
    staleTime: 10_000,
  });
  const batchQuantity = batch.data?.quantitySmallest ?? null;
  function edit<K extends keyof OperationFields>(
    key: K,
    value: OperationFields[K],
  ) {
    setFields((current) => ({ ...current, [key]: value }));
    setDirty(true);
  }
  function selectItem(value: Item | null) {
    setItem(value);
    setSelectedShelf(null);
    setSelectedComposition(null);
    setFields((current) => ({
      ...current, unit: 1,
      countUnit1: "0", countUnit2: "0", countUnit3: "0",
      nearestExpiryDate: value?.nearestExpiryDate ?? "",
    }));
    setDirty(true);
  }
  function closeSheet() {
    if (!onClose || saving || unknown) return;
    if (dirty && !window.confirm("توجد بيانات جرد غير محفوظة. هل تريد الإغلاق دون حفظ؟")) return;
    onClose();
  }
  const adjustmentPreview = mode === "adjustment" && item
    ? stockCountPreview(
        { unit1: fields.countUnit1 || "0", unit2: fields.countUnit2 || "0", unit3: fields.countUnit3 || "0" },
        item,
        targetReady && !batch.isFetching && !batch.error && !unknown && !result ? batchQuantity : null,
      )
    : null;
  const smallestUnitLabel = item ? stockCountSmallestLabel(item) : "أصغر جزء";
  let preview = adjustmentPreview ? `الإجمالي ${adjustmentPreview.counted} (${smallestUnitLabel})` : "";
  if (mode === "transfer" && item) {
    try {
      const conversion = convertItemQuantity({ quantity: fields.quantity, unit: fields.unit }, item);
      preview = `${quantityText(conversion.unit1)} ${item.unit1Name} · ${conversion.smallestUnits} من أصغر جزء`;
    } catch {
      /* Keep the user's incomplete input intact. */
    }
  }
  const adjustmentDelta = adjustmentPreview?.delta ?? null;
  // "Zero" is an explicit BUTTON action, never inferred from the count.
  // Counted quantities (even 0) stay ordinary physical reconciliations;
  // only the zero-location button bypasses shelf/expiry/composition inputs.
  async function save(event: FormEvent | null, zeroLocation = false) {
    event?.preventDefault();
    if (!allowed || saving || result) return;
    setError("");
    let body: StockTransferInput | StockAdjustmentInput;
    let action: OperationMode;
    if (unknown && submitted.current) {
      body = submitted.current.body;
      action = submitted.current.mode;
    } else {
      if (!item || !fromLocation || (mode === "transfer" && !toLocation)) {
        setError("اختر الصنف والمواقع المطلوبة.");
        return;
      }
      if (mode === "adjustment" && !zeroLocation) {
        if (!item.compositionId && !selectedComposition) {
          setError("هذا الصنف بدون تركيب؛ اختر التركيب قبل حفظ التسوية.");
          return;
        }
        if (!selectedShelf) {
          setError("اختر رف الصنف قبل ترحيل تسوية الجرد.");
          return;
        }
        if (item.hasExpiry && !fields.nearestExpiryDate) {
          setError("أدخل أقرب تاريخ انتهاء للصنف قبل ترحيل التسوية.");
          return;
        }
      }
      if (
        mode === "adjustment" &&
        (batch.isFetching || batch.error || batchQuantity === null)
      ) {
        setError("انتظر تحميل رصيد الدفعة، أو أعد تحميله قبل الجرد.");
        return;
      }
      const common = {
        documentDate: mode === "adjustment" ? today() : fields.documentDate,
        itemId: item.id,
        unit: fields.unit,
        expiryDate: null, // Transfer source lots are selected automatically (FEFO).
        description: fields.description,
        idempotencyKey: createKey,
      };
      const parsed =
        mode === "transfer"
          ? stockTransferSchema.safeParse({
              ...common,
              fromLocationId: fromLocation.id,
              toLocationId: toLocation?.id,
              quantity: fields.quantity,
            })
          : stockAdjustmentSchema.safeParse({
              ...common,
              locationId: fromLocation.id,
              unit: 1,
              countedUnits: zeroLocation
                ? { unit1: "0" }
                : {
                    unit1: fields.countUnit1 || "0",
                    ...(item.factor2 > 1 ? { unit2: fields.countUnit2 || "0" } : {}),
                    ...(item.factor3 > 1 ? { unit3: fields.countUnit3 || "0" } : {}),
                  },
              ...(zeroLocation ? { zeroLocation: true } : {
                nearestExpiryDate: item.hasExpiry ? fields.nearestExpiryDate || null : undefined,
                shelfId: selectedShelf?.id ?? null,
                ...(!item.compositionId && selectedComposition
                  ? { compositionId: selectedComposition.id } : {}),
              }),
              expectedQuantitySmallest: batchQuantity,
            });
      if (!parsed.success) {
        setError(parsed.error.issues[0]?.message ?? "تحقق من بيانات العملية.");
        return;
      }
      body = parsed.data;
      action = mode;
      submitted.current = { mode: action, body };
    }
    setSaving(true);
    try {
      const response = await api<{ operation: StockOperation }>(
        `/companies/${companyId}/${action === "transfer" ? "stock-transfers" : "stock-adjustments"}${action === "adjustment" && fromRequiredTask ? "?taskSource=required-count" : ""}`,
        { method: "POST", body, signal: guard.signal },
      );
      if (!guard.isCurrent()) return;
      setUnknown(false);
      setDirty(false);
      setResult(response.operation);
      if (action === "transfer") {
        onTransferPosted?.();
        void queryClient.invalidateQueries({
          queryKey: ["inventory", user?.id, companyId, "item-location-balances", item?.id],
        });
      }
      if (action === "transfer" && item && fromLocation && toLocation &&
          (fromLocation.kind === "returns" || toLocation.kind === "returns")) {
        // Only after confirmed posting: reminder is optional, not a second posting.
        setReturnsReminder({
          itemId: item.id, itemName: item.name, operationId: response.operation.id,
          fromName: fromLocation.name, toName: toLocation.name,
          documentDate: response.operation.documentDate,
        });
      }
      if (action === "adjustment") {
        const wasZeroed = "zeroLocation" in body && body.zeroLocation === true;
        onSaved?.(
          wasZeroed ? (item?.nearestExpiryDate ?? null)
            : item?.hasExpiry ? (fields.nearestExpiryDate || null) : null,
          wasZeroed
            ? {shelfId:item?.shelfId??null,shelf:item?.shelf??""}
            : {shelfId:selectedShelf?.id??null,shelf:selectedShelf?.name??""},
          {compositionId: item?.compositionId ?? (wasZeroed ? null : selectedComposition?.id) ?? null,
            cardUpdated: !wasZeroed},
        );
        // Close only after a confirmed posting; the standalone page keeps
        // its operation receipt.
        if (onClose) onClose();
      }
      void changed();
    } catch (reason) {
      if (guard.isCurrent()) {
        if (!(reason instanceof ApiFailure) || reason.status >= 500)
          setUnknown(true);
        setError(errorMessage(reason));
      }
    } finally {
      if (guard.isCurrent()) setSaving(false);
    }
  }
  function newOperation() {
    if (saving || unknown) return;
    setReturnsReminder(null);
    setResult(null);
    setError("");
    setFields({ ...initialOperationFields(), nearestExpiryDate: preselectedItem ? fields.nearestExpiryDate : "" });
    setItem(preselectedItem);
    setSelectedShelf(null);
    setSelectedComposition(null);
    locationManuallyChosen.current = false;
    setFromLocation(defaultShowroom ?? null);
    setToLocation(null);
    setCreateKey(crypto.randomUUID());
    submitted.current = null;
    setDirty(false);
    if (mode === "transfer") void locationBalances.refetch();
  }
  if (returnsReminder) {
    const reminder = <ReturnsTransferReminder
      key={returnsReminder.operationId}
      context={context}
      transfer={returnsReminder}
      onIgnore={() => setReturnsReminder(null)}
      onNext={newOperation}
    />;
    if (!onClose) return reminder;
    return <>
      <div className="inventory-sheet-backdrop" aria-hidden="true" />
      <section className="inventory-sheet-panel" role="dialog" aria-modal="true"
        aria-label="متابعة مناقلة المرتجعات">
        <div className="inventory-sheet-header">
          <strong>متابعة مناقلة المرتجعات</strong>
          <Button variant="secondary" onClick={closeSheet}>إغلاق</Button>
        </div>
        {reminder}
      </section>
    </>;
  }
  return (
    <>
      {onClose && <div className="inventory-sheet-backdrop" onClick={closeSheet} aria-hidden="true" />}
      <section className={onClose ? "inventory-sheet-panel" : undefined}
        role={onClose ? "dialog" : undefined} aria-modal={onClose ? true : undefined}
        aria-label={onClose ? (mode==="transfer" ? `مناقلة الصنف ${preselectedItem?.name ?? ""}` : `جرد الصنف ${preselectedItem?.name ?? ""}`) : undefined}>
      {onClose ? (
        <div className="inventory-sheet-header">
          <strong>{mode === "transfer" ? "مناقلة الصنف" : "جرد وتسوية الصنف"}: {preselectedItem?.name}</strong>
          <Button variant="secondary" disabled={saving || unknown} onClick={closeSheet}>إغلاق</Button>
        </div>
      ) : <PageHeader
        title={mode === "adjustment" ? "تسوية الأصناف" : "المناقلات"}
        description={mode === "adjustment"
          ? "جرد الصنف بجميع وحداته مع حفظ أقرب تاريخ انتهاء في كرت الصنف."
          : "ترحيل المناقلة دون إدخال تاريخ انتهاء؛ تُختار دفعات المصدر تلقائيًا مع حفظ تواريخها الموجودة."}
        actions={<InventoryLinks companyId={companyId} />}
      />}
      {error && <Notice tone="error">{error}</Notice>}
      {unknown && (
        <Notice tone="warning">
          لم تتأكد نتيجة الترحيل. الحقول مثبتة؛ أعد تأكيد الطلب نفسه حتى لا
          تتكرر الحركة.
        </Notice>
      )}
      {settings.error && (
        <Notice tone="error">
          {errorMessage(settings.error)}{" "}
          <Button variant="ghost" onClick={() => void settings.refetch()}>
            إعادة تحميل الإعدادات
          </Button>
        </Notice>
      )}
      {settings.data && !settings.data.configured && (
        <Notice tone="warning">
          أكمل{" "}
          <Link to={`/companies/${companyId}/inventory-settings`}>
            إعدادات المخزون
          </Link>{" "}
          قبل الترحيل.
        </Notice>
      )}
      {result && (
        <Card
          title={`تم ترحيل ${result.kind === "transfer" ? "المناقلة" : "تسوية الجرد"} رقم ${result.id}`}
        >
          <p>
            تاريخ المستند: <bdi>{result.documentDate}</bdi> · عدد الحركات:{" "}
            {result.movements.length}
          </p>
          {result.movements.map((movement) => (
            <p key={movement.id}>
              {stockMovementKindLabels[movement.kind]} · {movement.itemName} ·{" "}
              {movement.locationName} · {exact(movement.quantitySmallest)} من
              أصغر جزء · القيمة الأساسية {formatMoney(movement.costBase)}
            </p>
          ))}
          {result.financialDocumentId && (
            <p>
              <Link
                to={`/companies/${companyId}/financial-documents/${result.financialDocumentId}`}
              >
                فتح القيد المحاسبي المرتبط
              </Link>
            </p>
          )}
          <div className="form-actions">
            <Button onClick={newOperation}>بدء عملية جديدة</Button>
            <Link
              className="button button-secondary"
              to={`/companies/${companyId}/stock-movements`}
            >
              عرض حركات المخزون
            </Link>
          </div>
        </Card>
      )}
      <form onSubmit={(event) => void save(event)}>
        <Card title="بيانات العملية">
          <div className="form-grid">
            {!lockedMode && <Select
              label="نوع العملية"
              value={mode}
              disabled={saving || unknown || !!result}
              onChange={(event) => {
                setMode(event.target.value as OperationMode);
                setDirty(true);
              }}
            >
              <option value="transfer">مناقلة بين موقعين</option>
              <option value="adjustment">جرد وتسوية رصيد دفعة</option>
            </Select>}
            {mode === "transfer" && <Field
              label="تاريخ المستند"
              type="date"
              required
              value={fields.documentDate}
              disabled={disabled}
              onChange={(event) => edit("documentDate", event.target.value)}
            />}
            <ReferenceField<Item>
              companyId={companyId}
              type="items"
              label="الصنف"
              value={item}
              disabled={disabled || !!preselectedItem}
              nullable={false}
              onChange={selectItem}
            />
            {mode === "adjustment" && item && !item.compositionId && (
              <div className="form-full">
              <Notice tone="warning">هذا الصنف بدون تركيب؛ اختر التركيب قبل حفظ التسوية.</Notice>
              <ServerLookup<ItemComposition>
                companyId={companyId}
                resource={`/companies/${companyId}/item-compositions?active=true`}
                label="تركيب الصنف (إلزامي)"
                value={selectedComposition}
                disabled={disabled}
                required
                singleInput
                searchPlaceholder="ابحث عن التركيب واختره"
                noResultsLabel="لا توجد تراكيب مطابقة."
                sort="arabicName:asc"
                onChange={option => {
                  setSelectedComposition(option);
                  setDirty(true);
                }}
                display={option => option.arabicName}
                emptyLabel="ابحث عن التركيب واختره"
              />
              <CompositionAlternativeLookup key={item?.id ?? "new"} companyId={companyId} currentItemId={item?.id}
                compositionId={selectedComposition?.id??null} disabled={disabled}
                onSelect={composition=>{
                  setSelectedComposition(composition);
                  setDirty(true);
                }}/>
              </div>
            )}
            {mode === "transfer" && item && (
              <div className="form-full inventory-location-balances">
                <div className="inventory-location-balances-heading">
                  <strong>رصيد الصنف في جميع المواقع — {item.unit1Name}</strong>
                  <Button variant="secondary" size="compact"
                    disabled={locationBalances.isFetching}
                    onClick={() => void locationBalances.refetch()}>تحديث الأرصدة</Button>
                </div>
                {locationBalances.isLoading && <p className="muted">جارٍ تحميل أرصدة المواقع…</p>}
                {locationBalances.error && <Notice tone="error">
                  {errorMessage(locationBalances.error)}
                  <Button variant="secondary" size="compact"
                    onClick={() => void locationBalances.refetch()}>إعادة المحاولة</Button>
                </Notice>}
                {locationBalances.data && locationBalances.data.items.length===0 &&
                  <p className="muted">لا توجد مواقع معرفة لهذه الشركة.</p>}
                {locationBalances.data?.items.map(({location,quantitySmallest}) => (
                  <div className="inventory-location-balance-row" key={location.id}>
                    <div className="inventory-location-balance-name">
                      <strong>{location.name}</strong>
                      <small className="muted">{location.branchName} · {
                        location.kind==="returns" ? "مرتجعات" :
                          location.kind==="showroom" ? "معرض" : "مخزن"
                      }{!location.effectiveActive && " · غير فعال"}</small>
                    </div>
                    <div className="inventory-location-balance-quantity">
                      <bdi>{invoiceSearchStock({ ...item, availableSmallest: quantitySmallest })}</bdi>
                      <small className="muted">{item.unit1Name}</small>
                    </div>
                    <div className="inventory-location-balance-actions">
                      <Button variant={fromLocation?.id===location.id?"primary":"secondary"}
                        size="compact" disabled={disabled || !location.effectiveActive}
                        onClick={()=>{
                          setFromLocation(location);
                          if (toLocation?.id===location.id) setToLocation(null);
                          locationManuallyChosen.current=true;
                          setDirty(true);
                        }}>إرسال</Button>
                      <Button variant={toLocation?.id===location.id?"primary":"secondary"}
                        size="compact" disabled={disabled || !location.effectiveActive}
                        onClick={()=>{
                          setToLocation(location);
                          if (fromLocation?.id===location.id) setFromLocation(null);
                          setDirty(true);
                        }}>استلام</Button>
                    </div>
                  </div>
                ))}
                <small className="muted">الكمية تشمل أرصدة جميع الدفعات في كل موقع، حتى لو كان رصيده صفرًا. اختر «إرسال» أو «استلام» لتحديد الموقع في المناقلة.</small>
              </div>
            )}
            <ReferenceField<Location>
              companyId={companyId}
              type="locations"
              label={mode === "transfer" ? "موقع الإرسال" : "موقع الجرد"}
              value={fromLocation}
              disabled={disabled}
              nullable={false}
              onChange={(value) => {
                locationManuallyChosen.current = true;
                setFromLocation(value);
                setDirty(true);
              }}
            />
            {mode === "transfer" && (
              <ReferenceField<Location>
                companyId={companyId}
                type="locations"
                label="موقع الاستلام"
                value={toLocation}
                disabled={disabled}
                nullable={false}
                onChange={(value) => {
                  setToLocation(value);
                  setDirty(true);
                }}
              />
            )}
            {mode === "transfer" && <Select
              label="الوحدة"
              value={fields.unit}
              disabled={disabled || !item}
              onChange={(event) =>
                edit("unit", Number(event.target.value) as 1 | 2 | 3)
              }
            >
              <option value={1}>{item?.unit1Name ?? "الوحدة الأولى"}</option>
              {item && item.factor2 > 1 && (
                <option value={2}>{item.unit2Name}</option>
              )}
              {item && item.factor3 > 1 && (
                <option value={3}>{item.unit3Name}</option>
              )}
            </Select>}
            {mode === "transfer" ? (
              <Field
                label="كمية المناقلة"
                inputMode="numeric"
                dir="ltr"
                required
                value={fields.quantity}
                maxLength={22}
                disabled={disabled}
                hint="عدد صحيح موجب من الوحدة المختارة"
                onChange={(event) => edit("quantity", event.target.value)}
              />
            ) : (
              <>
                <Field label={`الكمية المعدودة — ${item?.unit1Name || "الوحدة الأولى"}`}
                  inputMode="numeric" dir="ltr" required maxLength={22}
                  value={fields.countUnit1} disabled={disabled}
                  onChange={(event) => edit("countUnit1", event.target.value)}
                  hint="عدد الوحدات الأولى الكاملة" />
                {item && item.factor2 > 1 && (
                  <Field label={`الكمية المعدودة — ${item.unit2Name}`}
                    inputMode="numeric" dir="ltr" required maxLength={22}
                    value={fields.countUnit2} disabled={disabled}
                    onChange={(event) => edit("countUnit2", event.target.value)}
                    hint="عدد الوحدات الثانية الإضافية" />
                )}
                {item && item.factor3 > 1 && (
                  <Field label={`الكمية المعدودة — ${item.unit3Name}`}
                    inputMode="numeric" dir="ltr" required maxLength={22}
                    value={fields.countUnit3} disabled={disabled}
                    onChange={(event) => edit("countUnit3", event.target.value)}
                    hint="عدد الوحدات الثالثة الإضافية" />
                )}
              </>
            )}
            {mode === "adjustment" && (
              <ServerLookup<{id:number;name:string}>
                companyId={companyId}
                resource={`/companies/${companyId}/item-options?type=shelves&archived=false`}
                label="رف الصنف (إلزامي)"
                value={selectedShelf}
                disabled={disabled || !item}
                onChange={option=>{
                  setSelectedShelf(option);
                  setDirty(true);
                }}
                display={option=>option.name}
                emptyLabel="اختر الرف"
              />
            )}
            {mode === "adjustment" && item?.hasExpiry && (
              <ExpiryMonthField
                label="شهر وسنة أقرب انتهاء في كرت الصنف (إلزامي)"
                required
                value={fields.nearestExpiryDate}
                disabled={disabled}
                onChange={(date) => edit("nearestExpiryDate", date ?? "")}
                hint="يُحدّث تاريخ الكرت. أما دفعة المخزون الحالية فيختارها النظام تلقائيًا دون تغيير تاريخها التاريخي."
              />
            )}
            <Field
              label="البيان"
              className="form-full"
              value={fields.description}
              maxLength={1000}
              disabled={disabled}
              onChange={(event) => edit("description", event.target.value)}
              hint={mode === "adjustment" && allowed && !result && adjustmentDelta !== null &&
                adjustmentDelta !== 0n && !fields.description.trim()
                ? "يفضّل كتابة سبب فرق الجرد أو رقم مرجعه هنا. البيان اختياري."
                : undefined}
            />
            {preview && (
              <p className="muted form-full">
                الكمية المعادلة:{" "}
                <bdi className="inventory-exact">{preview}</bdi>
              </p>
            )}
            {mode === "adjustment" && (
              <div className="form-full">
                <Notice tone={batch.error ? "error" : "info"}>
                  {!targetReady ? (
                    "اختر الصنف وموقع الجرد لتحميل رصيده قبل الجرد."
                  ) : batch.isFetching ? (
                    "جارٍ تحميل رصيد الدفعة…"
                  ) : batch.error ? (
                    errorMessage(batch.error)
                  ) : batchQuantity === null ? (
                    "تعذر تحميل إجمالي رصيد الصنف. أعد تحميل الرصيد قبل الترحيل."
                  ) : (
                    <>
                      إجمالي الرصيد قبل الجرد: {exact(batchQuantity)} ({smallestUnitLabel}).
                      {adjustmentDelta !== null && (
                        <>
                          <br />
                          <strong aria-live="polite">
                            فرق الجرد المتوقع:{" "}
                            {adjustmentDelta === 0n ? "لا فرق" : (
                              <>
                                {adjustmentDelta > 0n ? "زيادة" : "عجز"}{" "}
                                {exact(`${adjustmentDelta > 0n ? "+" : ""}${adjustmentDelta}`)} ({smallestUnitLabel})
                              </>
                            )}
                          </strong>
                        </>
                      )}
                      {batch.data && batch.data.batchCount > 1
                        ? ` الرصيد موزع على ${batch.data.batchCount} دفعات؛ سيتم خصم أي عجز من أقرب انتهاء دون دمج تواريخ الدفعات.`
                        : ""}
                      {" "}يتوقف الترحيل إذا تغير هذا الرصيد في الخادم.
                    </>
                  )}
                  <Button
                    variant="ghost"
                    disabled={
                      !targetReady ||
                      saving ||
                      unknown ||
                      !!result ||
                      batch.isFetching
                    }
                    onClick={() => void batch.refetch()}
                  >
                    إعادة تحميل الرصيد
                  </Button>
                </Notice>
              </div>
            )}
            {mode === "adjustment" && !adjustmentAccess(context) && (
              <Notice tone="warning">
                تسوية الجرد تحتاج صلاحية ترحيل المخزون وصلاحية الترحيل المالي
                معًا.
              </Notice>
            )}
          </div>
          {!result && (
            <div className={mode === "adjustment" ? "form-actions inventory-adjustment-actions" : "form-actions"}>
              <Button
                type="submit"
                disabled={
                  saving ||
                  !allowed ||
                  (!unknown &&
                    (!settings.data?.configured ||
                      (mode === "adjustment" &&
                        (!targetReady ||
                          (!item?.compositionId && !selectedComposition) ||
                          batch.isFetching ||
                          !!batch.error ||
                          batchQuantity === null))))
                }
              >
                {saving
                  ? "جارٍ الترحيل…"
                  : unknown
                    ? "إعادة تأكيد الطلب نفسه"
                    : mode === "transfer"
                      ? "ترحيل المناقلة"
                      : "ترحيل تسوية الجرد"}
              </Button>
              {mode === "adjustment" && (
                <Button type="button" variant="secondary"
                  disabled={saving || unknown || !allowed || !settings.data?.configured ||
                    !targetReady || batch.isFetching || !!batch.error || batchQuantity === null}
                  onClick={() => {
                    if (!item || !fromLocation) return;
                    if (!window.confirm(
                      `تصفير رصيد "${item.name}" في موقع "${fromLocation.name}"؟ سيتم حفظ حركة تسوية الجرد دون تعديل الرف أو أقرب تاريخ انتهاء في كرت الصنف.`,
                    )) return;
                    void save(null, true);
                  }}>
                  تصفير الموقع المحدد
                </Button>
              )}
            </div>
          )}
        </Card>
      </form>
      {navigation}
      </section>
    </>
  );
}
