import { useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { Link } from "react-router-dom";
import { auditActionLabels, auditTargetLabels } from "../../../../packages/contracts/src/index";
import { api, useSession } from "../api";
import { marketBrowserCode, marketBrowserName } from "../market-browser-display";
import { Button, Card, DataTable, Dialog, Field, Notice, PageHeader, Select } from "../ui";
import { initialMergeState, logPageSize, mergeLogPage, type Audience, type LogCursor, type LogPage, type LogRow, type LogChange } from "../unified-activity-log";

type Filters={from:string;to:string;user:string;audience:Audience};
type Activity={id:string;occurredAt:string;actorName:string|null;anonymous:boolean;actionLabel:string;pathname:string;eventDetail:string|null;browserProfileId?:string|null;browserLabel?:string|null;browser?:string|null;browserOS?:string|null};
type Audit={id:string;occurredAt:string;actorId:number|null;actorName:string|null;action:string;targetType:string;targetId:number|null;hasValues:boolean;changes?:LogChange[]};
type SourcePage<T>={items:T[];nextCursor:LogCursor|null};
const actionLabels:Record<string,string>=auditActionLabels;
const targetLabels:Record<string,string>=auditTargetLabels;
const timer=new Intl.DateTimeFormat("ar-YE",{timeZone:"Asia/Aden",dateStyle:"short",timeStyle:"short"});
const iso=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Aden",year:"numeric",month:"2-digit",day:"2-digit"});
const today=()=>{
  const v=Object.fromEntries(iso.formatToParts(new Date()).map(p=>[p.type,p.value]));
  return v.year+"-"+v.month+"-"+v.day;
};
const startingFilters=():Filters=>{const day=today();return {from:day,to:day,user:"",audience:"all"};};
const safeContext=(path:string)=>{
  if(path==="public.medicine_market"||path.startsWith("/medicine-market"))return "سوق الأدوية";
  if(path.startsWith("/companies/"))return "صفحة في الشركة";
  if(path==="/"||path==="public.home")return "الرئيسي";
  if(!path)return "—";
  return path.split(/[?#]/,1)[0]||"—";
};

const fieldNames:Record<string,string>={
  "":"القيمة",name:"الاسم",displayName:"الاسم الظاهر",label:"الاسم",mode:"الوضع",color:"اللون",
  description:"الوصف",title:"العنوان",notes:"الملاحظات",status:"الحالة",role:"الدور",
  amount:"المبلغ",price:"السعر",defaultSalePrice:"سعر البيع الافتراضي",defaultPurchasePrice:"سعر الشراء الافتراضي",
  phone:"الهاتف",archived:"مؤرشف",enabled:"التفعيل",value:"القيمة",quantity:"الكمية",
  agentId:"الوكيل",manufacturerId:"الشركة المصنّعة",compositionId:"التركيب",
};
function ChangeCell({row,side}:{row:LogRow;side:"before"|"after"}){
  if(!row.changes?.length)return <span className="muted">—</span>;
  return <div style={{display:"grid",gap:4,whiteSpace:"normal",overflowWrap:"anywhere"}}>
    {row.changes.map((change,i)=><div key={change.field+":"+i}>
      <small className="muted">{Object.hasOwn(fieldNames,change.field)?fieldNames[change.field]:change.field}:</small>{" "}
      <bdi>{change[side]===null?"—":change[side]===""?"(فارغ)":change[side]}</bdi>
    </div>)}
  </div>;
}

export default function UnifiedActivityLogPage(){
 const {user}=useSession();
 const [filters,setFilters]=useState(startingFilters);
 const [draft,setDraft]=useState(filters);
 const [page,setPage]=useState(1);
 const [refresh,setRefresh]=useState(0);
 const viewVersion=useRef(0);
 const [detail,setDetail]=useState<LogRow|null>(null);
 const invalid=!!(draft.from&&draft.to&&draft.from>draft.to);
 const log=useInfiniteQuery({
   queryKey:["unified-activity-log",user?.id,filters,refresh],
   gcTime:0,retry:false,refetchOnWindowFocus:false,
   initialPageParam:initialMergeState(filters.audience),
   getNextPageParam:(last:LogPage)=>last.next??undefined,
   queryFn:({pageParam,signal}):Promise<LogPage>=>mergeLogPage(pageParam,filters.audience,async(source,cursor)=>{
      const params=new URLSearchParams();
      if(filters.from)params.set("from",filters.from);
      if(filters.to)params.set("to",filters.to);
      if(filters.user)params.set("user",filters.user);
      if(cursor){params.set("cursorAt",cursor.at);params.set("cursorId",cursor.id);}
      if(source==="activity"){
        params.set("guestDevices","true");
        if(filters.audience!=="all")params.set("audience",filters.audience);
        const data=await api<SourcePage<Activity>>("/interest-events/activity?"+params,{signal});
        return {nextCursor:data.nextCursor,rows:data.items.map(r=>{
          const browser=r.browserProfileId?marketBrowserName(r.browserLabel,r.browser,r.browserOS):undefined;
          return {
          id:"activity:"+r.id,at:r.occurredAt,actor:r.anonymous?(browser??"زائر غير مسجل"):(r.actorName||"مستخدم مسجّل"),
          anonymous:r.anonymous,source,action:r.actionLabel+(r.eventDetail&&r.eventDetail!==r.actionLabel?" · "+r.eventDetail:""),
          context:safeContext(r.pathname),eventId:r.id,
          browser,
          browserCode:r.browserProfileId?marketBrowserCode(r.browserProfileId):undefined,
        };})};
      }
      if(filters.audience==="registered")params.set("audience","registered");
      const data=await api<SourcePage<Audit>>("/activity-log/audit?"+params,{signal});
      return {nextCursor:data.nextCursor,rows:data.items.map(r=>({
        id:"audit:"+r.id,at:r.occurredAt,actor:r.actorName||(r.actorId===null?"النظام":"مستخدم مسجّل"),
        anonymous:false,source,action:actionLabels[r.action]??r.action, eventId:r.id,
        targetType:targetLabels[r.targetType]??r.targetType,targetId:r.targetId,changes:r.changes??[],
        context:"سجل التدقيق العام",auditId:r.hasValues?r.id:undefined,
      }))};
   }),
 });
 const snapshots=useQuery({
   queryKey:["unified-activity-values",user?.id,detail?.auditId],
   queryFn:({signal})=>api<{before:unknown;after:unknown}>("/activity-log/audit/"+detail!.auditId,{signal}),
   enabled:!!detail?.auditId,gcTime:0,refetchOnWindowFocus:false,retry:false,
 });
 const cols=useMemo<ColumnDef<LogRow,unknown>[]>(()=>[
   {accessorKey:"at",header:"التاريخ والوقت",size:155,enableSorting:false,cell:({row})=>timer.format(new Date(row.original.at))},
   {accessorKey:"actor",header:"المستخدم أو الزائر",size:165,enableSorting:false},
   {accessorKey:"action",header:"الإجراء",size:330,enableSorting:false,cell:({row})=>{
      const r=row.original;return <div>
        <small className="muted">{r.source==="audit"?"تدقيق":"تصفح"}</small>{" · "}
        {r.auditId?<Button type="button" variant="ghost" size="compact" onClick={()=>setDetail(r)} title="عرض القيم قبل وبعد">{r.action}</Button>:r.action}
      </div>;
   }},
   {accessorKey:"context",header:"من أين",size:145,enableSorting:false},
   {id:"before",header:"قبل التعديل",size:205,enableSorting:false,cell:({row})=><ChangeCell row={row.original} side="before"/>},
   {id:"after",header:"بعد التعديل",size:205,enableSorting:false,cell:({row})=><ChangeCell row={row.original} side="after"/>},
   {id:"browser",header:"اسم الجهاز",accessorFn:r=>r.browser??"—",size:175,enableSorting:false},
   {id:"browserCode",header:"رمز الجهاز",accessorFn:r=>r.browserCode??"—",size:130,enableSorting:false},
   {id:"targetType",header:"نوع السجل",accessorFn:r=>r.targetType??"—",size:135,enableSorting:false},
   {id:"targetId",header:"معرّف السجل",accessorFn:r=>r.targetId??"—",size:115,enableSorting:false},
   {id:"eventId",header:"معرّف الحدث",accessorFn:r=>r.eventId??"—",size:120,enableSorting:false},
 ],[]);
 const pages=log.data?.pages??[];
 const rows=pages[page-1]?.rows??[];
 const hasNext=page<pages.length||!!log.hasNextPage;
 const go=async(n:number)=>{
   if(n<1||log.isFetching)return;
   if(n<=pages.length){setPage(n);return;}
   if(n===pages.length+1&&hasNext){
     const version=viewVersion.current;
     const out=await log.fetchNextPage();
     if(version===viewVersion.current&&(out.data?.pages.length??0)>=n)setPage(n);
   }
 };
 const submit=(f:Filters)=>{viewVersion.current++;setDetail(null);setPage(1);setFilters(f);setRefresh(x=>x+1);};
 return <>
   <PageHeader title="سجل النشاط" description="حركات التصفح وأحداث التدقيق العام، من الأحدث. السجل العام الأصلي لم يتغير."
     actions={<><Link to="/market-browsers">أجهزة السوق</Link>{" · "}<Link to="/audit">السجل العام</Link></>} />
   <Card>
     <form className="table-filters" onSubmit={e=>{e.preventDefault();if(!invalid)submit({...draft,user:draft.user.trim()});}}>
       <Field label="من تاريخ" type="date" value={draft.from} onChange={e=>setDraft({...draft,from:e.target.value})}/>
       <Field label="إلى تاريخ" type="date" value={draft.to} onChange={e=>setDraft({...draft,to:e.target.value})}/>
       <Select label="المستخدمون" value={draft.audience} onChange={e=>setDraft({...draft,audience:e.target.value as Audience})}>
         <option value="all">الكل</option><option value="registered">المسجّلون</option><option value="visitors">الزوار فقط</option>
       </Select>
       <Field label="اسم المستخدم" type="search" maxLength={100} placeholder="اسم المستخدم أو جهاز الزائر" value={draft.user}
         onChange={e=>setDraft({...draft,user:e.target.value})}/>
       <Button type="submit" size="compact" disabled={invalid}>تطبيق</Button>
       <Button type="button" size="compact" variant="secondary" disabled={log.isFetching} onClick={()=>submit(filters)}>تحديث</Button>
     </form>
     {invalid&&<Notice tone="error">تاريخ البداية يجب ألا يكون بعد النهاية.</Notice>}
     {log.isError&&<Notice tone="error">تعذّر جلب السجل. أعد المحاولة من زر «تحديث».</Notice>}
     {!rows.length&&hasNext&&!log.isFetching&&<Notice>لم تظهر نتائج في هذه الدفعة. اضغط الصفحة التالية للبحث في الأقدم.</Notice>}
     <DataTable columns={cols} data={rows} total={rows.length} cursorHasNext={hasNext}
       page={page} pageSize={logPageSize} pageSizeOptions={[logPageSize]} onPageChange={n=>void go(n)} onPageSizeChange={()=>{}}
       sorting={[]} onSortingChange={()=>{}} loading={log.isFetching} selectionMode="none" ariaLabel="جدول سجل النشاط"/>
   </Card>
   <Dialog open={!!detail} onClose={()=>setDetail(null)} title={detail?.action??"تفاصيل الحدث"}>
     {snapshots.isPending?<Notice>جارٍ تحميل التفاصيل…</Notice>:snapshots.isError?
       <Notice tone="error">تعذّر تحميل التفاصيل. <Button type="button" size="compact" onClick={()=>void snapshots.refetch()}>إعادة المحاولة</Button></Notice>:
       snapshots.data&&<div className="stack">
         <section><h3>قبل التغيير</h3>{snapshots.data.before==null?"لا توجد قيم":<pre className="json-value" dir="ltr">{JSON.stringify(snapshots.data.before,null,2)}</pre>}</section>
         <section><h3>بعد التغيير</h3>{snapshots.data.after==null?"لا توجد قيم":<pre className="json-value" dir="ltr">{JSON.stringify(snapshots.data.after,null,2)}</pre>}</section>
       </div>}
   </Dialog>
 </>;
}
