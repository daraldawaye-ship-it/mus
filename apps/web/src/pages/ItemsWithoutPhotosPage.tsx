import { useRef, useState, type ChangeEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, ImagePlus } from "lucide-react";
import type { CompanyContext } from "../../../../packages/contracts/src/index.ts";
import { missingItemPhotoShelves, type MissingItemPhotoShelf } from "../../../../packages/contracts/src/missing-item-photo-shelves";
import { api, useSession } from "../api";
import { errorMessage } from "../phase2";
import { prepareMarketImage } from "../prepareMarketImage";
import { Button, Card, Notice, PageHeader } from "../ui";
import "./items-without-photos.css";

type Item={id:number;name:string;englishName:string;shelf:string};
type Result={items:Item[];total:number;pageSize:number;page:number};

function AddItemPhoto({item,endpoint,onSaved}:{item:Item;endpoint:string;onSaved:(alreadySaved:boolean,points:string)=>void}) {
  const camera=useRef<HTMLInputElement>(null), source=useRef<HTMLInputElement>(null);
  const locked=useRef(false);
  const [options,setOptions]=useState(false), [busy,setBusy]=useState(false), [error,setError]=useState("");
  async function selected(e:ChangeEvent<HTMLInputElement>) {
    const file=e.currentTarget.files?.[0];e.currentTarget.value="";
    if(!file||locked.current)return;
    locked.current=true;setBusy(true);setOptions(false);setError("");
    try {
      const {dataUrl}=await prepareMarketImage(file,"medicine");
      const result=await api<{alreadySaved:boolean;pointsAwarded:string}>(`${endpoint}/${item.id}/image`,{
        method:"PATCH",body:{image:dataUrl},
      });
      onSaved(result.alreadySaved,result.pointsAwarded);
    } catch(reason) {setError(errorMessage(reason));}
    finally {locked.current=false;setBusy(false);}
  }
  return <div className="missing-item-photo-controls">
    <Button type="button" size="compact" disabled={busy} aria-expanded={options}
      aria-label={`إضافة صورة: ${item.name}`} onClick={()=>setOptions(!options)}>
      <ImagePlus size={16} aria-hidden="true"/>{busy?"جارٍ الحفظ…":"إضافة صورة"}
    </Button>
    {options&&<div className="missing-item-photo-options">
      <Button type="button" size="compact" variant="secondary" onClick={()=>camera.current?.click()}><Camera size={15} aria-hidden="true"/> الكاميرا</Button>
      <Button type="button" size="compact" variant="secondary" onClick={()=>source.current?.click()}>من الجهاز</Button>
    </div>}
    <input type="file" hidden ref={camera} accept="image/*" capture="environment" onChange={e=>void selected(e)}/>
    <input type="file" hidden ref={source} accept="image/*" onChange={e=>void selected(e)}/>
    {error&&<small role="alert">{error}</small>}
  </div>;
}

export function ItemsWithoutPhotosPage({context}:{context:CompanyContext}) {
  const {user}=useSession(), client=useQueryClient(), companyId=context.company.id;
  const [group,setGroup]=useState<MissingItemPhotoShelf|null>(null);
  const [page,setPage]=useState(1),[notice,setNotice]=useState("");
  const endpoint=`/companies/${companyId}/items-without-photos`;
  const prefix=["items-without-photos",companyId,user?.id];
  const current=[...prefix,group,page];
  const report=useQuery({
    queryKey:current,enabled:!!group&&!!user,queryFn:({signal})=>api<Result>(
      `${endpoint}?group=${group}&page=${page}`,{signal}),
  });
  const data=report.data;
  const items=data?.items??[];
  const pages=data?Math.max(1,Math.ceil(data.total/data.pageSize)):1;
  function saved(item:Item,alreadySaved:boolean,points:string) {
    setNotice(alreadySaved?`للصنف «${item.name}» صورة محفوظة بالفعل.`:`حُفظت صورة «${item.name}».${points!=="0"?` أضيفت ${points} نقطة للمحفظة.`:""}`);
    client.setQueryData<Result>(current,old=>old?{...old,total:Math.max(0,old.total-1),items:old.items.filter(row=>row.id!==item.id)}:old);
    if(items.length===1&&page>1)setPage(page-1);
    void client.invalidateQueries({queryKey:prefix});
  }
  return <>
    <PageHeader title="أصناف بدون صور" description="اختر مجموعة الرفوف لعرض الأصناف المتوفرة التي لا توجد لها صورة."/>
    <div className="missing-item-photo-groups" role="group" aria-label="مجموعات الرفوف">
      {(Object.entries(missingItemPhotoShelves) as [MissingItemPhotoShelf,{label:string}][]).map(([key,{label}])=>
        <Button key={key} type="button" aria-pressed={group===key} variant={group===key?"primary":"secondary"}
          onClick={()=>{setGroup(key);setPage(1);setNotice("");}}>{label}</Button>)}
    </div>
    <p role="status" aria-live="polite">{notice}</p>
    {group&&report.isLoading&&<Notice>جارٍ تحميل الأصناف…</Notice>}
    {group&&report.isError&&<Notice tone="error">{errorMessage(report.error)}</Notice>}
    {group&&data&&<Card>
      <p>المتوفر بدون صورة: <bdi>{data.total}</bdi></p>
      {items.length ? <div className="missing-item-photo-table">
        <table><thead><tr><th scope="col">اسم الصنف عربي</th><th scope="col">اسم الصنف إنجليزي</th>
          <th scope="col">الرف</th><th scope="col">إضافة الصورة</th></tr></thead>
          <tbody>{items.map(item=><tr key={item.id}><td>{item.name}</td><td><bdi>{item.englishName||"—"}</bdi></td>
            <td>{item.shelf||"بلا رف"}</td><td><AddItemPhoto item={item} endpoint={endpoint} onSaved={(already,points)=>saved(item,already,points)}/></td></tr>)}</tbody>
        </table>
      </div>:<Notice>لا توجد أصناف مطابقة في هذه الصفحة.</Notice>}
      {pages>1&&<div className="missing-item-photo-groups">
        <Button type="button" variant="secondary" disabled={page<=1||report.isFetching} onClick={()=>setPage(page-1)}>السابق</Button>
        <span>صفحة {page} من {pages}</span>
        <Button type="button" variant="secondary" disabled={page>=pages||report.isFetching} onClick={()=>setPage(page+1)}>التالي</Button>
      </div>}
    </Card>}
  </>;
}
