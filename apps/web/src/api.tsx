import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { authenticateOfflineAccount, clearOfflineSession, enrollOfflineAccount, offlineLoginRequired, readOfflineSession, readOfflineSessionState, rememberRead, savedRead, saveOfflineSession, setOfflineLoginRequired, setOfflineUser } from "./offline-storage";
import { clearOfflineSharedGrants, lookupDownloadedDoctors, restoreOfflineSharedGrants, reuseAuthorizedRead, shareAuthorizedRead, sharedIdentity } from "./offline-shared";
import { lookupSharedItem } from "./offline-shared-items";
import { isOfflineNow, markNetworkFailure, markNetworkSuccess } from "./connection-mode";
import { readApiJson, UnexpectedApiResponse } from "./api-response";
import { offlineUser } from "./offline-storage";
import { currentDeviceKind } from "./device-kind";
import {readEmployeePreview,isAllowedPreviewRead,useEmployeePreview} from "./employee-preview-mode";
import {
  captureMarketCacheContext, clearMarketCacheScope, confirmMarketRead,
  getMarketCacheScope, isCurrentMarketCacheContext, isMarketCachePath,
  invalidateMarketAgentCatalogRead, invalidateMarketCardRead,
  normalizeMarketPath, pauseMarketCacheSession, publishMarketRead, readMarketCache, saveMarketRead,
  setMarketCacheSession, setMarketReadStatus,
} from "./market-offline";
import type { OnChangeFn, SortingState } from "@tanstack/react-table";
import type {
  Page,
  SessionResponse,
  User,
} from "../../../packages/contracts/src/index";

export type ApiErrorFields = Record<string, string[]>;
type ApiErrorDetails = { message?: string; code?: string; fields?: unknown };

export class ApiFailure extends Error {
  public fields?: ApiErrorFields;
  constructor(
    message: string,
    public status: number,
    public code: string,
    fields?: unknown,
  ) {
    super(message);
    // Validation details contain messages, never arbitrary response objects.
    if (fields && typeof fields === "object" && !Array.isArray(fields)) {
      const entries = Object.entries(fields).flatMap(([field, value]) => {
        if (!Array.isArray(value)) return [];
        const messages = value.filter((message): message is string =>
          typeof message === "string" && message.trim().length > 0);
        return messages.length ? [[field, messages] as const] : [];
      });
      if (entries.length) this.fields = Object.fromEntries(entries);
    }
  }
}
let csrf: string | null = null;
let verifiedEmployeeId: number | null = null;
let freshOnlineLoginRequired = false;
export function sessionRequiresLogin(): boolean { return freshOnlineLoginRequired; }
export function hasVerifiedSyncSession(): boolean {
  return !!csrf && verifiedEmployeeId !== null && offlineUser() === verifiedEmployeeId && !freshOnlineLoginRequired;
}

