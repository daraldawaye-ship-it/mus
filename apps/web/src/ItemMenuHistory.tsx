import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { Invoice, ItemCompositionPeers, Page } from "../../../packages/contracts/src/index";
import { stockMovementKindLabels, type StockMovement } from "../../../packages/contracts/src/inventory";
import { formatWorkPanelOperationQuantity, formatWorkPanelMovementQuantity, workPanelStockMovementQuantity, isStockAdjustment, stockMovementOperationReference, signedStockMovementQuantity, workPanelMovementKindLabels, workPanelPurchaseSupplier } from "./stock-movement-display";
import { api } from "./api";
import { Dialog } from "./ui";
import { connectionSnapshot, subscribeConnection } from "./connection-mode";
import { formatMoney } from "./format-money";
import { WorkPanelPurchasePrice, type WorkPanelPurchasePriceAccess } from "./WorkPanelPurchasePrice";
import ScrollableTableCell from "./ScrollableTableCell";
import "./work-panel-alternatives.css";
import { formatStockSaleQuantity } from "./order-draft-quantities";

type ItemMenuView = "movement" | "purchase" | "sale" | "adjustment" | "transfer" | "alternatives";
export type ItemMenuQuickAction = "adjustment" | "transfer" | "memo" | "memo-return";
type HistoryRow = {
  lineId: number;
  documentId: number;
  documentDate: string;
  partyName?: string;
  description?: string;
  createdByName?: string | null;
  enteredNearestExpiryDate?: string | null;
  enteredBatchExpiryDate?: string | null;
  quantityFirstUnit: string;
  unitPriceFirstUnit?: string;
  currencyCode?: string;
};
type HistoryResult = { items: HistoryRow[]; hasMore: boolean };
const actions: { key: ItemMenuView; label: string }[] = [
  { key: "movement", label: "حركة الصنف" },
  { key: "purchase", label: "مشتريات" },
  { key: "sale", label: "مبيعات" },
  { key: "adjustment", label: "تسويات" },
  { key: "transfer", label: "مناقلات" },
  { key: "alternatives", label: "البدائل" },
];

type MovementAmounts = {
  unitPriceFirstUnit: string | null;
  lineValue: string | null;
  invoiceDiscount: string | null;
  invoiceNet: string | null;
};

const movementMoney = (value: string | null | undefined, description: string) => (
  <td className="invoice-item-options-number" title={value != null ? `${description}: ${value}` : description}>
    <ScrollableTableCell><bdi>{formatMoney(value?.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""))}</bdi></ScrollableTableCell>
  </td>
);

function MovementLineHead() {
  return <thead><tr>
    <th scope="col">النوع</th>
    <th scope="col" className="invoice-item-options-number" title="كمية المخزون بالوحدة الأولى؛ قد تشمل البونص المجاني">الكمية</th>
    <th scope="col" className="invoice-item-options-number" title="سعر الصنف بالوحدة الأولى قبل الخصم">السعر</th>
    <th scope="col">التاريخ</th>
    <th scope="col" className="invoice-item-options-number" title="قيمة الكمية المدفوعة للصنف، قبل الخصم ودون البونص">القيمة</th>
    <th scope="col" className="invoice-item-options-number" title="إجمالي خصم الفاتورة كاملة">الخصم</th>
    <th scope="col" className="invoice-item-options-number" title="صافي الفاتورة كاملة بعد الخصم">الصافي</th>
  </tr></thead>;
}

function movementAmountCells(line?: MovementAmounts) {
  return <>
    {movementMoney(line?.lineValue, "قيمة الصنف قبل الخصم")}
    {movementMoney(line?.invoiceDiscount, "خصم الفاتورة")}
    {movementMoney(line?.invoiceNet, "صافي الفاتورة")}
  </>;
}

type MovementInvoiceDetail = MovementAmounts & {
  movementId: number;
  invoiceLineId: number;
  invoiceId: number;
  partyName: string | null;
  purchaseReference?: string | null;
  firstUnitMultiplier: string | null;
};

type StaffDockMovement=MovementAmounts & {
  id:number; kind:"sale"|"sales_return"|"purchase"|"purchase_return"|"adjustment_surplus"|"adjustment_shortage";
  operationId:number|null;
  invoiceId?:number|null; purchaseReference?:string|null;
  documentDate:string;quantitySmallest:string;firstUnitMultiplier:string|null;
};

