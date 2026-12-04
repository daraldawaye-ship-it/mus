import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { CompanyContext } from "../../../../packages/contracts/src/index.ts";
import type { RecentItemPhoto,RecentItemPhotosPage as Data } from "../../../../packages/contracts/src/recent-item-photos";
import { api,useSession } from "../api";
import { errorMessage } from "../phase2";
import { Button,Card,Dialog,Notice,PageHeader } from "../ui";
import "./recent-item-photos.css";

const localDate = new Intl.DateTimeFormat("ar-YE-u-ca-gregory",{timeZone:"Asia/Aden",dateStyle:"short",timeStyle:"short"});
const imageUrl = (imageId:string,size:"thumbnail"|"full")=>`/api/media/${encodeURIComponent(imageId)}/${size}`;

export function RecentItemPhotosPage({context}:{context:CompanyContext}) {
  const { user }=useSession(), companyId=context.company.id;
  const [search,setSearch]=useState(""),[q,setQ]=useState(""),[page,setPage]=useState(1);
  const [selected,setSelected]=useState<RecentItemPhoto|null>(null);
  useEffect(()=>{
    const id=window.setTimeout(()=>{const value=search.trim();if(value!==q){setQ(value);setPage(1);}},260);
    return ()=>window.clearTimeout(id);
  },[search,q]);
  const report=useQuery({
    queryKey:["recent-item-photos",companyId,user?.id,q,page],
    enabled:!!user?.owner,
    queryFn:({signal})=>api<Data>(`/companies/${companyId}/recent-item-photos?${new URLSearchParams({q,page:String(page)})}`,{signal}),
  });
  const rows=report.data?.items??[];
  return <>
    <PageHeader title="آخر صور الأصناف" description="صور الأصناف المحفوظة في دار الدواء، مرتبة من الأحدث."
      actions={<Button variant="secondary" size="compact" disabled={report.isFetching} onClick={()=>void report.refetch()}>
        {report.isFetching?"جارٍ التحديث…":"تحديث"}
      </Button>}/>
    <label className="field recent-item-photo-search">
      <span>ابحث باسم الصنف أو من رفع الصورة</span>
      <input type="search" value={search} maxLength={120} onChange={event=>setSearch(event.currentTarget.value)}/>
    </label>
    {report.isLoading&&<Notice>جارٍ تحميل الصور…</Notice>}
    {report.isError&&<Notice tone="error">{errorMessage(report.error)}</Notice>}
    {report.isSuccess&&!rows.length&&<Notice>لا توجد صور مطابقة.</Notice>}
    <div className="recent-item-photo-grid">
      {rows.map(row=><Card key={row.itemId} className="recent-item-photo">
        <button className="recent-item-photo-preview" type="button" aria-label={`عرض صورة ${row.name}`} onClick={()=>setSelected(row)}>
          <img loading="lazy" decoding="async" src={imageUrl(row.imageId,"thumbnail")} alt={row.name}/>
        </button>
        <Link to={`/companies/${companyId}/items/${row.itemId}`}>{row.name}</Link>
        {row.englishName&&<small><bdi>{row.englishName}</bdi></small>}
        <div><small>بواسطة: <strong>{row.savedBy??"غير مسجل"}</strong></small></div>
        <time dateTime={row.savedAt}>{localDate.format(new Date(row.savedAt))}</time>
        {row.archived&&<small>الصنف مؤرشف</small>}
      </Card>)}
    </div>
    {(page>1||report.data?.hasMore)&&<nav className="recent-item-photo-nav" aria-label="صفحات الصور">
      <Button variant="secondary" disabled={page===1||report.isFetching} onClick={()=>setPage(x=>x-1)}>الأحدث</Button>
      <span>صفحة {page}</span>
      <Button variant="secondary" disabled={!report.data?.hasMore||report.isFetching} onClick={()=>setPage(x=>x+1)}>الأقدم</Button>
    </nav>}
    {selected&&<Dialog open onClose={()=>setSelected(null)} title={selected.name}>
      <img className="recent-item-photo-full" src={imageUrl(selected.imageId,"full")} alt={selected.name}/>
    </Dialog>}
  </>;
}
