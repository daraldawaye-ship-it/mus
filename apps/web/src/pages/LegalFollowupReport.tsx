import type { ReactNode } from "react";
import { legalTaskState } from "../../../../packages/contracts/src/legal-task-state";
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

type ScopedTask = {
  id: number;
  title: string;
  status: string;
  due_at: string | null;
  follow_up_required?: boolean;
  cases: {id:number;title:string;next_hearing:string|null}[];
};
const dayInAden=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Aden",year:"numeric",month:"2-digit",day:"2-digit"});
const shortDate=new Intl.DateTimeFormat("ar-YE",{timeZone:"Asia/Aden",day:"numeric",month:"long"});

export function ScopedLegalFollowupReport({ tasks, checkedAt }: {tasks: readonly ScopedTask[];checkedAt:number}) {
  // The existing legal-task response has already been filtered server-side for
  // every linked case. Never fetch or attempt to filter the owner's private prose.
  if (!checkedAt) return null;
  const at=new Date(checkedAt);
  const today=dayInAden.format(at);
  const active=tasks.filter(task=>task.cases.length && task.status!=="submitted" &&
    !["done","inactive"].includes(legalTaskState(task.status)));
  const top=active.slice(0,4);
  const caseMap=new Map<number,ScopedTask["cases"][number]>();
  for(const task of active)for(const c of task.cases){
    if(c.next_hearing && /^\d{4}-\d{2}-\d{2}$/.test(c.next_hearing) &&
       c.next_hearing>=today && !caseMap.has(c.id)) caseMap.set(c.id,c);
  }
  const hearings=[...caseMap.values()].sort((a,b)=>a.next_hearing!.localeCompare(b.next_hearing!)).slice(0,4);
  return <LegalPriorityFrame at={at.toISOString()}>
    <div className="legal-priority-report-sections">
      {top.length ? <ol>{top.map(task=><li key={task.id}>
        <strong>{task.title}</strong>{task.follow_up_required?" · مطلوب تحديث النتيجة":""} (#{task.id})
      </li>)}</ol> : <p>لا توجد مهام مفتوحة في قضاياك المتاحة.</p>}
      {!!hearings.length&&<p><strong>الجلسات القادمة المسجلة:</strong>{" "}
        {hearings.map(c=>c.title+"، "+shortDate.format(new Date(c.next_hearing!+"T12:00:00+03:00"))).join("؛ ")}.
      </p>}
    </div>
  </LegalPriorityFrame>;
}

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
  return <LegalPriorityFrame at={report?.publishedAt}>
    {report ? <LegalPrioritySections summary={report.summary}/> : query.isError ? <p>تعذر تحميل تقرير الأولويات.</p>
      : query.isPending ? <p>جارٍ تحميل التقرير…</p> : <p>يظهر التقرير هنا بعد إعداد تقرير الأولويات.</p>}
  </LegalPriorityFrame>;
}
