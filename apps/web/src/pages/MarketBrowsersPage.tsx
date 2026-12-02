import { useRef,useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { ColumnDef } from "@tanstack/react-table";
import { Link } from "react-router-dom";
import { api,useSession } from "../api";
import { marketBrowserCode,marketBrowserName } from "../market-browser-display";
import { Button,Card,DataTable,Field,Notice,PageHeader } from "../ui";

type Browser={id:string;label:string;browser:string;operatingSystem:string;deviceKind:string;firstSeenAt:string;lastSeenAt:string};
type Cursor={at:string;id:string};
type Browsers={items:Browser[];nextCursor:Cursor|null};
const date=new Intl.DateTimeFormat("ar-YE",{dateStyle:"short",timeStyle:"short",timeZone:"Asia/Aden"});
const kinds:Record<string,string>={desktop_browser:"حاسوب",mobile_browser:"هاتف · متصفح",android_app:"أندرويد · التطبيق",iphone_app:"آيفون · التطبيق"};
const columns:ColumnDef<Browser,unknown>[]=[
  {id:"code",header:"رمز المتصفح",accessorFn:x=>marketBrowserCode(x.id),size:125,enableSorting:false},
  {id:"label",header:"اسم المتصفح",accessorFn:x=>marketBrowserName(x.label,x.browser,x.operatingSystem),size:190,enableSorting:false},
  {id:"kind",header:"نوع الجهاز",accessorFn:x=>kinds[x.deviceKind]??"—",size:150,enableSorting:false},
  {id:"first",header:"أول ظهور",accessorFn:x=>date.format(new Date(x.firstSeenAt)),size:155,enableSorting:false},
  {id:"last",header:"آخر ظهور",accessorFn:x=>date.format(new Date(x.lastSeenAt)),size:155,enableSorting:false},
];
export default function MarketBrowsersPage(){
 const {user}=useSession();
 const [draft,setDraft]=useState(""),[q,setQ]=useState(""),[page,setPage]=useState(1),[refresh,setRefresh]=useState(0);
 const version=useRef(0);
 const browsers=useInfiniteQuery({
   queryKey:["market-browsers",user?.id,q,refresh],gcTime:0,retry:false,refetchOnWindowFocus:false,
   initialPageParam:null as Cursor|null,getNextPageParam:(last:Browsers)=>last.nextCursor??undefined,
   queryFn:({pageParam,signal}):Promise<Browsers>=>{
     const p=new URLSearchParams({q});
     if(pageParam){p.set("cursorAt",pageParam.at);p.set("cursorId",pageParam.id);}
     return api("/market-browsers?"+p,{signal});
   },
 });
 const pages=browsers.data?.pages??[],rows=pages[page-1]?.items??[];
 const hasNext=page<pages.length||!!browsers.hasNextPage;
 const go=async(n:number)=>{
   if(n<1||browsers.isFetching)return;
   if(n<=pages.length){setPage(n);return;}
   if(n===pages.length+1&&hasNext){
     const v=version.current,out=await browsers.fetchNextPage();
     if(v===version.current&&(out.data?.pages.length??0)>=n)setPage(n);
   }
 };
 const submit=(value:string)=>{version.current++;setQ(value.trim());setPage(1);setRefresh(x=>x+1);};
 return <>
  <PageHeader title="أجهزة السوق" description="سجل واحد لكل متصفح. تبديل الحساب لا يضيف جهازًا؛ متصفح آخر له رمز آخر."
   actions={<Link to="/activity-log">سجل النشاط</Link>}/>
  <Card>
   <form className="table-filters" onSubmit={e=>{e.preventDefault();submit(draft);}}>
    <Field label="ابحث بالرمز أو المتصفح أو النظام" type="search" maxLength={100} value={draft} onChange={e=>setDraft(e.target.value)}/>
    <Button type="submit" size="compact">بحث</Button>
    <Button type="button" size="compact" variant="secondary" disabled={browsers.isFetching} onClick={()=>submit(q)}>تحديث</Button>
   </form>
   {browsers.isError&&<Notice tone="error">تعذّر تحميل السجل. حاول مرة أخرى.</Notice>}
   <DataTable columns={columns} data={rows} total={rows.length} page={page} pageSize={30} pageSizeOptions={[30]}
     cursorHasNext={hasNext} onPageChange={n=>void go(n)} onPageSizeChange={()=>{}}
     sorting={[]} onSortingChange={()=>{}} loading={browsers.isFetching} selectionMode="none" ariaLabel="جدول أجهزة السوق"/>
  </Card>
 </>;
}
