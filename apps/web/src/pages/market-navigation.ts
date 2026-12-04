import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  marketCardSortForKind,
  type MarketCard, type MarketCardSort, type MarketDetail, type MarketKind, type MarketRelatedView,
} from "../../../../packages/contracts/src/medicine-market";
import { api, ApiFailure } from "../api";

export type MarketNavigationSource =
  | { type: "catalog"; kind: MarketKind | ""; q: string; sort: MarketCardSort; archived: boolean; ids?: number[]; complete?: boolean; offset?: number }
  | { type: "related"; cardId: number; view?: MarketRelatedView; ids?: number[]; complete?: boolean }
  | { type: "fixed"; ids: number[] };

type ReturnPosition = {
  scope: string;
  at: number;
  scrollY: number;
  anchorId: number;
  anchorTop: number | null;
  openDetails?: { className: string; summary: string }[];
};
type NavigationOrigin = ReturnPosition & { url: string; state: unknown; historyIndex: number | null };
type NavigationContext = {
  version: 1;
  token: string;
  scope: string;
  updatedAt: number;
  source: MarketNavigationSource | null;
  ids: number[];
  complete: boolean;
  origin: NavigationOrigin | null;
};

const ROOT = "/medicine-market";
const STATE_KEY = "marketCardNavigation";
const RETURN_KEY = "marketCardReturn";
const STORAGE_PREFIX = "alraesy.market-navigation.v1:";
const TTL = 2 * 60 * 60 * 1000;
const MAX_CONTEXTS = 12;
const MAX_STORAGE_CHARS = 2_000_000;
const MAX_IDS = 250_000;
const memory = new Map<string, NavigationContext>();

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function uniqueMarketNavigationIds(values: readonly number[]): number[] {
  return [...new Set(values.filter(id => Number.isSafeInteger(id) && id > 0))];
}

/** Keep a displayed page in its original position, not at the head of the catalog.
 * The server is authoritative about membership; the visible block is authoritative
 * about the order the user just saw when opening it. */
export function mergeMarketNavigationIds(snapshot: readonly number[], visible: readonly number[], offset?: number): number[] {
  const all = uniqueMarketNavigationIds(snapshot);
  const allowed = new Set(all);
  const seed = uniqueMarketNavigationIds(visible).filter(id => allowed.has(id));
  if (seed.length === 0 || seed.length === 1 && offset === undefined) return all;
  const seedSet = new Set(seed);
  if (offset !== undefined && Number.isSafeInteger(offset) && offset >= 0) {
    const others = all.filter(id => !seedSet.has(id));
    const start = Math.min(offset, others.length);
    return [...others.slice(0, start), ...seed, ...others.slice(start)];
  }
  const first = all.findIndex(id => seedSet.has(id));
  const before = all.slice(0, first).filter(id => !seedSet.has(id));
  const after = all.slice(first).filter(id => !seedSet.has(id));
  return [...before, ...seed, ...after];
}

export function marketNavigationPath(source: MarketNavigationSource): string | null {
  if (source.type === "fixed") return null;
  const query = new URLSearchParams({ navigation: "true" });
  if (source.type === "related") {
    if (source.view) query.set("view", source.view);
    return `${ROOT}/cards/${source.cardId}/related-medicines?${query}`;
  }
  query.set("kind", source.kind);
  query.set("q", source.q);
  query.set("sort", source.sort);
  query.set("archived", String(source.archived));
  return `${ROOT}/cards?${query}`;
}

