import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ClipboardPaste, ImagePlus } from "lucide-react";
import { api, ApiFailure, useScopeGuard, useSession } from "./api";
import { useMarketOffline } from "./market-query";
import { useMarketDockSelection, type MarketDockItem } from "./MarketDockSelection";
import { MarketAdministrativeNotes } from "./MarketAdministrativeNotes";
import { MarketDockRelations } from "./MarketDockRelations";
import { MarketCardIcon } from "./MarketCardIcon";
import { prepareMarketImage } from "./MarketImageUpload";
import Crop from "./pages/DesignLibraryImageCrop";
import { Button } from "./ui";
import "./pages/DesignLibraryPage.css";
import "./MarketDockTools.css";

const types=["image/png","image/jpeg","image/webp","image/gif","image/avif"];
const pasteHint="اضغط Ctrl+V في خانة اللصق، أو استخدم «لصق» من الهاتف.";
const assetPattern=/^\/api\/medicine-market\/images\/[a-f0-9-]{36}$/i;
type MarketCard={id:number;kind:string;status:string;archived:boolean;revision:number;data:{image?:unknown;imageUrl?:unknown}};
type Response={card:MarketCard};
function message(error:unknown) {return error instanceof Error?error.message:"حدث خطأ غير متوقع.";}

function MarketDockImageEditor({item}:{item:MarketDockItem}) {
  const {user}=useSession();
  const guard=useScopeGuard(`market-dock-image:${item.id}`);
  const client=useQueryClient();
  const offline=useMarketOffline();
  const input=useRef<HTMLInputElement>(null),paste=useRef<HTMLInputElement>(null);
  const busyRef=useRef(false), clipboardBusy=useRef(false), generation=useRef(0);
  const upload=useRef<{file:File;url:string;key:string;expected:unknown}|undefined>(undefined);
  const [current,setCurrent]=useState<{value:unknown;image?:unknown;revision:number}>();
  const [reload,setReload]=useState(0);
  const [file,setFile]=useState<File|null>(null);
  const [original,setOriginal]=useState<File|null>(null);
  const [preview,setPreview]=useState("");
  const [crop,setCrop]=useState(false);
  const [dragging,setDragging]=useState(false);
  const [busy,setBusy]=useState(false);
  const [stale,setStale]=useState(false);
  const [status,setStatus]=useState("");
  const [error,setError]=useState("");
  const pasteId=useId();
  const url="/medicine-market/cards/"+item.id;

  useEffect(()=>{
    if(offline||current)return;
    let active=true;
    void api<Response>(url,{signal:guard.signal,marketRequireNetwork:true}).then(({card})=>{
      if(!active||!guard.isCurrent())return;
      if(card.id!==item.id||card.kind!=="medicine"||card.archived||card.status!=="published")
        throw Error("الصنف غير متاح لتعديل الصورة.");
      setCurrent({value:card.data.image??null,image:card.data.image??card.data.imageUrl,revision:card.revision});setStale(false);
    }).catch(e=>{if(active&&guard.isCurrent())setError(message(e));});
    return ()=>{active=false;};
  },[url,offline,reload,current]);

  useEffect(()=>{
    if(!file){setPreview("");return;}
    const src=URL.createObjectURL(file);
    setPreview(src);
    return ()=>URL.revokeObjectURL(src);
  },[file]);

  function choose(files:ArrayLike<File>|null) {
    if(busyRef.current||!files?.length)return;
    generation.current++;
    if(files.length!==1){setError("اختر صورة واحدة فقط.");return;}
    const next=files[0];
    if(!types.includes(next.type)&&!(next.type===""&&/\.gif$/i.test(next.name))){
      setError("اختر صورة JPG أو PNG أو WebP أو GIF أو AVIF.");return;
    }
    if(!next.size||next.size>12*1024*1024){setError("حجم الصورة يجب أن يكون أقل من 12 ميجابايت أو يساويها.");return;}
    upload.current=undefined;setError("");setStatus("");setCrop(false);setOriginal(next);setFile(next);
  }
  async function readClipboard(){
    if(clipboardBusy.current||busyRef.current)return;
    if(!navigator.clipboard?.read){paste.current?.focus();setError(pasteHint);return;}
    const token=++generation.current;
    clipboardBusy.current=true;
    try {
      const items=await navigator.clipboard.read();
      if(!guard.isCurrent()||token!==generation.current)return;
      const images=items.flatMap(item=>{
        const type=types.find(t=>item.types.includes(t));
        return type?[{item,type}]:[];
      });
      if(images.length!==1){setError(images.length?"انسخ صورة واحدة فقط.":"لا توجد صورة مدعومة في الحافظة.");return;}
      const {item,type}=images[0],blob=await item.getType(type);
      if(guard.isCurrent()&&token===generation.current)choose([new File([blob],"clipboard."+type.split("/")[1],{type})]);
    }catch{if(guard.isCurrent()&&token===generation.current){paste.current?.focus();setError(pasteHint);}}
    finally{clipboardBusy.current=false;}
  }

  async function save(){
    if(!file||!current||offline||stale||busyRef.current||!guard.isCurrent()||!user?.owner||user.archived||user.suspended)return;
    const expected=current.value;
    busyRef.current=true;setBusy(true);setError("");setStatus("");
    try{
      let prepared=upload.current;
      if(!prepared||prepared.file!==file||prepared.expected!==expected){
        const {card}=await api<Response>(url,{signal:guard.signal,marketRequireNetwork:true});
        if(!guard.isCurrent())return;
        if(card.id!==item.id||card.kind!=="medicine"||card.archived||card.status!=="published")
          throw Error("الصنف غير متاح لتعديل الصورة.");
        if(JSON.stringify(card.data.image??null)!==JSON.stringify(expected)){
          setStale(true);throw Error("تغيّرت صورة الصنف. راجع القيمة الحالية قبل الحفظ.");
        }
        const compressed=await prepareMarketImage(file);
        if(!guard.isCurrent())return;
        const result=await api<{url:string}>(url+"/images",{
          method:"POST",signal:guard.signal,marketRequireNetwork:true,body:{dataUrl:compressed.dataUrl},
        });
        if(!guard.isCurrent())return;
        if(!assetPattern.test(result.url))throw Error("تعذّر التحقق من رفع الصورة.");
        prepared={file,url:result.url,key:crypto.randomUUID(),expected};
        upload.current=prepared;
      }
      const response=await api<Response&{contribution?:{published:boolean;status?:string}}>(url+"/contributions",{
        method:"POST",signal:guard.signal,marketRequireNetwork:true,body:{
          fieldKey:"image",value:prepared.url,expectedValue:prepared.expected,idempotencyKey:prepared.key,
        },
      });
      if(!guard.isCurrent())return;
      if(response.contribution?.published&&response.card?.id===item.id&&response.card.data.image===prepared.url){
        setCurrent({value:prepared.url,image:prepared.url,revision:response.card.revision});setStatus("تم حفظ صورة الصنف.");
      }else if(response.contribution?.status==="pending"){
        setStatus("أُرسلت الصورة للمراجعة، ولم تُنشر بعد.");
      }else throw Error("تعذّر التحقق من ربط الصورة بالصنف.");
      upload.current=undefined;setFile(null);setOriginal(null);
      void client.invalidateQueries({queryKey:["medicine-market",user.id]});
    }catch(e){
      if(guard.isCurrent()){
        if(e instanceof ApiFailure&&e.code==="market_field_changed")setStale(true);
        setError(message(e));
      }
    }finally{busyRef.current=false;if(guard.isCurrent())setBusy(false);}
  }

  return <div className="market-dock-stack design-image-preview" onPaste={event=>{
    if(busyRef.current)return;
    const data=event.clipboardData;
    const images=Array.from(data.items).filter(i=>i.kind==="file"&&i.type.startsWith("image/"))
      .map(i=>i.getAsFile()).filter((i):i is File=>!!i);
    const received=images.length?images:Array.from(data.files).filter(f=>f.type.startsWith("image/"));
    if(received.length){event.preventDefault();choose(received);}
  }}>
    {current?.image!=null&&<div className="market-dock-actions">
      <MarketCardIcon card={{kind:"medicine",id:item.id,revision:current.revision,data:{image:current.image}}}/>
      <small className="muted">الصورة الحالية</small>
    </div>}
    <input ref={input} type="file" accept={types.join(",")+",.gif"} hidden aria-label="اختر صورة الصنف"
      disabled={busy} onChange={e=>{choose(e.currentTarget.files);e.currentTarget.value="";}} />
    <button type="button" className={`button button-secondary market-dock-drop${dragging?" is-dragging":""}`}
      disabled={busy} onClick={()=>input.current?.click()}
      onDragOver={e=>{if(e.dataTransfer.types.includes("Files")){e.preventDefault();e.dataTransfer.dropEffect="copy";if(!busy)setDragging(true);}}}
      onDragLeave={e=>{if(!(e.relatedTarget instanceof Node)||!e.currentTarget.contains(e.relatedTarget))setDragging(false);}}
      onDrop={e=>{e.preventDefault();setDragging(false);choose(e.dataTransfer.files);}}>
      <ImagePlus size={16} aria-hidden="true"/> {dragging?"أفلت الصورة هنا":"اسحب صورة هنا أو اختر ملفًا"}
    </button>
    <div className="market-dock-actions">
      <Button type="button" size="compact" variant="secondary" disabled={busy} onClick={()=>void readClipboard()}>
        <ClipboardPaste size={15} aria-hidden="true"/> لصق الصورة
      </Button>
      <input id={pasteId} ref={paste} placeholder="Ctrl+V" aria-label="لصق صورة باستخدام Ctrl+V" autoComplete="off"
        value="" onChange={()=>{}} disabled={busy}/>
    </div>
    {file&&preview&&(crop?<Crop key={preview} src={preview} onCancel={()=>setCrop(false)}
      onCrop={blob=>{if(guard.isCurrent()){upload.current=undefined;setFile(previous=>previous===file?new File([blob],"cropped.png",{type:"image/png"}):previous);setCrop(false);}}}/>
      :<>
        <img src={preview} alt="معاينة الصورة المختارة" onError={()=>{setFile(null);setOriginal(null);setError("تعذّرت قراءة الصورة.");}}/>
        <div className="market-dock-actions">
          <Button type="button" size="compact" variant="secondary" disabled={busy} onClick={()=>setCrop(true)}>قص الصورة</Button>
          {original&&file!==original&&<Button type="button" size="compact" variant="secondary" disabled={busy}
            onClick={()=>{upload.current=undefined;setFile(original);}}>استعادة الأصل</Button>}
          <Button type="button" size="compact" disabled={busy||offline||!current||stale} onClick={()=>void save()}>
            {busy?"جارٍ الحفظ…":"حفظ الصورة"}
          </Button>
        </div>
      </>)}
    {offline?<small>الحفظ يحتاج اتصالًا بالإنترنت.</small>:!current&&!error?<small role="status">جارٍ التحقق من الكرت…</small>:null}
    {!!error&&<small role="alert" className="image-upload-error">{error}</small>}
    {!offline&&(stale||(!current&&!!error))&&<Button type="button" size="compact" variant="secondary" disabled={busy}
      onClick={()=>{upload.current=undefined;setCurrent(undefined);setError("");setReload(n=>n+1);}}>تحديث الكرت</Button>}
    {!!status&&<small role="status">{status}</small>}
  </div>;
}

