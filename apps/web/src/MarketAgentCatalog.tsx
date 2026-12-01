import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { api, useScopeGuard, useSession } from "./api";
import { prepareMarketImage } from "./MarketImageUpload";
import { ImagePreviewModal } from "./ImagePreviewModal";
import { useMarketImage } from "./market-offline-images";
import { useMarketQuery } from "./market-query";
import { errorMessage } from "./phase2";
import "./MarketAgentCatalog.css";

type Photo={id:string;position:number};
const root="/medicine-market";
const url=(id:string,size:"thumbnail"|"main")=>`/api${root}/agent-catalog-images/${id}/${size}`;

function CatalogThumb({photo,alt}:{photo:Photo;alt:string}){
  const ref=useRef<HTMLSpanElement>(null);
  const [visible,setVisible]=useState(false);
  useEffect(()=>{
    if(visible||!ref.current)return;
    if(typeof IntersectionObserver==="undefined"){setVisible(true);return;}
    const observer=new IntersectionObserver(([entry])=>{
      if(entry?.isIntersecting){setVisible(true);observer.disconnect();}
    });
    observer.observe(ref.current);
    return ()=>observer.disconnect();
  },[visible]);
  const image=useMarketImage(visible?url(photo.id,"thumbnail"):null);
  return <span ref={ref} className="market-agent-catalog-thumb">
    {image.src?<img src={image.src} alt={alt} decoding="async"/>:
      image.failed?<span>الصورة غير متاحة</span>:null}
  </span>;
}

export function MarketAgentCatalog({cardId,offline}:{cardId:number;offline:boolean}){
  const {user,visitorOnly,employeePreview}=useSession();
  const guard=useScopeGuard(`public:market-agent-catalog:${cardId}`);
  const manage=!!user?.owner&&!user.archived&&!user.suspended&&!visitorOnly&&!employeePreview;
  const path=`${root}/cards/${cardId}/agent-catalog`;
  const q=useMarketQuery<{items:Photo[]}>({
    path,queryKey:["medicine-market",user?.id,"agent-catalog",cardId],fresh:true,
  });
  const [recent,setRecent]=useState<Photo[]>([]);
  const items=[...new Map([...(q.data?.items??[]),...recent].map(p=>[p.id,p])).values()]
    .sort((a,b)=>a.position-b.position);
  const title=useId(), fileLabel=useId();
  const track=useRef<HTMLDivElement>(null);
  const locked=useRef(false);
  const [arrows,setArrows]=useState({next:false,previous:false});
  const [progress,setProgress]=useState("");
  const [problem,setProblem]=useState("");
  function measure(){
    const el=track.current;
    if(!el)return;
    const offset=Math.abs(el.scrollLeft), next=el.scrollWidth-el.clientWidth-offset>3, previous=offset>3;
    setArrows(current=>current.next===next&&current.previous===previous?current:{next,previous});
  }
  useEffect(()=>{
    const el=track.current;
    if(!el)return;
    measure();
    if(typeof ResizeObserver==="undefined")return;
    const ro=new ResizeObserver(measure);ro.observe(el);
    return ()=>ro.disconnect();
  },[items.length]);
  function scroll(forward:boolean){
    const el=track.current;
    if(el)el.scrollBy({left:(forward?-1:1)*Math.round(el.clientWidth*.78),behavior:"smooth"});
  }
  async function add(event:ChangeEvent<HTMLInputElement>){
    const files=[...event.currentTarget.files??[]];event.currentTarget.value="";
    if(!files.length||locked.current||offline||!manage||!guard.isCurrent())return;
    locked.current=true;setProblem("");
    const picked=files.slice(0,Math.max(0,50-items.length));
    if(!picked.length){locked.current=false;setProblem("وصلت القائمة إلى 50 صورة.");return;}
    const errors:string[]=[];
    if(picked.length<files.length)errors.push("تجاوز اختيارك سقف 50 صورة.");
    let saved=0;
    try{
      for(const [index,file] of picked.entries()){
        if(!guard.isCurrent())break;
        setProgress(`جارٍ رفع ${index+1} من ${picked.length}…`);
        try{
          const compressed=await prepareMarketImage(file,"agent-catalog");
          if(!guard.isCurrent())break;
          const result=await api<{item:Photo}>(path,{method:"POST",body:{dataUrl:compressed.dataUrl}});
          if(!guard.isCurrent())break;
          setRecent(current=>[...current.filter(x=>x.id!==result.item.id),result.item]);saved++;
        }catch(e){errors.push(`${file.name}: ${errorMessage(e)}`);}
      }
      if(guard.isCurrent()){
        setProblem(errors.join(" · "));
        setProgress(saved?`تم حفظ ${saved} من ${picked.length}.`:"");
        void q.refetch();
      }
    } finally {locked.current=false;if(guard.isCurrent())setProgress(current=>current.startsWith("جارٍ")?"":current);}
  }
  if(!items.length&&!manage)return null;
  return <section className="market-agent-catalog" aria-labelledby={title}>
    <div className="market-agent-catalog-header">
      <h3 id={title}>قائمة أصناف الوكيل</h3>
      {manage&&<label htmlFor={fileLabel} className="market-agent-catalog-add">
        <Plus size={16} aria-hidden="true"/> إضافة صور
        <input id={fileLabel} type="file" accept="image/*" multiple aria-label="إضافة صور قائمة أصناف الوكيل"
          onChange={e=>void add(e)} disabled={offline||locked.current||items.length>=50}/>
      </label>}
    </div>
    {items.length>0&&<div className="market-agent-catalog-frame">
      <div className="market-agent-catalog-track" ref={track} dir="rtl" onScroll={measure}>
        {items.map(photo=>{
          const alt=`صفحة ${photo.position} من قائمة أصناف الوكيل`;
          return <div className="market-agent-catalog-item" key={photo.id}>
            <ImagePreviewModal src={url(photo.id,"main")} alt={alt} marketImage>
              <CatalogThumb photo={photo} alt={alt}/>
            </ImagePreviewModal>
          </div>;
        })}
      </div>
      {arrows.next&&<button type="button" className="market-agent-catalog-arrow next"
        aria-label="صور تالية" onClick={()=>scroll(true)}><ChevronLeft size={20}/></button>}
      {arrows.previous&&<button type="button" className="market-agent-catalog-arrow previous"
        aria-label="صور سابقة" onClick={()=>scroll(false)}><ChevronRight size={20}/></button>}
    </div>}
    {progress&&<small role="status">{progress}</small>}
    {problem&&<small role="alert">{problem}</small>}
  </section>;
}