function notifyAuthRestored() {
  window.dispatchEvent(new Event("alraesy-auth-restored"));
}
const marketReads = new Map<string, Promise<unknown>>();
/** Read-only market data has its own scoped cache, independent of money APIs. */
async function marketApiRead<T>(path: string, options: { signal?: AbortSignal; marketFresh?: boolean; marketRequireNetwork?: boolean }): Promise<T> {
  path = normalizeMarketPath(path);
  const context = captureMarketCacheContext();
  const current = () => {
    if (options.signal?.aborted || !isCurrentMarketCacheContext(context))
      throw new DOMException("تغيّرت جلسة السوق", "AbortError");
  };
  const saved = await readMarketCache<T>(context, path).catch(() => undefined);
  current();
  const savedStatus = (refreshing: boolean, error?: string) => setMarketReadStatus(context, path, {
    source: saved ? "saved" : "missing", savedAt: saved?.savedAt ?? null,
    checkedAt: saved?.checkedAt ?? null, partial: saved?.partial ?? false, refreshing,
    ...(error ? { error } : {}),
  });
  if (isOfflineNow()) {
    savedStatus(false, saved ? undefined : "هذه البيانات لم تُحفظ على هذا الجهاز بعد؛ افتحها مرة أثناء الاتصال.");
    if (options.marketRequireNetwork) throw new TypeError("يلزم الاتصال لقراءة القيمة الحالية.");
    if (saved) return saved.data;
    throw new TypeError("هذه البيانات لم تُحفظ على هذا الجهاز بعد؛ افتحها مرة أثناء الاتصال.");
  }
  const key = `${context.scope}|${context.generation}|${path}`;
  const refresh = () => {
    const pending = marketReads.get(key);
    if (pending) return pending as Promise<T>;
    const request = (async (): Promise<T> => {
      current();
      const requestedAt = Date.now();
      let response: Response;
      try {
        response = await fetch(`/api${path}`, {
          credentials: context.scope === "guest" ? "omit" : "same-origin",
          cache: "no-store", signal: options.signal,
          headers: {
            Accept: "application/json", "X-Alraesy-Device": currentDeviceKind(),
            ...(saved?.etag && !saved.partial ? { "If-None-Match": saved.etag } : {}),
          },
        });
      } catch (error) {
        if (!options.signal?.aborted && error instanceof TypeError) markNetworkFailure();
        throw error;
      }
      current();
      if ([401, 403, 404].includes(response.status)) {
        // Rejection remains authoritative even if a proxy returned HTML.
        const data = await readApiJson(response).catch(() => null);
        current();
        const failure = data && typeof data === "object" ?
          (data as { error?: ApiErrorDetails }).error : undefined;
        const error = new ApiFailure(failure?.message ?? "هذه البيانات لم تعد متاحة لهذا الحساب",
          response.status, failure?.code ?? "forbidden", failure?.fields);
        markNetworkSuccess();
        const galleryMissing=response.status===404 && /^\/medicine-market\/cards\/[1-9]\d*\/agent-catalog$/.test(path);
        await (galleryMissing ? invalidateMarketAgentCatalogRead(context,path) :
          response.status === 404 ? invalidateMarketCardRead(context, path) :
          clearMarketCacheScope(context.scope)).catch(() => {});
        const afterClear = captureMarketCacheContext();
        if (afterClear.scope === context.scope && afterClear.generation === context.generation + 1)
          setMarketReadStatus(afterClear, path, { source: "missing", savedAt: null, checkedAt: null,
            partial: false, refreshing: false, error: error.message });
        throw error;
      }
      if (response.status === 304 && saved && !saved.partial) {
        markNetworkSuccess();
        await confirmMarketRead(context, path).catch(() => {});
        current();
        // Another list may have delivered a newer card while validation was in
        // flight. The 304 verifies the old body only; retain the newer card.
        const latest = await readMarketCache<T>(context, path).catch(() => undefined) ?? saved;
        current();
        setMarketReadStatus(context, path, { source: "network", savedAt: latest.savedAt,
          checkedAt: latest.partial ? latest.checkedAt : Date.now(), partial: latest.partial, refreshing: false });
        if (latest.partial) publishMarketRead(context, path, latest.data);
        return latest.data;
      }
      let data: unknown;
      try { data = await readApiJson(response); }
      catch (error) {
        if (error instanceof UnexpectedApiResponse)
          throw new ApiFailure(error.message, response.status >= 500 ? response.status : 503, "invalid_api_response");
        throw error;
      }
      current();
      markNetworkSuccess();
      if (!response.ok) {
        const failure = data && typeof data === "object" ?
          (data as { error?: ApiErrorDetails }).error : undefined;
        const error = new ApiFailure(failure?.message ?? "تعذر تحديث بيانات السوق", response.status, failure?.code ?? "unknown", failure?.fields);
        throw error;
      }
      const persisted = await saveMarketRead(context, path, data, response.headers.get("etag"), requestedAt).catch(() => false);
      current();
      setMarketReadStatus(context, path, { source: "network", savedAt: persisted ? Date.now() : null,
        checkedAt: Date.now(), partial: false, refreshing: false,
        ...(!persisted ? { error: "تعذر حفظ نسخة محلية لهذه البيانات على الجهاز" } : {}),
      });
      publishMarketRead(context, path, data);
      return data as T;
    })();
    marketReads.set(key, request);
    void request.then(() => { marketReads.delete(key); }, () => { marketReads.delete(key); });
    return request;
  };
  const recover = (error: unknown) => {
    if (options.signal?.aborted && isCurrentMarketCacheContext(context)) {
      savedStatus(false);
      throw error;
    }
    // HTTP rejection is authoritative. Only outages can retain saved data.
    if (!options.marketRequireNetwork && saved && (error instanceof TypeError || error instanceof ApiFailure && error.status >= 500)) {
      current();
      savedStatus(false, "تعذر التحقق من التحديث؛ المعروض هو المحفوظ على الجهاز.");
      return saved.data;
    }
    if (isCurrentMarketCacheContext(context) && !options.signal?.aborted)
      savedStatus(false, error instanceof Error ? error.message : "تعذر تحميل بيانات السوق");
    throw error;
  };
  if (saved && !options.marketFresh && !options.marketRequireNetwork) {
    savedStatus(true);
    void refresh().catch(error => { try { recover(error); } catch { /* Status/event carries the failure. */ } });
    return saved.data;
  }
  savedStatus(true);
  try { return await refresh(); } catch (error) { return recover(error); }
}
export async function api<T>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal; marketFresh?: boolean; marketRequireNetwork?: boolean } = {},
): Promise<T> {
  const method = (options.method ?? "GET").toUpperCase();
  const mutation = method !== "GET" && method !== "HEAD";
  // Navigation snapshots contain only IDs and live for one browsing session.
  // Never persist them in the general read cache or share them between identities.
  const marketNavigationRead = /^\/medicine-market\/cards(?:\/[1-9]\d*\/related-medicines)?\?/.test(path)&&
    new URLSearchParams(path.split("?",2)[1]).get("navigation")==="true";
  const privateMarketRead = marketNavigationRead||/^\/user-administrative-descriptions(?:[/?]|$)/.test(path)||/^\/(?:interest-events\/activity|market-browsers|activity-log\/audit(?:\/[1-9]\d*)?)(?:\?|$)/.test(path)||/^\/medicine-market\/(?:cards\/[1-9]\d*\/(?:administrative-notes|questions)|owner\/question-control)\/?(?:\?|$)/i.test(path);
  // An offline-selected employee must not reuse their old server cookie.
  // Public medicine-market GETs are safe to fetch anonymously instead.
  const anonymousMarketRead = freshOnlineLoginRequired &&
    method === "GET" && (path === "/medicine-market" || path.startsWith("/medicine-market/"));
  const preview=readEmployeePreview();
  // Client and server both enforce read-only preview. It never reuses any
  // offline owner cache or saves fetched employee data for offline use.
  if(preview && mutation)
    throw new ApiFailure("معاينة صلاحيات الموظف للقراءة فقط؛ عد لصلاحيات المالك للتعديل",403,"preview_read_only");
  const previewRequest=!!preview && path!=="/auth/session";
  if(previewRequest && !isAllowedPreviewRead(path,preview!.companyId))
    throw new ApiFailure("هذه المعاينة مقتصرة على صفحات الشركة المختارة",403,"preview_scope");
  if (!preview && method === "GET" && (marketNavigationRead || isMarketCachePath(path))) {
    if (anonymousMarketRead) setMarketCacheSession(null, false, true);
    if (getMarketCacheScope() === null)
      throw new ApiFailure("يلزم تأكيد جلسة السوق؛ حدّث الصفحة أو أعد تسجيل الدخول.", 409, "market_session_unverified");
    if (!marketNavigationRead) return marketApiRead<T>(path, options);
  }
  // A manual offline switch uses the same user-authorized read cache as
  // a physical outage. Never send new financial mutations while offline.
  async function fallbackRead(): Promise<T | undefined> {
    if (preview || privateMarketRead || method !== "GET" || options.signal?.aborted) return undefined;
    const offline = await savedRead<T>(path).catch(() => undefined);
    if (offline !== undefined) return offline;
    const reusable = await reuseAuthorizedRead<T>(path).catch(() => undefined);
    if (reusable !== undefined) return reusable;
    const id = offlineUser();
    if (id===null) return undefined;
    const doctors=await lookupDownloadedDoctors<T>(path,id).catch(()=>undefined);
    if(doctors!==undefined) return doctors;
    return lookupSharedItem<T>(path,id).catch(() => undefined);
  }
  // A disconnected employee may switch locally, but the old employee\'s
  // server cookie must never issue reads or writes on their behalf.
  if (freshOnlineLoginRequired && !anonymousMarketRead &&
      path !== "/auth/login" && path !== "/auth/register" &&
      path !== "/auth/login-link/redeem" && path !== "/auth/visitor/enter") {
    const saved = await fallbackRead();
    if (saved !== undefined) return saved;
    throw new TypeError("يرجى تسجيل الدخول عبر الإنترنت لاستعادة الاتصال ومزامنة العمليات.");
  }
  if (isOfflineNow()) {
    const saved = await fallbackRead();
    if (saved !== undefined) return saved;
    throw new TypeError("وضع دون إنترنت: هذه العملية غير متاحة حتى عودة الاتصال.");
  }
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      credentials: anonymousMarketRead || (marketNavigationRead && getMarketCacheScope() === "guest") ? "omit" : "same-origin",
      cache: privateMarketRead || path.startsWith("/auth/") ? "no-store" : "default",
      signal: options.signal,
      headers: {
        "Accept": "application/json",
        "X-Alraesy-Device": currentDeviceKind(),
        ...(previewRequest ? {
          "X-Alraesy-Employee-Preview":preview!.companyId+":"+preview!.employeeId,
        } : {}),
        ...(mutation ? { "Content-Type": "application/json" } : {}),
        ...(mutation && csrf ? { "X-CSRF-Token": csrf } : {}),
      },
      ...(mutation ? { body: JSON.stringify(options.body ?? {}) } : {}),
    });
  } catch (error) {
    // A canceled query is not an outage. Only transport failures switch modes.
    if (!options.signal?.aborted && error instanceof TypeError) markNetworkFailure();
    const saved = await fallbackRead();
    if (saved !== undefined) return saved;
    throw error;
  }
  let data: unknown;
  try {
    data = await readApiJson(response);
  } catch (error) {
    if (!(error instanceof UnexpectedApiResponse)) throw error;
    // An explicit rejection remains authoritative even when a proxy sends
    // HTML. It must never turn into an outage that revives a saved identity.
    if (response.status === 401 || response.status === 403) {
      markNetworkSuccess();
      throw new ApiFailure("لم تعد هذه الجلسة أو بياناتها متاحة لهذا الحساب",
        response.status, response.status === 401 ? "unauthorized" : "forbidden");
    }
    // A proxy/maintenance HTML page must not be treated as a successful
    // login, a wrong password or a valid API payload. This *is* an HTTP
    // response, so do not mark the transport offline: an immediate retry
    // should still reach the server. Previously enrolled offline accounts
    // remain available through the login fallback.
    const saved = await fallbackRead();
    if (saved !== undefined) return saved;
    throw new ApiFailure(
      error.message,
      response.status >= 500 ? response.status : 503,
      "invalid_api_response",
    );
  }
  markNetworkSuccess();
  if (!response.ok) {
    const error = data && typeof data === "object" ?
      (data as { error?: ApiErrorDetails }).error : undefined;
    throw new ApiFailure(
      error?.message ?? "تعذر إكمال الطلب",
      response.status,
      error?.code ?? "unknown",
      error?.fields,
    );
  }
  if (method === "GET" && !preview && !privateMarketRead) {
    void rememberRead(path, data).catch(() => {});
    void shareAuthorizedRead(path, data).catch(() => {});
  }
  return data as T;
}
interface SessionValue {
  user: User | null;
  visitorOnly?: boolean;
  offlineMode: boolean;
  csrf: string | null;
  loading: boolean;
  error: string | null;
  reloadSession: () => Promise<void>;
  loginWithPassword: (login: string, password: string) => Promise<void>;
  acceptRegistration: (result: SessionResponse) => Promise<void>;
  requiresOnlineLogin: boolean;
  logout: () => Promise<void>;
  pendingLogoutRedirect: boolean;
  acknowledgeLogoutRedirect: () => void;
}
interface SessionState extends SessionResponse {
  pendingLogoutRedirect: boolean;
}
const SessionContext = createContext<SessionValue | null>(null);
export function SessionProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [session, setSession] = useState<SessionState>({
    user: null,
    csrf: null,
    pendingLogoutRedirect: false,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [offlineMode, setOfflineMode] = useState(false);
  const [requiresOnlineLogin, setRequiresOnlineLogin] = useState(false);
  const epoch = useRef(0);
  // An offline restart can re-open only a previously authenticated user on
  // this device. No password or CSRF token is stored; live API permissions
  // remain authoritative for every mutation and upon reconnect.
  async function applyLiveSession(result: SessionResponse, request: number) {
    if (epoch.current !== request) return;
    csrf = result.csrf;
    verifiedEmployeeId = result.visitorOnly ? null : result.user?.id ?? null;
    if (result.user) await saveOfflineSession(result.user, !!result.visitorOnly).catch(() => {});
    else {
      const prior=offlineUser();
      await clearOfflineSession().catch(() => {});
      if(prior!==null) await clearOfflineSharedGrants(prior).catch(()=>{});
    }
    if (epoch.current !== request) return;
    setMarketCacheSession(result.user, !!result.visitorOnly, freshOnlineLoginRequired);
    setOfflineUser(result.user?.id ?? null);
    sharedIdentity(result.user?.id ?? null);
    setSession({ ...result, pendingLogoutRedirect: false });
    setOfflineMode(false);
    setRequiresOnlineLogin(false);
    setError(null);
    setLoading(false);
  }
  async function recoverOffline(error: unknown, request: number): Promise<boolean> {
    if (epoch.current !== request) return false;
    // An HTTP auth rejection is NOT an offline condition. In particular, do
    // not revive a removed/suspended user from IndexedDB after HTTP 401/403.
    if (error instanceof ApiFailure) {
      if (error.status === 401 || error.status === 403) {
        const prior=offlineUser();
        if (epoch.current === request) await clearMarketCacheScope().catch(() => {});
        await clearOfflineSession().catch(() => {});
        if(prior!==null) await clearOfflineSharedGrants(prior).catch(()=>{});
        if (epoch.current === request) {
          csrf = null;
          setOfflineUser(null);
          sharedIdentity(null);
          setMarketCacheSession(null);
          setSession({ user: null, csrf: null, pendingLogoutRedirect: false });
          setOfflineMode(false);
        }
      }
      // A temporary server failure (for example an upstream 503 while
      // Render restarts) is an outage, not an authentication rejection.
      if (error.status < 500) return false;
    }
    if (navigator.onLine && !(error instanceof TypeError) &&
        !(error instanceof ApiFailure && error.status >= 500)) return false;
    // Session continuity is independent of password-manager preferences and
    // app installation. Resume only the active, previously verified identity;
    // explicit logout removes it and the existing expiry still applies.
    const saved = await readOfflineSessionState().catch(() => null);
    const user = saved?.user;
    if (!saved || !user || epoch.current !== request) return false;
    csrf = null;
    setOfflineUser(user.id);
    sharedIdentity(user.id);
    setMarketCacheSession(user, saved.visitorOnly, freshOnlineLoginRequired);
    await restoreOfflineSharedGrants(user.id).catch(() => {});
    if(epoch.current!==request) return false;
    setSession({ user, visitorOnly: saved.visitorOnly, csrf: null, pendingLogoutRedirect: false });
    setOfflineMode(true);
    setError(null);
    setLoading(false);
    return true;
  }
  async function restoreVisitorOnThisDevice(result: SessionResponse): Promise<SessionResponse> {
    if(result.user || isOfflineNow()) return result;
    try {
      const resumed=await api<SessionResponse & {status:string}>("/auth/visitor/enter",{
        method:"POST",body:{resume:true},
      });
      if(resumed.status==="authenticated" && resumed.user && resumed.csrf)
        return {user:resumed.user,csrf:resumed.csrf,visitorOnly:true};
    }catch { /* A missing/expired device credential is an ordinary guest visit. */ }
    return result;
  }
  const reloadSession = async () => {
    if (freshOnlineLoginRequired) throw new Error("يلزم تسجيل الدخول عبر الإنترنت لإتمام التبديل");
    const request = ++epoch.current;
    try {
      const result = await api<SessionResponse>("/auth/session");
      await applyLiveSession(await restoreVisitorOnThisDevice(result), request);
      if (epoch.current === request && hasVerifiedSyncSession()) notifyAuthRestored();
    } catch (error) {
      if (!(await recoverOffline(error, request))) throw error;
    }
  };
  useEffect(() => {
    const controller = new AbortController();
    const request = ++epoch.current;
    void (async () => {
      const locked = await offlineLoginRequired().catch(() => true);
      if (controller.signal.aborted || epoch.current !== request) return;
      if (locked) {
        // An old local offline-login lock must not trap an existing public
        // visitor behind an employee-password screen.
        const last = await readOfflineSession().catch(() => null);
        if (controller.signal.aborted || epoch.current !== request) return;
        if (!last && !isOfflineNow()) {
          const recovered=await restoreVisitorOnThisDevice({user:null,csrf:null});
          if(recovered.user && recovered.csrf) {
            await setOfflineLoginRequired(false).catch(()=>{});
            freshOnlineLoginRequired=false;
            await applyLiveSession(recovered,request);
            return;
          }
        }
        freshOnlineLoginRequired = true;
        csrf = null;
        setOfflineUser(last?.id ?? null);
        sharedIdentity(last?.id ?? null);
        setMarketCacheSession(last, false, true);
        if (last) await restoreOfflineSharedGrants(last.id).catch(() => {});
        if (controller.signal.aborted || epoch.current !== request) return;
        setSession({user:last,csrf:null,pendingLogoutRedirect:false});
        setRequiresOnlineLogin(!!last);
        setOfflineMode(!!last);
        setLoading(false);
        return;
      }
      try {
        const result = await api<SessionResponse>("/auth/session", { signal: controller.signal });
        await applyLiveSession(await restoreVisitorOnThisDevice(result), request);
      } catch (error) {
        if (controller.signal.aborted || epoch.current !== request) return;
        if (await recoverOffline(error, request)) return;
        if (controller.signal.aborted || epoch.current !== request) return;
        setMarketCacheSession(null);
        setError(error instanceof ApiFailure ? error.message :
          "تعذر الاتصال. إذا لم تحفظ جلسة على هذا الجهاز، اتصل بالإنترنت وسجّل الدخول مرة واحدة.");
        setLoading(false);
      }
    })();
    return () => {
      controller.abort();
      ++epoch.current;
    };
  }, []);
  const activeUserId = session.user?.id;
  useEffect(() => {
    if (!offlineMode || !activeUserId) return;
    const controller = new AbortController();
    let checking = false;
    let needsPassword = false;
    const reconnect = async (retryAfterMismatch = false) => {
      if (isOfflineNow() || checking || (needsPassword && !retryAfterMismatch)) return;
      checking = true;
      try {
        // This single read does not adopt another employee or cache any data.
        // Never let the ordinary API through the lock until the server has
        // confirmed this exact locally authenticated employee.
        const attempt = epoch.current;
        const requirePassword = () => {
          if (controller.signal.aborted || epoch.current !== attempt || offlineUser() !== activeUserId) return;
          needsPassword = true;
          csrf = null;
          verifiedEmployeeId = null;
          freshOnlineLoginRequired = true;
          void setOfflineLoginRequired(true).catch(() => {});
          setRequiresOnlineLogin(true);
        };
        const response = await fetch("/api/auth/session", {
          credentials: "same-origin", cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
          headers: { Accept: "application/json", "X-Alraesy-Device": currentDeviceKind() },
        });
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) requirePassword();
          return;
        }
        const result = await readApiJson(response) as SessionResponse;
        if (result?.user?.id !== activeUserId || !result.csrf ||
          !!result.visitorOnly !== !!session.visitorOnly || result.user.suspended || result.user.archived) {
          requirePassword();
          return;
        }
        const stillCurrent = () => !controller.signal.aborted && epoch.current === attempt &&
          offlineUser() === activeUserId && !isOfflineNow();
        if (!stillCurrent()) return;
        // Persist the same identity before releasing the in-memory lock.
        await saveOfflineSession(result.user, !!result.visitorOnly).catch(() => {});
        if (!stillCurrent()) return;
        const unlocking = setOfflineLoginRequired(false).catch(() => {});
        freshOnlineLoginRequired = false;
        csrf = result.csrf;
        verifiedEmployeeId = result.visitorOnly ? null : activeUserId;
        setMarketCacheSession(result.user, !!result.visitorOnly);
        setSession({ ...result, pendingLogoutRedirect: false });
        setRequiresOnlineLogin(false);
        setOfflineMode(false);
        setError(null);
        setLoading(false);
        notifyAuthRestored();
        void client.invalidateQueries({ refetchType: "active" });
        await unlocking;
      } catch { /* Keep local operations intact; retry temporary failures. */ }
      finally { checking = false; }
    };
    const onReturn = () => { void reconnect(true); };
    const onFocus = () => { if (document.visibilityState !== "hidden") void reconnect(true); };
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void reconnect();
    }, 5000);
    window.addEventListener("alraesy-network-restored", onReturn);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    void reconnect();
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("alraesy-network-restored", onReturn);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [offlineMode, activeUserId, session.visitorOnly, client]);
  // An installed app may stay open for weeks. Refresh quietly on actual
  // foreground use even if it never navigates through the initial session load.
  // This read never replaces the active identity or unlocks offline operations.
  useEffect(() => {
    if (offlineMode || !activeUserId || !session.csrf || session.visitorOnly) return;
    const controller = new AbortController();
    let nextCheck = Date.now() + 12 * 60 * 60 * 1000;
    const touchSession = () => {
      if (Date.now() < nextCheck || isOfflineNow() ||
          document.visibilityState === "hidden" || !hasVerifiedSyncSession()) return;
      nextCheck = Date.now() + 12 * 60 * 60 * 1000;
      void fetch("/api/auth/session", {
        credentials: "same-origin", cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        headers: { Accept: "application/json", "X-Alraesy-Device": currentDeviceKind() },
      }).then(response => {
        if (response.status >= 500) nextCheck = Date.now() + 60 * 1000;
        return response.body?.cancel();
      }).catch(() => { nextCheck = Date.now() + 60 * 1000; });
    };
    window.addEventListener("pointerdown", touchSession, { passive: true });
    window.addEventListener("keydown", touchSession);
    window.addEventListener("focus", touchSession);
    return () => {
      controller.abort();
      window.removeEventListener("pointerdown", touchSession);
      window.removeEventListener("keydown", touchSession);
      window.removeEventListener("focus", touchSession);
    };
  }, [offlineMode, activeUserId, session.csrf, session.visitorOnly]);
  async function adoptLiveAuthentication(result: SessionResponse): Promise<void> {
    if (!result.user || !result.csrf) throw new Error("لم يؤكد الخادم جلسة المستخدم");
    const request=++epoch.current;
    pauseMarketCacheSession();
    await client.cancelQueries();
    client.clear();
    // An IndexedDB permission/quota denial must not turn a successful server
    // login (including a one-use link already consumed) into a false failure.
    // Local offline resume is optional; online sessions stay authoritative.
    await setOfflineLoginRequired(false).catch(() => {});
    freshOnlineLoginRequired=false;
    if (epoch.current !== request) return;
    await applyLiveSession(result,request);
    if (epoch.current === request) notifyAuthRestored();
  }
  const acceptRegistration = async (result: SessionResponse) => {
    await adoptLiveAuthentication(result);
  };
  const loginWithPassword = async (login: string, password: string) => {
    const identity=login.trim();
    if (!identity || !password) throw new Error("أدخل الحساب وكلمة المرور");
    let failedOnlineLogin: ApiFailure | TypeError | null = null;
    if (!isOfflineNow()) {
      try {
        const result=await api<SessionResponse>("/auth/login",{
          method:"POST",body:{
            ...(identity.includes("@") ? {email:identity} : {phone:identity}),password,
          },
        });
        await adoptLiveAuthentication(result);
        if (result.user) await enrollOfflineAccount(result.user,identity,password).catch(()=>{});
        return;
      } catch(error) {
        if (!(error instanceof TypeError) &&
            !(error instanceof ApiFailure && error.status >= 500)) throw error;
        failedOnlineLogin = error;
      }
    }
    // An offline login authenticates only against a previous successful
    // server login on this device; it never creates a server session.
    let offlineUserRecord: User;
    try {
      offlineUserRecord=await authenticateOfflineAccount(identity,password);
    } catch (error) {
      // If the server returned HTML and the employee was never enrolled for
      // offline login, show the actual connectivity failure, not a misleading
      // message suggesting that the employee's credentials are invalid.
      if (failedOnlineLogin && error instanceof Error &&
          error.message.includes("لم يجهز للدخول دون إنترنت")) throw failedOnlineLogin;
      throw error;
    }
    const request=++epoch.current;
    freshOnlineLoginRequired=true;
    setMarketCacheSession(null, false, true);
    await setOfflineLoginRequired(true);
    await client.cancelQueries();
    client.clear();
    await saveOfflineSession(offlineUserRecord);
    if (epoch.current!==request) return;
    csrf=null;
    setOfflineUser(offlineUserRecord.id);
    sharedIdentity(offlineUserRecord.id);
    setMarketCacheSession(offlineUserRecord, false, true);
    await restoreOfflineSharedGrants(offlineUserRecord.id).catch(()=>{});
    if (epoch.current!==request) return;
    setSession({user:offlineUserRecord,csrf:null,pendingLogoutRedirect:false});
    setRequiresOnlineLogin(true);
    setOfflineMode(true);
    setError(null);
    setLoading(false);
  };
  const logout = async () => {
    ++epoch.current;
    let serverSignedOut = false;
    if (!isOfflineNow() && !freshOnlineLoginRequired) {
      try {
        await api("/auth/logout", { method: "POST" });
        serverSignedOut = true;
      } catch (error) {
        // A transport failure needs a local lock; a real HTTP rejection
        // cannot be treated as a completed logout.
        if (!(error instanceof TypeError)) throw error;
      }
    }
    // Only a local signout (or an offline employee switch) leaves a previous
    // server cookie usable. A confirmed online logout revoked that cookie,
    // so OAuth and ordinary online login must remain available as before.
    freshOnlineLoginRequired = !serverSignedOut;
    await clearMarketCacheScope().catch(() => {});
    setMarketCacheSession(null);
    await setOfflineLoginRequired(!serverSignedOut,true);
    await client.cancelQueries();
    client.clear();
    ++epoch.current;
    csrf = null;
    setOfflineUser(null);
    sharedIdentity(null);
    // Keep previously authorized reference downloads for this account so it
    // can be used again only after the employee proves their password locally.
    // In-memory grants are cleared by sharedIdentity(null) above; a denied
    // server session still revokes persisted grants in recoverOffline().
    setOfflineMode(false);
    setRequiresOnlineLogin(false);
    // Auth guards must share the logout destination until the router commits it.
    setSession({ user: null, csrf: null, pendingLogoutRedirect: true });
  };
  const acknowledgeLogoutRedirect = useCallback(() => {
    setSession((current) =>
      current.pendingLogoutRedirect
        ? { ...current, pendingLogoutRedirect: false }
        : current,
    );
  }, []);
  return (
    <SessionContext.Provider
      value={{
        ...session,
        offlineMode,
        loading,
        error,
        reloadSession,
        loginWithPassword,
        acceptRegistration,
        requiresOnlineLogin,
        logout,
        acknowledgeLogoutRedirect,
      }}
    >
      {children}
    </SessionContext.Provider>
  );
}
export function useSession() {
  const value = useContext(SessionContext);
  if (!value) throw new Error("SessionProvider missing");
  const preview=useEmployeePreview();
  if(preview && value.user?.owner)
    return {...value,user:preview.user,realUser:value.user,employeePreview:preview};
  return {...value,realUser:value.user,employeePreview:null};
}
export function useScopeGuard(scope: string) {
  const { user } = useSession();
  const identity = `${user?.id ?? "guest"}:${scope}`;
  const current = useRef(identity);
  current.current = identity;
  const state = useMemo(
    () => ({ identity, controller: new AbortController(), active: true }),
    [identity],
  );
  useEffect(() => {
    if (state.controller.signal.aborted)
      state.controller = new AbortController();
    state.active = true;
    return () => {
      state.active = false;
      state.controller.abort();
    };
  }, [state]);
  return {
    get signal() {
      return state.controller.signal;
    },
    isCurrent: () =>
      state.active &&
      !state.controller.signal.aborted &&
      current.current === state.identity,
  };
}
export function usePagedQuery<T, Extra = Record<never, never>>(
  resource: string,
  scope: string,
  defaultSort = "id:asc",
  options: { pageSizes?: readonly number[]; staleTime?: number } = {},
) {
  const { user } = useSession();
  const [params, setParams] = useSearchParams();
  const query = params.get("q") ?? "";
  const page = Math.max(1, Number(params.get("page")) || 1);
  const allowedPageSizes = options.pageSizes ?? [10, 20, 50, 100];
  const requestedPageSize = Number(params.get("pageSize"));
  const pageSize = allowedPageSizes.includes(requestedPageSize)
    ? requestedPageSize
    : allowedPageSizes.includes(20) ? 20 : allowedPageSizes[0];
  const sorting: SortingState = (params.get("sort") ?? defaultSort)
    .split(",")
    .filter(Boolean)
    .map((value) => {
      const [id, dir] = value.split(":");
      return { id, desc: dir === "desc" };
    });
  const write = (values: Record<string, string | null>) =>
    setParams((previous) => {
      const next = new URLSearchParams(previous);
      Object.entries(values).forEach(([key, value]) =>
        value === null ? next.delete(key) : next.set(key, value),
      );
      return next;
    });
  const sort =
    sorting
      .map((item) => `${item.id}:${item.desc ? "desc" : "asc"}`)
      .join(",") || defaultSort;
  const result = useQuery({
    queryKey: ["list", user?.id, scope, resource, query, page, pageSize, sort],
    queryFn: ({ signal }) => {
      const [pathname, search = ""] = resource.split("?");
      const fields = new URLSearchParams(search);
      fields.set("q", query);
      fields.set("page", String(page));
      fields.set("pageSize", String(pageSize));
      fields.set("sort", sort);
      return api<Page<T> & Extra>(`${pathname}?${fields}`, { signal });
    },
    enabled: !!user,
    // Previously visited pages are available immediately until they become
    // stale. Invalidation after a stock/accounting write still forces refresh.
    staleTime: options.staleTime ?? 0,
  });
  const setSorting: OnChangeFn<SortingState> = (updater) => {
    const next = typeof updater === "function" ? updater(sorting) : updater;
    write({
      sort:
        next
          .map((item) => `${item.id}:${item.desc ? "desc" : "asc"}`)
          .join(",") || defaultSort,
      page: null,
    });
  };
  return {
    data: result.data,
    loading: result.isFetching,
    dataLoaded: result.data !== undefined,
    error: result.error,
    query,
    page,
    pageSize,
    sorting,
    setQuery: (value: string) => write({ q: value || null, page: null }),
    setPage: (value: number) => write({ page: String(value) }),
    setPageSize: (value: number) => {
      if (allowedPageSizes.includes(value))
        write({ pageSize: String(value), page: null });
    },
    setSorting,
    refetch: result.refetch,
  };
}
