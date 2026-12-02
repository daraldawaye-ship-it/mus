import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronLeft } from "lucide-react";
import { marketRelatedCardRules, marketRelatedViews, type MarketCard, type MarketKind, type MarketMeta, type MarketReferenceEntry, type MarketRelatedMedicinesPage, type MarketRelatedView } from "../../../../packages/contracts/src/medicine-market";
import { useSession } from "../api";
import { useMarketInfiniteQuery } from "../market-query";
import { MarketOfflineStatus } from "../MarketOfflineStatus";
import { errorMessage } from "../phase2";
import { Button, Card, Notice } from "../ui";
import { MarketCompactCard } from "./MarketCatalogSections";
import type { MarketNavigationSource } from "./market-navigation";

const titles: Partial<Record<MarketKind, string>> = {
  agent: "أصناف الوكيل",
  manufacturer: "أصناف الشركة المصنّعة",
  composition: "أصناف التركيب",
  medicine: "بدائل نفس التركيب",
  "drug-classification": "التراكيب المرتبطة",
  "scientific-name": "التراكيب المرتبطة",
};
const viewTitles: Record<MarketRelatedView, string> = {
  "scientific-names": "الأسماء العلمية المرتبطة",
  classifications: "التصانيف الدوائية المرتبطة",
};
const relatedLabels = { medicine: "الأصناف", composition: "التراكيب", "scientific-name": "الأسماء العلمية", "drug-classification": "التصانيف الدوائية" };