// An invoice is fetched only on click, through the existing invoice permission check.
function ItemMovementInvoice({userId,companyId,invoiceId,onClose}:{
  userId:number;companyId:number;invoiceId:number;onClose:()=>void;
}) {
  const result=useQuery({
    queryKey:["item-movement-invoice",userId,companyId,invoiceId],
    queryFn:({signal})=>api<{invoice:Invoice}>(`/companies/${companyId}/invoices/${invoiceId}`,{signal}),
    retry:false,
  });
  const invoice=result.data?.invoice;
  return <Dialog open onClose={onClose} title={invoice?`أصناف الفاتورة ${invoice.number}`:"أصناف الفاتورة"}>
    {result.isPending && <p role="status">جارٍ تحميل أصناف الفاتورة…</p>}
    {result.isError && <p role="alert">تعذّر عرض الفاتورة. تحقق من الاتصال وصلاحية عرض الفواتير.</p>}
    {invoice && <div className="invoice-item-options-scroll">
      <table className="invoice-item-options-table" dir="rtl">
        <thead><tr><th scope="col">الصنف</th><th scope="col">الكمية</th><th scope="col">السعر</th></tr></thead>
        <tbody>{invoice.lines.map(line=><tr key={line.id}><td>{line.itemName}</td>
          <td><bdi>{formatMoney(line.quantity)}</bdi> {line.unitName}</td>
          <td><bdi>{formatMoney(line.unitPrice)} {invoice.currencyCode}</bdi></td>
        </tr>)}</tbody>
      </table>
      <Link to={`/companies/${companyId}/invoices/${invoice.id}`} onClick={onClose}>فتح الفاتورة كاملة</Link>
    </div>}
  </Dialog>;
}

function MovementInvoiceTrigger({kind,invoiceId,onOpen}:{
  kind:StockMovement["kind"];invoiceId?:number|null;onOpen:(id:number)=>void;
}) {
  const label=workPanelMovementKindLabels[kind];
  return invoiceId && ["sale","sales_return","purchase","purchase_return"].includes(kind)
    ? <button type="button" className="work-panel-invoice-trigger" title="عرض كل أصناف الفاتورة"
        aria-label={`${label}: عرض كل أصناف الفاتورة`} onClick={()=>onOpen(invoiceId)}>{label}</button>
    : <span>{label}</span>;
}

