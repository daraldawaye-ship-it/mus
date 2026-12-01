import { useCallback, useEffect, useId, useRef } from "react";
import { ChevronLeft } from "lucide-react";
import { marketRelatedCardRules, type MarketCard, type MarketKind, type MarketMeta, type MarketReferenceEntry, type MarketRelatedMedicinesPage } from "../../../../packages/contracts/src/medicine-market";
import { useSession } from "../api";
import { useMarketInfiniteQuery } from "../market-query";
import { MarketOfflineStatus } from "../MarketOfflineStatus";
import { errorMessage } from "../phase2";
import { Button, Card, Notice } from "../ui";
import { MarketCompactCard } from "./MarketCatalogSections";

const titles: Partial<Record<MarketKind, string>> = {
  agent: "أصناف الوكيل",
  manufacturer: "أصناف الشركة المصنّعة",
  composition: "أصناف التركيب",
  medicine: "بدائل نفس التركيب",
  "drug-classification": "التراكيب المرتبطة",
};

export function MarketRelatedMedicines({ card, types, references, onOpen }: {
  card: MarketCard;
  types: MarketMeta["types"];
  references: MarketReferenceEntry[];
  onOpen: (id: number) => void;
}) {
  const { user } = useSession();
  const titleId = useId();
  const loadMore = useRef<HTMLDivElement>(null);
  const title = titles[card.kind];
  const relatedKind = marketRelatedCardRules[card.kind]?.kind;
  const itemLabel = relatedKind === "composition" ? "تراكيب" : "أصناف";
  const itemType = types.find(type => type.key === relatedKind);
  const path = useCallback((cursor: number | null) =>
    `/medicine-market/cards/${card.id}/related-medicines${cursor === null ? "" : `?cursor=${cursor}`}`,
  [card.id]);
  const list = useMarketInfiniteQuery<MarketRelatedMedicinesPage, number | null>({
    queryKey: ["medicine-market", user?.id, "related-medicines", card.id, card.revision],
    path,
    initialPageParam: null as number | null,
    getNextPageParam: last => last.nextCursor,
    enabled: !!title,
    preferFreshPage: cursor => card.kind === "agent" && cursor !== null,
  });
  const { fetchNextPage, hasNextPage, isFetching, isFetchNextPageError } = list;
  useEffect(() => {
    if (!loadMore.current || !hasNextPage || isFetching || isFetchNextPageError ||
        typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        observer.disconnect();
        void fetchNextPage({ cancelRefetch: false });
      }
    }, { rootMargin: "160px" });
    observer.observe(loadMore.current);
    return () => observer.disconnect();
  }, [fetchNextPage, hasNextPage, isFetching, isFetchNextPageError, card.id]);

  if (!title) return null;
  const emptyMessage = card.kind === "medicine" && !list.marketStatus?.partial
    ? card.data.compositionId ? "لا توجد أصناف أخرى مرتبطة بنفس التركيب." : "لم يُربط هذا الصنف بتركيب بعد."
    : `لا توجد ${itemLabel} مرتبطة${list.marketStatus?.partial ? " محفوظة على هذا الجهاز" : ""}.`;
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
  const renderCards = (group: typeof items) => (
    <div className="market-compact-list">
      {group.map(item => <MarketCompactCard key={item.id} item={item}
        type={itemType} references={references} onOpen={onOpen} />)}
    </div>
  );
  return (
    <Card className="market-related-medicines">
      <section aria-labelledby={titleId}>
        <header className="market-catalog-section-heading">
          <h2 id={titleId}>{title}</h2>
        </header>
        <MarketOfflineStatus path={list.marketPath}/>
        {list.isPending && <Notice>جارٍ تحميل {relatedKind === "composition" ? "التراكيب" : "الأصناف"}…</Notice>}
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
              {list.isFetchingNextPage ? "جارٍ تحميل المزيد…" :
                isFetchNextPageError ? "إعادة المحاولة" : "عرض المزيد"}
            </Button>
          </div>
        )}
      </section>
    </Card>
  );
}