export function MarketRelatedMedicines({ card, types, references, onOpen, view }: {
  card: MarketCard;
  types: MarketMeta["types"];
  references: MarketReferenceEntry[];
  onOpen: (id: number, source?: MarketNavigationSource) => void;
  view?: MarketRelatedView;
}) {
  const { user } = useSession();
  const titleId = useId();
  const loadMore = useRef<HTMLDivElement>(null);
  const [delayedNextPage, setDelayedNextPage] = useState(false);
  const title = view ? viewTitles[view] : titles[card.kind];
  const relatedKind = view ? marketRelatedViews[view].kind : marketRelatedCardRules[card.kind]?.kind;
  const itemLabel = relatedLabels[relatedKind ?? "medicine"];
  const itemType = types.find(type => type.key === relatedKind);
  const path = useCallback((cursor: number | null) => {
    const query = new URLSearchParams();
    if (view) query.set("view", view);
    if (cursor !== null) query.set("cursor", String(cursor));
    return `/medicine-market/cards/${card.id}/related-medicines${query.size ? `?${query}` : ""}`;
  }, [card.id, view]);
  const list = useMarketInfiniteQuery<MarketRelatedMedicinesPage, number | null>({
    queryKey: ["medicine-market", user?.id, "related-medicines", card.id, card.revision, view],
    path,
    initialPageParam: null as number | null,
    getNextPageParam: last => last.nextCursor,
    enabled: !!title,
    preferFreshPage: cursor => card.kind === "agent" && cursor !== null,
  });
  const { fetchNextPage, hasNextPage, isFetching, isFetchingNextPage, isFetchNextPageError } = list;
  useEffect(() => {
    if (!isFetchingNextPage) { setDelayedNextPage(false); return; }
    const timer = window.setTimeout(() => setDelayedNextPage(true), 500);
    return () => window.clearTimeout(timer);
  }, [isFetchingNextPage, card.id, view]);
  useEffect(() => {
    if (!loadMore.current || !hasNextPage || isFetching || isFetchNextPageError ||
        typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        observer.disconnect();
        void fetchNextPage({ cancelRefetch: false });
      }
    }, { rootMargin: card.kind === "agent" ? "0px 0px 640px 0px" : "160px" });
    observer.observe(loadMore.current);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchNextPageError, card.id, card.kind, view]);

  if (!title) return null;
  const emptyMessage = card.kind === "medicine" && !list.marketStatus?.partial
    ? card.data.compositionId ? "لا توجد أصناف أخرى مرتبطة بنفس التركيب." : "لم يُربط هذا الصنف بتركيب بعد."
    : list.marketStatus?.partial ? `لا تتوفر ${itemLabel} المرتبطة على هذا الجهاز.` : `لا توجد روابط ضمن ${itemLabel}.`;
  const pages = list.data?.pages ?? [];
  // Local pages reconstructed from standalone cards do not know the group order.
  const grouped = card.kind === "agent" && pages[0]?.manufacturers !== undefined;
  const visiblePages = grouped ? pages.filter(page => page.manufacturers !== undefined) : pages;
  const items = [...new Map(visiblePages.flatMap(page => page.items)
    .map(item => [item.id, item])).values()];
  const manufacturers = new Map(visiblePages.flatMap(page =>
    (page.manufacturers ?? []).map(manufacturer => [String(manufacturer.id), manufacturer] as const)));
  const groups = new Map<string, typeof items>();
  const unassigned: typeof items = [];
  if (grouped) {
    for (const item of items) {
      const ref = item.data.manufacturerId;
      const key = typeof ref === "number" || typeof ref === "string" ? String(ref) : "";
      if (!manufacturers.has(key)) {
        unassigned.push(item);
        continue;
      }
      const group = groups.get(key);
      if (group) group.push(item);
      else groups.set(key, [item]);
    }
  }
  // Capture the order rendered below, including grouped manufacturers and the
  // final unassigned group, rather than deriving a new list from the opened card.
  const orderedItems = grouped
    ? [...manufacturers.keys()].flatMap(key => groups.get(key) ?? []).concat(unassigned)
    : items;
  const openRelated = (id: number) => onOpen(id, {
    type: "related", cardId: card.id, ...(view ? { view } : {}),
    ids: orderedItems.map(item => item.id),
    complete: list.isSuccess && !hasNextPage && !list.marketStatus?.partial,
  });
  const renderCards = (group: typeof items) => (
    <div className="market-compact-list">
      {group.map(item => <MarketCompactCard key={item.id} item={item}
        type={itemType} references={references} onOpen={openRelated} />)}
    </div>
  );
  return (
    <Card className="market-related-medicines">
      <section aria-labelledby={titleId}>
        <header className="market-catalog-section-heading">
          <h2 id={titleId}>{title}</h2>
        </header>
        <MarketOfflineStatus path={list.marketPath}/>
        {list.isPending && <Notice>جارٍ تحميل {itemLabel}…</Notice>}
        {!!list.error && <Notice tone="error">{errorMessage(list.error)}</Notice>}
        {list.isLoadingError && (
          <Button size="compact" variant="secondary" disabled={isFetching}
            onClick={() => void list.refetch()}>إعادة المحاولة</Button>
        )}
        {list.isSuccess && items.length === 0 && (
          <p className="market-section-empty">{emptyMessage}</p>
        )}
        {items.length > 0 && (grouped ? (
          <div className="market-related-manufacturers">
            {[...manufacturers].map(([key, manufacturer]) => {
              const group = groups.get(key);
              return group && (
                <div key={key}>
                  <h3>
                    <button type="button" className="medicine-market-link" onClick={() => onOpen(manufacturer.id)}>
                      <bdi>{manufacturer.name}</bdi><ChevronLeft size={13} aria-hidden="true" />
                    </button>
                  </h3>
                  {renderCards(group)}
                </div>
              );
            })}
            {unassigned.length > 0 && (
              <div key="unassigned">
                <h3>أصناف بدون مصنع</h3>
                {renderCards(unassigned)}
              </div>
            )}
          </div>
        ) : renderCards(items))}
        {hasNextPage && (
          <div ref={loadMore} className="market-catalog-section-footer">
            <Button size="compact" variant="secondary" disabled={isFetching}
              onClick={() => void fetchNextPage({ cancelRefetch: false })}>
              {isFetchingNextPage && delayedNextPage ? "جارٍ تحميل المزيد…" :
                isFetchNextPageError ? "إعادة المحاولة" : "عرض المزيد"}
            </Button>
          </div>
        )}
      </section>
    </Card>
  );
}
