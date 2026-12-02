import { useEffect, useState } from "react";
import { Button, Notice } from "./ui";

export function MarketEntryLoading({ card = false, onRetry }: {
  card?: boolean;
  onRetry: () => void;
}) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 12_000);
    return () => window.clearTimeout(timer);
  }, []);
  if (!slow) return <Notice>{card ? "جارٍ تحميل الكرت…" : "جارٍ تحميل السوق الرئيسي…"}</Notice>;
  return <Notice tone="warning">
    <span>استغرق التحميل وقتًا أطول من المعتاد. </span>
    <Button type="button" size="compact" variant="secondary" onClick={onRetry}>إعادة المحاولة</Button>
  </Notice>;
}
