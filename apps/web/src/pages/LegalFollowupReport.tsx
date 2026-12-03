import { useQuery } from "@tanstack/react-query";
import { api, useSession } from "../api";

type Report = { id:number; finishedAt:string; summary:string };
const aden = new Intl.DateTimeFormat("ar-YE", {timeZone:"Asia/Aden",dateStyle:"medium",timeStyle:"short"});

export function LegalFollowupReport() {
  const { user, offlineMode } = useSession();
  const canRead = !!user?.owner && !offlineMode;
  const query = useQuery({
    queryKey:["legal","followup-report",user?.id],
    queryFn:({signal})=>api<{report:Report|null}>("/ai-tasks/legal-followup-report",{signal}),
    enabled:canRead, staleTime:30_000, refetchInterval:120_000, gcTime:0, retry:false,
  });
  const report = query.data?.report;
  if (!canRead) return null;
  return <section className="legal-followup-report" aria-label="آخر تقرير للمتابعة">
    <header>
      <strong>آخر تقرير للمتابعة</strong>
      {report&&<time dateTime={report.finishedAt}>{aden.format(new Date(report.finishedAt))} · عدن</time>}
    </header>
    {report ? <p>{report.summary}</p> : query.isError ? <p>تعذر تحميل تقرير المتابعة.</p>
      : query.isPending ? <p>جارٍ تحميل التقرير…</p> : <p>يظهر التقرير هنا بعد إقفال جولة المتابعة.</p>}
  </section>;
}
