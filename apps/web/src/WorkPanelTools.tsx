import {DockAccountTools} from "./DockAccountTools";
import {dockAccountAccess} from "./dock-card-access";
import {useDockTableSelection} from "./DockTableContext";
import { WorkPanelUserSearch } from "./WorkPanelUserSearch";
import { WorkPanelPageSearch } from "./WorkPanelPageSearch";
import { InvoiceSideOverview } from "./InvoiceSideOverview";
import type { PageEntry } from "../../../packages/contracts/src/index";
import { Fragment, lazy, Suspense, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { CompanyContext, Item, User } from "../../../packages/contracts/src/index";
import { EntityMenuSearch } from "./EntityMenuSearch";
import { WorkPanelCompactCard } from "./WorkPanelCompactCard";
import { ItemMenuHistory } from "./ItemMenuHistory";
import { invoiceItemActionLabels,type InvoiceItemAction } from "./InvoiceItemActionsDropdown";
import { WorkPanelItemRail } from "./WorkPanelItemRails";
import { InvoiceItemCompositionEditor } from "./InvoiceItemCompositionActions";
import { canEditInvoiceItemComposition,exactInvoiceItemCompositionId } from "./invoice-item-composition-access";
import { openItemCardSheet } from "./ItemCardBottomSheetHost";
import { api, sessionRequiresLogin, useScopeGuard } from "./api";
import { connectionSnapshot, isOfflineNow, subscribeConnection } from "./connection-mode";
import { dockDataReads, dockItemViewOptions, type DockItemView } from "./dock-container-access";
import { errorMessage, moduleAccess } from "./phase2";
import { Notice } from "./ui";
import { canSubmitStaffWorkPanelPublicRequest } from "../../../packages/contracts/src/work-panel-public-requests";
import { workPanelItemActionAccess } from "./work-panel-item-action-access";

const MarketDockTools = lazy(() => import("./MarketDockTools"));
const AdjustItem = lazy(() => import("./InvoiceItemActionSheets").then(module => ({ default: module.InvoiceItemAdjustmentSheet })));
const TransferItem = lazy(() => import("./InvoiceItemActionSheets").then(module => ({ default: module.InvoiceItemTransferSheet })));
const ReportItem = lazy(() => import("./InvoiceItemActionSheets").then(module => ({ default: module.InvoiceItemReportSheet })));

/** Company-scoped tools reuse the same recent selection and reports as the menu. */
export function WorkPanelTools({user,context,showItemTools,showAccountSearch,showPageSearch,showPrivateNotes,pageEntries,pagesLoading,pagesError,currentPageLabel,currentPageRoute}:{
  user:User; context?:CompanyContext; showItemTools:boolean; showAccountSearch:boolean; showPageSearch:boolean; showPrivateNotes:boolean;
  pageEntries?:PageEntry[]; pagesLoading:boolean; pagesError:boolean; currentPageLabel:string; currentPageRoute:string;
}) {
  const companyId = context?.company.id ?? null;
  const marketAdmin=!!user.owner && !user.archived && !user.suspended && /^\/medicine-market\/admin\/items\/?(?:\?|$)/.test(currentPageRoute);
  const dockSelection=useDockTableSelection();
  const [views, setViews] = useState<DockItemView[]>([]);
  const [editingComposition,setEditingComposition]=useState<number|null>(null);
  const [active, setActive] = useState<{ action: "adjust" | "transfer" | "report"; id: number; name: string } | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; message: string; memoId?: number } | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [checkingComposition,setCheckingComposition]=useState<number|null>(null);
  const selectedItemId=useRef<number|null>(null);
  const pendingComposition=useRef<{id:number}|null>(null);
  const initiatingRequest = useRef(false);
  const guard = useScopeGuard(`work-panel-actions:${user.id}:${companyId ?? "none"}`);
  const online = useSyncExternalStore(subscribeConnection, connectionSnapshot) === "online" &&
    !sessionRequiresLogin();
  const client = useQueryClient();
  const pages=pagesError?undefined:pageEntries;
  const reads=dockDataReads(context,pages);
  const staffItemDock=showItemTools&&!user.owner&&!!companyId;
  const itemViews=dockItemViewOptions(reads,staffItemDock);
  const accountAccess=dockAccountAccess(context,pages);
  const canEditAccount=!!context&&accountAccess.card&&moduleAccess(context,"accounts",true);
  const access = workPanelItemActionAccess(context,pages);
  const standardPublicRequest = access["public-request"];
  const staffPublicRequest = staffItemDock &&
    canSubmitStaffWorkPanelPublicRequest(companyId,user,context?.employee) &&
    pages?.find(page => page.key === "company.public-requests")?.enabled !== false;
  const publicRequestAvailable = standardPublicRequest || staffPublicRequest;
  const itemOptionsPage = pages?.find(page => page.key === "company.item-options-list");
  // Match the existing order stop action: authorized item-card readers who can edit the item list.
  const canStopOrder = reads.card && !!itemOptionsPage?.enabled && !!itemOptionsPage.actionAccess.edit;
  const canEditComposition=canEditInvoiceItemComposition(context,pages);

  function refreshInventory(itemId: number) {
    for (const key of [
      ["avatar-item-stock-movements", user.id, companyId, itemId],
      ["avatar-item-history", user.id, companyId, itemId],
      ["work-panel-movement-invoices", user.id, companyId, itemId],
      ["staff-work-panel-movement",user.id,companyId,itemId],
      ["avatar-item-alternatives", user.id, companyId, itemId],
      ["inventory", user.id, companyId],
      ["sale-stock-preview", user.id, companyId],
    ]) void client.invalidateQueries({ queryKey: key });
  }

  async function publicRequest(item: { id: number; name: string }, scopedCompanyId: number) {
    if (initiatingRequest.current) return;
    initiatingRequest.current = true;
    setRequesting(true);
    try {
      const result = await api<{ added: boolean; pointsAwarded: string }>(
        `/companies/${scopedCompanyId}/${standardPublicRequest ? "public-requests" : "work-panel-public-requests"}`,
        { method: "POST", body: { itemId: item.id }, signal: guard.signal },
      );
      if (!guard.isCurrent()) return;
      setNotice({
        tone: "success", message: result.added
          ? `تم تسجيل طلب الجمهور: ${item.name}${BigInt(result.pointsAwarded)>0n ? ` (+${result.pointsAwarded} نقطة)` : ""}.`
          : "طلب الجمهور لهذا الصنف مسجل مسبقًا اليوم بواسطتك؛ لم يُكرر ولم تُحتسب نقاط.",
      });
      if (result.added) {
        void client.invalidateQueries({ queryKey: ["public-requests", user.id, scopedCompanyId] });
        void client.invalidateQueries({ queryKey: ["wallet-summary", user.id, scopedCompanyId] });
      }
    } catch (cause) {
      if (guard.isCurrent()) setNotice({ tone: "error", message: errorMessage(cause) });
    } finally {
      initiatingRequest.current = false;
      if (guard.isCurrent()) setRequesting(false);
    }
  }

  function openAction(action: InvoiceItemAction, item: { id: number; name: string }) {
    if (!companyId || !(action === "public-request" ? publicRequestAvailable : access[action]) || !guard.isCurrent() || isOfflineNow() || sessionRequiresLogin()) return;
    setNotice(null);
    if (action === "edit") openItemCardSheet(companyId, item.id);
    else if (action === "public-request") void publicRequest(item, companyId);
    else setActive({ action, id: item.id, name: item.name });
  }

  async function openCompositionForItem(scopedCompanyId:number,itemId:number){
    if(!canEditComposition||!guard.isCurrent()||isOfflineNow()||sessionRequiresLogin()||pendingComposition.current?.id===itemId)return;
    const operation={id:itemId};
    pendingComposition.current=operation;
    setCheckingComposition(itemId);
    setNotice(null);
    const isCurrent=()=>guard.isCurrent()&&selectedItemId.current===itemId&&pendingComposition.current===operation;
    try{
      const result=await api<{item:Item}>(`/companies/${scopedCompanyId}/items/${itemId}`,{signal:guard.signal});
      if(!isCurrent()||isOfflineNow()||sessionRequiresLogin())return;
      const id=exactInvoiceItemCompositionId(result.item,scopedCompanyId,itemId);
      if(id!==null)setEditingComposition(id);
      else setNotice({tone:"error",message:"لا يوجد تركيب مرتبط بالصنف."});
    }catch(cause){
      if(isCurrent())setNotice({tone:"error",message:errorMessage(cause)});
    }finally{
      if(pendingComposition.current===operation){
        pendingComposition.current=null;
        if(guard.isCurrent())setCheckingComposition(null);
      }
    }
  }

  return (
    <div className="work-panel-tools">
      {showItemTools&&<><section className="work-panel-tool-card work-panel-item-container" aria-label="حاوية الصنف">
        <div className="work-panel-item-body">
          {reads.item||staffItemDock ? <EntityMenuSearch user={user} companyId={companyId} kind="item" staffDockLookup={staffItemDock?(reads.item?"fallback":"limited"):undefined} floatingResults fieldLabel="بحث عن صنف" dockSelection={dockSelection.item}
            renderSelection={selected => {
              selectedItemId.current=selected?.id??null;
              const disabled=!selected||!companyId||!online;
              return <>
                <div className="work-panel-item-rails">
                  <WorkPanelItemRail label="خيارات الصنف" variant="glossy">
                    {(["public-request","edit","adjust","transfer","report"] as const).map(action=><Fragment key={action}>
                      <button type="button"
                        disabled={disabled||!(action==="public-request"?publicRequestAvailable&&!requesting:access[action])}
                        onClick={()=>{if(selected)openAction(action,selected);}}>{invoiceItemActionLabels[action]}</button>
                      {action==="edit"&&<button type="button" disabled={disabled||!canEditComposition||checkingComposition===selected?.id}
                        onClick={()=>{if(selected&&companyId)void openCompositionForItem(companyId,selected.id);}}>
                        {checkingComposition===selected?.id?"جارٍ التحقق…":"تعديل كرت التركيب"}
                      </button>}
                    </Fragment>)}
                  </WorkPanelItemRail>
                  <WorkPanelItemRail label="إجراءات عرض الصنف" variant="connected">
                    {itemViews.map(view=><button type="button" key={view.key} aria-pressed={views.includes(view.key)}
                      disabled={!selected||!view.available} title={!view.available?"لا يتوفر إذن العرض":undefined}
                      onClick={()=>setViews(previous=>previous.includes(view.key)
                        ?previous.filter(value=>value!==view.key):[...previous,view.key])}>{view.label}</button>)}
                  </WorkPanelItemRail>
                </div>
                {!!companyId && !!selected && itemViews.filter(view => views.includes(view.key) && view.available).map(view => (
                  <div className="work-panel-item-report" key={`${companyId}:${selected?.id ?? "none"}:${view.key}`}>
                    {view.key==="card" ? selected && reads.card && (
                      <WorkPanelCompactCard userId={user.id} companyId={companyId} itemId={selected.id}
                        canEdit={access.edit} canStopOrder={canStopOrder} online={online} />
                    ) : <ItemMenuHistory userId={user.id} companyId={companyId}
                      itemId={selected?.id ?? null} itemName={selected?.name ?? null} fixedView={view.key==="purchases"?"movement":view.key}
                      hideHeading={view.key === "movement" || view.key === "purchases"}
                      workPanelMovement={view.key === "movement" || view.key === "purchases"}
                      purchaseOnly={view.key === "purchases"}
                      purchasePriceAccess={view.key==="purchases"&&reads.card?{
                        canEdit:access.edit,online,saveScope:guard,
                        onDetachedSaveError:message=>{if(guard.isCurrent())setNotice({tone:"error",message});},
                      }:undefined}
                      staffDockMovement={staffItemDock&&((view.key==="movement"&&!reads.movement)||(view.key==="purchases"&&!reads.purchases))} />}
                  </div>
                ))}
              </>;
            }} /> : <Notice>البحث عن الأصناف يحتاج صلاحية عرض الأصناف أو المخزون أو الفواتير.</Notice>}
        </div>
      </section>
      {notice && <Notice tone={notice.tone}>{notice.message} {notice.memoId && companyId &&
        <Link to={`/companies/${companyId}/memos/${notice.memoId}`}>فتح التقرير</Link>}</Notice>}
      {editingComposition!==null&&context&&canEditComposition&&
        <InvoiceItemCompositionEditor context={context} userId={user.id} compositionId={editingComposition}
          onClose={()=>setEditingComposition(null)} />}
      {active && context && <Suspense fallback={<Notice>جارٍ فتح العملية…</Notice>}>
        {active.action === "adjust" && <AdjustItem context={context} itemId={active.id}
          onClose={() => setActive(null)} onSaved={refreshInventory} />}
        {active.action === "transfer" && <TransferItem context={context} itemId={active.id}
          onClose={() => setActive(null)} onPosted={() => refreshInventory(active.id)} />}
        {active.action === "report" && <ReportItem context={context} itemId={active.id} itemName={active.name} chooseNotificationType
          onClose={() => setActive(null)} onCreated={memoId => {
            setActive(null);
            setNotice({ tone: "success", message: "تم إرسال التقرير المرتبط بالصنف.", memoId });
          }} />}
      </Suspense>}</>}
      {showAccountSearch&&<section className="work-panel-tool-card work-panel-account-container" aria-label="حاوية الحساب">
        {reads.account ? <EntityMenuSearch user={user} companyId={companyId} kind="account" floatingResults accountLookup={reads.statementOnlyAccountSearch?"ledger":undefined} fieldLabel="بحث عن حساب" dockSelection={dockSelection.account} renderSelection={(selected)=>companyId ?
          <DockAccountTools key={`${user.id}:${companyId}:${selected?.id??0}:${accountAccess.card}:${accountAccess.ledger}:${canEditAccount}`}
            actorId={user.id} companyId={companyId} selected={selected} canCard={accountAccess.card} canLedger={accountAccess.ledger} canEdit={canEditAccount} />
          : null} /> : <>
          <Notice>البحث عن الحسابات غير متاح بصلاحياتك الحالية.</Notice>
          {companyId&&<DockAccountTools actorId={user.id} companyId={companyId} selected={null}
            canCard={false} canLedger={false} canEdit={false} />}
        </>}
      </section>}
      {user.owner&&<WorkPanelUserSearch user={user} pages={pagesError?undefined:pageEntries} dockSelection={dockSelection.user} />}
      {showPageSearch&&<WorkPanelPageSearch key={currentPageRoute} user={user} companyId={companyId??undefined} pages={pageEntries} loading={pagesLoading} error={pagesError} currentLabel={currentPageLabel} currentRoute={currentPageRoute} context={context} />}
      {showPrivateNotes && context &&
        <InvoiceSideOverview key={`${user.id}:${context.company.id}`} context={context} />}
      {marketAdmin && <Suspense fallback={null}><MarketDockTools /></Suspense>}
    </div>
  );
}
