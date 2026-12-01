import { useCallback, useEffect, useId, useRef } from "react";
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
  const items = [...new Map((list.data?.pages.flatMap(page => page.items) ?? [])
    .map(item => [item.id, item])).values()];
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
        {items.length > 0 && (
          <div className="market-compact-list">
            {items.map(item => <MarketCompactCard key={item.id} item={item}
              type={itemType} references={references} onOpen={onOpen} />)}
          </div>
        )}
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