export default function MarketDockTools(){
  const {user,visitorOnly,employeePreview}=useSession();
  const {selection,select}=useMarketDockSelection();
  const imageSection=useRef<HTMLElement>(null), searchSection=useRef<HTMLElement>(null);
  const offline=useMarketOffline();
  const active=!!user?.owner&&!user.archived&&!user.suspended&&!visitorOnly&&!employeePreview;
  const item=selection?.item;
  const ownerSelection=active?selection:undefined;
  useEffect(()=>{
    if(!ownerSelection?.request)return;
    const target=ownerSelection.lastAction==="edit"?imageSection.current:searchSection.current;
    const panel=target?.closest<HTMLElement>(".resizable-work-panel-content");
    if(target&&panel){
      const top=target.getBoundingClientRect().top-panel.getBoundingClientRect().top+panel.scrollTop;
      panel.scrollTo({top:Math.max(0,top-4),behavior:"auto"});
    }
  },[ownerSelection?.request]);
  if(!active||!select)return null;
  const mode=ownerSelection?.search;
  const productPhrase=item ? [...new Set([item.name.trim(),item.englishName?.trim()].filter(Boolean))].join(" ") : "";
  const manufacturer=item?.manufacturer?.trim();
  const phrase=mode==="agent" ? (manufacturer ? `وكيل ${manufacturer} في اليمن` : "") : productPhrase;
  const bing=mode&&phrase ? "https://www.bing.com"+(mode==="images"?"/images/search":"/search")+"?"+new URLSearchParams({q:phrase}).toString() : null;
  return <>
    <section ref={imageSection} className="work-panel-tool-card market-dock-stack" aria-label="تعديل كرت صنف السوق">
      <strong>تعديل كرت الصنف</strong>
      {item?<><small className="market-dock-name">{item.name} <bdi>#{item.id}</bdi></small>
        {!item.archived&&(ownerSelection?.edit?<div className="market-dock-stack" key={item.id}>
          <strong className="market-dock-field-heading">صورة الصنف</strong>
          <MarketDockImageEditor item={item}/>
          <MarketDockRelations item={item}/>
          <MarketAdministrativeNotes cardId={item.id} offline={offline}/>
        </div>:
          <Button type="button" size="compact" variant="secondary" onClick={()=>select(item,"edit")}>تعديل الكرت</Button>)}</>
        :<small className="muted">اختر صنفًا من الجدول.</small>}
    </section>
    <section ref={searchSection} className="work-panel-tool-card market-dock-stack" aria-label="بحث Bing عن الصنف">
      <strong>بحث Bing</strong>
      <div className="market-dock-search-types" role="group" aria-label="نوع بحث Bing">
        <Button type="button" size="compact" variant={mode==="images"?"primary":"secondary"}
          aria-pressed={mode==="images"} disabled={!item||!productPhrase} onClick={()=>item&&select(item,"search")}>صور</Button>
        <Button type="button" size="compact" variant={mode==="all"?"primary":"secondary"}
          aria-pressed={mode==="all"} disabled={!item||!productPhrase} onClick={()=>item&&select(item,"search-all")}>الكل</Button>
      </div>
      {bing&&phrase?<><small className="market-dock-name"><bdi>{phrase}</bdi></small>
        <a href={bing} target="_blank" rel="noopener noreferrer">فتح النتائج في تبويب جديد</a>
        <iframe key={bing} title={mode==="images"?"نتائج بحث الصور في Bing":"نتائج بحث الويب في Bing"} src={bing} sandbox="allow-scripts" referrerPolicy="no-referrer"/>
      </>:!item?
        <small className="muted">ابحث باسم الصنف المحدد.</small>:null}
    </section>
  </>;
}