function storageKey(scope: string, token: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(scope)}:${token}`;
}

function validContext(value: unknown, scope: string, token: string): value is NavigationContext {
  const entry = record(value);
  return entry.version === 1 && entry.scope === scope && entry.token === token &&
    typeof entry.updatedAt === "number" && entry.updatedAt > Date.now() - TTL &&
    Array.isArray(entry.ids) && entry.ids.length <= MAX_IDS &&
    entry.ids.every(id => Number.isSafeInteger(id) && id > 0) &&
    typeof entry.complete === "boolean" &&
    (entry.source === null || ["catalog", "related", "fixed"].includes(String(record(entry.source).type)));
}

function readContext(scope: string, token: string | null): NavigationContext | null {
  if (!token) return null;
  const key = storageKey(scope, token);
  const cached = memory.get(key);
  if (validContext(cached, scope, token)) return cached;
  memory.delete(key);
  try {
    const text = sessionStorage.getItem(key);
    if (!text || text.length > MAX_STORAGE_CHARS) return null;
    const parsed: unknown = JSON.parse(text);
    if (validContext(parsed, scope, token)) {
      memory.set(key, parsed);
      return parsed;
    }
    sessionStorage.removeItem(key);
  } catch { /* Private browsing and storage pressure must not break navigation. */ }
  return null;
}

function writeContext(context: NavigationContext): void {
  const key = storageKey(context.scope, context.token);
  memory.set(key, context);
  const ordered = [...memory.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  for (const [oldKey, item] of ordered.slice(MAX_CONTEXTS)) memory.delete(oldKey);
  for (const [oldKey, item] of memory) if (item.updatedAt < Date.now() - TTL) memory.delete(oldKey);
  try {
    const entries: { key: string; at: number; size: number }[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const oldKey = sessionStorage.key(i);
      if (!oldKey?.startsWith(STORAGE_PREFIX) || oldKey === key) continue;
      const text = sessionStorage.getItem(oldKey) ?? "";
      let at = 0;
      try { at = Number(JSON.parse(text).updatedAt) || 0; } catch { /* Remove malformed entries below. */ }
      entries.push({ key: oldKey, at, size: text.length });
    }
    entries.sort((a, b) => b.at - a.at);
    const text = JSON.stringify(context);
    let size = text.length;
    let count = 1;
    for (const item of entries) {
      if (item.at < Date.now() - TTL || count >= MAX_CONTEXTS || size + item.size > MAX_STORAGE_CHARS) {
        sessionStorage.removeItem(item.key);
      } else { count++; size += item.size; }
    }
    if (text.length <= MAX_STORAGE_CHARS) sessionStorage.setItem(key, text);
  } catch { /* The in-memory context remains usable if persistent storage is full. */ }
}

function clearScope(scope: string): void {
  const prefix = `${STORAGE_PREFIX}${encodeURIComponent(scope)}:`;
  for (const key of memory.keys()) if (key.startsWith(prefix)) memory.delete(key);
  try {
    const keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i));
    for (const key of keys) if (key?.startsWith(prefix)) sessionStorage.removeItem(key);
  } catch { /* Storage may be disabled. */ }
}

function tokenFromState(state: unknown, scope: string | null): string | null {
  const value = record(record(state)[STATE_KEY]);
  return scope && value.scope === scope && typeof value.token === "string" && value.token.length <= 100
    ? value.token : null;
}

function withoutReturn(state: unknown): Record<string, unknown> {
  const result = { ...record(state) };
  delete result[RETURN_KEY];
  return result;
}

function stateWithToken(state: unknown, context: NavigationContext): Record<string, unknown> {
  return { ...withoutReturn(state), [STATE_KEY]: { token: context.token, scope: context.scope } };
}

function findCard(id: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-market-card-id="${id}"]`) ??
    document.querySelector<HTMLElement>(`a[href="${ROOT}?card=${id}"]`);
}

function captureOpenDetails(anchor: HTMLElement | null): ReturnPosition["openDetails"] {
  const result: NonNullable<ReturnPosition["openDetails"]> = [];
  for (let element = anchor?.closest("details"); element; element = element.parentElement?.closest("details")) {
    if (element.open) result.unshift({ className: element.className,
      summary: element.querySelector(":scope > summary")?.textContent?.trim() ?? "" });
  }
  return result;
}

function restoreOpenDetails(value: unknown): boolean {
  if (!Array.isArray(value)) return true;
  let parent: ParentNode = document;
  let ready = true;
  for (const saved of value.slice(0, 8)) {
    const entry = record(saved);
    if (typeof entry.className !== "string" || typeof entry.summary !== "string") continue;
    const element = Array.from(parent.querySelectorAll<HTMLDetailsElement>("details")).find(candidate =>
      candidate.className === entry.className &&
      (candidate.querySelector(":scope > summary")?.textContent?.trim() ?? "") === entry.summary);
    if (!element) return false;
    if (!element.open) {
      // These disclosures use native, uncontrolled `open`. Their existing
      // onToggle handler mounts deferred fields; let that render before scrolling.
      element.open = true;
      ready = false;
    }
    parent = element;
  }
  return ready;
}

