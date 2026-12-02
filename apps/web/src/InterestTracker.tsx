import { useEffect, useLayoutEffect } from "react";
import { useLocation } from "react-router-dom";
import { api, useSession } from "./api";
import { operatorActivityOrigin, sendOperatorActivity } from "./operator-activity-client";
import { avatarActivityActionKeys, operatorSearchActionKeys, isOperatorSearchAllowed, normalizeOperatorSearchText, type OperatorSearchActionKey } from "../../../packages/contracts/src/operator-activity";

type EventKind = "page_view" | "click" | "card_open" | "search";
type EventInput = { action: EventKind; targetType: string; targetId?: number;
  label?: string; text?: string; path?: string };
type QueuedEvent = { id: string; expectedActorId:number|null; action: EventKind; targetType: string;
  targetId: number; label: string; text: string; path: string };
const VISITOR = "alraesy-interest-visitor";
const queue: QueuedEvent[] = [];
let visitorFallback: string | null = null;
let flushTimer: number | null = null;
let sending = false;
let eventActorId:number|null=null;

/** Usage analytics are enabled by default for signed-in users and visitors.
 * Continue to honor explicit privacy signals supplied by the browser. */
export function interestCollectionEnabled(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.globalPrivacyControl !== true && nav.doNotTrack !== "1";
}
function visitorId(): string {
  try {
    const prior=window.localStorage.getItem(VISITOR);
    if (prior && /^[a-f0-9-]{36}$/i.test(prior)) return prior;
    const id=crypto.randomUUID();
    window.localStorage.setItem(VISITOR,id);
    return id;
  } catch { return visitorFallback ?? (visitorFallback=crypto.randomUUID()); }
}
function schedule(ms = 850) {
  if (flushTimer !== null) return;
  flushTimer=window.setTimeout(()=>{flushTimer=null;void flush();},ms);
}
async function flush(): Promise<void> {
  if(sending || !queue.length || !interestCollectionEnabled()) return;
  sending=true;
  const events=queue.splice(0,24);
  try {
    await api("/interest-events",{method:"POST",body:{visitorId:visitorId(),events}});
  } catch {
    // Keep a bounded best-effort queue; identical UUIDs prevent double-counting.
    queue.unshift(...events);
    if(queue.length>120) queue.splice(0,queue.length-120);
    sending=false;
    schedule(10000);
    return;
  }
  sending=false;
  if(queue.length) schedule(150);
}
export function recordInterest(input: EventInput): void {
  if(!interestCollectionEnabled())return;
  const path=(input.path ?? window.location.pathname).split(/[?#]/,1)[0].slice(0,220);
  queue.push({id:crypto.randomUUID(),expectedActorId:eventActorId,action:input.action,
    targetType:input.targetType.slice(0,48),targetId:input.targetId ?? 0,
    label:(input.label ?? "").slice(0,120),text:(input.text ?? "").slice(0,150),path});
  if(queue.length>120)queue.shift();
  schedule(queue.length>=20?100:850);
}
/** Interaction collection is explicitly limited to navigation, actionable clicks,
 * card opens and debounced searches: no password fields, private form bodies,
 * free-form notes, cursor movements or raw keystroke streams. */
export function InterestTracker() {
  const location=useLocation();
  const {user, employeePreview} = useSession();
  // General events remain attributed to the session at interaction time,
  // not the next account that happens to flush this browser's queue.
  useLayoutEffect(()=>{eventActorId=user?.id??null;},[user?.id]);
  useEffect(()=>{
    const path=location.pathname;
    if(!/^\/(?:login|register|quick-login)(?:\/|$)/.test(path)) {
      recordInterest({action:"page_view",targetType:"page",path});
      const match=/^\/companies\/(\d+)\/(items|accounts|doctors|employees)\/(\d+)\/?$/.exec(path);
      if(match)recordInterest({action:"card_open",targetType:match[2],targetId:Number(match[3]),path});
    }
  },[location.pathname,user?.id]);
  useEffect(()=>{
    let searchTimer: number | null=null;
    const click=(event: MouseEvent)=>{
      if(!interestCollectionEnabled() || !(event.target instanceof Element))return;
      const control=event.target.closest("a,button,[role='button'],summary");
      if (!control || control.matches(":disabled,[aria-disabled='true']")) return;
      const marked = control.getAttribute("data-operator-action");
      if (marked && (avatarActivityActionKeys as readonly string[]).includes(marked)) {
        if (user && !employeePreview) {
          const detailKey = control.getAttribute("data-operator-detail") ?? undefined;
          sendOperatorActivity(user.id,window.location.pathname,{surface:"avatar_menu",actionKey:marked,detailKey},visitorId());
        }
        return;
      }
      if (control.closest("[data-no-interest]")) return;
      const label=(control.getAttribute("aria-label") || control.getAttribute("title") ||
        control.textContent || "").replace(/\s+/g," ").trim();
      recordInterest({action:"click",targetType:control.tagName.toLowerCase(),
        label:label.slice(0,110),path:window.location.pathname});
    };
    const onInput=(event: Event)=>{
      if (!(event.target instanceof HTMLInputElement) || !interestCollectionEnabled() ||
          event.target.disabled || event.target.readOnly || employeePreview) return;
      const input=event.target, path=window.location.pathname;
      const key=input.getAttribute("data-operator-search");
      if (!key || !(operatorSearchActionKeys as readonly string[]).includes(key) ||
          !isOperatorSearchAllowed(key as OperatorSearchActionKey,operatorActivityOrigin(path).pageKey)) return;
      if(searchTimer!==null)window.clearTimeout(searchTimer);
      searchTimer=window.setTimeout(()=>{
        const value=input.isConnected && path===window.location.pathname ? normalizeOperatorSearchText(input.value) : null;
        if (!value) return;
        if (user) sendOperatorActivity(user.id,path,{surface:"operator_search",actionKey:key,searchText:value},visitorId());
        else if (key==="market.search") recordInterest({action:"search",targetType:"market-search",text:value,path});
      },700);
    };
    document.addEventListener("click",click,true);
    document.addEventListener("input",onInput,true);
    return ()=>{document.removeEventListener("click",click,true);
      document.removeEventListener("input",onInput,true);
      if(searchTimer!==null)window.clearTimeout(searchTimer);
    };
  },[user?.id, employeePreview]);
  return null;
}
