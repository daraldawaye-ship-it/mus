import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, useSession } from "../api";

type Report = { id:number; publishedAt:string; summary:string };
const heading="أهم المهام المستعجلة الآن";
const aden = new Intl.DateTimeFormat("ar-YE", {timeZone:"Asia/Aden",dateStyle:"medium",timeStyle:"short"});
const listLine=/^\s*\d+[.)]\s+/u;

function formatted(line:string) {
  // React escapes all report text, including any pasted HTML.
  return line.split(/\*\*([^*]+)\*\*/gu).map((text,i)=>i%2?<strong key={i}>{text}</strong>:text);
}

export function LegalPrioritySections({summary}:{summary:string}) {
  const lines=summary.split(/\r?\n/u).map(line=>line.trim()).filter(Boolean);
  if(lines[0]?.replace(/\*\*/gu,"")===heading)lines.shift();
  const blocks:{kind:"list"|"paragraph";lines:string[]}[]=[];
  for(const line of lines){
    if(listLine.test(line)){
      const text=line.replace(listLine,"");
      if(blocks.at(-1)?.kind==="list")blocks.at(-1)!.lines.push(text);
      else blocks.push({kind:"list",lines:[text]});
    }else blocks.push({kind:"paragraph",lines:[line]});
  }
  return <div className="legal-priority-report-sections">
    {blocks.map((b,i)=>b.kind==="list"?<ol key={i}>{b.lines.map((line,j)=><li key={j}>{formatted(line)}</li>)}</ol>:<p key={i}>{formatted(b.lines[0]!)}</p>)}
  </div>;
}

function LegalPriorityFrame({ at, children }: { at?: string; children: ReactNode }) {
  return <section className="legal-followup-report" aria-label={heading}>
    <header>
      <h2>{heading}</h2>
      {at&&<time dateTime={at}>{aden.format(new Date(at))} · عدن</time>}
    </header>
    {children}
  </section>;
}

export function LegalFollowupReport({allowed}:{allowed:boolean}) {
  const { user, offlineMode } = useSession();
  const canRead = !!user && allowed && !offlineMode;
  const query = useQuery({
    queryKey:["legal","followup-report",user?.id],
    queryFn:({signal})=>api<{report:Report|null}>("/legal/followup-report",{signal}),
    enabled:canRead, staleTime:30_000, refetchInterval:120_000, gcTime:0, retry:false,
  });
  const report = query.data?.report;
  if (!canRead) return null;
  return <LegalPriorityFrame at={report?.publishedAt}>
    {report ? <LegalPrioritySections summary={report.summary}/> : query.isError ? <p>تعذر تحميل تقرير الأولويات.</p>
      : query.isPending ? <p>جارٍ تحميل التقرير…</p> : <p>يظهر التقرير هنا بعد إعداد تقرير الأولويات.</p>}
  </LegalPriorityFrame>;
}