function makeContext(scope: string, source: MarketNavigationSource | null, origin: NavigationOrigin | null, id: number): NavigationContext {
  return {
    version: 1, token: crypto.randomUUID(), scope, updatedAt: Date.now(), source, origin,
    ids: uniqueMarketNavigationIds(source?.ids ?? [id]),
    complete: source?.type === "fixed" || !!source?.complete,
  };
}

export function useMarketCardNavigation({ selected, card, scope, enabled, offline }: {
  selected: number | null;
  card?: MarketCard;
  scope: string | null;
  enabled: boolean;
  offline: boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const [context, setContext] = useState<NavigationContext | null>(null);
  const active = useRef<NavigationContext | null>(null);
  const previousScope = useRef(scope);
  const [snapshotLoading, setSnapshotLoading] = useState(false);
  const [stepLoading, setStepLoading] = useState(false);
  const [snapshotError, setSnapshotError] = useState("");
  const [stepError, setStepError] = useState("");
  const [retryCount, setRetryCount] = useState(0);
  const retryDirection = useRef<-1 | 1 | null>(null);
  const stepRequest = useRef<AbortController | null>(null);
  const topTarget = useRef<number | null>(null);
  const latest = useRef({ location, selected, cardId: card?.id ?? null, scope, enabled, offline });
  latest.current = { location, selected, cardId: card?.id ?? null, scope, enabled, offline };
  const token = tokenFromState(location.state, scope);
  const publish = (value: NavigationContext) => {
    if (value.scope !== latest.current.scope ||
        tokenFromState(latest.current.location.state, latest.current.scope) !== value.token) return;
    const next = { ...value, updatedAt: Date.now() };
    writeContext(next);
    active.current = next;
    setContext(next);
  };

  useEffect(() => {
    if (previousScope.current !== scope) {
      if (previousScope.current) clearScope(previousScope.current);
      previousScope.current = scope;
      stepRequest.current?.abort();
      active.current = null;
      setContext(null);
      setStepError("");
      setSnapshotError("");
    }
  }, [scope]);

  useEffect(() => {
    if (!enabled || !scope || selected === null) {
      active.current = null;
      setContext(null);
      return;
    }
    let saved = readContext(scope, token);
    if (!saved) {
      if (!card || card.id !== selected) { active.current = null; setContext(null); return; }
      saved = makeContext(scope, {
        type: "catalog", kind: card.kind, q: "", archived: false,
        sort: marketCardSortForKind(null, card.kind), ids: [selected],
      }, null, selected);
      writeContext(saved);
      navigate(location.pathname + location.search + location.hash, {
        replace: true, state: stateWithToken(location.state, saved), preventScrollReset: true,
      });
      return;
    }
    if (active.current?.token !== saved.token) {
      stepRequest.current?.abort();
      setStepLoading(false);
      setStepError("");
      setSnapshotError("");
    }
    if (!saved.source && card?.id === selected) saved = {
      ...saved,
      source: { type: "catalog", kind: card.kind, q: "", archived: false,
        sort: marketCardSortForKind(null, card.kind), ids: [selected] },
    };
    publish(saved);
  }, [enabled, scope, token, selected, card?.id, card?.kind, location.key]);

  const sourcePath = context?.source ? marketNavigationPath(context.source) : null;
  useEffect(() => {
    if (!enabled || !scope || !context || context.scope !== scope || !sourcePath || context.complete) {
      setSnapshotLoading(false);
      return;
    }
    if (offline) {
      setSnapshotLoading(false);
      setSnapshotError("التنقّل متاح ضمن الكروت المحمّلة؛ اتصل بالإنترنت لتحميل بقية القائمة.");
      return;
    }
    const request = new AbortController();
    let cancelled = false;
    const contextToken = context.token;
    setSnapshotLoading(true);
    setSnapshotError("");
    void api<{ ids: number[] }>(sourcePath, { signal: request.signal, marketRequireNetwork: true }).then(result => {
      if (cancelled || latest.current.scope !== scope || active.current?.token !== contextToken) return;
      if (!Array.isArray(result.ids) || result.ids.length > MAX_IDS)
        throw new Error("تعذّر قراءة ترتيب القائمة.");
      const current = active.current;
      const offset = current.source?.type === "catalog" ? current.source.offset :
        current.source?.type === "related" ? 0 : undefined;
      publish({ ...current, ids: mergeMarketNavigationIds(result.ids, current.source?.ids ?? current.ids, offset), complete: true });
    }).catch(cause => {
      if (cancelled || latest.current.scope !== scope || active.current?.token !== contextToken) return;
      if (cause instanceof ApiFailure && [401, 403].includes(cause.status)) {
        publish({ ...active.current, ids: [], complete: false });
        setSnapshotError("لم يعد مصدر التنقّل متاحًا لهذا الحساب.");
      } else {
        setSnapshotError("تعذّر تحميل ترتيب القائمة؛ يمكنك التنقّل ضمن الكروت المحمّلة وإعادة المحاولة.");
      }
    }).finally(() => {
      if (!cancelled && active.current?.token === contextToken) setSnapshotLoading(false);
    });
    return () => { cancelled = true; request.abort(); };
  }, [enabled, scope, context?.token, context?.complete, sourcePath, offline, retryCount]);

  useEffect(() => {
    if (!enabled || topTarget.current !== selected || !card || card.id !== selected) return;
    topTarget.current = null;
    const frame = requestAnimationFrame(() => {
      // Keep the source breadcrumb and Back button below the fixed site header.
      const target = document.querySelector<HTMLElement>(".medicine-market-catalog-navigation") ??
        document.querySelector<HTMLElement>("[data-market-card-navigation]");
      if (target) target.scrollIntoView({ block: "start", behavior: "auto" });
      else window.scrollTo({ top: 0, behavior: "auto" });
    });
    return () => cancelAnimationFrame(frame);
  }, [enabled, selected, card?.id]);

  useEffect(() => {
    const position = record(record(location.state)[RETURN_KEY]);
    if (!enabled || !scope || position.scope !== scope || typeof position.at !== "number" ||
        position.at < Date.now() - TTL || typeof position.scrollY !== "number") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stable = 0;
    let lastTop = -1;
    const deadline = Date.now() + 10_000;
    const cancel = () => { cancelled = true; if (timer) clearTimeout(timer); };
    for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) window.addEventListener(event, cancel, { passive: true });
    const restore = () => {
      if (cancelled) return;
      if (latest.current.selected !== null && latest.current.cardId !== latest.current.selected) {
        if (Date.now() < deadline) timer = setTimeout(restore, 100);
        return;
      }
      if (!restoreOpenDetails(position.openDetails) && Date.now() < deadline) {
        timer = setTimeout(restore, 100);
        return;
      }
      const anchor = typeof position.anchorId === "number" ? findCard(position.anchorId) : null;
      const top = anchor && typeof position.anchorTop === "number"
        ? window.scrollY + anchor.getBoundingClientRect().top - position.anchorTop
        : position.scrollY as number;
      window.scrollTo({ top: Math.max(0, top), behavior: "auto" });
      stable = anchor && Math.abs(top - lastTop) < 2 ? stable + 1 : 0;
      lastTop = top;
      // Scrolling towards the original position also lets the existing lazy lists
      // reload their pages before deciding that the anchor is missing.
      if (stable < 2 && Date.now() < deadline) timer = setTimeout(restore, 100);
    };
    const frame = requestAnimationFrame(restore);
    return () => {
      cancel(); cancelAnimationFrame(frame);
      for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) window.removeEventListener(event, cancel);
    };
  }, [enabled, scope, location.key]);

  useEffect(() => () => stepRequest.current?.abort(), []);

  const open = (id: number, source?: MarketNavigationSource): void => {
    const current = latest.current;
    if (!current.enabled || !current.scope || !Number.isSafeInteger(id) || id < 1) return;
    if (id === current.selected && !source) return;
    stepRequest.current?.abort();
    const focused = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : null;
    const anchor = findCard(id) ?? focused;
    const state = withoutReturn(current.location.state);
    const origin: NavigationOrigin = {
      url: current.location.pathname + current.location.search + current.location.hash,
      state, scope: current.scope, at: Date.now(), scrollY: window.scrollY,
      anchorId: id, anchorTop: anchor?.getBoundingClientRect().top ?? null,
      openDetails: captureOpenDetails(anchor),
      historyIndex: Number.isSafeInteger(window.history.state?.idx) ? window.history.state.idx : null,
    };
    const created = makeContext(current.scope, source ?? null, origin, id);
    writeContext(created);
    // Decorate the existing entry so both the on-page Back button and browser
    // Back restore the original list; do not add an extra history entry.
    navigate(origin.url, { replace: true, state: { ...state, [RETURN_KEY]: {
      scope: origin.scope, at: origin.at, scrollY: origin.scrollY,
      anchorId: origin.anchorId, anchorTop: origin.anchorTop,
      openDetails: origin.openDetails,
    } }, preventScrollReset: true });
    const search = new URLSearchParams(current.location.search);
    // Clear the visible search for the detail view; origin and source retain it.
    search.delete("q");
    search.set("card", String(id));
    topTarget.current = id;
    navigate({ pathname: ROOT, search: search.toString() }, {
      state: stateWithToken(state, created), preventScrollReset: true,
    });
  };

  const step = (direction: -1 | 1): void => {
    const current = latest.current;
    const initial = active.current;
    if (!current.enabled || !initial || !current.scope || initial.scope !== current.scope || current.selected === null ||
        tokenFromState(current.location.state, current.scope) !== initial.token) return;
    if (stepRequest.current) return;
    const request = new AbortController();
    stepRequest.current = request;
    retryDirection.current = direction;
    setStepLoading(true);
    setStepError("");
    void (async () => {
      let working = initial;
      while (!request.signal.aborted) {
        const index = working.ids.indexOf(current.selected!);
        const id = index < 0 ? undefined : working.ids[index + direction];
        if (id === undefined) break;
        try {
          await api<MarketDetail>(`${ROOT}/cards/${id}`, {
            signal: request.signal, marketFresh: true, marketRequireNetwork: !current.offline,
          });
        } catch (cause) {
          if (request.signal.aborted || latest.current.scope !== current.scope || active.current?.token !== initial.token) return;
          if (cause instanceof ApiFailure && [403, 404].includes(cause.status)) {
            // Hydration may have completed while this one card was checked.
            // Remove the rejected card from the latest sequence, not an older
            // seed-only copy that would discard the completed snapshot.
            const latestContext = active.current;
            working = { ...latestContext, ids: latestContext.ids.filter(value => value !== id) };
            publish(working);
            continue;
          }
          throw cause;
        }
        if (request.signal.aborted || latest.current.scope !== current.scope || active.current?.token !== initial.token ||
            latest.current.selected !== current.selected) return;
        const search = new URLSearchParams(current.location.search);
        search.set("card", String(id));
        topTarget.current = id;
        navigate({ pathname: ROOT, search: search.toString() }, {
          replace: true, state: stateWithToken(current.location.state, working), preventScrollReset: true,
        });
        break;
      }
    })().catch(() => {
      if (!request.signal.aborted && active.current?.token === initial.token)
        setStepError("تعذّر الانتقال إلى الكرت؛ أعد المحاولة.");
    }).finally(() => {
      if (stepRequest.current === request) {
        stepRequest.current = null;
        setStepLoading(false);
      }
    });
  };

  const back = (): boolean => {
    const current = latest.current;
    const origin = active.current?.origin;
    if (!current.enabled || !current.scope || !origin || origin.scope !== current.scope ||
        active.current?.token !== tokenFromState(current.location.state, current.scope)) return false;
    stepRequest.current?.abort();
    topTarget.current = null;
    if (origin.historyIndex !== null && window.history.state?.idx === origin.historyIndex + 1) {
      navigate(-1);
    } else {
      navigate(origin.url, { replace: true, state: { ...record(origin.state), [RETURN_KEY]: {
        scope: origin.scope, at: Date.now(), scrollY: origin.scrollY,
        anchorId: origin.anchorId, anchorTop: origin.anchorTop,
        openDetails: origin.openDetails,
      } }, preventScrollReset: true });
    }
    return true;
  };

  const index = !enabled || selected === null || context?.scope !== scope || context?.token !== token ? -1 : context.ids.indexOf(selected);
  return {
    open, step, back,
    previous: index > 0 ? context!.ids[index - 1] : null,
    next: index >= 0 ? context!.ids[index + 1] ?? null : null,
    loading: snapshotLoading || stepLoading,
    error: stepError || snapshotError,
    retry: () => {
      if (stepError && retryDirection.current !== null) step(retryDirection.current);
      else setRetryCount(value => value + 1);
    },
  };
}