function StaffWorkPanelMovementTable({rows,beforeFooter,footer,purchaseOnly,onOpenInvoice}:{
  rows:StaffDockMovement[];beforeFooter?:ReactNode;footer?:ReactNode;purchaseOnly:boolean;onOpenInvoice:(id:number)=>void;
}){
  return <div className="invoice-item-options-scroll work-panel-movement-scroll" role="region" tabIndex={0}
    aria-label={purchaseOnly?"جدول مشتريات الصنف":"جدول حركات الصنف"}>
    {!!rows.length&&<table className="invoice-item-options-table invoice-item-history-sales-table work-panel-movement-table work-panel-line-amount-table" dir="rtl">
      <MovementLineHead />
      <tbody>{rows.map(row=>{
        const quantity=workPanelStockMovementQuantity(row.kind,row.quantitySmallest,row.firstUnitMultiplier);
        return <tr key={row.id}>
          <td><ScrollableTableCell><span className="work-panel-movement-kind" data-movement-kind={row.kind}>
            <span className="work-panel-movement-kind-dot" aria-hidden="true" />
            {purchaseOnly && row.purchaseReference && <bdi title="رقم مرجع فاتورة المورد">({row.purchaseReference})</bdi>}
            <MovementInvoiceTrigger kind={row.kind} invoiceId={row.invoiceId} onOpen={onOpenInvoice} />
            {row.operationId!=null&&<bdi title="رقم تسوية المخزون"> #{row.operationId}</bdi>}
          </span></ScrollableTableCell></td>
          <td className="invoice-item-options-number" title={isStockAdjustment(row.kind)?"كمية التسوية بأصغر جزء":quantity.exact??"لا يتوفر معامل تاريخي موثّق للتحويل إلى الوحدة الأولى"}>
            <ScrollableTableCell><bdi dir="ltr" data-work-panel-quantity={quantity.direction}>{quantity.text}</bdi>{isStockAdjustment(row.kind)&&<small> أصغر جزء</small>}</ScrollableTableCell>
          </td>
          {movementMoney(row.unitPriceFirstUnit, "سعر الوحدة الأولى")}
          <td><ScrollableTableCell><bdi dir="ltr">{row.documentDate}</bdi></ScrollableTableCell></td>
          {movementAmountCells(row)}
        </tr>;
      })}</tbody>
    </table>}
    {beforeFooter}
    {footer&&<div className="work-panel-movement-footer">{footer}</div>}
  </div>;
}

function WorkPanelMovementTable({ rows, invoiceDetails, beforeFooter, footer, scrollKey, purchaseOnly, onOpenInvoice }: {
  rows: StockMovement[];
  invoiceDetails: MovementInvoiceDetail[];
  beforeFooter?: ReactNode;
  footer?: ReactNode;
  scrollKey: string;
  purchaseOnly:boolean;
  onOpenInvoice:(id:number)=>void;
}) {
  const viewport=useRef<HTMLDivElement>(null);
  useEffect(()=>{if(viewport.current)viewport.current.scrollTop=0;},[scrollKey]);
  if (!rows.length && !beforeFooter && !footer) return null;
  const invoices = new Map(invoiceDetails.map(detail => [detail.movementId, detail]));
  return (
    <div ref={viewport} className="invoice-item-options-scroll work-panel-movement-scroll" role="region" tabIndex={0}
      aria-label="جدول حركات الصنف">
      {rows.length > 0 && <table className="invoice-item-options-table invoice-item-history-sales-table work-panel-movement-table work-panel-line-amount-table" dir="rtl">
        <MovementLineHead />
        <tbody>{rows.map(row => {
          const detail = invoices.get(row.id);
          const invoice = detail?.invoiceLineId === row.invoiceLineId && detail?.invoiceId === row.invoiceId ? detail : undefined;
          const quantity = workPanelStockMovementQuantity(row.kind,row.quantitySmallest, invoice?.firstUnitMultiplier);
          const purchase = row.kind === "purchase" || row.kind === "purchase_return";
          const sale = row.kind === "sale" || row.kind === "sales_return";
          const counterparty = purchase ? (invoice?.partyName?.trim() || workPanelPurchaseSupplier(row)) :
            sale ? invoice?.partyName?.trim() : null;
          const reference = !row.invoiceId ? stockMovementOperationReference(row) : null;
          const details = [purchaseOnly ? invoice?.purchaseReference : null, counterparty, row.createdByName, row.doctorName, row.notes]
            .flatMap(value => value?.trim() ? [value.trim().replace(/\s+/g, " ")] : []);
          return (
            <Fragment key={row.id}>
              <tr>
                <td title={stockMovementKindLabels[row.kind]}>
                  <ScrollableTableCell><span className="work-panel-movement-kind" data-movement-kind={row.kind}>
                    <span className="work-panel-movement-kind-dot" aria-hidden="true" />
                    <MovementInvoiceTrigger kind={row.kind} invoiceId={row.invoiceId} onOpen={onOpenInvoice} />
                  </span></ScrollableTableCell>
                </td>
                <td className="invoice-item-options-number" title={isStockAdjustment(row.kind)?"كمية التسوية بأصغر جزء":quantity.exact ?? "لا يتوفر معامل تاريخي موثّق للتحويل إلى الوحدة الأولى"}>
                  <ScrollableTableCell><bdi dir="ltr" data-work-panel-quantity={quantity.direction}>{quantity.text}</bdi>{isStockAdjustment(row.kind)&&<small> أصغر جزء</small>}</ScrollableTableCell>
                </td>
                {movementMoney(invoice?.unitPriceFirstUnit, "سعر الوحدة الأولى")}
                <td title={row.documentDate}><ScrollableTableCell><bdi dir="ltr">{row.documentDate}</bdi></ScrollableTableCell></td>
                {movementAmountCells(invoice)}
              </tr>
              <tr className="invoice-item-history-details-row">
                <td colSpan={7}>
                  <ScrollableTableCell className="work-panel-movement-details">
                    <span className="work-panel-movement-detail-line">
                      {reference && <bdi>{reference}</bdi>}
                      {details.map((value, index) => <bdi key={index} dir="auto">({value})</bdi>)}
                      {!reference && details.length === 0 && "—"}
                    </span>
                  </ScrollableTableCell>
                </td>
              </tr>
            </Fragment>
          );
        })}</tbody>
      </table>}
      {beforeFooter}
      {footer && <div className="work-panel-movement-footer">{footer}</div>}
    </div>
  );
}

function WorkPanelAlternativesTable({result}:{result:ItemCompositionPeers}) {
  if (!result.peers.length) return null;
  return <div className="invoice-item-options-scroll work-panel-movement-scroll work-panel-alternatives-scroll" tabIndex={0} role="region" aria-label="جدول بدائل الصنف">
    <table dir="rtl">
      <thead><tr><th scope="col">البدائل</th><th scope="col">الكمية</th><th scope="col" aria-label="صافي الكمية المباعة في شهر">المباع</th></tr></thead>
      <tbody>{result.peers.map(peer=>{
        const quantity = result.canViewStock && peer.stockAvailableSmallest != null
          && Number.isSafeInteger(peer.factor2) && peer.factor2>0
          && Number.isSafeInteger(peer.factor3) && peer.factor3>0
          ? formatWorkPanelMovementQuantity(
              peer.stockAvailableSmallest,(BigInt(peer.factor2)*BigInt(peer.factor3)).toString(),
            ).text.replace(/^\+/,"")
          : "—";
        return <tr key={peer.id}>
          <td><span title={peer.name} dir="auto">{peer.name}</span></td>
          <td><bdi dir="ltr">{quantity}</bdi></td>
          <td><bdi dir="ltr">{result.canViewMonthlySales?formatStockSaleQuantity(peer.saleQuantityMonth):"—"}</bdi></td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}

function WorkPanelOperationsTable({rows, label, footer, showAdjustmentDetails}: {
  rows: HistoryRow[]; label: string; footer?: ReactNode; showAdjustmentDetails: boolean;
}) {
  return <div className="invoice-item-options-scroll work-panel-movement-scroll" role="region" tabIndex={0}
    aria-label={label}>
    {!!rows.length && <table className="invoice-item-options-table invoice-item-history-sales-table work-panel-movement-table" dir="rtl">
      <thead><tr><th scope="col">{label}</th><th scope="col">الكمية</th><th scope="col">التاريخ</th>
        {showAdjustmentDetails && <><th scope="col">المنشئ</th><th scope="col">تاريخ الانتهاء</th></>}
      </tr></thead>
      <tbody>{rows.map(row => {
        const quantity = Number(row.quantityFirstUnit);
        return <tr key={row.lineId}>
          <td><ScrollableTableCell>{row.description || "—"}</ScrollableTableCell></td>
          <td className="invoice-item-options-number"><ScrollableTableCell><bdi dir="ltr"
            data-work-panel-quantity={quantity > 0 ? "positive" : quantity < 0 ? "negative" : "zero"}>
            {showAdjustmentDetails ? formatWorkPanelOperationQuantity(row.quantityFirstUnit) : row.quantityFirstUnit}
          </bdi></ScrollableTableCell></td>
          <td><ScrollableTableCell><bdi dir="ltr">{row.documentDate}</bdi></ScrollableTableCell></td>
          {showAdjustmentDetails && <>
            <td><ScrollableTableCell>{row.createdByName || "—"}</ScrollableTableCell></td>
            <td><ScrollableTableCell>
              <bdi dir="ltr">{row.enteredNearestExpiryDate || row.enteredBatchExpiryDate || "—"}</bdi>
              {row.enteredNearestExpiryDate && row.enteredBatchExpiryDate && row.enteredNearestExpiryDate !== row.enteredBatchExpiryDate &&
                <> (الدفعة: <bdi dir="ltr">{row.enteredBatchExpiryDate}</bdi>)</>}
            </ScrollableTableCell></td>
          </>}
        </tr>;
      })}</tbody>
    </table>}
    {footer && <div className="work-panel-movement-footer">{footer}</div>}
  </div>;
}

/** Reuses the existing item reports in the menu or as a fixed work-panel view. */
export function ItemMenuHistory({
  userId, companyId, itemId, itemName, resetKey = 0, fixedView, hideHeading = false, workPanelMovement = false, purchaseOnly = false, staffDockMovement=false, purchasePriceAccess,
  onEditItem = () => {}, onOpenComposition = () => {}, onQuickAction = () => {},
  canCreateMemo = false, canViewItemCompositions = false,
}: {
  userId: number;
  companyId: number;
  itemId: number | null;
  itemName: string | null;
  resetKey?: number;
  fixedView?: "movement" | "alternatives" | "adjustment" | "transfer";
  hideHeading?: boolean;
  workPanelMovement?: boolean;
  purchaseOnly?: boolean;
  staffDockMovement?:boolean;
  purchasePriceAccess?: WorkPanelPurchasePriceAccess;
  onEditItem?: (itemId: number) => void;
  onOpenComposition?: (compositionId: number) => void;
  onQuickAction?: (action: ItemMenuQuickAction, itemId: number, itemName: string) => void;
  canCreateMemo?: boolean;
  canViewItemCompositions?: boolean;
}) {
  const [previewInvoiceId,setPreviewInvoiceId]=useState<number|null>(null);
  useEffect(()=>setPreviewInvoiceId(null),[companyId,itemId,resetKey,fixedView,purchaseOnly]);
  const [selectedView, setView] = useState<ItemMenuView | null>(null);
  const view = fixedView ?? selectedView;
  const [page, setPage] = useState(1);
  const [movementFrom, setMovementFrom] = useState("");
  const [movementTo, setMovementTo] = useState("");
  useEffect(() => { setView(null); setPage(1); }, [resetKey]);
  useEffect(() => { setPage(1); }, [itemId, view]);

  // The linked composition is read from the selected item card, never guessed
  // from its name. Only offer the shortcut to users permitted to view compositions.
  const itemCard = useQuery<{item: {id: number; compositionId: number | null}}>({
    queryKey: ["avatar-item-composition-link", userId, companyId, itemId],
    queryFn: ({signal}) => api<{item: {id: number; compositionId: number | null}}>(
      `/companies/${companyId}/items/${itemId}`, {signal}),
    enabled: !!itemId && canViewItemCompositions && !fixedView,
    staleTime: 30_000,
  });
  const compositionId = itemCard.data?.item.id === itemId
    ? itemCard.data.item.compositionId : null;

  const inlineOperations = fixedView === "adjustment" || fixedView === "transfer";
  const showAdjustmentDetails = fixedView === "adjustment";
  const operationLabel = fixedView === "adjustment" ? "التسويات" : "المناقلات";
  const operationFrom = inlineOperations ? movementFrom : "";
  const operationTo = inlineOperations ? movementTo : "";
  const invalidOperationDates = !!operationFrom && !!operationTo && operationFrom > operationTo;
  const history = useQuery<HistoryResult>({
    queryKey: ["avatar-item-history", userId, companyId, itemId, view, page, ...(inlineOperations ? [operationFrom, operationTo, showAdjustmentDetails] : [])],
    queryFn: ({ signal }) => api<HistoryResult>(
      `/companies/${companyId}/item-history/${itemId}?${new URLSearchParams({
        type: view!, page: String(page), pageSize: "10",
        ...(showAdjustmentDetails ? {includeAdjustmentDetails: "1"} : {}),
        ...(operationFrom ? {dateFrom: operationFrom} : {}),
        ...(operationTo ? {dateTo: operationTo} : {}),
      })}`, { signal }),
    enabled: !!itemId && !!view && view !== "alternatives" && view !== "movement" && !invalidOperationDates,
    staleTime: 10000,
  });
  const connection = useSyncExternalStore(subscribeConnection, connectionSnapshot);
  const includeMovementNotes = !staffDockMovement && workPanelMovement && connection === "online";
  const movementDateFrom = workPanelMovement ? movementFrom : "";
  const movementDateTo = workPanelMovement ? movementTo : "";
  const invalidMovementDates = !!movementDateFrom && !!movementDateTo && movementDateFrom > movementDateTo;
  const movements = useQuery<Page<StockMovement>>({
    queryKey: ["avatar-item-stock-movements", userId, companyId, itemId, page, includeMovementNotes, movementDateFrom, movementDateTo, purchaseOnly],
    queryFn: ({signal})=>api<Page<StockMovement>>(
      `/companies/${companyId}/stock-movements?${new URLSearchParams({
        itemId: String(itemId), page: String(page), pageSize: "10",
        sort: "documentDate:desc,id:desc",
        ...(includeMovementNotes ? { includeNotes: "1" } : {}),
        ...(purchaseOnly ? { purchaseOnly: "1" } : {}),
        ...(movementDateFrom ? { dateFrom: movementDateFrom } : {}),
        ...(movementDateTo ? { dateTo: movementDateTo } : {}),
      })}`, {signal}),
    enabled: !staffDockMovement && !!itemId && view === "movement" && !invalidMovementDates,
    staleTime: 10000,
  });
  const staffMovement=useQuery<{items:StaffDockMovement[];hasMore:boolean}>({
    queryKey:["staff-work-panel-movement",userId,companyId,itemId,page,purchaseOnly,movementDateFrom,movementDateTo],
    queryFn:({signal})=>api(`/companies/${companyId}/work-panel-items/${itemId}/movements?${new URLSearchParams({
      page:String(page),...(purchaseOnly?{purchaseOnly:"1"}:{}),
      ...(movementDateFrom?{dateFrom:movementDateFrom}:{}),...(movementDateTo?{dateTo:movementDateTo}:{}),
    })}`,{signal}),
    enabled:staffDockMovement&&!!itemId&&view==="movement"&&!invalidMovementDates,
    staleTime:10_000,gcTime:0,retry:false,
  });
  const movementState=staffDockMovement?staffMovement:movements;
  const invoiceMovementIds = !staffDockMovement && workPanelMovement && view === "movement"
    ? (movements.data?.items ?? [])
      .filter(row => row.invoiceId && row.invoiceLineId &&
        ["purchase", "purchase_return", "sale", "sales_return"].includes(row.kind))
      .map(row => row.id).join(",")
    : "";
  const movementInvoices = useQuery<{ items: MovementInvoiceDetail[] }>({
    queryKey: ["work-panel-movement-invoices", userId, companyId, itemId, invoiceMovementIds],
    queryFn: ({signal}) => api<{items: MovementInvoiceDetail[]}>(
      `/companies/${companyId}/item-history/${itemId}/movement-invoices?movementIds=${invoiceMovementIds}`, {signal}),
    enabled: !!itemId && !!invoiceMovementIds,
    staleTime: 10000,
    retry: false,
  });
  const alternatives = useQuery<{ peers: ItemCompositionPeers }>({
    queryKey: ["avatar-item-alternatives", userId, companyId, itemId, page, fixedView === "alternatives"],
    queryFn: ({ signal }) => api<{ peers: ItemCompositionPeers }>(
      `/companies/${companyId}/items/${itemId}/composition-peers?page=${page}&pageSize=10${fixedView==="alternatives"?"&workPanel=1":""}`,
      { signal }),
    enabled: !!itemId && view === "alternatives",
    staleTime: 10000,
  });

  if (!view) {
    return (
      <div className="user-menu-grid user-menu-item-actions" aria-label="خيارات الصنف">
        {actions.map(action => (
          <button type="button" key={action.key} className="user-menu-tile" data-operator-action="entity.open" data-operator-detail={`menu.item.${action.key}`}
            onClick={() => { setPage(1); setView(action.key); }}>
            <span>{action.label}</span>
          </button>
        ))}
        <button type="button" className="user-menu-tile"
          disabled={!itemId}
          data-operator-action="entity.open" data-operator-detail="menu.item.card"
          title={itemId ? `فتح كرت الصنف: ${itemName ?? ""}` : "اختر صنفًا من البحث أولًا"}
          onClick={() => { if (itemId) onEditItem(itemId); }}>
          <span>كرت الصنف</span>
        </button>
        {canViewItemCompositions && !!compositionId && (
          <button type="button" className="user-menu-tile"
            data-operator-action="entity.open" data-operator-detail="menu.item.composition-card"
            title={`فتح كرت تركيب الصنف: ${itemName ?? ""}`}
            onClick={() => onOpenComposition(compositionId)}>
            <span>كرت تركيب الصنف</span>
          </button>
        )}
        {([
          ["adjustment", "تسوية الصنف"],
          ["transfer", "مناقلة الصنف"],
          ["memo", "إرسال مذكرة بالصنف"],
          ["memo-return", "إرسال مذكرة مرتجع"],
        ] as const).map(([key,label]) => (
          <button type="button" className="user-menu-tile" key={key} data-operator-action="entity.open" data-operator-detail={`menu.item.${key}`}
            disabled={!itemId || (key.startsWith("memo") && !canCreateMemo)}
            title={!itemId ? "اختر صنفًا من البحث أولًا" :
              key.startsWith("memo") && !canCreateMemo ? "ليست لديك صلاحية إنشاء المذكرات" :
              `${label}: ${itemName ?? ""}`}
            onClick={() => {if(itemId)onQuickAction(key,itemId,itemName??`#${itemId}`);}}>
            <span>{label}</span>
          </button>
        ))}

      </div>
    );
  }

  const selectedLabel = fixedView === "alternatives"
    ? "بدائل الصنف" : actions.find(action => action.key === view)?.label;
  const isAlternatives = view === "alternatives";
  const dockAlternatives = fixedView === "alternatives";
  const isMovement = view === "movement";
  const isInvoice = view === "purchase" || view === "sale";
  const waiting = isAlternatives ? alternatives.isPending :
    isMovement ? movementState.isPending : history.isPending;
  const failed = isAlternatives ? alternatives.isError :
    isMovement ? movementState.isError : history.isError;
  const peers = alternatives.data?.peers;
  const rows = isAlternatives ? peers?.peers :
    isMovement ? movementState.data?.items : history.data?.items;
  const hasMore = isAlternatives
    ? !!peers && page * peers.pageSize < peers.total
    : isMovement
      ? staffDockMovement?!!staffMovement.data?.hasMore:!!movements.data && page * movements.data.pageSize < movements.data.total
      : !!history.data?.hasMore;
  const fetching = isAlternatives ? alternatives.isFetching :
    isMovement ? movementState.isFetching : history.isFetching;
  const inlineMovement = isMovement && workPanelMovement;
  const purchasePrice = inlineMovement && purchaseOnly && itemId && purchasePriceAccess ?
    <WorkPanelPurchasePrice key={`${userId}:${companyId}:${itemId}`} userId={userId} companyId={companyId}
      itemId={itemId} {...purchasePriceAccess} /> : null;
  const controls = (<>
    {isMovement && !staffDockMovement && !purchaseOnly && itemId && !waiting && !failed && (
      <Link to={`/companies/${companyId}/stock-movements?itemId=${itemId}`}
        className="user-menu-item-history-more">عرض جميع حركات الصنف</Link>
    )}
    {(page > 1 || hasMore) && !waiting && !failed && (
      <div className="user-menu-item-history-pager">
        {fixedView && page > 1 && (
          <button type="button" data-operator-action="entity.open" data-operator-detail="menu.previous" disabled={fetching} onClick={() => setPage(p => p - 1)}>
            السابق
          </button>
        )}
        <span>الصفحة {page}</span>
        {hasMore && (
          <button type="button" data-operator-action="entity.open" data-operator-detail="menu.next" disabled={fetching} onClick={() => setPage(p => p + 1)}>
            المزيد
          </button>
        )}
      </div>
    )}
  </>);
  return (
    <div className="user-menu-item-history" aria-live="polite">
      {!hideHeading && !dockAlternatives && !inlineOperations && (
        <div className="user-menu-item-history-heading">
          <strong>{selectedLabel}</strong>
          <span title={itemName ?? undefined}>{itemName}</span>
        </div>
      )}
      {!itemId ? <p className="user-menu-entity-hint">اختر صنفًا من البحث أولًا.</p> : (
        <>
          {((isMovement && invalidMovementDates) || invalidOperationDates) &&
            <p className="user-menu-entity-hint" role="alert">بداية الفترة يجب ألا تكون بعد نهايتها.</p>}
          {waiting && !(isMovement && invalidMovementDates) && !invalidOperationDates &&
            <p className="user-menu-entity-hint">جارٍ تحميل الحركات…</p>}
          {failed && <p className="user-menu-entity-hint">{staffDockMovement?"تعذّر تحميل حركة الصنف. أعد المحاولة.":"تعذر تحميل البيانات؛ تحقق من صلاحيات عرض الفواتير أو المخزون أو الأصناف."}</p>}
          {isAlternatives && peers && !peers.composition &&
            <p className="user-menu-entity-hint">لا يوجد تركيب مرتبط بهذا الصنف.</p>}
          {isAlternatives && peers?.composition && (!dockAlternatives || peers.relation !== "sameComposition") && (
            <p className="user-menu-entity-hint">
              {peers.relation === "identicalAlternative" ? "بدائل مطابقة بحسب كرت التركيب" :
               peers.relation === "nonInterchangeable" ? "تنبيه: غير قابلة للتبديل" :
               "أصناف تشترك في التركيب دون اعتماد التبديل"}
            </p>
          )}
          {!waiting && !failed && rows?.length === 0 &&
            <p className="user-menu-entity-hint">لا توجد نتائج لهذا الصنف.</p>}
          {isAlternatives ? (dockAlternatives
            ? (!failed && peers && <WorkPanelAlternativesTable result={peers} />)
            : peers?.peers.map(peer => (
            <div key={peer.id} className="user-menu-item-history-row">
              <strong title={peer.name}>{peer.name}</strong>
              <div className="user-menu-item-history-meta">
                <span>{peer.code}</span>
                {peers.canViewStock && peer.stockSmallest !== null &&
                  <span>الرصيد: <bdi>{peer.stockSmallest}</bdi> {peer.smallestUnitName}</span>}
              </div>
            </div>
          ))) : isMovement && workPanelMovement ? (
            <>
            {previewInvoiceId!==null && <ItemMovementInvoice key={`${companyId}:${previewInvoiceId}`} userId={userId} companyId={companyId} invoiceId={previewInvoiceId} onClose={()=>setPreviewInvoiceId(null)} />}
            {staffDockMovement ? <StaffWorkPanelMovementTable rows={failed?[]:staffMovement.data?.items??[]} purchaseOnly={purchaseOnly}
              beforeFooter={purchasePrice} footer={!waiting&&!failed?controls:undefined} onOpenInvoice={setPreviewInvoiceId} /> :
            <WorkPanelMovementTable scrollKey={`${itemId}:${page}:${movementDateFrom}:${movementDateTo}`} beforeFooter={purchasePrice}
              rows={movements.data?.items ?? []} invoiceDetails={movementInvoices.data?.items ?? []}
              footer={!waiting && !failed ? controls : undefined} purchaseOnly={purchaseOnly} onOpenInvoice={setPreviewInvoiceId} />}
            </>
          ) : inlineOperations ? (
            !invalidOperationDates && !waiting && !failed &&
              <WorkPanelOperationsTable rows={history.data?.items ?? []} label={operationLabel} footer={controls} showAdjustmentDetails={showAdjustmentDetails} />
          ) : isMovement ? movements.data?.items.map(row => (
            <div key={row.id} className="user-menu-item-history-row">
              <div className="user-menu-item-history-meta">
                <span dir="ltr">{row.documentDate}</span>
                <strong>{stockMovementKindLabels[row.kind]}</strong>
                <span>الكمية (أصغر جزء): <bdi dir="ltr">{signedStockMovementQuantity(row.quantitySmallest)}</bdi></span>
              </div>
              <div className="user-menu-item-history-meta">
                <span title={row.locationName}>{row.locationName}</span>
                <span>{row.invoiceId ? `فاتورة ${row.invoiceId}` :
                  stockMovementOperationReference(row) ?? "حركة مخزون"}</span>
              </div>
            </div>
          )) : history.data?.items.map(row => (
            <div key={row.lineId} className="user-menu-item-history-row">
              <div className="user-menu-item-history-meta">
                <span dir="ltr">{row.documentDate}</span>
                <span>الكمية (و1): <bdi>{row.quantityFirstUnit}</bdi></span>
              </div>
              <div className="user-menu-item-history-meta">
                <span title={isInvoice ? row.partyName : row.description}>
                  {isInvoice ? (row.partyName || "غير محدد") : (row.description || "—")}
                </span>
                {isInvoice && <span>السعر: <bdi>{row.unitPriceFirstUnit ?? "—"}</bdi> {row.currencyCode || ""}</span>}
              </div>
            </div>
          ))}
          {(inlineMovement || inlineOperations) && (
            <div className="work-panel-movement-date-filters work-panel-date-range" role="group" aria-label={inlineOperations ? `فترة ${operationLabel}` : purchaseOnly ? "فترة مشتريات الصنف" : "فترة حركة الصنف"}>
              <label>من
                <input type="date" aria-label="بداية فترة حركة الصنف" value={movementFrom} onChange={event => {
                  setMovementFrom(event.currentTarget.value);
                  setPage(1);
                }} />
              </label>
              <label>إلى
                <input type="date" aria-label="نهاية فترة حركة الصنف" value={movementTo} onChange={event => {
                  setMovementTo(event.currentTarget.value);
                  setPage(1);
                }} />
              </label>
            </div>
          )}
          {!inlineMovement && !inlineOperations && controls}
        </>
      )}
    </div>
  );
}
