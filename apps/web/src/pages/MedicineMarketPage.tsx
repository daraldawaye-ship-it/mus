import { readMarketMapPoint, supportsMarketAddressMap } from "../../../../packages/contracts/src/market-address-map";
import { finishMarketEntry } from "../app-install";
import { MarketGuestPhone } from "../MarketGuestPhone";
import { MarketEntryLoading } from "../MarketEntryLoading";
import { InlineDisclosure } from "../InlineDisclosure";
import { MarketAgentCatalog } from "../MarketAgentCatalog";
import { MarketAdministrativeNotes } from "../MarketAdministrativeNotes";
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { createPortal } from "react-dom";
import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Building2,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  FlaskConical,
  FileText,
  Heart,
  MessageCircle,
  Pencil,
  Pill,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Star,
  Users,
  X,
} from "lucide-react";
import { api, ApiFailure, useScopeGuard, useSession } from "../api";
import { useMarketCacheScope, useMarketOffline, useMarketQuery } from "../market-query";
import { useMarketImage } from "../market-offline-images";
import { captureMarketCacheContext, saveMarketRead } from "../market-offline";
import { MarketOfflineStatus } from "../MarketOfflineStatus";
import { recordInterest } from "../InterestTracker";
import { MarketImageUpload, prepareMarketImage } from "../MarketImageUpload";
import { MarketImagePicker } from "../MarketImagePicker";
import { MarketProductImage } from "../MarketProductImage";
import { hasMarketCardImage, marketCardImageVariant, MarketCardIcon } from "../MarketCardIcon";
import { MarketMedicineSearchResult } from "../MarketMedicineSearchResult";
import { ImagePreviewModal } from "../ImagePreviewModal";
import { MarketStarRating } from "../MarketStarRating";
import { MarketFriendReferral } from "../MarketFriendReferral";
import { PageActionsDropdown, type PageAction } from "../SalesHeaderActionsDropdown";
import { MarketCardCounts, RecordMarketCardOpen } from "./MarketCardStatistics";
import { MarketCatalogSections, MarketCompactCard, orderPublicMarketTypes } from "./MarketCatalogSections";
import { MarketRelatedMedicines } from "./MarketRelatedMedicines";
import { isMarketMissingField, marketMissingFieldPath, marketMissingFieldLabel, type MarketMissingField } from "./market-missing-field";
import { useMarketCardNavigation, type MarketNavigationSource } from "./market-navigation";
import { errorMessage } from "../phase2";
import { Button, Card, Dialog, Field, Notice, Select } from "../ui";

import { isMarketAdministrativeKind, marketCardSortForKind, marketRelationKeys, marketRelationLabels, marketTypes } from "../../../../packages/contracts/src/medicine-market";
import type {
  MarketReferenceEntry,
  MarketKind as Kind,
  MarketFieldMeta as FieldDefinition,
  MarketMeta as Meta,
  MarketCard,
  MarketContribution as Contribution,
  MarketComment as Comment,
  MarketDetail as Detail,
} from "../../../../packages/contracts/src/medicine-market";
type Page<T> = { items: T[]; total: number; page: number; pageSize: number };
type Contact = { name: string; role?: string; phone: string };
type Ingredient = {
  scientificId: number;
  strength: string;
  unit: string;
  denominator?: string;
  denominatorUnit?: string;
};
type Mapping = { system: string; identifier: string };
const ROOT = "/medicine-market";
const marketCardManagementNames: Record<Kind, string> = {
  medicine: "الصنف",
  prescription: "الوصفة",
  question: "السؤال",
  composition: "التركيب",
  "scientific-name": "الاسم العلمي",
  "drug-classification": "التصنيف الدوائي",
  "dosage-form": "الشكل الصيدلاني",
  pharmacy: "الصيدلية",
  wholesaler: "محل الجملة",
  agent: "الوكيل",
  manufacturer: "الشركة المصنّعة",
  doctor: "الطبيب",
  hospital: "المستشفى",
  clinic: "العيادة",
  college: "الجامعة",
};
const statusLabels: Record<string, string> = {
  pending: "بانتظار المصادقة",
  approved: "معتمد",
  published: "منشور",
  rejected: "مرفوض",
  conflict: "تعارض يحتاج مراجعة",
};
const date = (v: string) =>
  new Intl.DateTimeFormat("ar-YE", {
    dateStyle: "medium",
    timeZone: "Asia/Aden",
  }).format(new Date(v));
const present = (v: unknown) =>
  v !== null &&
  v !== undefined &&
  v !== "" &&
  (!Array.isArray(v) || v.length > 0);
const readable = (v: unknown): string =>
  v === null || v === undefined || v === ""
    ? "غير مضاف"
    : typeof v === "boolean"
      ? v
        ? "نعم"
        : "لا"
      : Array.isArray(v)
        ? v
            .map((x) =>
              typeof x === "object" && x
                ? Object.entries(x)
                    .filter(([, value]) => present(value))
                    .map(([key, value]) =>
                      key === "scientificId"
                        ? `#${String(value)}`
                        : String(value),
                    )
                    .join(" · ")
                : String(x),
            )
            .join("\n")
        : typeof v === "object"
          ? Object.values(v).join(" · ")
          : String(v);
function KindIcon({ kind, size = 22 }: { kind: string; size?: number }) {
  return kind === "medicine" ? (
    <Pill size={size} />
  ) : kind === "prescription" ? (
    <FileText size={size} />
  ) : kind === "composition" || kind === "scientific-name" ? (
    <FlaskConical size={size} />
  ) : kind === "doctor" ? (
    <Users size={size} />
  ) : (
    <Building2 size={size} />
  );
}
function RelationName({
  id,
  onOpen,
  bilingual=false,
  arabicOnly=false,
  className,
}: {
  id: number;
  onOpen?: (id: number) => void;
  bilingual?: boolean;
  arabicOnly?: boolean;
  className?: string;
}) {
  const { user } = useSession();
  const result = useMarketQuery<Detail>({
    queryKey: ["medicine-market", user?.id, "relation", id],
    path: `${ROOT}/cards/${id}`,
    enabled: id > 0,
    staleTime: 60000,
  });
  const label = result.data?.card.name ?? `كرت #${id}`;
  const english = !arabicOnly && (result.data?.card.kind==="drug-classification" || (bilingual && result.data?.card.kind==="medicine")) &&
    typeof result.data.card.data.englishName==="string" &&
    result.data.card.data.englishName.trim() &&
    result.data.card.data.englishName.trim().toLowerCase()!==label.trim().toLowerCase()
      ? result.data.card.data.englishName.trim() : null;
  const names = <span className="medicine-market-prescription-item-names">
    <span>{label}</span>
    {english && <small dir="ltr" lang="en">{english}</small>}
  </span>;
  return onOpen ? (
    <button
      type="button"
      className={className ? `medicine-market-link ${className}` : "medicine-market-link"}
      onClick={() => onOpen(id)}
    >
      {names}
      <ChevronLeft size={13} />
    </button>
  ) : names;
}
function marketRelationId(value: unknown): number | undefined {
  return typeof value==="number"&&Number.isSafeInteger(value)&&value>0?value:undefined;
}

function MarketHeroPhoto({card,alt}:{card:MarketCard;alt:string}){
  const preview=marketCardImageVariant(card,"preview");
  const image=useMarketImage(preview,"foreground");
  const [showLoading,setShowLoading]=useState(false);
  useEffect(()=>{
    if(!image.pending){setShowLoading(false);return;}
    const timeout=window.setTimeout(()=>setShowLoading(true),450);
    return ()=>window.clearTimeout(timeout);
  },[image.pending,preview]);
  return <div className="medicine-market-medicine-photo" aria-busy={image.pending}>
    {image.src ? <ImagePreviewModal src={preview} alt={alt} marketImage>
      <img src={image.src} alt={alt} decoding="async"/>
    </ImagePreviewModal> : image.failed ? <span>الصورة غير متاحة</span> :
      image.pending&&showLoading ? <span role="status">جارٍ تحميل الصورة…</span> : null}
  </div>;
}

const medicineMissingLabels = {
  dosageFormId:"إضافة الشكل الصيدلاني", compositionId:"إضافة تركيب",
  drugClassificationId:"إضافة تصنيف", agentId:"إضافة وكيل",
  manufacturerId:"إضافة شركة مصنّعة", image:"إضافة صورة",
} as const;
type MedicineMissingField=keyof typeof medicineMissingLabels;

const directoryMissingLabels = {
  address:"إضافة عنوان", phone:"إضافة رقم التواصل", landlinePhone:"إضافة هاتف ثابت",
  contacts:"إضافة أرقام المسؤولين", ingredients:"إضافة أسماء علمية",
  country:"إضافة بلد التصنيع", specialty:"إضافة تخصص", details:"إضافة تفاصيل",
} as const;
type OverviewField=MedicineMissingField|keyof typeof directoryMissingLabels;
const overviewMissingLabels={...medicineMissingLabels,...directoryMissingLabels};
const venueOverview=["address","phone","contacts"] as const;
const storeOverview=["address","phone","landlinePhone"] as const;
const marketOverviewFields:Partial<Record<Kind,readonly OverviewField[]>>={
  composition:["dosageFormId","ingredients","drugClassificationId"],
  agent:venueOverview, pharmacy:storeOverview, wholesaler:storeOverview,
  hospital:venueOverview, clinic:venueOverview, college:venueOverview,
  doctor:[...venueOverview,"specialty"],
  manufacturer:["country","agentId"],
  "scientific-name":["details"],
  "dosage-form":[],
};
const modernCardPhotoKinds=new Set<Kind>(["medicine","agent","manufacturer","composition","scientific-name","prescription"]);
const marketOverviewPhotoAlts:Partial<Record<Kind,string>>={
  agent:"صورة الوكيل", pharmacy:"صورة الصيدلية", wholesaler:"صورة محل الجملة",
  hospital:"صورة المستشفى أو المركز", clinic:"صورة العيادة", college:"صورة الكلية",
  doctor:"صورة الطبيب", manufacturer:"صورة الشركة المصنّعة",
  composition:"صورة التركيب", "scientific-name":"صورة الاسم العلمي", "dosage-form":"صورة الشكل الصيدلاني",
};

function MarketAddPhoto({onAdd,disabled}:{onAdd:()=>void;disabled:boolean}){
  return <button type="button" className="medicine-market-medicine-photo medicine-market-add-photo" onClick={onAdd} disabled={disabled}>
    <span className="medicine-market-add-field"><Pencil size={15} aria-hidden="true"/>إضافة صورة</span>
  </button>;
}

function OverviewAddField({label,onAdd}:{label:string;onAdd:()=>void}){
  return <button type="button" className="medicine-market-link medicine-market-add-field" onClick={onAdd}>
    <Pencil size={13} aria-hidden="true"/>{label}
  </button>;
}

function DirectoryPhone({value}:{value:string}){
  return <div className="medicine-market-directory-phones">
    {value.split(/[,،;؛\n\/]+/).map(entry=>entry.trim()).filter(Boolean).map((entry,i)=>{
      const normalized=entry.replace(/[٠-٩]/g,d=>String(d.charCodeAt(0)-0x660))
        .replace(/[۰-۹]/g,d=>String(d.charCodeAt(0)-0x6f0)).replace(/[\s().-]/g,"");
      return /^\+?[0-9]{6,20}$/.test(normalized)
        ? <a key={i} dir="ltr" href={`tel:${normalized}`}>{entry}</a>
        : <bdi key={i}>{entry}</bdi>;
    })}
  </div>;
}

function MarketPresentationDetails({label,value}:{label:string;value:unknown}){
  const details=typeof value==="string"?value.trim():"";
  return details?<div className="medicine-market-product-details">
    <strong>{label}</strong>
    <p dir="auto">{details}</p>
  </div>:null;
}

const MarketAddressMap = lazy<typeof import("./MarketAddressMap").default>(() => import("./MarketAddressMap").catch(() => ({
  default: ({onClose}:{onClose:()=>void}) => <Dialog open title="الخريطة" onClose={onClose}>
    <Notice tone="error">تعذر فتح الخريطة. تحقق من الاتصال وحدّث الصفحة للمحاولة مرة أخرى.</Notice>
  </Dialog>,
})));
function MarketAddressMapControls({card,canEdit}:{card:MarketCard;canEdit:boolean}) {
  const {user}=useSession(),client=useQueryClient();
  const scope=useMarketCacheScope();
  const offline=useMarketOffline();
  const guard=useScopeGuard(`public:medicine-market:card:${card.id}:address-map`);
  const [mode,setMode]=useState<"view"|"pick"|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[message,setMessage]=useState("");
  const started=useRef(false), baseline=useRef<unknown>(null);
  const retry=useRef<{value:string;key:string}|null>(null);
  const point=readMarketMapPoint(card.data.addressMapPoint);
  const address=typeof card.data.address==="string"?card.data.address.trim():"";
  const searchUrl=address?("https://www.google.com/maps/search/?"+
    new URLSearchParams({api:"1",query:address}).toString()):null;
  function open(next:"view"|"pick"){
    if(offline||!navigator.onLine){setMessage("عرض الخريطة يحتاج إلى اتصال.");return;}
    baseline.current=card.data.addressMapPoint??null;
    setError("");setMessage("");setMode(next);
  }
  async function save(value:string){
    if(started.current||!canEdit||!guard.isCurrent()||!readMarketMapPoint(value))return;
    started.current=true;setBusy(true);setError("");
    const key=retry.current?.value===value?retry.current.key:crypto.randomUUID();retry.current={value,key};
    const detailKey=["medicine-market",user?.id,"card",card.id,"market-scope",scope] as const;
    const cacheContext=captureMarketCacheContext(),requestedAt=Date.now();
    try{
      const r=await api<{card:MarketCard;contribution?:{status:string;published:boolean}}>(`${ROOT}/cards/${card.id}/contributions`,{
        method:"POST",marketRequireNetwork:true,
        body:{fieldKey:"addressMapPoint",value,expectedValue:baseline.current,idempotencyKey:key}});
      if(!guard.isCurrent())return;
      if(r.card&&r.contribution?.published){
        client.setQueryData<Detail>(detailKey,previous=>previous&&r.card.revision>=previous.card.revision?{...previous,card:r.card}:previous);
        const updated=client.getQueryData<Detail>(detailKey);
        if(updated?.card.revision===r.card.revision)
          await saveMarketRead(cacheContext,`${ROOT}/cards/${card.id}`,updated,null,requestedAt).catch(()=>false);
        if(!guard.isCurrent())return;
      }
      retry.current=null;setMode(null);
      setMessage(r.contribution?.published?"حُفظ موقع العنوان.":"أُرسل الموقع للمراجعة.");
      void client.invalidateQueries({queryKey:["medicine-market",user?.id]});
    }catch(cause){
      if(guard.isCurrent())setError(cause instanceof ApiFailure&&cause.code==="market_field_changed"?
        "تغيّر الموقع أثناء التعديل. أغلق الخريطة وحدّث الكرت ثم حاول من جديد.":errorMessage(cause));
    }finally{
      started.current=false;if(guard.isCurrent())setBusy(false);
    }
  }
  return <>
    <div style={{display:"flex",gap:".5rem",flexWrap:"wrap",marginBlockStart:".25rem"}}>
      {point?<button type="button" className="medicine-market-link" onClick={()=>open("view")}>عرض العنوان على الخريطة</button>:
        searchUrl&&<a className="medicine-market-link" href={searchUrl} target="_blank" rel="noopener noreferrer"
          onClick={event=>{if(offline||!navigator.onLine){event.preventDefault();setMessage("عرض الخريطة يحتاج إلى اتصال.");}}}>عرض العنوان على الخريطة</a>}
      {canEdit&&<OverviewAddField label={point?"تعديل العنوان على الخريطة":"إضافة العنوان من الخريطة"} onAdd={()=>open("pick")}/>}
    </div>
    {message&&<small role="status">{message}</small>}
    {mode&&<Suspense fallback={<Dialog open title="الخريطة" onClose={()=>setMode(null)}><p role="status">جارٍ فتح الخريطة…</p></Dialog>}>
      <MarketAddressMap mode={mode} point={point} address={address} busy={busy} error={error}
        onSave={value=>void save(value)} onClose={()=>{if(!started.current)setMode(null);}}/>
    </Suspense>}
  </>;
}

function MarketOverviewDetails({card,fields,linkedManufacturers,onOpen,onAdd,canAdd,addPhoto}:{
  card:MarketCard;fields:FieldDefinition[];linkedManufacturers?:Detail["linkedManufacturers"];
  onOpen:(id:number,source?:MarketNavigationSource)=>void;onAdd:(id:number,field:OverviewField)=>void;canAdd:(field:OverviewField)=>boolean;addPhoto?:ReactNode;
}){
  const agent=card.kind==="agent";
  const keys=marketOverviewFields[card.kind]??[];
  const photoAlt=marketOverviewPhotoAlts[card.kind];
  const hasPhoto=!!photoAlt&&hasMarketCardImage(card);
  const showAddPhoto=!!photoAlt&&!hasPhoto&&!!addPhoto;
  const rows=keys.flatMap(key=>{
    const field=fields.find(candidate=>candidate.key===key&&candidate.visibility==="public");
    if(!field)return [];
    const value=card.data[key];
    const filled=field.type==="relation"?!!marketRelationId(value):present(value);
    if(card.kind==="pharmacy"&&key==="landlinePhone"&&!filled)return [];
    return [{key,field,value,filled}];
  });
  return <div className="medicine-market-overview-details">
    {(hasPhoto||showAddPhoto)&&<div className="medicine-market-directory-cover">
      {hasPhoto?<MarketHeroPhoto key={`${card.id}:${card.revision}`} card={card} alt={photoAlt!}/>:
        addPhoto}
    </div>}
    {(rows.length>0||(agent&&linkedManufacturers!==undefined))&&<dl className="medicine-market-medicine-relations">
      {rows.map(({key,field,value,filled})=><div key={key}>
        <dt>{field.label}</dt>
        <dd>{filled?(typeof value==="string"&&(key==="phone"||key==="landlinePhone")?
          <DirectoryPhone value={value}/>:<FieldValue field={field} value={value} onOpen={onOpen}/>):
          canAdd(key)?<OverviewAddField label={
            key==="phone"&&field.type==="mobile-phone"?"إضافة رقم موبايل":overviewMissingLabels[key]
          } onAdd={()=>onAdd(card.id,key)}/>:<span className="medicine-market-unset">—</span>}
          {key==="address"&&supportsMarketAddressMap(card.kind)&&card.status==="published"&&!card.archived&&
            <MarketAddressMapControls key={card.id} card={card} canEdit={canAdd("address")&&
              fields.some(f=>f.key==="addressMapPoint"&&f.visibility==="public")}/>}
        </dd>
      </div>)}
      {agent&&linkedManufacturers!==undefined&&<div>
        <dt>الشركات المصنّعة المرتبطة</dt>
        <dd>{linkedManufacturers.length?<div className="medicine-market-manufacturer-links">
          {linkedManufacturers.map(company=><button key={company.id} type="button" className="medicine-market-link"
            onClick={()=>onOpen(company.id,{type:"fixed",ids:linkedManufacturers.map(entry=>entry.id)})}>
            <span>{company.name}</span><ChevronLeft size={13} aria-hidden="true"/>
          </button>)}
        </div>:<span className="medicine-market-unset">لا توجد شركات مصنّعة مرتبطة</span>}</dd>
      </div>}
    </dl>}
    {card.kind==="composition"&&<MarketPresentationDetails label="وصف التركيب" value={card.data.compositionDescription}/>}
  </div>;
}

function MedicineDetailHeading({card,onOpen,canAdd,onAdd,addPhoto}:{
  addPhoto?:ReactNode;
  card:MarketCard;onOpen:(id:number)=>void;
  canAdd:(field:MedicineMissingField)=>boolean;
  onAdd:(id:number,field:MedicineMissingField)=>void;
}){
  const {user}=useSession();
  const english=typeof card.data.englishName==="string"?card.data.englishName.trim():"";
  const compositionId=marketRelationId(card.data.compositionId);
  const composition=useMarketQuery<Detail>({
    queryKey:["medicine-market",user?.id,"relation",compositionId],
    path:`${ROOT}/cards/${compositionId??0}`,
    enabled:!!compositionId,
    staleTime:60000,
  });
  const classificationId=composition.data?.card.id===compositionId&&composition.data?.card.kind==="composition"
    ? marketRelationId(composition.data.card.data.drugClassificationId) : undefined;
  const hasPhoto=hasMarketCardImage(card);
  const showAddPhoto=!hasPhoto&&!!addPhoto;
  const classificationTarget=compositionId&&composition.data?.card.id===compositionId&&
    composition.data.card.kind==="composition"&&!composition.data.card.archived
    ?compositionId:undefined;
  const facts=[
    ["التركيب",compositionId,"compositionId"],
    ["التصنيف",classificationId,"drugClassificationId"],
  ] as const;
  const entities=[
    ["الوكيل",marketRelationId(card.data.agentId),"agentId"],
    ["الشركة المصنّعة",marketRelationId(card.data.manufacturerId),"manufacturerId"],
  ] as const;
  function missing(key:MedicineMissingField){
    const classification=key==="drugClassificationId";
    if(!user&&isMarketMissingField(key)&&card.status==="published"&&!card.archived)
      return <Link className="market-medicine-tile-suggest" to={marketMissingFieldPath(card.id,key,false)}>
        {marketMissingFieldLabel[key]}
      </Link>;
    if(!canAdd(key)||(classification&&!classificationTarget))
      return <span className="medicine-market-unset">—</span>;
    return <button type="button" className="medicine-market-link medicine-market-add-field"
      onClick={()=>onAdd(classificationTarget&&classification?classificationTarget:card.id,key)}>
      <Pencil size={13} aria-hidden="true"/>{medicineMissingLabels[key]}
    </button>;
  }
  return <div className="medicine-market-detail-heading medicine-market-medicine-heading">
    <div className="medicine-market-medicine-title">
      <h2><bdi>{card.name}</bdi>
        {english&&english.toLowerCase()!==card.name.trim().toLowerCase()&&<bdi lang="en" dir="ltr">{english}</bdi>}
      </h2>
    </div>
    <div className={`medicine-market-medicine-overview${hasPhoto||showAddPhoto?" has-photo":""}`}>
      <dl className="medicine-market-medicine-relations">
        {facts.filter(([, ,key])=>key!=="drugClassificationId"||!!compositionId).map(([label,id,key])=><div key={label}>
          <dt>{label}</dt>
          <dd>{id ? <RelationName id={id} onOpen={onOpen} arabicOnly={key==="drugClassificationId"}
            className={key==="drugClassificationId"?"medicine-market-classification-chip":undefined}/> : missing(key)}</dd>
        </div>)}
      </dl>
      {hasPhoto&&<MarketHeroPhoto key={`${card.id}:${card.revision}`} card={card} alt="صورة الصنف"/>}
      {showAddPhoto&&addPhoto}
    </div>
    <dl className="medicine-market-medicine-relations medicine-market-medicine-entities">
      {entities.map(([label,id,key])=><div key={label}>
        <dt>{label}</dt>
        <dd>{id ? <RelationName id={id} onOpen={onOpen}/> : missing(key)}</dd>
      </div>)}
    </dl>
    <MarketPresentationDetails label="تفاصيل الصنف" value={card.data.productDetails}/>
  </div>;
}

/** The public product photo is loaded once for the overview; secondary field
 * previews (and private notes) do not request anything until administration opens. */
function MarketCardManagement({label,defer,openRequest,inline=false,children}:{label:string;defer:boolean;openRequest?:number;inline?:boolean;children:ReactNode}){
  const [opened,setOpened]=useState(false);
  const management=useRef<HTMLDetailsElement>(null);
  useLayoutEffect(()=>{
    if(openRequest&&management.current){management.current.open=true;setOpened(true);}
  },[openRequest]);
  if(inline)return <div className="medicine-market-card-management">{children}</div>;
  return <details ref={management} className="medicine-market-card-management"
    onToggle={e=>{if(e.currentTarget.open)setOpened(true);}}>
    <summary>{label}</summary>
    {(!defer||opened)&&children}
  </details>;
}

/**
 * Relations show choices on focus and filter from the first character.
 * Prescription entry explicitly starts with the first character.
 * Short debounce, viewport-safe results, keyboard selection,
 * no stale suggestions, and paging. The query remains in the isolated market.
 */
export function RelationPicker({
  kind,value,onChange,label,disabled=false,minChars=0,onCreate,prescriptionMedicine=false,
}:{
  kind:Kind;
  value:number|null;
  onChange:(v:number|null)=>void;
  label:string;
  disabled?:boolean;
  minChars?:number;
  onCreate?:(name:string)=>void;
  prescriptionMedicine?:boolean;
}){
  const {user}=useSession();
  const inputId=useId();
  const anchor=useRef<HTMLDivElement>(null);
  const popup=useRef<HTMLDivElement>(null);
  const [query,setQuery]=useState("");
  const [search,setSearch]=useState("");
  const [page,setPage]=useState(1);
  const [active,setActive]=useState(0);
  const [open,setOpen]=useState(false);
  const [placement,setPlacement]=useState({left:8,top:8,width:520,maxHeight:320});
  const enough=query.trim().length>=minChars;
  const expanded=open && !disabled && enough;
  const current=search===query.trim();
  useEffect(()=>{
    if(!open||!enough){setSearch("");return;}
    const timer=window.setTimeout(()=>{
      setSearch(query.trim());setPage(1);setActive(0);
    },60);
    return ()=>window.clearTimeout(timer);
  },[query,open,enough,minChars]);
  useEffect(()=>setActive(0),[page,search,kind]);
  useEffect(()=>{
    const dismiss=(event:PointerEvent)=>{
      if(anchor.current?.contains(event.target as Node) ||
        popup.current?.contains(event.target as Node))return;
      setOpen(false);
    };
    document.addEventListener("pointerdown",dismiss);
    return ()=>document.removeEventListener("pointerdown",dismiss);
  },[]);
  const isMobilePrescription=()=>prescriptionMedicine&&window.matchMedia("(max-width: 680px) and (pointer: coarse)").matches;
  useLayoutEffect(()=>{
    if(!open||disabled||!isMobilePrescription())return;
    const viewport=window.visualViewport;
    let frame=0;
    const reveal=()=>{
      if(frame)window.cancelAnimationFrame(frame);
      frame=window.requestAnimationFrame(()=>{
        frame=0;
        const input=document.getElementById(inputId);
        if(!input||document.activeElement!==input||(viewport&&viewport.scale>1.05))return;
        const visibleTop=viewport?.offsetTop??0;
        const visibleHeight=viewport?.height??window.innerHeight;
        if(input.getBoundingClientRect().bottom>visibleTop+visibleHeight-Math.min(250,visibleHeight*0.6)){
          input.scrollIntoView({block:"start",inline:"nearest",behavior:"instant"});
        }
      });
    };
    reveal();
    viewport?.addEventListener("resize",reveal);
    window.addEventListener("resize",reveal);
    return ()=>{
      if(frame)window.cancelAnimationFrame(frame);
      viewport?.removeEventListener("resize",reveal);
      window.removeEventListener("resize",reveal);
    };
  },[open,disabled,inputId,prescriptionMedicine]);
  useLayoutEffect(()=>{
    if(!expanded)return;
    const viewport=isMobilePrescription()?window.visualViewport:null;
    const position=()=>{
      const box=(viewport?document.getElementById(inputId):anchor.current)?.getBoundingClientRect();
      if(viewport&&box){
        const {offsetLeft,offsetTop,width:visibleWidth,height:visibleHeight}=viewport;
        const leftEdge=offsetLeft+8,topEdge=offsetTop+8;
        const rightEdge=offsetLeft+visibleWidth-8,bottomEdge=offsetTop+visibleHeight-8;
        const bottom=Math.min(bottomEdge,Math.max(topEdge,box.bottom));
        const top=Math.min(bottomEdge,Math.max(topEdge,box.top));
        const below=bottomEdge-bottom,above=top-topEdge;
        const down=below>=Math.min(160,above);
        const maxHeight=Math.max(0,Math.min(320,down?below:above));
        const width=Math.max(0,Math.min(Math.max(box.width,520),rightEdge-leftEdge));
        const height=Math.min(popup.current?.scrollHeight??260,maxHeight);
        setPlacement({left:Math.max(leftEdge,Math.min(box.right-width,rightEdge-width)),
          top:down?bottom:top-height,width,maxHeight});
        return;
      }

      if(!box)return;
      const viewportWidth=Math.max(320,window.innerWidth-16);
      const width=Math.min(Math.max(box.width,520),viewportWidth);
      const below=window.innerHeight-box.bottom-8;
      const above=box.top-8;
      const down=below>=Math.min(220,above);
      const maxHeight=Math.max(100,Math.min(320,down?below:above));
      const height=Math.min(popup.current?.scrollHeight??260,maxHeight);
      setPlacement({
        left:Math.max(8,Math.min(box.right-width,window.innerWidth-width-8)),
        top:down?box.bottom:Math.max(8,box.top-height),
        width,maxHeight,
      });
    };
    position();
    window.addEventListener("resize",position);
    window.addEventListener("scroll",position,true);
    viewport?.addEventListener("resize",position);
    viewport?.addEventListener("scroll",position);
    return ()=>{
      window.removeEventListener("resize",position);
      window.removeEventListener("scroll",position,true);
      viewport?.removeEventListener("resize",position);
      viewport?.removeEventListener("scroll",position);
    };
  },[expanded,search,page,inputId,prescriptionMedicine]);
  const prescriptionResults=prescriptionMedicine&&kind==="medicine";
  const data=useMarketQuery<Page<MarketCard>>({
    queryKey:["medicine-market",user?.id,"lookup",kind,search,page,prescriptionResults],
    path: `${ROOT}/cards?${new URLSearchParams({
      kind,q:search,page:String(page),pageSize:"20",
      ...(prescriptionResults?{lookup:"prescription"}:{}),
    })}`,
    enabled:expanded&&current&&search.length>=minChars,
    staleTime:30000,
  });
  const matches=current&&data.isSuccess?(data.data?.items??[]):[];
  const noResults=current&&data.isSuccess&&!data.isFetching&&data.data?.total===0;
  const verifiedEmpty=noResults&&data.marketStatus?.source==="network"&&!data.marketStatus.refreshing;
  const searchError=data.error?errorMessage(data.error):data.marketStatus?.source!=="network"?data.marketStatus?.error:undefined;
  const compositionResults=kind==="composition";
  const createAs=kind==="medicine"?"كصنف جديد":kind==="manufacturer"?"كشركة مصنّعة":kind==="composition"?"كتركيب":"كوكيل";
  const createMissing=onCreate&&verifiedEmpty&&search?()=>{setOpen(false);onCreate(search);}:null;
  const choose=(card:MarketCard)=>{
    onChange(card.id);setQuery("");setSearch("");setOpen(false);
    setPage(1);setActive(0);
  };
  return <div className="medicine-market-lookup" ref={anchor}>
    <div className="field">
      <label htmlFor={inputId}>بحث {label}</label>
      <input id={inputId} type="search" autoComplete="off"
        className={prescriptionMedicine?"medicine-market-prescription-search-input":undefined}
        role="combobox" aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={expanded?inputId+"-results":undefined}
        aria-activedescendant={expanded&&matches[active]?inputId+"-"+matches[active].id:undefined}
        placeholder={minChars===0
          ?"اختر "+label+" أو اكتب للبحث"
          :minChars===1
          ?"ابحث بالاسم أو مفاتيح البحث أو الوكيل أو التركيب"
          :"اكتب ثلاثة أحرف أو أكثر للبحث عن "+label}
        value={query} disabled={disabled}
        onFocus={()=>setOpen(true)}
        onChange={event=>{
          setQuery(event.target.value);setOpen(true);setActive(0);
        }}
        onKeyDown={event=>{
          if(event.key==="Escape"){setOpen(false);return;}
          if(event.key==="ArrowDown"&&expanded){
            event.preventDefault();event.stopPropagation();
            setActive(i=>Math.min(matches.length-1,Math.max(i+1,0)));return;
          }
          if(event.key==="ArrowUp"&&expanded){
            event.preventDefault();event.stopPropagation();
            setActive(i=>Math.max(0,i-1));return;
          }
          if(event.key==="Enter"){
            event.preventDefault();event.stopPropagation();
            if(expanded&&current&&!data.isFetching&&matches[active])choose(matches[active]);
            else if(expanded&&prescriptionResults)createMissing?.();
          }
        }}
      />
    </div>
    {/* Native showModal() dialogs are in the browser top layer. A portal to
        document.body sits BEHIND the modal, regardless of z-index. Mount the
        picker into its dialog to keep search results visible and clickable. */}
    {expanded&&createPortal(
      <div className="medicine-market-lookup-results medicine-market-lookup-floating"
        ref={popup} style={{left:placement.left,top:placement.top,
          width:placement.width,maxHeight:placement.maxHeight}}
        role="region" aria-label={"نتائج بحث "+label}>
        <div id={inputId+"-results"} role="listbox">
          {matches.map((card,index)=>{
            const english=typeof card.data.englishName==="string"?card.data.englishName.trim():"";
            return <button type="button" key={card.id}
            id={inputId+"-"+card.id}
            className={`medicine-market-lookup-result${compositionResults?" is-composition":""}${prescriptionResults?" is-prescription-medicine":""}${index===active?" is-active":""}`}
            role="option" aria-selected={index===active}
            disabled={disabled||!current}
            onMouseDown={event=>event.preventDefault()}
            onClick={()=>choose(card)}>
            {prescriptionResults ? <MarketMedicineSearchResult card={card} showAgent /> : <>
              <MarketCardIcon card={card} />
              <span className="medicine-market-lookup-result-names">
                <strong dir={compositionResults?"auto":undefined}>{card.name}</strong>
                {typeof card.data.englishName==="string"&&english!==card.name.trim()&&
                  <small dir="ltr">{card.data.englishName}</small>}
              </span>
            </>}
            {!compositionResults&&!prescriptionResults&&<small>#{card.id}</small>}
          </button>})}
          {(!current||data.isFetching||data.isPending)&&
            <span className="medicine-market-lookup-status">جارٍ البحث…</span>}
          {noResults&&!searchError &&
            <span className="medicine-market-lookup-status">{prescriptionResults&&data.marketStatus?.source==="saved" ? "لا توجد مطابقات في البيانات المحفوظة" : "لا توجد نتائج مطابقة"}</span>}
          {prescriptionResults&&matches.length>0&&data.marketStatus?.source==="saved"&&data.marketStatus.partial&&
            <span className="medicine-market-lookup-status">نتائج من الأصناف المحفوظة على الجهاز</span>}
          {current&&searchError&&
            <span className="medicine-market-lookup-status text-error">{searchError}</span>}
        </div>
        {createMissing&&<button type="button" className="medicine-market-lookup-create"
          onMouseDown={event=>event.preventDefault()} onClick={createMissing}>
          <Plus size={16} aria-hidden="true"/> إضافة «<bdi>{search}</bdi>» {createAs}
        </button>}
        {current&&data.data&&data.data.total>20&&<div className="medicine-market-lookup-pages">
          <button type="button" disabled={page<=1||data.isFetching}
            onMouseDown={event=>event.preventDefault()}
            onClick={()=>{setPage(p=>p-1);setActive(0);}}>السابق</button>
          <span>صفحة {page} من {Math.max(1,Math.ceil(data.data.total/20))}</span>
          <button type="button" disabled={page*20>=data.data.total||data.isFetching}
            onMouseDown={event=>event.preventDefault()}
            onClick={()=>{setPage(p=>p+1);setActive(0);}}>التالي</button>
        </div>}
      </div>,anchor.current?.closest("dialog[open]") ?? document.body)}
    {value!==null&&<div className="medicine-market-lookup-chosen">
      <span>المحدد: <RelationName id={value}/></span>
      <button type="button" disabled={disabled}
        onClick={()=>{onChange(null);setQuery("");setSearch("");setOpen(false);}}>إلغاء الاختيار</button>
    </div>}
  </div>;
}
type PrescriptionLine = {kind:"medicine"|"composition";id:number|null};
function normalizePrescriptionLine(value:unknown):PrescriptionLine {
  if(value && typeof value==="object" && !Array.isArray(value)){
    const entry=value as Record<string,unknown>;
    return {
      kind:entry.kind==="composition"?"composition":"medicine",
      id:typeof entry.id==="number" && Number.isInteger(entry.id) && entry.id>0
        ?entry.id:null,
    };
  }
  return {kind:"medicine",id:typeof value==="number" &&
    Number.isInteger(value) && value>0?value:null};
}
const emptyPrescriptionLine=():PrescriptionLine=>({kind:"medicine",id:null});
const initialPrescriptionLines=():PrescriptionLine[]=>
  Array.from({length:4},emptyPrescriptionLine);

/** A missing medicine can be proposed without leaving either prescription editor. */
function PrescriptionLinePicker({kind,value,label,disabled,onChange}:{
  kind:PrescriptionLine["kind"];value:number|null;label:string;
  disabled:boolean;onChange:(id:number|null)=>void;
}){
  const {user}=useSession(),client=useQueryClient();
  const guard=useScopeGuard("public:medicine-market:prescription-create-item");
  const [name,setName]=useState<string|null>(null);
  const [error,setError]=useState("");
  const [notice,setNotice]=useState("");
  const [pickerVersion,setPickerVersion]=useState(0);
  const [busy,setBusy]=useState(false);
  const inFlight=useRef(false);
  const retry=useRef<{name:string;key:string}|null>(null);
  const canCreate=kind==="medicine"&&!!user&&!user.suspended&&!user.archived;
  async function submit(event:FormEvent){
    event.preventDefault();
    event.stopPropagation();
    const proposed=name?.trim();
    if(!proposed||proposed.length>300||!canCreate||disabled||inFlight.current||!guard.isCurrent())return;
    inFlight.current=true;setBusy(true);setError("");
    try{
      const prior=retry.current;
      if(prior?.name!==proposed){
        const q=new URLSearchParams({kind:"medicine",q:proposed,page:"1",pageSize:"20",lookup:"prescription"});
        const matches=await api<Page<MarketCard>>(`${ROOT}/cards?${q}`,{
          marketRequireNetwork:true,signal:guard.signal,
        });
        if(!guard.isCurrent())return;
        if(matches.total>0){setError("ظهرت نتائج مطابقة. ارجع للبحث واختر الصنف الموجود.");return;}
      }
      const key=prior?.name===proposed?prior.key:crypto.randomUUID();
      retry.current={name:proposed,key};
      const {card:created}=await api<{card:MarketCard}>(`${ROOT}/cards`,{
        method:"POST",body:{kind:"medicine",name:proposed,idempotencyKey:key},
        marketRequireNetwork:true,signal:guard.signal,
      });
      if(!guard.isCurrent())return;
      retry.current=null;setName(null);setPickerVersion(version=>version+1);
      if(created.kind==="medicine"&&created.status==="published"&&!created.archived)onChange(created.id);
      else setNotice("أُرسل اسم الصنف للمراجعة. لم يُربط بالوصفة بعد.");
      void client.invalidateQueries({queryKey:["medicine-market",user.id]});
    }catch(cause){
      if(guard.isCurrent())setError(errorMessage(cause));
    }finally{
      inFlight.current=false;
      if(guard.isCurrent())setBusy(false);
    }
  }
  const close=()=>{if(!inFlight.current)setName(null);};
  return <>
    <RelationPicker key={pickerVersion} kind={kind} prescriptionMedicine label={label} minChars={1}
      value={value} disabled={disabled||busy} onChange={id=>{setNotice("");onChange(id);}}
      onCreate={canCreate&&!disabled?text=>{setError("");setNotice("");setName(text);}:undefined}/>
    {notice&&<small className="medicine-market-muted" role="status">{notice}</small>}
    {name!==null&&createPortal(<Dialog open title="إضافة اسم صنف" onClose={close}
      className="medicine-market-dialog">
      <form className="stack" onSubmit={event=>void submit(event)}>
        <Field label="اسم الصنف" value={name} data-dialog-initial-focus autoFocus required maxLength={300}
          disabled={busy} onChange={event=>setName(event.target.value)}/>
        <small className="medicine-market-muted">يُربط بالسطر الحالي إذا نُشر مباشرة.</small>
        {(error||name.trim().length>300)&&<Notice tone="error">{error||"اختصر اسم الصنف إلى 300 حرف أو أقل."}</Notice>}
        <div className="page-actions">
          <Button type="submit" disabled={busy||!name.trim()||name.trim().length>300}>{busy?"جارٍ الحفظ…":"إضافة وربط"}</Button>
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>إلغاء</Button>
        </div>
      </form>
    </Dialog>,document.body)}
  </>;
}

function PrescriptionLinesEditor({
  value,onChange,disabled,
}:{
  value:unknown;
  onChange:(value:PrescriptionLine[])=>void;
  disabled:boolean;
}){
  const rows:PrescriptionLine[]=Array.isArray(value)
    ?value.map(normalizePrescriptionLine)
    :initialPrescriptionLines();
  const resize=(next:number)=>{
    const count=Math.max(1,Math.min(20,next));
    onChange([...rows.slice(0,count),
      ...Array.from({length:Math.max(0,count-rows.length)},emptyPrescriptionLine)]);
  };
  const changeMode=(index:number,kind:PrescriptionLine["kind"])=>{
    // IDs cannot be reused across types; changing the search resets only
    // this one line, leaving all other prescription rows untouched.
    onChange(rows.map((row,i)=>i===index?{kind,id:null}:row));
  };
  return <div className="medicine-market-prescription-editor">
    <div className="medicine-market-prescription-count">
      <strong>عدد أسطر الأدوية: {rows.length}</strong>
      <div>
        <Button type="button" variant="secondary" size="compact"
          disabled={disabled||rows.length<=1} onClick={()=>resize(rows.length-1)}>− حذف سطر</Button>
        <Button type="button" variant="secondary" size="compact"
          disabled={disabled||rows.length>=20} onClick={()=>resize(rows.length+1)}>+ إضافة سطر</Button>
      </div>
    </div>
    <p className="medicine-market-muted">كل سطر مستقل: اختر البحث باسم الصنف التجاري أو التركيب الذي كتبه الطبيب. يمكن ترك أي سطر دون تحديد ليكمله الجمهور لاحقًا.</p>
    {rows.map((row,index)=><div key={index} className="medicine-market-prescription-row">
      <div className="medicine-market-prescription-row-heading">
        <strong>الدواء {index+1}</strong>
        <div className="medicine-market-prescription-kind-switch"
          role="group" aria-label={"نوع البحث للسطر "+(index+1)}>
          <button type="button" disabled={disabled}
            aria-pressed={row.kind==="medicine"}
            className={row.kind==="medicine"?"is-active":""}
            onClick={()=>changeMode(index,"medicine")}>الصنف</button>
          <button type="button" disabled={disabled}
            aria-pressed={row.kind==="composition"}
            className={row.kind==="composition"?"is-active":""}
            onClick={()=>changeMode(index,"composition")}>التركيب</button>
        </div>
      </div>
      <PrescriptionLinePicker key={row.kind}
        kind={row.kind}
        label={(row.kind==="composition"?"تركيب":"صنف")+" السطر "+(index+1)}
        value={row.id} disabled={disabled}
        onChange={id=>onChange(rows.map((v,i)=>i===index?{...v,id}:v))}/>
    </div>)}
  </div>;
}


/** Edit a single prescription line; add/remove controls stay below the list.
 * Save submits the full versioned field value so the server can detect conflicts. */
export function PrescriptionLinesInline({card,canEdit,disabled,onOpen}:{
  card:MarketCard;canEdit:boolean;disabled:boolean;onOpen:(id:number,source?:MarketNavigationSource)=>void;
}){
  const {user}=useSession(),client=useQueryClient();
  const guard=useScopeGuard(`public:medicine-market:prescription-lines:${card.id}`);
  const rows:PrescriptionLine[]=Array.isArray(card.data.prescriptionLines)
    ?card.data.prescriptionLines.map(normalizePrescriptionLine):[];
  const [draft,setDraft]=useState<PrescriptionLine[]|null>(null);
  const [editingIndex,setEditingIndex]=useState<number|null>(null);
  const [action,setAction]=useState<"edit"|"add"|"remove"|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[success,setSuccess]=useState("");
  const retry=useRef<{payload:string;key:string}|null>(null);
  const currentDraft=useRef<PrescriptionLine[]|null>(null);
  const expected=useRef<unknown>(null),pending=useRef(false);
  const isEditing=draft!==null;
  const available=canEdit&&!disabled&&!busy;
  const begin=(kind:"edit"|"add"|"remove",index:number|null)=>{
    if(!available||pending.current)return;
    expected.current=structuredClone(card.data.prescriptionLines??null);
    setError("");setSuccess("");setAction(kind);
    setEditingIndex(index);
    const copy=rows.map(row=>({...row}));
    if(kind==="add")copy.push(emptyPrescriptionLine());
    if(kind==="remove")copy.pop();
    currentDraft.current=copy;setDraft(copy);
    if(kind==="add")void save(undefined,copy);
  };
  const cancel=()=>{if(pending.current)return;currentDraft.current=null;setDraft(null);setEditingIndex(null);setAction(null);setError("");};
  const updateRow=(index:number,row:PrescriptionLine,keepEditing=true)=>{
    if(pending.current||!currentDraft.current)return;
    const next=currentDraft.current.map((entry,i)=>i===index?row:entry);
    currentDraft.current=next;setDraft(next);
    void save(undefined,next,keepEditing);
  };
  async function save(event?:FormEvent,next=currentDraft.current,keepEditing=false){
    event?.preventDefault();
    if(!available||pending.current||!next||!guard.isCurrent())return;
    const initial=expected.current;
    if(JSON.stringify(next)===JSON.stringify(initial)){if(!keepEditing)cancel();return;}
    const payload={fieldKey:"prescriptionLines",value:next,expectedValue:initial};
    const signature=JSON.stringify(payload);
    const key=retry.current?.payload===signature?retry.current.key:crypto.randomUUID();
    retry.current={payload:signature,key};
    pending.current=true;setBusy(true);setError("");setSuccess("");
    try{
      const result=await api<{card:MarketCard;contribution?:{published:boolean}}>(`${ROOT}/cards/${card.id}/contributions`,{
        method:"POST",body:{...payload,idempotencyKey:key},
      });
      if(!guard.isCurrent())return;
      expected.current=structuredClone(result.card.data.prescriptionLines??null);
      if(!keepEditing){currentDraft.current=null;setDraft(null);setEditingIndex(null);setAction(null);}
      retry.current=null;
      setSuccess(result.contribution?.published===false?"تم إرسال تعديل الأسطر للمصادقة.":"تم حفظ تعديل الأسطر تلقائيًا.");
      await client.invalidateQueries({queryKey:["medicine-market",user?.id]});
    }catch(cause){if(guard.isCurrent())setError("لم يُحفظ التعديل. "+errorMessage(cause));}
    finally{pending.current=false;if(guard.isCurrent())setBusy(false);}
  }
  const displayedRows=action==="add"&&draft?draft:rows;
  return <div className="medicine-market-field medicine-market-prescription-inline-rows">
    <div className="medicine-market-inline-content">
      <span className="medicine-market-field-label">أدوية الوصفة وعدد الأسطر</span>
      <ol className="medicine-market-prescription-list">
        {displayedRows.map((row,index)=><li key={index} data-market-card-id={row.id??undefined}>
          <div className="medicine-market-prescription-inline-row">
            <div className="medicine-market-prescription-inline-description"
              style={available&&!isEditing ? {cursor:"pointer"} : undefined}
              onClick={available&&!isEditing ? ()=>begin("edit",index) : undefined}>
              <strong>السطر {index+1}</strong>{" "}
              <span className="medicine-market-prescription-line-kind">
                ({row.kind==="composition"?"التركيب":"الصنف"})
              </span>{" "}
              {row.id!==null
                ?<RelationName id={row.id} onOpen={canEdit?undefined:id=>onOpen(id,{type:"fixed",ids:rows
                  .filter(entry=>entry.kind===row.kind&&entry.id!==null).map(entry=>entry.id!)})} bilingual={row.kind==="medicine"}/>
                :<span className="medicine-market-unset">صنف أو تركيب غير محدد</span>}
            </div>
            {canEdit&&row.id!==null&&<Button type="button" variant="ghost" size="compact"
              disabled={disabled||busy||isEditing}
              aria-label={`فتح ${row.kind==="composition"?"تركيب":"صنف"} السطر ${index+1}`}
              title={`فتح ${row.kind==="composition"?"التركيب":"الصنف"}`}
              onClick={()=>onOpen(row.id!,{type:"fixed",ids:rows
                .filter(entry=>entry.kind===row.kind&&entry.id!==null).map(entry=>entry.id!)})}>
              <ChevronLeft size={18}/></Button>}
            {canEdit&&<Button type="button" variant="ghost" size="compact"
              disabled={!available||isEditing} aria-label={`تعديل السطر ${index+1}`}
              title={`تعديل السطر ${index+1}`}
              onClick={()=>begin("edit",index)}><Pencil size={15}/></Button>}
          </div>
          {draft&&editingIndex===index&&action!=="remove"&&
            <form className="medicine-market-prescription-inline-editor"
              onSubmit={event=>void save(event)}>
              <div className="medicine-market-prescription-kind-switch" role="group"
                aria-label={`نوع البحث للسطر ${index+1}`}>
                <button type="button" className={draft[index].kind==="medicine"?"is-active":""}
                  aria-pressed={draft[index].kind==="medicine"} disabled={busy}
                  onClick={()=>updateRow(index,{kind:"medicine",id:null})}>الصنف</button>
                <button type="button" className={draft[index].kind==="composition"?"is-active":""}
                  aria-pressed={draft[index].kind==="composition"} disabled={busy}
                  onClick={()=>updateRow(index,{kind:"composition",id:null})}>التركيب</button>
              </div>
              <PrescriptionLinePicker key={draft[index].kind}
                kind={draft[index].kind} label={"السطر "+(index+1)}
                value={draft[index].id} disabled={busy}
                onChange={id=>updateRow(index,{...draft[index],id},false)}/>
              {error&&<Notice tone="error">{error}</Notice>}
              <div className="medicine-market-inline-actions">
                <small role="status">{busy?"جارٍ الحفظ…":success||"يُحفظ الاختيار تلقائيًا."}</small>
                {error&&<Button type="button" size="compact" disabled={busy}
                  onClick={()=>void save()}>إعادة المحاولة</Button>}
                <Button type="button" size="compact" variant="ghost" disabled={busy}
                  onClick={cancel}>إلغاء</Button>
              </div>
            </form>}
        </li>)}
      </ol>
      {canEdit&&<div className="medicine-market-prescription-lines-toolbar">
        <span className="medicine-market-muted">عدد الأسطر: {rows.length}</span>
        <Button type="button" size="compact" variant="secondary"
          disabled={!available||isEditing||rows.length>=20}
          onClick={()=>begin("add",rows.length)}>+ إضافة سطر</Button>
        <Button type="button" size="compact" variant="secondary"
          disabled={!available||isEditing||rows.length<=1}
          onClick={()=>begin("remove",null)}>− حذف السطر الأخير</Button>
      </div>}
      {draft&&action==="remove"&&
        <form className="medicine-market-prescription-inline-editor"
          onSubmit={event=>void save(event)}>
          <Notice tone="warning">سيُحذف السطر الأخير من الوصفة. راجع ذلك قبل التأكيد.</Notice>
          {error&&<Notice tone="error">{error}</Notice>}
          <div className="medicine-market-inline-actions">
            <Button type="submit" size="compact" disabled={busy}>
              {busy?"جارٍ الحفظ…":"تأكيد حذف السطر الأخير"}
            </Button>
            <Button type="button" size="compact" variant="ghost" disabled={busy}
              onClick={cancel}>إلغاء</Button>
          </div>
        </form>}
      {!draft&&success&&<small className="medicine-market-inline-message">{success}</small>}
      {!draft&&error&&<Notice tone="error">{error}</Notice>}
    </div>
  </div>;
}

function ReferencePicker({
  field, value, references, cardData, onChange, disabled,
}: {
  field: FieldDefinition;
  value: unknown;
  references: MarketReferenceEntry[];
  cardData: Record<string,unknown>;
  onChange: (v: unknown) => void;
  disabled: boolean;
}) {
  const referenceKind =
    field.key === "countryCode" ? "country" :
    field.key === "governorateCode" ? "governorate" : "city";
  const parentCode = referenceKind === "governorate"
    ? cardData.countryCode : referenceKind === "city"
      ? cardData.governorateCode : null;
  const options = references.filter(entry =>
    entry.kind === referenceKind &&
    (typeof parentCode !== "string" || entry.parentCode === parentCode));
  return <Select label={field.label} value={typeof value === "string" ? value : ""}
    disabled={disabled} onChange={event=>onChange(event.target.value || null)}>
    <option value="">اختر من القائمة الإدارية</option>
    {options.map(entry=> <option key={entry.code} value={entry.code}>{entry.name}</option>)}
    {typeof value === "string" && !options.some(entry=>entry.code===value) && (
      <option value={value}>{references.find(entry=>entry.code===value)?.name ?? value}</option>
    )}
  </Select>;
}
function FieldEditor({
  field,
  value,
  onChange,
  disabled,
  references = [],
  cardData = {},
  cardId,
  onImageBusyChange,
  cardKind,
  publishPrescriptionImage,
  onCreateRelation,
}: {
  field: FieldDefinition;
  value: unknown;
  onChange: (v: unknown) => void;
  disabled: boolean;
  references?: MarketReferenceEntry[];
  cardData?: Record<string,unknown>;
  cardId?:number;
  onImageBusyChange?:(busy:boolean)=>void;
  cardKind?:Kind;
  publishPrescriptionImage?:boolean;
  onCreateRelation?:(name:string)=>void;
}) {
  if(field.key==="image" && cardId)
    return <MarketImageUpload cardId={cardId} value={value} disabled={disabled}
      onChange={onChange} onBusyChange={onImageBusyChange}
      medicine={cardKind==="medicine"} prescription={cardKind==="prescription"} publishPrescriptionImage={publishPrescriptionImage} modern={!!cardKind&&modernCardPhotoKinds.has(cardKind)}/>;
  if(field.type==="prescription-lines")
    return <PrescriptionLinesEditor value={value} onChange={onChange} disabled={disabled}/>;
  if (field.type === "reference")
    return <ReferencePicker field={field} value={value} references={references}
      cardData={cardData} onChange={onChange} disabled={disabled}/>;
  if (field.type === "relation")
    return (
      <RelationPicker
        kind={field.relationKind ?? "agent"}
        value={typeof value === "number" ? value : null}
        onChange={onChange}
        label={field.label}
        disabled={disabled}
        onCreate={onCreateRelation}
      />
    );
  if (field.type === "boolean")
    return (
      <label className="medicine-market-check">
        <input
          type="checkbox"
          checked={value === true}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        {field.label}
      </label>
    );
  if (field.type === "contacts") {
    const rows = (Array.isArray(value) ? value : []) as Contact[];
    const update = (i: number, p: Partial<Contact>) =>
      onChange(rows.map((row, j) => (i === j ? { ...row, ...p } : row)));
    return (
      <div className="stack">
        <p className="medicine-market-muted">
          أضف اسم المسؤول ورقمه. بيانات الاتصال المعتمدة ستظهر في الكرت العام.
        </p>
        {rows.map((row, i) => (
          <fieldset key={i} className="medicine-market-repeating">
            <legend>جهة اتصال {i + 1}</legend>
            <Field
              label="اسم المسؤول"
              value={row.name}
              disabled={disabled}
              maxLength={160}
              onChange={(e) => update(i, { name: e.target.value })}
            />
            <Field
              label="الصفة"
              value={row.role ?? ""}
              disabled={disabled}
              maxLength={120}
              onChange={(e) => update(i, { role: e.target.value })}
            />
            <Field
              label="رقم الهاتف"
              type="tel"
              dir="ltr"
              value={row.phone}
              disabled={disabled}
              maxLength={40}
              onChange={(e) => update(i, { phone: e.target.value })}
            />
            <Button
              variant="ghost"
              size="compact"
              disabled={disabled}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            >
              حذف الرقم
            </Button>
          </fieldset>
        ))}
        <Button
          variant="secondary"
          disabled={disabled || rows.length >= 20}
          onClick={() => onChange([...rows, { name: "", phone: "", role: "" }])}
        >
          <Plus size={15} /> إضافة مسؤول ورقم
        </Button>
      </div>
    );
  }
  if (field.type === "ingredients") {
    const rows = (Array.isArray(value) ? value : []) as Ingredient[];
    const update = (i: number, p: Partial<Ingredient>) =>
      onChange(rows.map((row, j) => (i === j ? { ...row, ...p } : row)));
    return (
      <div className="stack">
        <p className="medicine-market-muted">
          اختر كل اسم علمي وحدد قوته ووحدته. للسوائل يمكن إضافة المقام، مثل 250
          mg / 5 ml.
        </p>
        {rows.map((row, i) => (
          <fieldset key={i} className="medicine-market-repeating">
            <legend>المكوّن {i + 1}</legend>
            <RelationPicker
              kind="scientific-name"
              value={row.scientificId || null}
              label="الاسم العلمي"
              disabled={disabled}
              onChange={(v) => update(i, { scientificId: v ?? 0 })}
            />
            <div className="form-grid">
              <Field
                label="القوة"
                inputMode="decimal"
                dir="ltr"
                value={row.strength}
                disabled={disabled}
                maxLength={30}
                onChange={(e) => update(i, { strength: e.target.value })}
              />
              <Field
                label="الوحدة"
                dir="ltr"
                placeholder="mg"
                value={row.unit}
                disabled={disabled}
                maxLength={30}
                onChange={(e) => update(i, { unit: e.target.value })}
              />
              <Field
                label="المقام — اختياري"
                dir="ltr"
                inputMode="decimal"
                value={row.denominator ?? ""}
                disabled={disabled}
                maxLength={30}
                onChange={(e) => update(i, { denominator: e.target.value })}
              />
              <Field
                label="وحدة المقام"
                dir="ltr"
                placeholder="ml"
                value={row.denominatorUnit ?? ""}
                disabled={disabled}
                maxLength={30}
                onChange={(e) => update(i, { denominatorUnit: e.target.value })}
              />
            </div>
            <Button
              variant="ghost"
              disabled={disabled}
              size="compact"
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            >
              حذف المكوّن
            </Button>
          </fieldset>
        ))}
        <Button
          variant="secondary"
          disabled={disabled || rows.length >= 20}
          onClick={() =>
            onChange([...rows, { scientificId: 0, strength: "", unit: "mg" }])
          }
        >
          <Plus size={15} /> إضافة اسم علمي
        </Button>
      </div>
    );
  }
  if (field.type === "accounting") {
    const rows = (Array.isArray(value) ? value : []) as Mapping[];
    return (
      <div className="stack">
        <p className="medicine-market-muted">
          حتى ثمانية أنظمة. هذه معرفات إدارية محفوظة للربط المستقبلي.
        </p>
        {rows.map((row, i) => (
          <div key={i} className="medicine-market-map-row">
            <Field
              label={`النظام ${i + 1}`}
              value={row.system}
              disabled={disabled}
              maxLength={100}
              onChange={(e) =>
                onChange(
                  rows.map((v, j) =>
                    j === i ? { ...v, system: e.target.value } : v,
                  ),
                )
              }
            />
            <Field
              label="معرف الصنف في النظام"
              value={row.identifier}
              disabled={disabled}
              maxLength={100}
              onChange={(e) =>
                onChange(
                  rows.map((v, j) =>
                    j === i ? { ...v, identifier: e.target.value } : v,
                  ),
                )
              }
            />
            <Button
              variant="ghost"
              disabled={disabled}
              aria-label={`حذف النظام ${i + 1}`}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            >
              <X size={16} />
            </Button>
          </div>
        ))}
        <Button
          variant="secondary"
          disabled={disabled || rows.length >= 8}
          onClick={() => onChange([...rows, { system: "", identifier: "" }])}
        >
          إضافة نظام
        </Button>
      </div>
    );
  }
  if (field.options?.length)
    return (
      <Select
        label={field.label}
        value={String(value ?? "")}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">غير محدد</option>
        {field.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </Select>
    );
  if (field.type === "textarea")
    return (
      <div className="field">
        <label htmlFor={`market-field-${field.key}`}>{field.label}</label>
        <textarea
          id={`market-field-${field.key}`}
          rows={5}
          value={String(value ?? "")}
          disabled={disabled}
          maxLength={10000}
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    );
  return (
    <Field
      label={field.label}
      value={String(value ?? "")}
      disabled={disabled}
      type={
        field.type === "date" ? "date" :
        field.type === "url" ? "url" :
        field.type === "mobile-phone" || field.type === "landline-phone" ? "tel" : "text"
      }
      inputMode={
        field.type === "mobile-phone" || field.type === "landline-phone" ? "numeric" :
        field.type === "integer" ? "text" :
        field.type === "decimal" || field.type === "percent" ? "decimal" : undefined
      }
      dir={
        field.type === "url" ||
        field.type === "mobile-phone" ||
        field.type === "landline-phone" ||
        field.type === "decimal" ||
        field.type === "integer" ||
        field.type === "percent"
          ? "ltr"
          : undefined
      }
      maxLength={field.type === "url" ? 2000 : field.type === "mobile-phone" ? 9 : field.type === "landline-phone" ? 8 : 1000}
      hint={
        field.type === "mobile-phone" ? "رقم موبايل واحد: يبدأ بـ7 ويتكون من 9 أرقام، دون مفتاح دولي" :
        field.type === "landline-phone" ? "رقم ثابت واحد: يبدأ بـ0 ويتكون من 8 أرقام، مثل 01371007" :
        field.type === "integer" ? "عدد صحيح؛ الأصغر يظهر أولًا ويمكن تكرار الرقم." :
        field.type === "url"
          ? "رابط HTTPS للصورة أو الصفحة حسب اسم الحقل"
          : field.type === "percent"
            ? "نسبة من 0 إلى 100"
            : field.type === "decimal"
              ? "أدخل الرقم دون فواصل آلاف"
              : undefined
      }
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
function FieldValue({
  field,
  value,
  onOpen,
  references = [],
  editMode = false,
  cardKind,
  cardId,
  cardRevision,
}: {
  field: FieldDefinition;
  value: unknown;
  onOpen: (id: number, source?: MarketNavigationSource) => void;
  references?: MarketReferenceEntry[];
  editMode?: boolean;
  cardKind?:Kind;
  cardId?:number;
  cardRevision?:number;
}) {
  const openRelated = editMode ? undefined : onOpen;
  if (!present(value))
    return <span className="medicine-market-unset">أكمل هذه المعلومة</span>;
  if(field.type==="prescription-lines" && Array.isArray(value))
    return <ol className="medicine-market-prescription-list">
      {(value as unknown[]).map((original,i)=>{
        const row=normalizePrescriptionLine(original);
        return <li key={i}>
          <strong>السطر {i+1}</strong>{" "}
          <span className="medicine-market-prescription-line-kind">
            ({row.kind==="composition"?"التركيب":"الصنف"})
          </span>{" "}
          {row.id!==null
            ?<RelationName id={row.id} onOpen={openRelated?id=>openRelated(id,{type:"fixed",ids:(value as unknown[])
              .map(normalizePrescriptionLine).filter(entry=>entry.kind===row.kind&&entry.id!==null)
              .map(entry=>entry.id!)}):undefined} bilingual={row.kind==="medicine"}/>
            :<span className="medicine-market-unset">
                {row.kind==="composition"?"تركيب غير معروف":"صنف غير معروف"} — متاح لإكماله من الجمهور
              </span>}
        </li>;
      })}
    </ol>;
  if (field.type === "reference" && typeof value === "string") {
    const reference = references.find(entry=>entry.code===value);
    return <span className="medicine-market-value-text">{reference?.name ?? value}</span>;
  }
  if (field.type === "relation" && typeof value === "number")
    return <RelationName id={value} onOpen={openRelated} />;
  if (field.type === "contacts" && Array.isArray(value))
    return (
      <div className="stack">
        {(value as Contact[]).map((v, i) => (
          <div key={i}>
            <strong>{v.name}</strong>
            {v.role && <span> · {v.role}</span>}
            <br />
            {editMode ? <bdi dir="ltr">{v.phone}</bdi> :
              <a dir="ltr" href={`tel:${v.phone.replace(/[^+\d]/g, "")}`}>{v.phone}</a>}
          </div>
        ))}
      </div>
    );
  if (field.type === "ingredients" && Array.isArray(value))
    return (
      <div className="stack">
        {(value as Ingredient[]).map((v, i) => (
          <div key={i}>
            <RelationName id={v.scientificId} onOpen={openRelated?id=>openRelated(id,
              {type:"fixed",ids:(value as Ingredient[]).map(entry=>entry.scientificId)}):undefined} />
            <span dir="ltr">
              {" "}
              {v.strength} {v.unit}
              {v.denominator
                ? ` / ${v.denominator} ${v.denominatorUnit ?? ""}`
                : ""}
            </span>
          </div>
        ))}
      </div>
    );
  if (field.key === "image" && typeof value === "string" &&
      (/^https:\/\//i.test(value) || /^\/api\/medicine-market\/images\/[a-f0-9-]{36}$/.test(value)))
    return <div className="medicine-market-prescription-image">
      <MarketProductImage src={value} cardId={cardId} revision={cardRevision}
        trimLegacyPadding={cardKind!=="prescription"}
        alt={cardKind==="prescription"?"صورة الوصفة الطبية":"صورة الصنف"}
        style={{maxWidth:cardKind==="prescription"?"100%":260,maxHeight:cardKind==="prescription"?950:340,
          width:"auto",height:"auto",objectFit:"contain",borderRadius:8}}/>
      {cardKind==="prescription"&&<small className="medicine-market-muted">اضغط الصورة لمعاينتها بالحجم الكامل داخل التطبيق.</small>}
    </div>;
  if (
    field.type === "url" &&
    typeof value === "string" &&
    /^https:\/\//i.test(value)
  )
    return editMode
      ? <span className="medicine-market-value-text" style={{overflowWrap:"anywhere"}} dir="ltr">{value}</span>
      : (
      <a href={value} target="_blank" rel="noopener noreferrer">
        فتح الرابط <ArrowLeft size={13} />
      </a>
    );
  return (
    <span className="medicine-market-value-text">
      {readable(value)}
      {field.type === "percent" ? " %" : ""}
    </span>
  );
}

type MarketFieldDraft = {
  value: unknown;
  initialValue: unknown;
  expectedValue: unknown;
  cardData: Record<string, unknown>;
  source: string;
};

/** Keep each field's draft and original value independent while another saves. */
export function MarketInlineField({card,field,references,canEdit,disabled,onOpen,editRequest,onEditOpened,quickPhoto=false}:{
  quickPhoto?:boolean;
  card:MarketCard;
  field:FieldDefinition;
  references:MarketReferenceEntry[];
  canEdit:boolean;
  disabled:boolean;
  onOpen:(id:number,source?:MarketNavigationSource)=>void;
  editRequest?:number;
  onEditOpened?:()=>void;
}) {
  const {user}=useSession(),client=useQueryClient();
  const guard=useScopeGuard(`public:medicine-market:card:${card.id}:field:${field.key}`);
  const [draft,setDraft]=useState<MarketFieldDraft|null>(null);
  const current=useRef<MarketFieldDraft|null>(null);
  const pending=useRef(false),cancelled=useRef(false),uploading=useRef(false);
  const retry=useRef<{json:string;key:string}|null>(null);
  const editor=useRef<HTMLFormElement>(null);
  const blocked=useRef<"stale"|"duplicate"|"review"|null>(null);
  const [recovery,setRecovery]=useState<typeof blocked.current>(null);
  const scope=useMarketCacheScope();
  const detailKey=["medicine-market",user?.id,"card",card.id,"market-scope",scope] as const;
  const confirmed=useRef<{scope:typeof scope;card:MarketCard}|null>(null);
  function block(next:typeof blocked.current){blocked.current=next;setRecovery(next);}
  function applyServerCard(saved:MarketCard){
    const remembered=confirmed.current;
    if(remembered?.scope===scope&&remembered.card.id===saved.id&&remembered.card.revision>saved.revision)return;
    confirmed.current={scope,card:saved};
    client.setQueryData<Detail>(detailKey,previous=>
      previous&&saved.revision>=previous.card.revision?{...previous,card:saved}:previous);
  }
  const [busy,setBusy]=useState(false),[imageBusy,setImageBusy]=useState(false);
  const [error,setError]=useState(""),[message,setMessage]=useState("");
  const [createRelationName,setCreateRelationName]=useState<string|null>(null);
  const [createRelationError,setCreateRelationError]=useState("");
  const [creatingRelation,setCreatingRelation]=useState(false);
  const relationInFlight=useRef(false);
  const relationKey=useRef<{name:string;key:string}|null>(null);
  const relationKind=field.relationKind;
  const canCreateRelation=field.type==="relation"&&(
    card.kind==="medicine"&&(relationKind==="agent"||relationKind==="composition"||relationKind==="manufacturer")
    ||card.kind==="manufacturer"&&relationKind==="agent"
    ||card.kind==="composition"&&card.status==="published"&&field.key==="genericMedicineId");
  const relationLabel=field.key==="genericMedicineId"?"صنف عام":
    relationKind==="manufacturer"?"شركة مصنّعة":relationKind==="composition"?"تركيب":"وكيل";
  function closeRelationCreator(){
    if(!relationInFlight.current)setCreateRelationName(null);
  }
  async function createRelation(event:FormEvent){
    event.preventDefault();
    const name=createRelationName?.trim();
    const parent=current.current;
    if(!name||!relationKind||!canCreateRelation||!parent||!canEdit||disabled||
      relationInFlight.current||pending.current||blocked.current||!guard.isCurrent())return;
    relationInFlight.current=true;setCreatingRelation(true);setCreateRelationError("");
    try{
      // Recheck on the network before creating from a cached empty result.
      // If we already attempted this exact name, replay the idempotent request.
      const prior=relationKey.current;
      if(prior?.name!==name){
        const matches=await api<Page<MarketCard>>(`${ROOT}/cards?${new URLSearchParams({kind:relationKind,q:name,page:"1",pageSize:"20"})}`,{marketRequireNetwork:true});
        if(!guard.isCurrent())return;
        if(matches.total>0){setCreateRelationError("ظهرت نتائج مطابقة. ارجع للبحث واختر الكرت الموجود.");return;}
      }
      const idempotencyKey=prior?.name===name?prior.key:crypto.randomUUID();
      relationKey.current={name,key:idempotencyKey};
      const {card:created}=await api<{card:MarketCard}>(`${ROOT}/cards`,{method:"POST",
        body:{kind:relationKind,name,idempotencyKey}});
      if(!guard.isCurrent())return;
      setCreateRelationName(null);relationKey.current=null;
      if(created.kind!==relationKind||created.status!=="published"||created.archived){
        setMessage("تم تسجيل الكرت للمراجعة؛ لم يُربط قبل اعتماده.");
        update(null);
      }else{
        const next={...parent,value:created.id};update(next);
        await save(next);
      }
      if(guard.isCurrent())void client.invalidateQueries({queryKey:["medicine-market",user?.id]});
    }catch(cause){
      if(guard.isCurrent())setCreateRelationError(errorMessage(cause));
    }finally{
      relationInFlight.current=false;
      if(guard.isCurrent())setCreatingRelation(false);
    }
  }
  const remembered=confirmed.current;
  const shown=remembered?.scope===scope&&remembered.card.id===card.id&&remembered.card.revision>card.revision
    ?remembered.card:card;
  const value=field.key==="name"?shown.name:shown.data[field.key];
  const prescriptionPhoto=card.kind==="prescription"&&field.key==="image";
  const publishPrescriptionImage=prescriptionPhoto&&card.status==="published"&&!card.archived&&
    !!user?.owner&&!user.suspended&&!user.archived;
  const complex=field.key==="image"||["contacts","ingredients","accounting","prescription-lines"].includes(field.type);
  // Discrete choices commit immediately; text/compound values commit on field exit.
  const immediate=!complex&&(["boolean","reference","relation","date"].includes(field.type)||!!field.options?.length);
  const saveOnExit=!immediate&&field.key!=="image";
  const editing=draft!==null;
  const scrollToOpenedEditor=useRef(false);
  function focusEditor(reveal=false){
    const form=editor.current;
    const control=form?.querySelector<HTMLElement>(
      "input:not([disabled]):not([type=hidden]),select:not([disabled]),textarea:not([disabled]),button:not([disabled])");
    if(reveal){
      (control??form)?.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
      control?.focus({preventScroll:true});
    }else control?.focus();
  }
  useLayoutEffect(()=>{
    if(!editing)return;
    focusEditor(scrollToOpenedEditor.current);
    scrollToOpenedEditor.current=false;
  },[editing]);
  function update(next:MarketFieldDraft|null){current.current=next;setDraft(next);}
  function start(){
    if(!canEdit||disabled||pending.current)return;
    cancelled.current=false;block(null);setError("");setMessage("");
    const initialValue=structuredClone(value??(field.type==="boolean"?false:
      ["contacts","ingredients","accounting","prescription-lines"].includes(field.type)?[]:""));
    update({value:initialValue,initialValue:structuredClone(initialValue),
      expectedValue:structuredClone(value??null),cardData:structuredClone(shown.data),source:""});
  }
  const appliedEditRequest=useRef<number|null>(null);
  useLayoutEffect(()=>{
    if(!editRequest||appliedEditRequest.current===editRequest||!canEdit||disabled)return;
    appliedEditRequest.current=editRequest;
    if(current.current)focusEditor(true);
    else {scrollToOpenedEditor.current=true;start();}
    onEditOpened?.();
  },[editRequest,canEdit,disabled]);
  function cancel(){
    if(pending.current||uploading.current||relationInFlight.current)return;
    setCreateRelationName(null);
    cancelled.current=true;block(null);update(null);setError("");
  }
  async function reviewCurrent(){
    const next=current.current;
    if(!next||blocked.current!=="stale"||pending.current||!guard.isCurrent())return;
    pending.current=true;setBusy(true);
    try{
      const latest=await api<Detail>(`${ROOT}/cards/${card.id}`,{marketRequireNetwork:true});
      if(!guard.isCurrent())return;
      const known=client.getQueryData<Detail>(detailKey)?.card;
      const fresh=known&&known.revision>latest.card.revision?known:latest.card;
      const actual=(field.key==="name"?fresh.name:fresh.data[field.key])??null;
      applyServerCard(fresh);
      if(JSON.stringify(actual)===JSON.stringify(next.value)){
        update(null);block(null);retry.current=null;setError("");setMessage("القيمة محفوظة بالفعل.");return;
      }
      update({...next,expectedValue:structuredClone(actual),initialValue:structuredClone(actual),cardData:structuredClone(fresh.data)});
      retry.current=null;block("review");
      setError(field.key==="name"?"الاسم المحفوظ الآن: "+String(actual)+". راجع تعديلك ثم اختر حفظه.":"حُمّلت القيمة الحالية. راجع تعديلك قبل حفظه.");
    }catch(cause){
      if(guard.isCurrent())setError("تعذر تحديث الكرت. "+errorMessage(cause));
    }finally{
      pending.current=false;if(guard.isCurrent())setBusy(false);
    }
  }
  async function save(next=current.current,explicit=false){
    if(blocked.current&&!(blocked.current==="review"&&explicit))return;
    if(!next||cancelled.current||pending.current||uploading.current||disabled||!canEdit||!guard.isCurrent())return;
    if(JSON.stringify(next.value)===JSON.stringify(next.initialValue)){update(null);return;}
    const payload={fieldKey:field.key,value:next.value,expectedValue:next.expectedValue,
      source:next.source.trim()||undefined,
      ...(publishPrescriptionImage?{publishPrescriptionImage:true}:{})};
    const json=JSON.stringify(payload);
    const idempotencyKey=retry.current?.json===json?retry.current.key:crypto.randomUUID();
    retry.current={json,key:idempotencyKey};
    block(null);pending.current=true;setBusy(true);setError("");setMessage("");
    const requestGuard=guard,cacheContext=captureMarketCacheContext(),requestedAt=Date.now();
    try{
      const result=await api<{card:MarketCard;contribution?:{status:string;published:boolean}}>(`${ROOT}/cards/${card.id}/contributions`,{
        method:"POST",body:{...payload,idempotencyKey},marketRequireNetwork:publishPrescriptionImage||undefined,
      });
      if(!requestGuard.isCurrent())return;
      if(result.card&&result.contribution?.published){
        applyServerCard(result.card);
        const updated=client.getQueryData<Detail>(detailKey);
        if(updated?.card.revision===result.card.revision)
          await saveMarketRead(cacheContext,`${ROOT}/cards/${card.id}`,updated,null,requestedAt).catch(()=>false);
        if(!requestGuard.isCurrent())return;
      }
      update(null);retry.current=null;
      const pendingReview=result.contribution?.status==="pending"&&!result.contribution.published;
      setMessage(prescriptionPhoto
        ?pendingReview?"حُفظت الصورة البديلة للمراجعة. تبقى الصورة الحالية حتى تُعتمد الجديدة."
          :publishPrescriptionImage&&result.contribution?.published&&result.card.data.image===next.value
            ?"حُفظت الصورة البديلة ونُشرت.":"حُفظ تعديل الصورة."
        :pendingReview?"تم إرسال المساهمة للمصادقة.":explicit?"تم الحفظ.":"تم الحفظ تلقائيًا.");
      await client.invalidateQueries({queryKey:["medicine-market",user?.id]});
    }catch(cause){
      if(requestGuard.isCurrent()){
        setError("لم يُحفظ التعديل. "+errorMessage(cause));
        if(cause instanceof ApiFailure){
          if(cause.code==="market_duplicate_name")block("duplicate");
          else if(cause.code==="market_field_changed")block("stale");
        }
      }
    }finally{
      pending.current=false;
      if(requestGuard.isCurrent())setBusy(false);
    }
  }
  function change(value:unknown){
    if(!current.current||pending.current||cancelled.current||!guard.isCurrent())return;
    if(blocked.current==="duplicate"){block(null);setError("");}
    const next={...current.current,value};update(next);
    if(immediate||(field.key==="image"&&!uploading.current))void save(next);
  }
  function imageBusyChanged(value:boolean){
    uploading.current=value;
    if(!guard.isCurrent())return;
    setImageBusy(value);
    // The URL arrives before busy clears. Failed uploads retain the uploader error.
    const next=current.current;
    if(!value&&next&&JSON.stringify(next.value)!==JSON.stringify(next.initialValue))void save(next);
  }
  const modernPhoto=field.key==="image"&&modernCardPhotoKinds.has(card.kind);
  if(quickPhoto&&modernPhoto&&!editing)return <div className="medicine-market-quick-photo">
    <MarketAddPhoto onAdd={()=>{scrollToOpenedEditor.current=true;start();}} disabled={!canEdit||disabled||busy}/>
    {message&&<small role="status">{message}</small>}
  </div>;
  if(quickPhoto&&field.key==="image"&&!modernPhoto)return <div className="medicine-market-quick-photo">
    <MarketImageUpload cardId={card.id} medicine={card.kind==="medicine"} value={draft?.value??value} disabled={!canEdit||disabled||busy||imageBusy}
      onChange={change} onBusyChange={loading=>{
        if(loading)start();
        imageBusyChanged(loading);
      }} trigger={(choose,unavailable)=><MarketAddPhoto onAdd={choose} disabled={unavailable}/>}/>
    {busy&&<small role="status">جارٍ حفظ الصورة…</small>}
    {message&&<small role="status">{message}</small>}
    {error&&<><Notice tone="error">{error}</Notice>
      {recovery!=="duplicate"&&<Button type="button" size="compact" disabled={!canEdit||disabled||busy||imageBusy}
        onClick={()=>recovery==="stale"?void reviewCurrent():void save(undefined,true)}>
        {recovery==="stale"?"مراجعة القيمة الحالية":recovery==="review"?"حفظ تعديلي":"إعادة المحاولة"}
      </Button>}
    </>}
  </div>;
  if(card.kind==="prescription"&&field.type==="prescription-lines")
    return <PrescriptionLinesInline card={card} canEdit={canEdit}
      disabled={disabled} onOpen={onOpen}/>;
  return <div
    className={`${quickPhoto?"medicine-market-quick-photo ":""}medicine-market-field ${field.visibility!=="public"?"medicine-market-protected ":""}${canEdit&&!editing?"medicine-market-field-editable ":""}${editing?"medicine-market-field-editing":""}`}
    role={canEdit?"group":undefined}
    aria-label={canEdit?`${field.label} — ${card.name}`:undefined}
    tabIndex={canEdit&&!editing&&!disabled?0:undefined}
    onClick={event=>{
      if(editing||(event.target as Element).closest("a,button,input,select,textarea,summary"))return;
      start();
    }}
    onKeyDown={event=>{
      if(event.target===event.currentTarget&&(event.key==="Enter"||event.key===" ")){
        event.preventDefault();start();
      }
    }}>
    <div className="medicine-market-inline-content">
      {draft?<form ref={editor} className="medicine-market-inline-editor"
        onSubmit={event=>{event.preventDefault();void save(undefined,true);}}
        onBlur={event=>{
          if(!saveOnExit||event.currentTarget.contains(event.relatedTarget as Node|null))return;
          const form=event.currentTarget;
          window.setTimeout(()=>{
            if(!form.contains(document.activeElement))void save();
          },0);
        }}
        onKeyDown={event=>{
          if(event.nativeEvent.isComposing)return;
          if(event.key==="Escape"){
            event.preventDefault();event.stopPropagation();cancel();
          }else if(event.key==="Enter"&&(event.target instanceof HTMLInputElement||event.target instanceof HTMLTextAreaElement)){
            if(event.target instanceof HTMLTextAreaElement&&event.shiftKey)return;
            if(event.target instanceof HTMLInputElement&&event.target.type==="file")return;
            event.preventDefault();
            if(field.key!=="image")void save();
          }
        }}>
        <div className={saveOnExit?"medicine-market-inline-save-row":undefined}>
          <FieldEditor field={field} value={draft.value} references={references}
            cardData={draft.cardData} cardId={card.id} cardKind={card.kind}
            publishPrescriptionImage={publishPrescriptionImage}
            disabled={!canEdit||disabled||busy||imageBusy||creatingRelation} onChange={change}
            onCreateRelation={canCreateRelation&&!recovery?name=>{
              setCreateRelationError("");setCreateRelationName(name);
            }:undefined}
            onImageBusyChange={imageBusyChanged}/>
          {saveOnExit&&!recovery&&JSON.stringify(draft.value)!==JSON.stringify(draft.initialValue)&&
            <button type="submit" className="medicine-market-inline-save" aria-label="حفظ التعديل" title="حفظ التعديل"
              disabled={!canEdit||disabled||busy||imageBusy}><Check size={19} aria-hidden="true"/></button>}
        </div>
        <details className="medicine-market-inline-source">
          <summary>مصدر المعلومة أو ملاحظتك — اختياري</summary>
          <Field label="مصدر المعلومة أو ملاحظتك" value={draft.source} maxLength={1000}
            disabled={!canEdit||disabled||busy||imageBusy}
            onChange={event=>{if(current.current)update({...current.current,source:event.target.value});}}/>
        </details>
        <small className="medicine-market-muted">{field.price
          ?"يظهر السعر أو البونص الجديد بعد المصادقة عليه."
          :"تُنشر المساهمة حسب صلاحيات الحساب وبعد المراجعة عند الحاجة."}</small>
        {error&&<Notice tone="error">{error}</Notice>}
        <div className="medicine-market-inline-actions">
          <small className="medicine-market-muted" role="status">
            {busy?"جارٍ الحفظ…":imageBusy?"جارٍ رفع الصورة…":
              field.key==="image"?(publishPrescriptionImage?"راجع المعاينة ثم اختر «حفظ ونشر الصورة»."
                :modernPhoto?"اختر «حفظ الصورة» بعد المعاينة.":"تُحفظ الصورة تلقائيًا بعد الرفع.") :
              immediate?"يُحفظ الاختيار تلقائيًا.":"يُحفظ التعديل تلقائيًا عند مغادرة الحقل أو الضغط على Enter."}
          </small>
          {error&&recovery!=="duplicate"&&<Button type="button" size="compact" disabled={!canEdit||disabled||busy||imageBusy}
            onClick={()=>recovery==="stale"?void reviewCurrent():void save(undefined,true)}>
            {recovery==="stale"?"مراجعة القيمة الحالية":recovery==="review"?"حفظ تعديلي":"إعادة المحاولة"}
          </Button>}
          <Button type="button" variant="ghost" size="compact" disabled={busy||imageBusy} onClick={cancel}>إلغاء</Button>
        </div>
      </form>:<>
        <span className="medicine-market-field-label">{field.label}{field.visibility!=="public"&&<ShieldCheck size={13}/>}</span>
        <FieldValue field={field} value={value} onOpen={onOpen} references={references} editMode={canEdit}
          cardKind={card.kind} cardId={card.id} cardRevision={card.revision}/>
        {message&&<small className="medicine-market-inline-message" role="status">{message}</small>}
      </>}
    </div>
    {createRelationName!==null&&createPortal(<Dialog open title={"إضافة "+relationLabel}
      onClose={closeRelationCreator} className="medicine-market-dialog">
      <form className="stack" onSubmit={event=>void createRelation(event)}>
        <Field label="اسم الكرت" value={createRelationName} required maxLength={250} autoFocus
          disabled={creatingRelation} onChange={event=>setCreateRelationName(event.target.value)}/>
        <small className="medicine-market-muted">يُربط بالكرت الحالي بعد الحفظ إذا نُشر مباشرة.</small>
        {createRelationError&&<Notice tone="error">{createRelationError}</Notice>}
        <div className="page-actions">
          <Button type="submit" disabled={creatingRelation||!createRelationName.trim()}>
            {creatingRelation?"جارٍ الحفظ…":"إنشاء وربط"}
          </Button>
          <Button type="button" variant="secondary" disabled={creatingRelation} onClick={closeRelationCreator}>إلغاء</Button>
        </div>
      </form>
    </Dialog>,document.body)}
    {canEdit&&!editing&&<Button variant="ghost" size="compact" disabled={disabled||busy}
      aria-label={`${present(value)?"تعديل":"إضافة"} ${field.label}`}
      title={`تعديل ${field.label} مباشرة`} onClick={start}><Pencil size={15}/></Button>}
  </div>;
}

/** Approval-only photo verification; pending prescriptions are not public. */
function PrescriptionReviewPhoto({
  cardId,busy,onApprove,onReject,proposedImage,
}:{
  cardId:number;
  proposedImage?:string;
  busy:boolean;
  onApprove:(inspectedImageUrl:string)=>void;
  onReject:()=>void;
}){
  const {user}=useSession();
  const marketOffline=useMarketOffline();
  const [checked,setChecked]=useState(false);
  const result=useMarketQuery<Detail>({
    queryKey:["medicine-market",user?.id,"card",cardId],
    path: `${ROOT}/cards/${cardId}`,
    fresh:true,
    staleTime:0,
  });
  const verificationReady=!marketOffline&&result.isSuccess&&!result.isFetching&&
    !result.marketStatus?.refreshing&&result.marketStatus?.source==="network"&&
    !result.marketStatus.partial;
  const image=proposedImage??(typeof result.data?.card.data.image==="string"
    ?result.data.card.data.image:null);
  useEffect(()=>setChecked(false),[image]);
  return <div className="medicine-market-prescription-review">
    <strong>مراجعة صورة الوصفة قبل النشر</strong>
    <MarketOfflineStatus path={result.marketPath} detail/>
    {result.isFetching&&<small className="muted">جارٍ تحميل الصورة الحالية…</small>}
    {result.error&&<Notice tone="error">{errorMessage(result.error)}</Notice>}
    {image&&<div className="medicine-market-prescription-review-image">
      <MarketProductImage src={image} trimLegacyPadding={false}
        alt="صورة الوصفة المراد اعتمادها، خاصة بالإدارة"
        style={{maxHeight:520,maxWidth:"100%",height:"auto",width:"auto"}}/>
      <div className="page-actions">
        <span className="medicine-market-muted">اضغط الصورة لمعاينتها كاملة داخل التطبيق</span>
        <a href={image} download={"prescription-"+cardId+".webp"}>تحميل الصورة للتعديل</a>
        <Link to={`${ROOT}?kind=prescription&card=${cardId}`} target="_blank">
          فتح الكرت ورفع صورة بديلة
        </Link>
      </div>
    </div>}
    <small className="muted">يمكن تنزيل الصورة، وإخفاء بيانات المريض، ثم رفع نسخة بديلة إلى الكرت قبل اعتمادها.</small>
    <label className="medicine-market-check">
      <input type="checkbox" checked={checked}
        disabled={busy||!image||!verificationReady}
        onChange={e=>setChecked(e.target.checked)}/>
      راجعت الصورة الحالية وتأكدت أنها لا تُظهر اسم المريض أو بياناته الشخصية
    </label>
    <div className="page-actions">
      <Button size="compact" disabled={busy||!image||!checked||!verificationReady}
        onClick={()=>{if(image&&checked&&verificationReady)onApprove(image);}}>
        <Check size={14}/> اعتماد الوصفة ونشرها
      </Button>
      <Button variant="danger" size="compact" disabled={busy||marketOffline||result.isFetching||result.marketStatus?.refreshing}
        onClick={onReject}><X size={14}/> رفض</Button>
    </div>
  </div>;
}


type QuestionDraft = {options:string[];correctAnswer:number;explanation:string;source:string};
const emptyQuestion=():QuestionDraft=>({options:["","","",""],correctAnswer:1,explanation:"",source:""});
const questionTargetKinds:Kind[]=["composition","scientific-name","drug-classification"];
type QuestionAudience={correct:number;incorrect:number};
type QuestionAnswer={audience?:QuestionAudience;revision:number;selected:number;correct:boolean;correctAnswer:number;correctText:string;selectedText:string;explanation:string;source:string;answeredAt:string;nextAnswerAt:string};
type QuestionData={audience?:QuestionAudience;author?:string|null;citation?:string;options:string[];revision:number;answer:QuestionAnswer|null;counts?:{selected:number;total:number}[];editor?:Omit<QuestionDraft,"options">};
type QuestionPanelData={items:{id:number;name:string;kind:Kind;question?:QuestionData}[];question?:QuestionData;nextCursor?:string|null};
const marketAnswerDate=new Intl.DateTimeFormat("ar-YE",{dateStyle:"medium",timeStyle:"short",timeZone:"Asia/Aden"});
function QuestionEditor({value,onChange,disabled}:{value:QuestionDraft;onChange:(v:QuestionDraft)=>void;disabled:boolean}){
  return <div className="stack">
    <Select label="عدد الخيارات" value={String(value.options.length)} disabled={disabled} onChange={e=>{const count=Number(e.target.value);onChange({...value,options:Array.from({length:count},(_,i)=>value.options[i]??""),correctAnswer:Math.min(value.correctAnswer,count)});}}>
      {[2,3,4].map(n=><option key={n} value={n}>{n}</option>)}
    </Select>
    {value.options.map((option,i)=><Field key={i} label={"الخيار "+(i+1)} value={option} required maxLength={300} disabled={disabled}
      onChange={e=>onChange({...value,options:value.options.map((x,j)=>j===i?e.target.value:x)})}/>)}
    <Select label="الإجابة الصحيحة" value={String(value.correctAnswer)} disabled={disabled} onChange={e=>onChange({...value,correctAnswer:Number(e.target.value)})}>
      {value.options.map((_,i)=><option value={i+1} key={i}>{i+1}</option>)}
    </Select>
    <Field label="شرح الإجابة (اختياري)" value={value.explanation} maxLength={5000} disabled={disabled} onChange={e=>onChange({...value,explanation:e.target.value})}/>
    <Field label="المصدر (اختياري)" value={value.source} maxLength={1000} disabled={disabled} onChange={e=>onChange({...value,source:e.target.value})}/>
  </div>;
}
function MarketQuestionAudienceCounts({audience}:{audience:QuestionAudience}){
  return <div className="market-question-audience" aria-label="إجابات الجمهور">
    <span>إجابات الجمهور</span>
    <span>✓ صحيحة: <b>{audience.correct}</b></span>
    <span>✕ خاطئة: <b>{audience.incorrect}</b></span>
  </div>;
}
function MarketQuestionChoices({id,question,canAnswer,onAnswer,onConflict,showExplanation=true}:{
  id:number;question:QuestionData;canAnswer:boolean;onAnswer:(answer:QuestionAnswer)=>void;onConflict:()=>void;showExplanation?:boolean;
}){
  const {user}=useSession();
  const guard=useScopeGuard(`market-question-answer:${id}`);
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const [now,setNow]=useState(Date.now);
  const lock=useRef(false);
  const group=useId();
  const answer=question.answer;
  const readyAt=Date.parse(answer?.nextAnswerAt??"");
  const locked=!!answer&&(!Number.isFinite(readyAt)||readyAt>now);
  const sameRevision=answer?.revision===question.revision;
  useEffect(()=>{
    function tick(){
      const current=Date.now();setNow(current);
      if(Number.isFinite(readyAt)&&readyAt>current)
        timer=window.setTimeout(tick,Math.min(readyAt-current+30,2_147_000_000));
    }
    let timer:number|undefined;tick();
    return ()=>window.clearTimeout(timer);
  },[readyAt,user?.id]);
  async function submit(selected:number){
    if(lock.current||!canAnswer||locked)return;
    lock.current=true;setBusy(true);setError("");
    try{
      const saved=await api<QuestionAnswer>(`${ROOT}/cards/${id}/answer`,{method:"POST",body:{selected,revision:question.revision}});
      if(guard.isCurrent())onAnswer(saved);
    }catch(e){if(guard.isCurrent()){
      setError(errorMessage(e));if(e instanceof ApiFailure&&e.status===409)onConflict();
    }}finally{lock.current=false;if(guard.isCurrent())setBusy(false);}
  }
  return <div className="market-question-choices">
    <fieldset className="question-options" aria-label="خيارات الإجابة" disabled={busy||locked||!canAnswer}>
      {question.options.map((option,i)=>{
        const selected=sameRevision&&answer?.selected===i+1;
        return <label key={i} className={"question-choice "+(sameRevision?(answer?.correctAnswer===i+1?"question-choice-correct":selected?"question-choice-wrong":""):"")}>
          <input type="radio" name={group} checked={selected}
            onClick={()=>{if(selected)void submit(i+1);}} onChange={()=>void submit(i+1)}/>
          {option}
          {!!answer&&question.counts&&<small> ({question.counts.find(x=>x.selected===i+1)?.total??0} إجابة من الآخرين)</small>}
        </label>;
      })}
    </fieldset>
    {answer&&<div className={"question-result "+(answer.correct?"question-result-correct":"question-result-wrong")} role="status">
      <strong>{answer.correct?"إجابة صحيحة · نقطة تعليمية واحدة":"إجابة غير صحيحة · صفر نقاط"}</strong> · الإجابة الصحيحة: {answer.correctText}
      {!sameRevision&&<p>إجابتك على الإصدار السابق: {answer.selectedText}</p>}
      {showExplanation&&question.audience&&<MarketQuestionAudienceCounts audience={question.audience}/>}
      {locked&&Number.isFinite(readyAt)&&<p>يمكنك الإجابة من جديد بعد <time dateTime={answer.nextAnswerAt}>{marketAnswerDate.format(readyAt)}</time>.</p>}
      {!locked&&canAnswer&&<p>يمكنك الإجابة من جديد الآن.</p>}
      {showExplanation&&<>{answer.explanation&&<p>{answer.explanation}</p>}{answer.source&&<small>المصدر: {answer.source}</small>}</>}
    </div>}
    {!canAnswer&&!answer&&<p>سجّل الدخول بحساب يمكنه المشاركة للإجابة.</p>}
    {error&&<Notice tone="error">{error}</Notice>}
  </div>;
}
function MarketQuestionPanel({card,canManage,canAnswer,offline,onCreate}:{card:MarketCard;canManage:boolean;canAnswer:boolean;offline:boolean;onCreate:()=>void}){
  const {user}=useSession(),client=useQueryClient();
  const standalone=card.kind==="question";
  const queryKey=["medicine-market",user?.id,"question-panel",card.id];
  const result=useInfiniteQuery({
    queryKey,initialPageParam:"",
    queryFn:({pageParam,signal})=>api<QuestionPanelData>(
      `${ROOT}/cards/${card.id}/questions`+`?limit=${pageParam?8:2}`+(pageParam?"&cursor="+encodeURIComponent(pageParam):""), {signal}),
    getNextPageParam:last=>last.nextCursor??undefined,
    refetchOnWindowFocus:false,enabled:!offline,
  });
  const [linked,setLinked]=useState<number|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(""),[draft,setDraft]=useState<(QuestionDraft&{name:string;revision:number})|null>(null);
  const lock=useRef(false);
  const q=result.data?.pages[0]?.question;
  const items=[...new Map(result.data?.pages.flatMap(page=>page.items).map(item=>[item.id,item])??[]).values()];
  const canParticipate=canAnswer&&!card.archived&&card.status==="published";
  function remember(id:number,answer:QuestionAnswer){
    client.setQueryData<InfiniteData<QuestionPanelData,string>>(queryKey,old=>old&&({
      ...old,pages:old.pages.map(page=>standalone
        ? {...page,question:page.question?{...page.question,answer,audience:answer.audience??page.question.audience}:undefined}
        : {...page,items:page.items.map(item=>item.id===id&&item.question?{...item,question:{...item.question,answer,audience:answer.audience??item.question.audience}}:item)}),
    }));
    void client.invalidateQueries({queryKey:["medicine-market",user?.id,"cards","question"]});
  }
  async function run(action:()=>Promise<unknown>,after?:()=>void){
    if(lock.current)return;lock.current=true;setBusy(true);setError("");
    try{await action();after?.();await client.invalidateQueries({queryKey:["medicine-market",user?.id]});}
    catch(e){setError(errorMessage(e));}finally{lock.current=false;setBusy(false);}
  }
  if(offline)return <Notice>الأسئلة متاحة عند الاتصال بالإنترنت.</Notice>;
  return <section className="stack market-questions-panel">
    <h3>{standalone?"الإجابة عن السؤال":"الأسئلة المرتبطة"}</h3>
    {result.isLoading&&<Notice>جارٍ تحميل الأسئلة…</Notice>}
    {result.error&&<Notice tone="error">{errorMessage(result.error)}</Notice>}
    {error&&<Notice tone="error">{error}</Notice>}
    {q&&<>
      <MarketQuestionChoices id={card.id} question={q} canAnswer={canParticipate&&!busy} onAnswer={answer=>remember(card.id,answer)} onConflict={()=>void result.refetch()}/>
      {canManage&&q.editor&&!draft&&<Button variant="secondary" size="compact" onClick={()=>setDraft({name:card.name,revision:q.revision,options:[...q.options],...q.editor!})}>تعديل الخيارات والإجابة</Button>}
      {canManage&&draft&&<form className="stack" onSubmit={e=>{e.preventDefault();void run(()=>api(`${ROOT}/cards/${card.id}/question`,{method:"PATCH",body:draft}),()=>setDraft(null));}}>
        <Field label="نص السؤال" required maxLength={300} value={draft.name} disabled={busy} onChange={e=>setDraft({...draft,name:e.target.value})}/><QuestionEditor value={draft} onChange={value=>setDraft({...draft,...value})} disabled={busy}/><Button type="submit" disabled={busy}>حفظ السؤال</Button><Button type="button" variant="secondary" onClick={()=>setDraft(null)}>إلغاء</Button>
      </form>}
    </>}
    {!standalone&&items.map(item=>{
      const question=item.question;
      if(!question)return null;
      const answer=question.answer;
      const source=question.citation??answer?.source;
      const hasDetails=canManage||!!question.author||!!source||!!answer?.explanation||!!question.audience;
      return <article className="stack market-inline-question" key={item.id}>
        <h4 className={hasDetails?"has-details":undefined}>{item.name}</h4>
        <MarketQuestionChoices id={item.id} question={question} canAnswer={canParticipate&&!busy}
          onAnswer={answer=>remember(item.id,answer)} onConflict={()=>void result.refetch()} showExplanation={false}/>
        {hasDetails&&<InlineDisclosure>
          {question.author&&<p><strong>بواسطة:</strong> {question.author}</p>}
          {source&&<p><strong>المصدر:</strong> {source}</p>}
          {question.audience&&<MarketQuestionAudienceCounts audience={question.audience}/>}
          {answer?.explanation&&<p>{answer.explanation}</p>}
          {canManage&&<Button variant="secondary" size="compact" disabled={busy}
            onClick={()=>void run(()=>api(`${ROOT}/cards/${card.id}/questions`,{method:"PUT",body:{questionId:item.id,linked:false}}))}>فك الارتباط</Button>}
        </InlineDisclosure>}
      </article>;
    })}
    {!standalone&&result.isSuccess&&items.length===0&&<p className="medicine-market-muted">لا توجد أسئلة مرتبطة.</p>}
    {!standalone&&result.hasNextPage&&<Button variant="secondary" size="compact" disabled={result.isFetchingNextPage}
      onClick={()=>void result.fetchNextPage()}>{result.isFetchingNextPage?"جارٍ التحميل…":"إظهار المزيد"}</Button>}
    {canManage&&!standalone&&<details>
      <summary>إضافة كرت سؤال</summary>
      <div className="stack">
        <RelationPicker kind="question" value={linked} onChange={setLinked} label="البحث عن سؤال موجود" disabled={busy}/>
        <Button size="compact" disabled={busy||!linked} onClick={()=>void run(()=>api(`${ROOT}/cards/${card.id}/questions`,{method:"PUT",body:{questionId:linked,linked:true}}),()=>setLinked(null))}>ربط السؤال</Button>
        <Button size="compact" variant="secondary" disabled={busy} onClick={onCreate}><Plus size={14}/> إنشاء كرت سؤال جديد</Button>
      </div>
    </details>}
  </section>;
}

export function MedicineMarketPage({
  tab = "catalog",
}: {
  tab?: "catalog" | "review" | "contributions" | "points";
}) {
  const { user, visitorOnly, employeePreview } = useSession(),
    client = useQueryClient(),
    guard = useScopeGuard(`public:medicine-market:${tab}`);
  const navigate=useNavigate();
  const marketOffline = useMarketOffline();
  const cacheScope = useMarketCacheScope();
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "",
    kind = params.get("kind") ?? "",
    sort = marketCardSortForKind(params.get("sort") ?? (!kind && q ? "recommended" : null), kind),
    page = Math.max(1, Number(params.get("page")) || 1),
    selected = Number(params.get("card")) || null;
  const selectedRef = useRef(selected);
  const detailTop = useRef<HTMLDivElement>(null);
  const [catalogOptionsOpen,setCatalogOptionsOpen]=useState(false);
  const [quickEdit,setQuickEdit]=useState<{cardId:number;field:OverviewField|MarketMissingField;request:number}|null>(null);
  const quickEditSequence=useRef(0);
  const catalogOptionsId=useId(), catalogSearchId=useId();
  selectedRef.current = selected;
  const status =
      params.get("status") ?? (tab === "contributions" ? "" : "pending"),
    archived = params.get("archived") === "true";
  const [createOpen, setCreateOpen] = useState(false),
    [newKind, setNewKind] = useState<Kind>("medicine"),
    [newName, setNewName] = useState("");
  const [questionDraft,setQuestionDraft]=useState<QuestionDraft>(emptyQuestion);
  const [questionParent,setQuestionParent]=useState<number|null>(null);
  const [referralOpen, setReferralOpen] = useState(false);
  const [prescriptionFile,setPrescriptionFile]=useState<File|null>(null);
  const [prescriptionPhotoUrl,setPrescriptionPhotoUrl]=useState<string|null>(null);
  const [prescriptionLines,setPrescriptionLines]=useState<PrescriptionLine[]>(initialPrescriptionLines);
  useEffect(()=>{
    if(!prescriptionFile){setPrescriptionPhotoUrl(null);return;}
    const preview=URL.createObjectURL(prescriptionFile);
    setPrescriptionPhotoUrl(preview);
    return ()=>URL.revokeObjectURL(preview);
  },[prescriptionFile]);
  const [message, setMessage] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [archiveNotice,setArchiveNotice]=useState<{
    cardId:number;tone:"pending"|"success"|"error";text:string;
  }|null>(null);
  const archiveRequest=useRef(false);
  useEffect(()=>setArchiveNotice(null),[selected,user?.id,tab]);
  useEffect(()=>{
    if(archiveNotice?.tone!=="success")return;
    const timeout=window.setTimeout(()=>setArchiveNotice(current=>current===archiveNotice?null:current),4000);
    return ()=>window.clearTimeout(timeout);
  },[archiveNotice]);
  const [comment, setComment] = useState(""),
    [reviewReason, setReviewReason] = useState("");
  const [policy, setPolicy] = useState<{
    kind: Kind;
    field: FieldDefinition;
    add: string;
    edit: string;
  } | null>(null);
  const keys = useRef(new Map<string, { json: string; key: string }>());
  const meta = useMarketQuery<Meta>({
    queryKey: ["medicine-market", user?.id, "meta"],
    path: `${ROOT}/meta`,
  });
  const permissions = meta.data?.permissions;
  const types = meta.data?.types ?? [];
  // Only public contribution cards are in the browse/create menus.
  const visibleTypes = orderPublicMarketTypes(types);
  const references = meta.data?.references ?? [];
  const currentType = types.find((t) => t.key === kind);
  const sectionSorts = currentType ? marketRelationKeys[currentType.key] ?? [] : [];
  const browseKind = (nextKind: string) => write({
    kind: nextKind, page: null, card: null,
    sort: params.has("sort") ? marketCardSortForKind(params.get("sort"),nextKind) : null,
  });
  const sectionedCatalog = tab === "catalog" && !selected && !kind && !q;
  const write = (values: Record<string, string | null>) =>
    setParams((old) => {
      const p = new URLSearchParams(old);
      for (const [k, v] of Object.entries(values))
        if (v === null || v === "") p.delete(k);
        else p.set(k, v);
      return p;
    });
  const catalogPageSize = kind === "question" ? 20 : 18;
  const list = useMarketQuery<Page<MarketCard>>({
    queryKey: ["medicine-market", user?.id, "cards", kind, q, page, archived, sort],
    path: `${ROOT}/cards?${new URLSearchParams({ kind, q, page: String(page), pageSize: String(catalogPageSize), archived: String(archived), sort })}`,
    enabled: tab === "catalog" && !selected && !sectionedCatalog,
    refetchInterval: tab === "catalog" && !selected && !sectionedCatalog ? 20_000 : false,
    refetchIntervalInBackground: false,
  });
  const detail = useMarketQuery<Detail>({
    queryKey: ["medicine-market", user?.id, "card", selected],
    path: `${ROOT}/cards/${selected}`,
    enabled: tab === "catalog" && selected !== null,
  });
  const showImportance = !!user?.owner && !user.suspended && !user.archived && !visitorOnly &&
    !employeePreview && detail.data?.card.kind==="medicine" && detail.data.card.id===selected;
  const importance = useQuery({
    queryKey:["medicine-market",user?.id,"owner-medicine-importance",selected],
    queryFn:({signal})=>api<{importance:number}>(`${ROOT}/owner/medicines/${selected}/importance`,{signal,marketRequireNetwork:true}),
    enabled:showImportance && !marketOffline,
    refetchInterval:showImportance && !marketOffline ? 15000 : false,
  });
  const contributions = useQuery({
    queryKey: ["medicine-market", user?.id, "contributions", tab, status, page],
    queryFn: ({ signal }) =>
      api<Page<Contribution>>(
        `${ROOT}/contributions?${new URLSearchParams({ status, mine: String(tab === "contributions"), page: String(page), pageSize: "20" })}`,
        { signal },
      ),
    enabled:
      !!user &&
      (tab === "contributions" ||
        (tab === "review" && !!permissions?.canModerate)),
  });
  const commentsQueue = useQuery({
    queryKey: ["medicine-market", user?.id, "comment-review", status, page],
    queryFn: ({ signal }) =>
      api<Page<Comment>>(
        `${ROOT}/comments?${new URLSearchParams({ status: status || "pending", page: String(page), pageSize: "20" })}`,
        { signal },
      ),
    enabled:
      tab === "review" && !!permissions?.canModerate && status !== "conflict",
  });
  const duplicate = useMarketQuery<Page<MarketCard>>({
    queryKey: ["medicine-market", user?.id, "duplicate", newKind, newName],
    path: `${ROOT}/cards?kind=${newKind}&q=${encodeURIComponent(newName.trim())}&pageSize=5`,
    enabled: createOpen && newKind!=="prescription" && newName.trim().length >= 2,
  });
  const card = detail.data?.card;
  const entryReady = selected ? card?.id === selected || detail.isError
    : sectionedCatalog ? meta.isSuccess || meta.isError
    : list.isSuccess || list.isError;
  useEffect(() => {
    if (tab === "catalog" && entryReady) finishMarketEntry();
  }, [tab, entryReady]);
  const cardNavigation = useMarketCardNavigation({selected,card,scope:cacheScope,
    enabled:tab==="catalog",offline:marketOffline});
  const navigationName = card ? marketCardManagementNames[card.kind] : "الكرت";
  const navigationFeminine = !!card&&["prescription","pharmacy","manufacturer","clinic","college"].includes(card.kind);
  useEffect(() => {
    if (tab !== "catalog") return;
    const siteTitle = "الرئيسي | Alraesy";
    if (!selected) document.title = siteTitle;
    else if (card?.id === selected) document.title = card.name;
    return () => { document.title = siteTitle; };
  }, [tab, selected, card?.id, card?.name]);
  const lastCardVisit = useRef<number|null>(null);
  useEffect(()=>{
    if(tab!=="catalog" || !selected){lastCardVisit.current=null;return;}
    if(!card || card.id!==selected || lastCardVisit.current===selected)return;
    lastCardVisit.current=selected;
    recordInterest({action:"card_open",targetType:"market:"+card.kind,
      targetId:card.id,label:card.name,path:"/medicine-market"});
  },[tab,selected,card?.id,card?.kind,card?.name]);
  const fields = (types.find((t) => t.key === card?.kind)?.fields ?? [])
    .filter(field=>card?.kind!=="medicine"||field.key!=="dosageFormId");
  const breadcrumbKind=card?.kind??kind;
  const breadcrumbSection=types.find(t=>t.key===breadcrumbKind)??marketTypes.find(t=>t.key===breadcrumbKind);
  // A Router index counts entries in this tab's app, not unrelated websites.
  const historyIndex=typeof window!=="undefined"?window.history.state?.idx:undefined;
  const hasBrowserBack=Number.isSafeInteger(historyIndex)&&historyIndex>0;
  function goMarketBack(){
    if(selected&&cardNavigation.back())return;
    if(hasBrowserBack){navigate(-1);return;}
    if(selected){
      const search=new URLSearchParams(params);
      search.delete("card");
      if(!search.get("q")&&!search.get("kind")&&breadcrumbSection)
        search.set("kind",breadcrumbSection.key);
      navigate({pathname:ROOT,search:search.toString()},{replace:true});
    }else if(!sectionedCatalog){
      navigate(ROOT,{replace:true});
    }
  }
  useEffect(() => {
    setCreateOpen(false);
    setPolicy(null);
    setComment("");
    setMessage("");
    setError("");
    setBusy(false);
    keys.current.clear();
  }, [user?.id, tab]);
  function stableKey(action: string, payload: unknown) {
    const json = JSON.stringify(payload),
      old = keys.current.get(action);
    if (old?.json === json) return old.key;
    const key = crypto.randomUUID();
    keys.current.set(action, { json, key });
    return key;
  }
  async function mutate(
    action: () => Promise<unknown>,
    success: string,
    after?: () => void,
  ) {
    if (busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    const requestGuard = guard;
    try {
      await action();
      if (!requestGuard.isCurrent()) return;
      after?.();
      setMessage(success);
      await client.invalidateQueries({
        queryKey: ["medicine-market", user?.id],
      });
    } catch (cause) {
      if (requestGuard.isCurrent()) setError(errorMessage(cause));
    } finally {
      if (requestGuard.isCurrent()) setBusy(false);
    }
  }
  async function toggleCardArchive(target:MarketCard){
    if(busy||archiveRequest.current||marketOffline||!permissions?.canArchive)return;
    archiveRequest.current=true;
    setBusy(true);
    setArchiveNotice({cardId:target.id,tone:"pending",
      text:target.archived?"جارٍ إلغاء الأرشفة…":"جارٍ الأرشفة…"});
    const archived=!target.archived;
    const scopeGuard=guard;
    const detailKey=["medicine-market",user?.id,"card",target.id,"market-scope",cacheScope] as const;
    try {
      const {card:saved}=await api<{card:MarketCard}>(`${ROOT}/cards/${target.id}/archive`,{
        method:"PATCH",body:{archived,revision:target.revision},
      });
      if(!scopeGuard.isCurrent())return;
      if(saved?.id!==target.id||saved.archived!==archived||saved.revision<=target.revision)
        throw Error("لم تُؤكَّد حالة الأرشفة. حدّث الكرت وتحقق قبل إعادة المحاولة.");
      await client.cancelQueries({queryKey:detailKey,exact:true});
      if(!scopeGuard.isCurrent())return;
      client.setQueryData<Detail>(detailKey,previous=>
        previous&&saved.revision>=previous.card.revision?{...previous,card:saved}:previous);
      if(selectedRef.current===target.id)setArchiveNotice({cardId:target.id,tone:"success",
        text:archived?"تمت أرشفة الكرت.":"تمت إعادة الكرت إلى الدليل."});
      void client.invalidateQueries({queryKey:["medicine-market",user?.id]});
    } catch(cause){
      if(scopeGuard.isCurrent()&&selectedRef.current===target.id)
        setArchiveNotice({cardId:target.id,tone:"error",text:errorMessage(cause)});
    } finally {
      archiveRequest.current=false;
      if(scopeGuard.isCurrent())setBusy(false);
    }
  }
  async function refreshRaisedCard(cardId:number,updatedAt:string){
    if(!guard.isCurrent())return;
    const detailKey=["medicine-market",user?.id,"card",cardId,"market-scope",cacheScope] as const;
    const cacheContext=captureMarketCacheContext();
    await client.cancelQueries({queryKey:detailKey,exact:true});
    if(!guard.isCurrent())return;
    const next=client.setQueryData<Detail>(detailKey,old=>old&&Date.parse(old.card.updatedAt)<Date.parse(updatedAt)
      ?{...old,card:{...old.card,updatedAt}}:old);
    if(next?.card.updatedAt===updatedAt)
      await saveMarketRead(cacheContext,`${ROOT}/cards/${cardId}`,next,null,Date.now()).catch(()=>false);
    // Keep filters and the open editor intact while refreshing directory order.
    if(guard.isCurrent())void client.invalidateQueries({queryKey:["medicine-market",user?.id]});
  }
  const openCard = (id: number, source?: MarketNavigationSource) => {
    setQuickEdit(null);
    cardNavigation.open(id,source);
    setError("");
    setMessage("");
    setComment("");
  };
  const stepCard = (direction: -1|1) => {
    setQuickEdit(null);setError("");setMessage("");setComment("");
    cardNavigation.step(direction);
  };
  async function create(event: FormEvent) {
    event.preventDefault();
    if (isMarketAdministrativeKind(newKind)) { setError("الكروت المرجعية ثابتة، ولا تُضاف من واجهة السوق"); return; }
    if(newKind==="prescription"){
      if(!prescriptionFile){setError("اختر صورة الوصفة أولًا");return;}
      const file=prescriptionFile;
      const lines=[...prescriptionLines];
      const signature={kind:newKind,fileName:file.name,fileSize:file.size,lastModified:file.lastModified,lines};
      await mutate(async()=>{
        const prepared=await prepareMarketImage(file,"prescription");
        const created=await api<{card:MarketCard}>(`${ROOT}/prescriptions`,{
          method:"POST",
          body:{idempotencyKey:stableKey("create-prescription",signature),
            imageDataUrl:prepared.dataUrl,prescriptionLines:lines},
        });
        if(guard.isCurrent())write({card:String(created.card.id),kind:"prescription",page:null});
      },"تم حفظ الوصفة للمراجعة الإدارية، ولا تظهر للجمهور حتى تُراجع الصورة وتعتمدها الإدارة.",()=>{
        setCreateOpen(false);setPrescriptionFile(null);
        setPrescriptionLines(initialPrescriptionLines());keys.current.delete("create-prescription");
      });
      return;
    }
    if(newKind==="question"){
      const payload={name:newName.trim(),...questionDraft,...(questionParent?{targetId:questionParent}:{})};
      await mutate(async()=>{
        const created=await api<{card:MarketCard}>(`${ROOT}/questions`,{method:"POST",body:{...payload,idempotencyKey:stableKey("create-question",payload)}});
        if(guard.isCurrent())write({card:String(created.card.id),kind:"question",page:null});
      },"تم إنشاء كرت السؤال وحفظ الربط.",()=>{setCreateOpen(false);setNewName("");setQuestionDraft(emptyQuestion());setQuestionParent(null);keys.current.delete("create-question");});
      return;
    }
    const payload = { kind: newKind, name: newName.trim() };
    await mutate(
      async () => {
        const result = await api<{
          card?: MarketCard;
          id?: number;
          status?: string;
        }>(`${ROOT}/cards`, {
          method: "POST",
          body: { ...payload, idempotencyKey: stableKey("create", payload) },
        });
        if (guard.isCurrent()) {
          const id = result.card?.id ?? result.id;
          if (id) write({ card: String(id), kind: newKind, page: null });
        }
      },
      "تم تسجيل الكرت. يمكنك متابعة إضافة الحقول المتوفرة.",
      () => {
        setCreateOpen(false);
        setNewName("");
        keys.current.delete("create");
      },
    );
  }
  function reviewContribution(
    row: Contribution,
    decision: "approve" | "reject",
    reviewedImageUrl?:string,
  ) {
    void mutate(
      () =>
        api(`${ROOT}/contributions/${row.id}/review`, {
          method: "POST",
          body: { decision, reason: reviewReason.trim() || undefined,
            ...(reviewedImageUrl ? {prescriptionImageReviewed:true,reviewedImageUrl} : {}) },
        }),
      decision === "approve"
        ? "تم اعتماد المساهمة وفق سياسة النقاط."
        : "تم رفض المساهمة.",
    );
  }
  const reviewField=(row:Contribution):FieldDefinition=>{
    const known=types.find(type=>type.key===row.kind)?.fields.find(field=>field.key===row.fieldKey);
    if(known)return known;
    // Safeguard for metadata cached before newer field definitions arrived.
    return {key:row.fieldKey,label:row.fieldLabel??row.fieldKey,
      type:row.fieldKey==="prescriptionLines"?"prescription-lines":
        row.fieldKey==="compositionId"?"relation":"text",
      visibility:"public",points:{add:0,edit:0},policyRevision:0};
  };
  const reviewValue=(row:Contribution,value:unknown)=><FieldValue
    field={reviewField(row)} value={value} cardKind={row.kind}
    references={references} onOpen={id=>navigate(`${ROOT}?card=${id}`)}/>;
  const fieldLabel = (k: Kind, key: string) =>
    types.find((t) => t.key === k)?.fields.find((f) => f.key === key)?.label ??
    (key === "name" ? "الاسم" : key);
  const pagination = (total: number, size: number) => (
    <div className="medicine-market-pagination">
      <span>
        {total} سجل · الصفحة {page}
      </span>
      <div>
        <Button
          variant="secondary"
          size="compact"
          disabled={page <= 1 || busy}
          onClick={() => write({ page: String(page - 1) })}
        >
          السابق
        </Button>
        <Button
          variant="secondary"
          size="compact"
          disabled={page * size >= total || busy}
          onClick={() => write({ page: String(page + 1) })}
        >
          التالي
        </Button>
      </div>
    </div>
  );
  const actions: PageAction[] = [{
    label: "الأحدث تحديثًا أو إضافة",
    onClick: () => {
      if (tab === "catalog") {
        write({ card: null, kind: null, q: null, page: null, archived: null, sort: null });
      } else {
        navigate(ROOT);
      }
      void client.invalidateQueries({ queryKey: ["medicine-market", user?.id, "cards"] });
    },
  }];
  actions.push({
    label: "مشاركة رابط الصفحة الحالية",
    onClick: async () => {
      const url = window.location.href;
      if (typeof navigator.share === "function" && (!navigator.canShare || navigator.canShare({ url }))) {
        try {
          await navigator.share({ url });
          return;
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") return;
        }
      }
      try {
        await navigator.clipboard.writeText(url);
        setMessage("تم نسخ رابط الصفحة الحالية.");
      } catch {
        window.prompt("انسخ رابط الصفحة الحالية", url);
      }
    },
  });
  if (permissions?.canContribute) {
    actions.push({
      label: "إضافة كرت",
      disabled: marketOffline,
      onClick: () => {
        setNewKind((isMarketAdministrativeKind(kind as Kind)||(kind==="question"&&!permissions?.canModerate)) ? "medicine" : ((kind as Kind) || "medicine"));
        setNewName("");
        setQuestionParent(null);setQuestionDraft(emptyQuestion());setCreateOpen(true);
        setError("");
      },
    }, { label: "تعريف التطبيق لصديق", onClick: () => setReferralOpen(true) });
  } else if (!user) {
    actions.push({ label: "الدخول للمساهمة", to: "/login" });
  }
  if (user) actions.push({ label: "متابعة تعريف الأصدقاء", to: `${ROOT}/friend-referrals` });
  if (user?.owner && !visitorOnly) actions.push({ label: "إدارة أصناف السوق", to: `${ROOT}/admin/items` });
  if (user?.owner && !visitorOnly) actions.push({ label: "اكتمال كروت السوق", to: `${ROOT}/card-coverage` });
  if (permissions?.canConfigure) actions.push({ label: "نقاط الحقول", to: `${ROOT}/points` });
  // Keep the medicine layout compatible with cached /meta responses from older builds.
  // Do not wait for refreshed metadata to show the new public selling-price field.
  const activeFields:FieldDefinition[]=card?.kind==="medicine" ? (()=>{
    const visible=fields.filter(field=>field.key!=="description"&&field.key!=="hasExpiry");
    if(visible.some(field=>field.key==="defaultSalePrice"))return visible;
    const sellingPrice:FieldDefinition={
      key:"defaultSalePrice",label:"سعر البيع الافتراضي",type:"decimal",
      visibility:"public",price:true,points:{add:0,edit:0},policyRevision:0,
    };
    const purchaseIndex=visible.findIndex(field=>field.key==="purchasePrice");
    visible.splice(purchaseIndex<0?visible.length:purchaseIndex+1,0,sellingPrice);
    return visible;
  })():fields;
  const detailFields:FieldDefinition[]=activeFields.some(field=>field.key==="name")?activeFields:[{
    key:"name",label:"الاسم",type:"text",visibility:"public",
    points:{add:0,edit:0},policyRevision:0,
  },...activeFields];
  const canEditField=(target:MarketCard,field:string)=>!marketOffline&&!!permissions?.canContribute&&
    !target.archived&&(field!=="genericMedicineId"||target.status==="published")&&
    (target.kind!=="question"||(!!permissions?.canModerate&&field!=="name"))&&
    (!isMarketAdministrativeKind(target.kind)||(field==="image"&&!!permissions?.canConfigure));
  const requestedEdit=quickEdit?.cardId===card?.id?quickEdit:undefined;
  const storageFields=card?.kind==="composition"?detailFields.filter(field=>
    ["hasExpiry","requiresRefrigeration","protectFromLight"].includes(field.key)):[];
  const visibleArchiveNotice=archiveNotice&&archiveNotice.cardId===card?.id?archiveNotice:null;
  const hasPhotoOverview=!!card&&!!marketOverviewPhotoAlts[card.kind];
  const hasExtraOverview=!!card&&marketOverviewFields[card.kind]!==undefined;
  const overviewEnglishName=card&&typeof card.data.englishName==="string"?card.data.englishName.trim():"";
  const canAddOverview=(field:OverviewField)=>!!card&&!busy&&canEditField(card,field)&&
    detailFields.some(candidate=>candidate.key===field&&candidate.visibility==="public");
  const photoField=detailFields.find(field=>field.key==="image"&&field.visibility==="public");
  const addPhoto=card&&photoField&&!hasMarketCardImage(card)&&canEditField(card,"image")?
    <MarketInlineField key={`quick-photo:${user?.id??"guest"}:${card.id}`} card={card} field={photoField}
      references={references} canEdit disabled={busy} onOpen={openCard} quickPhoto/>:undefined;
  function openMissingField(id:number,field:OverviewField){
    if(!card||busy||!canEditField(card,field))return;
    if(id!==card.id)openCard(id);
    setQuickEdit({cardId:id,field,request:++quickEditSequence.current});
  }
  const requestedContributionField=params.get("contribute");
  const canResumeContribution=isMarketMissingField(requestedContributionField)&&!!card&&card.id===selected&&
    card.kind==="medicine"&&card.status==="published"&&!present(card.data[requestedContributionField])&&
    canEditField(card,requestedContributionField)&&
    detailFields.some(field=>field.key===requestedContributionField&&field.visibility==="public");
  useEffect(()=>{
    if(!canResumeContribution||!selected||!isMarketMissingField(requestedContributionField)) return;
    setQuickEdit({cardId:selected,field:requestedContributionField,request:++quickEditSequence.current});
    setParams(previous=>{
      const next=new URLSearchParams(previous);
      next.delete("contribute"); return next;
    },{replace:true});
  },[canResumeContribution,requestedContributionField,selected,setParams]);
  return (
    <div className={`medicine-market${tab === "catalog" && !selected ? " medicine-market-directory" : ""}`} dir="rtl">
      <header className="medicine-market-heading">
        {tab==="catalog"&&!user&&<MarketGuestPhone/>}
        <div className={tab==="catalog"?"medicine-market-search-shell":"medicine-market-heading-actions"}>
          {tab==="catalog"&&<div className="medicine-market-search">
            <Search size={16} aria-hidden="true"/>
            <label htmlFor={catalogSearchId}>البحث في الدليل</label>
            <input id={catalogSearchId} data-operator-search="market.search" type="search"
              value={q} disabled={selected!==null&&!card&&!kind&&detail.isLoading}
              onChange={e=>write({q:e.target.value,kind:breadcrumbKind||null,page:null,card:null})}/>
          </div>}
          <PageActionsDropdown label="إجراءات" actions={actions} iconOnly/>
        </div>
        {user && !permissions?.canContribute && (
          <span className="medicine-market-muted medicine-market-contribution-access">المساهمة غير متاحة لحسابك</span>
        )}
      </header>
      {permissions?.canContribute && (
        <MarketFriendReferral cardId={selected} open={referralOpen} onClose={() => setReferralOpen(false)} />
      )}
      {message && <Notice tone="success">{message}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {meta.error && <Notice tone="error">{errorMessage(meta.error)}</Notice>}
      {sectionedCatalog && <MarketOfflineStatus path={meta.marketPath} hideOnlineChecked/>}
      {tab === "catalog" && (
        <>
          <div className="medicine-market-catalog-navigation">
            <nav className="medicine-market-breadcrumb" aria-label="مسار موقع الصفحة">
              <Link to={ROOT} aria-current={sectionedCatalog?"page":undefined}
                onClick={()=>setCatalogOptionsOpen(false)}>السوق الرئيسي</Link>
              {breadcrumbSection&&<>
                <ChevronLeft size={13} aria-hidden="true"/>
                <Link className="medicine-market-breadcrumb-section" to={`${ROOT}?kind=${encodeURIComponent(breadcrumbSection.key)}`}
                  aria-current={!selected?"page":undefined} onClick={()=>setCatalogOptionsOpen(false)}>
                  {breadcrumbSection.label}
                </Link>
              </>}
            </nav>
            <button className="medicine-market-catalog-toggle" type="button"
              disabled={!hasBrowserBack&&sectionedCatalog} onClick={goMarketBack}>
              <ChevronRight size={14} aria-hidden="true"/>الخلف
            </button>
          </div>
          <div className="medicine-market-catalog-options-toggle">
            <button className="medicine-market-catalog-toggle" type="button"
              aria-expanded={catalogOptionsOpen} aria-controls={catalogOptionsId}
              onClick={()=>setCatalogOptionsOpen(open=>!open)}>
              {catalogOptionsOpen?<ChevronDown size={14} aria-hidden="true"/>:<ChevronLeft size={14} aria-hidden="true"/>}
              {catalogOptionsOpen?"إخفاء الخيارات":"إظهار الخيارات"}
            </button>
          </div>
          <div id={catalogOptionsId} hidden={!catalogOptionsOpen}>
            <div className="medicine-market-toolbar">
              <Select
                label="نوع الكرت"
                value={kind}
                onChange={(e) =>
                  browseKind(e.target.value)
                }
              >
                <option value="">أقسام السوق</option>
                {visibleTypes.map((t) => (
                  <option value={t.key} key={t.key}>
                    {t.label}
                  </option>
                ))}
              </Select>
              <Select label="ترتيب النتائج" value={sort}
                onChange={e => write({ sort: marketCardSortForKind(e.target.value, kind), page: null, card: null })}>
                {(kind==="medicine"||!kind)&&<option value="recommended">الأصناف الأهم أولًا</option>}
                {kind==="drug-classification"&&<option value="classificationOrder">الترتيب الافتراضي</option>}
                <option value="updated">الأحدث تحديثًا أو إضافة</option>
                <option value="created">الأحدث إضافة</option>
                {sectionSorts.length > 0 && <optgroup label="إحصائيات القسم">
                  {sectionSorts.map(key => <option key={key} value={key}>الأكثر حسب عدد {marketRelationLabels[key]}</option>)}
                </optgroup>}
                <optgroup label="إحصائيات التفاعل">
                  <option value="opens">الأكثر فتحًا</option>
                  <option value="comments">الأكثر تعليقات معتمدة</option>
                  <option value="likes">الأكثر إعجابًا</option>
                  <option value="ratingAverage">الأعلى تقييمًا</option>
                  <option value="ratingCount">الأكثر حسب عدد التقييمات</option>
                </optgroup>
              </Select>
              {permissions?.canModerate && (
                <label className="medicine-market-check">
                  <input
                    type="checkbox"
                    checked={archived}
                    onChange={(e) =>
                      write({
                        archived: e.target.checked ? "true" : null,
                        page: null,
                      })
                    }
                  />{" "}
                  المؤرشف فقط
                </label>
              )}
            </div>
            <div
              className="medicine-market-category-bar"
              aria-label="تصفية الكروت"
            >
              {[{ key: "", label: "أقسام السوق" }, ...visibleTypes].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={kind === t.key ? "is-active" : ""}
                  onClick={() => browseKind(t.key)}
                >
                  {t.key && <KindIcon kind={t.key} size={15} />} {t.label}
                </button>
              ))}
            </div>
          </div>
          {selected ? (
            <>
            <nav className="market-card-navigation" data-market-card-navigation
              aria-label="التنقل بين الكروت" aria-busy={cardNavigation.loading}>
              <Button variant="secondary" size="compact" disabled={busy||cardNavigation.loading||cardNavigation.previous===null}
                onClick={()=>stepCard(-1)}>
                <ChevronRight size={17} aria-hidden="true"/>{navigationName} {navigationFeminine?"السابقة":"السابق"}
              </Button>
              <Button variant="secondary" size="compact" disabled={busy||cardNavigation.loading||cardNavigation.next===null}
                onClick={()=>stepCard(1)}>
                {navigationName} {navigationFeminine?"التالية":"التالي"}<ChevronLeft size={17} aria-hidden="true"/>
              </Button>
            </nav>
            {cardNavigation.error&&<div className="market-card-navigation-error" role="status">
              <span>{cardNavigation.error}</span>
              <Button variant="ghost" size="compact" disabled={cardNavigation.loading}
                onClick={()=>cardNavigation.retry()}>إعادة المحاولة</Button>
            </div>}
            <Card className="medicine-market-detail">
              <div className="medicine-market-detail-top" ref={detailTop} tabIndex={-1}>
                {card?.kind==="medicine" ? <MedicineDetailHeading card={card} onOpen={openCard} onAdd={openMissingField} addPhoto={addPhoto}
                  canAdd={field=>!busy&&canEditField(card,field)&&
                    (field==="drugClassificationId"||detailFields.some(candidate=>candidate.key===field))}/> :
                card && <>
                  {hasPhotoOverview ? <div className="medicine-market-detail-heading medicine-market-medicine-heading">
                    <div className="medicine-market-medicine-title"><h2>
                      <bdi>{card.name}</bdi>
                      {overviewEnglishName&&overviewEnglishName.toLowerCase()!==card.name.trim().toLowerCase()&&
                        <bdi lang="en" dir="ltr">{overviewEnglishName}</bdi>}
                    </h2></div>
                    <MarketOverviewDetails card={card} fields={detailFields} linkedManufacturers={detail.data?.linkedManufacturers}
                      onOpen={openCard} onAdd={openMissingField} addPhoto={addPhoto} canAdd={canAddOverview}/>
                  </div> : <>
                    <div className="medicine-market-detail-heading">
                      <span className="medicine-market-card-icon"><KindIcon kind={card.kind} size={30} /></span>
                      <div>
                        <h2><bdi>{card.name}</bdi>{card.kind === "composition" && card.archived && <> · مؤرشف #{card.id}</>}</h2>
                        {card.kind === "drug-classification" && typeof card.data.englishName === "string" && card.data.englishName &&
                          <small dir="ltr" lang="en">{card.data.englishName}</small>}
                      </div>
                    </div>
                    {hasExtraOverview&&<div className="medicine-market-overview-actions">
                      <MarketOverviewDetails card={card} fields={detailFields} onOpen={openCard}
                        onAdd={openMissingField} addPhoto={addPhoto} canAdd={canAddOverview}/>
                    </div>}
                  </>}
                </>}
              </div>
              {card?.kind==="agent"&&<MarketAgentCatalog key={`agent-catalog:${user?.id??"guest"}:${card.id}`}
                cardId={card.id} offline={marketOffline}/>}
              <MarketOfflineStatus path={detail.marketPath} detail display="alerts"/>
              {detail.isLoading && <MarketEntryLoading key={selected} card onRetry={() => window.location.reload()}/>}
              {detail.error && (
                <Notice tone="error">
                  <span>{errorMessage(detail.error)} </span>
                  <Button type="button" size="compact" variant="secondary" onClick={() => void detail.refetch()}>إعادة المحاولة</Button>
                </Notice>
              )}
              {card && (
                <>
                  {card.statistics && user && <RecordMarketCardOpen key={`open:${user.id}:${card.id}`} cardId={card.id} userId={user.id}/>}
                  {showImportance && <p className="medicine-market-badge" aria-live="polite">
                    أهمية الصنف: {marketOffline ? "تظهر عند الاتصال" : importance.data?.importance ?? (importance.isError ? "غير متاحة الآن" : "…")}
                  </p>}
                  <MarketCardCounts card={card}/>
                  {card.status === "pending" && (
                    <Notice>
                      {card.kind==="prescription"
                        ?"الوصفة خاصة حاليًا. يمكن رفع صورة بديلة بعد إخفاء بيانات المريض. لا تظهر للعامة حتى تُراجع الإدارة الصورة الحالية وتعتمد النشر."
                        :"الكرت قيد المراجعة. تستطيع إضافة الحقول، ويظهر للعامة بعد اعتماد الاسم."}
                    </Notice>
                  )}
                  <MarketCardManagement key={card.id} inline={card.kind==="prescription"}
                    defer={card.kind==="medicine"||hasExtraOverview} openRequest={requestedEdit?.request}
                    label={`إدارة كرت ${marketCardManagementNames[card.kind]}`}>
                    <div className="medicine-market-card-management-meta">
                      <span className="medicine-market-badge">كرت #{card.id}</span>
                      <span>{statusLabels[card.status] ?? card.status}
                        {card.archived ? " · مؤرشف" : ""} · آخر تحديث{" "}
                        <time dateTime={card.updatedAt}>{date(card.updatedAt)}</time>
                      </span>
                      <MarketOfflineStatus path={detail.marketPath} detail display="checked"/>
                    </div>
                    <div className={`medicine-market-fields${card.kind==="prescription"?" medicine-market-fields-prescription":""}`}>
                      {detailFields.filter(field=>!storageFields.includes(field)&&field.key!=="addressMapPoint").map(field=><MarketInlineField
                        key={`${user?.id??"guest"}:${card.id}:${field.key}`}
                        card={card} field={field} references={references}
                        canEdit={canEditField(card,field.key)}
                        editRequest={requestedEdit?.field===field.key?requestedEdit.request:undefined}
                        onEditOpened={()=>setQuickEdit(current=>current?.request===requestedEdit?.request?null:current)}
                        disabled={busy} onOpen={openCard}/>)}
                      {storageFields.length>0&&<div className="medicine-market-storage-fields" role="group" aria-label="الصلاحية وشروط الحفظ">
                        {storageFields.map(field=><MarketInlineField key={`${user?.id??"guest"}:${card.id}:${field.key}`}
                          card={card} field={field} references={references}
                          canEdit={canEditField(card,field.key)} disabled={busy} onOpen={openCard}/>)}
                      </div>}

                    </div>
                    {user?.owner && !user.suspended && !user.archived && !visitorOnly && !employeePreview &&
                      <MarketAdministrativeNotes key={`notes:${user.id}:${card.id}`} cardId={card.id} offline={marketOffline}
                        onSaved={()=>void client.invalidateQueries({queryKey:["medicine-market",user.id,"owner-medicine-importance",card.id]})}
                        onRaised={updatedAt=>void refreshRaisedCard(card.id,updatedAt)}/>}
                    {permissions?.canArchive && (
                      <div className="medicine-market-admin-action">
                        <Button
                          variant="secondary"
                          size="compact"
                          disabled={busy || marketOffline}
                          onClick={()=>void toggleCardArchive(card)}
                        >
                          {card.archived ? "إلغاء الأرشفة" : "أرشفة الكرت"}
                        </Button>
                        <span role="status" aria-atomic="true"
                          className={visibleArchiveNotice&&visibleArchiveNotice.tone!=="error"
                            ?`medicine-market-archive-notice is-${visibleArchiveNotice.tone}`:undefined}>
                          {visibleArchiveNotice?.tone==="success"&&<Check size={15} aria-hidden="true"/>}
                          {visibleArchiveNotice?.tone!=="error"?visibleArchiveNotice?.text:null}
                        </span>
                        {visibleArchiveNotice?.tone==="error"&&<span role="alert" className="medicine-market-archive-notice is-error">
                          {visibleArchiveNotice.text}
                        </span>}
                      </div>
                    )}
                  </MarketCardManagement>
                  {(card.kind==="question"||questionTargetKinds.includes(card.kind))&&<MarketQuestionPanel
                    key={`questions:${user?.id??"guest"}:${card.id}`} card={card} offline={marketOffline}
                    canManage={!!permissions?.canModerate&&!card.archived&&card.status==="published"}
                    canAnswer={!!permissions?.canContribute&&!user?.archived}
                    onCreate={()=>{setNewKind("question");setNewName("");setQuestionDraft(emptyQuestion());setQuestionParent(card.id);setCreateOpen(true);}}/>}
                  <div className="medicine-market-engagement">
                    <Button
                      variant="secondary"
                      size="compact"
                      disabled={marketOffline || !permissions?.canContribute || busy}
                      aria-pressed={card.myLiked}
                      onClick={() =>
                        void mutate(
                          () =>
                            api(`${ROOT}/cards/${card.id}/reaction`, {
                              method: "PUT",
                              body: { liked: !card.myLiked },
                            }),
                          card.myLiked ? "أُلغي الإعجاب." : "تم تسجيل الإعجاب.",
                        )
                      }
                    >
                      <Heart
                        size={16}
                        fill={card.myLiked ? "currentColor" : "none"}
                      />{" "}
                      {card.likes} إعجاب
                    </Button>
                    {!card.statistics && <span>
                      <Star size={15} />{" "}
                      {card.ratingCount
                        ? `${Number(card.ratingAverage ?? 0).toFixed(1)} / 5 · ${card.ratingCount} تقييم`
                        : "لم يُقيّم بعد"}
                    </span>}
                    {permissions?.canContribute && (
                      <MarketStarRating
                        key={card.id}
                        value={card.myRating ?? null}
                        disabled={busy || marketOffline}
                        onChange={(rating) =>
                          void mutate(
                            () =>
                              api(`${ROOT}/cards/${card.id}/reaction`, {
                                method: "PUT",
                                body: { rating },
                              }),
                            "تم تحديث تقييمك.",
                          )
                        }
                      />
                    )}
                  </div>
                  {!!detail.data?.contributions.length && (
                    <details className="medicine-market-history">
                      <summary>
                        المساهمات وسجل تحديث المعلومات (
                        {detail.data.contributions.length})
                      </summary>
                      {detail.data.contributions.map((c) => (
                        <article
                          key={c.id}
                          className="medicine-market-history-row"
                        >
                          <div>
                            <strong>{c.fieldLabel}</strong>
                            <span className="medicine-market-badge">
                              {statusLabels[c.status]}
                            </span>
                            {c.published && c.status === "pending" && (
                              <small>
                                المعلومة منشورة، والنقاط بانتظار الاعتماد
                              </small>
                            )}
                          </div>
                          <p>
                            {c.authorName} · {date(c.createdAt)}
                            {c.source ? ` · المصدر: ${c.source}` : ""}
                          </p>
                          {c.status === "pending" && (
                            <p>المقترح: {readable(c.value)}</p>
                          )}
                          {c.reason && <p>ملاحظة المراجعة: {c.reason}</p>}
                        </article>
                      ))}
                    </details>
                  )}
                  <div className="medicine-market-comments">
                    <h3>
                      <MessageCircle size={18} /> التعليقات
                    </h3>
                    {!detail.marketStatus?.partial && detail.data?.comments.length === 0 && (
                      <p className="medicine-market-muted">
                        لا توجد تعليقات منشورة بعد.
                      </p>
                    )}
                    {detail.data?.comments.map((c) => (
                      <article className="medicine-market-comment" key={c.id}>
                        <div>
                          <strong>{c.authorName}</strong>
                          <time>
                            {date(c.createdAt)}
                            {c.status !== "approved"
                              ? ` · ${statusLabels[c.status]}`
                              : ""}
                          </time>
                        </div>
                        <p>{c.text}</p>
                      </article>
                    ))}
                    {permissions?.canContribute && !isMarketAdministrativeKind(card.kind) && !card.archived ? (
                      <form
                        className="stack"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const payload = { text: comment.trim() };
                          void mutate(
                            () =>
                              api(`${ROOT}/cards/${card.id}/comments`, {
                                method: "POST",
                                body: {
                                  ...payload,
                                  idempotencyKey: stableKey(
                                    `comment:${card.id}`,
                                    payload,
                                  ),
                                },
                              }),
                            "تم تسجيل تعليقك وفق آلية المصادقة.",
                            () => {
                              if (selectedRef.current === card.id)
                                setComment("");
                            },
                          );
                        }}
                      >
                        <label className="field" htmlFor="market-comment">
                          أضف تعليقًا
                          <textarea
                            id="market-comment"
                            rows={3}
                            maxLength={2000}
                            required
                            value={comment}
                            onChange={(e) => setComment(e.target.value)}
                            placeholder="معلومة مفيدة أو تصحيح يتعلق بهذا الكرت"
                          />
                        </label>
                        <div>
                          <Button
                            type="submit"
                            disabled={marketOffline || busy || !comment.trim()}
                          >
                            إرسال التعليق
                          </Button>
                        </div>
                      </form>
                    ) : (
                      !user && (
                        <p>
                          <Link to="/login">سجّل الدخول</Link> للمشاركة
                          والتعليق.
                        </p>
                      )
                    )}
                  </div>
                </>
              )}
            </Card>
            </>
          ) : sectionedCatalog ? (
  <MarketCatalogSections types={visibleTypes} q={q} sort={sort} archived={archived}
    references={references} onOpen={openCard}
    onBrowse={browseKind} />
) : (
  <>
    <MarketOfflineStatus path={list.marketPath}/>
    <div className="medicine-market-list-heading">
                <h2>{currentType?.label ?? "كروت الدليل"}</h2>
                <span>{list.data?.total ?? "—"} كرت{list.marketStatus?.partial ? " محفوظ" : ""}</span>
                <Button variant="secondary" size="compact" disabled={list.isFetching || list.marketStatus?.refreshing}
                  onClick={() => void list.refetch()}>
                  <RefreshCw size={15} /> {list.isFetching || list.marketStatus?.refreshing ? "يُحدّث…" : "تحديث الآن"}
                </Button>
              </div>
              {list.isLoading && <Notice>جارٍ تحميل الدليل…</Notice>}
              {list.error && (
                <Notice tone="error">{errorMessage(list.error)}</Notice>
              )}
              {list.data?.items.length === 0 && (
                <div className="medicine-market-empty">
                  <span>
                    <Pill size={42} />
                  </span>
                  <h2>{list.marketStatus?.partial ? "لا توجد نتائج محفوظة مطابقة" :
                    q ? "لا توجد نتائج مطابقة" : "نبدأ الدليل معًا"}</h2>
                  <p>
                    {list.marketStatus?.partial
                      ? "يبحث هذا الجهاز في الكروت التي حُمّلت سابقًا. اتصل بالإنترنت للبحث في السوق كاملًا."
                      : q
                      ? "جرّب الاسم بالإنجليزية أو جزءًا منه، أو اختر نوعًا آخر."
                      : "أضف اسم الكرت أولًا، ثم أكمل المعلومات المتوفرة. كل مساهمة معتمدة تجعل الدليل أكثر فائدة."}
                  </p>
                  {permissions?.canContribute && (
                    <Button disabled={marketOffline}
                      onClick={() => {
                        setNewKind((isMarketAdministrativeKind(kind as Kind)||(kind==="question"&&!permissions?.canModerate)) ? "medicine" : ((kind as Kind) || "medicine"));
                        setNewName(q);
                        setQuestionParent(null);setQuestionDraft(emptyQuestion());setCreateOpen(true);
                      }}
                    >
                      <Plus size={17} /> إضافة كرت
                    </Button>
                  )}
                </div>
              )}
              <div className="market-compact-list">
      {list.data?.items.map(item => <MarketCompactCard key={item.id} item={item}
        type={types.find(type => type.key === item.kind)} references={references}
        onOpen={id=>openCard(id,{type:"catalog",kind:kind as Kind|"",q,sort,archived,offset:(page-1)*catalogPageSize,
          ids:list.data?.items.map(entry=>entry.id)??[],complete:list.data?.total===list.data?.items.length&&!list.marketStatus?.partial})} />)}
    </div>
              {list.data && pagination(list.data.total, catalogPageSize)}
            </>
          )}
          {selected && card && (card.kind === "drug-classification" ? [undefined, "scientific-names"] as const
            : card.kind === "scientific-name" ? [undefined, "classifications"] as const : [undefined]).map(view => (
              <MarketRelatedMedicines key={`${card.id}:${view ?? "default"}`} card={card} view={view}
                types={types} references={references}
                onOpen={openCard} />
            ))}
        </>
      )}
      {(tab === "review" || tab === "contributions") && (
        <>
          <div className="medicine-market-section-heading">
            <div>
              <h2>
                {tab === "review" ? "المصادقة على المساهمات" : "مساهماتي"}
              </h2>
              <p>
                {tab === "review"
                  ? "راجع كل حقل بصورة مستقلة. لا تُحتسب النقاط إلا بعد الاعتماد."
                  : "تابع حالة إضافاتك وتعديلاتك ونقاطها المعتمدة."}
              </p>
            </div>
            <Select
              label="الحالة"
              value={status}
              onChange={(e) => write({ status: e.target.value, page: null })}
            >
              {tab === "contributions" && (
                <option value="">جميع الحالات</option>
              )}
              {["pending", "approved", "rejected", "conflict"].map((s) => (
                <option key={s} value={s}>
                  {statusLabels[s]}
                </option>
              ))}
            </Select>
          </div>
          {!user ? (
            <Notice>سجّل الدخول لعرض هذه الصفحة.</Notice>
          ) : tab === "review" && !permissions?.canModerate ? (
            <Notice tone="warning">المصادقة متاحة للإدارة المخوّلة فقط.</Notice>
          ) : (
            <>
              {contributions.isLoading && (
                <Notice>جارٍ تحميل المساهمات…</Notice>
              )}
              {contributions.error && (
                <Notice tone="error">
                  {errorMessage(contributions.error)}
                </Notice>
              )}
              {tab === "review" && (
                <Field
                  label="ملاحظة المراجعة — اختيارية"
                  value={reviewReason}
                  maxLength={1000}
                  onChange={(e) => setReviewReason(e.target.value)}
                />
              )}
              {contributions.data?.items.length === 0 && (
                <Card>
                  <p className="medicine-market-muted">
                    لا توجد مساهمات بهذه الحالة.
                  </p>
                </Card>
              )}
              <div className="medicine-market-review-list">
                {contributions.data?.items.map((row) => (
                  <Card key={row.id} className="medicine-market-review-card">
                    <div className="medicine-market-review-heading">
                      <div>
                        <Link to={`${ROOT}?card=${row.cardId}`}>
                          {row.cardName ?? `كرت #${row.cardId}`}
                        </Link>
                        <h3>{fieldLabel(row.kind, row.fieldKey)}</h3>
                        <small className="medicine-market-muted">نوع الكرت: {types.find(type=>type.key===row.kind)?.label??row.kind}</small>
                      </div>
                      <span className="medicine-market-badge">
                        {statusLabels[row.status] ?? row.status}
                      </span>
                    </div>
                    <div className="medicine-market-diff">
                      <div>
                        <span>القيمة السابقة</span>
                        <div className="medicine-market-review-value">{reviewValue(row,row.previousValue)}</div>
                      </div>
                      <div>
                        <span>القيمة المقترحة</span>
                        <div className="medicine-market-review-value">{reviewValue(row,row.value)}</div>
                      </div>
                    </div>
                    <p className="medicine-market-muted">
                      {row.authorName ?? "مساهمة مستخدم"} ·{" "}
                      {date(row.createdAt)}
                      {row.source ? ` · المصدر: ${row.source}` : ""}
                    </p>
                    {row.reason && <p>ملاحظة المراجعة: {row.reason}</p>}
                    <div className="medicine-market-review-footer">
                      <span>
                        <Star size={14} /> النقاط المعتمدة: {row.awardedPoints}
                        {row.authorId === user?.id && tab === "review"
                          ? " · اعتماد مساهمتك لا يمنحك نقاطًا"
                          : ""}
                        {row.published && row.status === "pending"
                          ? " · منشور؛ النقاط بانتظار المصادقة"
                          : ""}
                      </span>
                      {tab === "review" && row.status === "pending" &&
                        (row.kind==="prescription" && (row.fieldKey==="name" || row.fieldKey==="image")
                          ?<PrescriptionReviewPhoto cardId={row.cardId} busy={busy}
                              proposedImage={row.fieldKey==="image" && typeof row.value==="string"
                                ?row.value:undefined}
                              onApprove={image=>reviewContribution(row,"approve",image)}
                              onReject={()=>reviewContribution(row,"reject")}/>
                          :<div>
                            <Button size="compact" disabled={busy}
                              onClick={()=>reviewContribution(row,"approve")}>
                              <Check size={14}/> اعتماد
                            </Button>
                            <Button variant="danger" size="compact" disabled={busy}
                              onClick={()=>reviewContribution(row,"reject")}>
                              <X size={14}/> رفض
                            </Button>
                          </div>)}
                    </div>
                  </Card>
                ))}
              </div>
              {contributions.data && pagination(contributions.data.total, 20)}
              {tab === "review" && (
                <Card title="مراجعة التعليقات">
                  {commentsQueue.error && (
                    <Notice tone="error">
                      {errorMessage(commentsQueue.error)}
                    </Notice>
                  )}
                  {commentsQueue.data?.items.length === 0 && (
                    <p className="medicine-market-muted">
                      لا توجد تعليقات بهذه الحالة.
                    </p>
                  )}
                  {commentsQueue.data?.items.map((row) => (
                    <article className="medicine-market-comment" key={row.id}>
                      <div>
                        <Link to={`${ROOT}?card=${row.cardId}`}>
                          {row.cardName ?? `كرت #${row.cardId}`}
                        </Link>
                        <span>
                          {row.authorName} · {date(row.createdAt)}
                        </span>
                      </div>
                      <p>{row.text}</p>
                      {row.status === "pending" && (
                        <div className="page-actions">
                          <Button
                            size="compact"
                            disabled={busy}
                            onClick={() =>
                              void mutate(
                                () =>
                                  api(`${ROOT}/comments/${row.id}/review`, {
                                    method: "POST",
                                    body: { decision: "approve" },
                                  }),
                                "تم اعتماد التعليق.",
                              )
                            }
                          >
                            اعتماد
                          </Button>
                          <Button
                            size="compact"
                            variant="danger"
                            disabled={busy}
                            onClick={() =>
                              void mutate(
                                () =>
                                  api(`${ROOT}/comments/${row.id}/review`, {
                                    method: "POST",
                                    body: { decision: "reject" },
                                  }),
                                "تم رفض التعليق.",
                              )
                            }
                          >
                            رفض
                          </Button>
                        </div>
                      )}
                    </article>
                  ))}
                  {commentsQueue.data &&
                    pagination(commentsQueue.data.total, 20)}
                </Card>
              )}
            </>
          )}
        </>
      )}
      {tab === "points" && (
        <>
          <div className="medicine-market-section-heading">
            <div>
              <h2>نقاط الحقول</h2>
              <p>
                نقاط كل إضافة أو تعديل تُحتسب بعد المصادقة، حسب سياسة الإدارة.
              </p>
            </div>
            <Select
              label="نوع الكرت"
              value={kind}
              onChange={(e) => write({ kind: e.target.value, page: null })}
            >
              <option value="">جميع الأنواع</option>
              {visibleTypes.map((t) => (
                <option key={t.key} value={t.key}>
                  {t.label}
                </option>
              ))}
            </Select>
          </div>
          {types
            .filter((t) => !kind || t.key === kind)
            .map((t) => (
              <Card key={t.key} title={t.label}>
                <div className="medicine-market-policy-head">
                  <span>الحقل</span>
                  <span>إضافة</span>
                  <span>تعديل</span>
                  {permissions?.canConfigure && <span>الإدارة</span>}
                </div>
                {t.fields.map((f) => (
                  <div key={f.key} className="medicine-market-policy-row">
                    <span>
                      {f.label}
                      {f.price && <small> · يحتاج مصادقة</small>}
                    </span>
                    <strong>{f.points.add}</strong>
                    <strong>{f.points.edit}</strong>
                    {permissions?.canConfigure && (
                      <Button
                        size="compact"
                        variant="ghost"
                        onClick={() =>
                          setPolicy({
                            kind: t.key,
                            field: f,
                            add: String(f.points.add),
                            edit: String(f.points.edit),
                          })
                        }
                      >
                        <Pencil size={14} /> ضبط
                      </Button>
                    )}
                  </div>
                ))}
              </Card>
            ))}
        </>
      )}
      <Dialog
        open={createOpen}
        onClose={() => {
          if (!busy) setCreateOpen(false);
        }}
        title="إضافة كرت إلى الدليل"
        className="medicine-market-dialog"
      >
        <form className="stack" onSubmit={(e) => void create(e)}>
          <p className="medicine-market-muted">
            {newKind==="prescription"
              ?"ارفع صورة الوصفة وحدد عدد الأسطر. ستبقى الصورة خاصة بالإدارة ورافعها حتى تُعدّل وتُراجع وتعتمد للنشر."
              :"ابدأ بالاسم فقط، ثم أضف الحقول المتوفرة من داخل الكرت."}
          </p>
          <Select
            label="نوع الكرت"
            value={newKind}
            disabled={busy}
            onChange={(e) => {setNewKind(e.target.value as Kind);setQuestionParent(null);}}
          >
            {visibleTypes.filter(t=>t.key!=="question"||permissions?.canModerate).map((t) => (
              <option key={t.key} value={t.key}>
                {t.label}
              </option>
            ))}
          </Select>
          {newKind==="prescription"?
            <>
              <div className="field" role="group" aria-label="صورة الوصفة الطبية">
                <span>صورة الوصفة الطبية</span>
                <MarketImagePicker disabled={busy} busy={busy} saveLabel="استخدام الصورة"
                  onSave={async file=>{setPrescriptionFile(file);return true;}}/>
              </div>
              {prescriptionPhotoUrl&&<img src={prescriptionPhotoUrl} alt="معاينة الوصفة قبل رفعها"
                style={{maxWidth:"100%",maxHeight:350,objectFit:"contain"}}/>}
              <p className="medicine-market-muted">
                بعد حفظ الوصفة يمكنك تنزيل صورتها، وإخفاء البيانات الشخصية، ثم رفع النسخة المعدّلة.
                لن يراها الجمهور حتى تُراجعها الإدارة وتعتمدها.
              </p>
              <PrescriptionLinesEditor value={prescriptionLines}
                onChange={setPrescriptionLines} disabled={busy}/>
              <p className="medicine-market-muted">
                التعرف على الأدوية مشاركة مجتمعية وقد يحتاج إلى تدقيق صيدلاني؛ لا تعتمد على النتائج لصرف علاج.
              </p>
            </>
           :<Field
              label={newKind==="question"?"نص السؤال":"اسم الكرت"}
              value={newName}
              maxLength={250}
              required
              disabled={busy}
              autoFocus
              onChange={(e) => setNewName(e.target.value)}
            />}
          {newKind==="question"&&<QuestionEditor value={questionDraft} onChange={setQuestionDraft} disabled={busy}/>}
          {duplicate.data && duplicate.data.items.length > 0 && (
            <div className="medicine-market-duplicate">
              <strong>كروت مشابهة — تأكد قبل الإضافة</strong>
              {duplicate.data.items.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => {
                    setCreateOpen(false);
                    openCard(item.id);
                  }}
                >
                  {item.name} · {item.kind === "composition" && item.archived ? "مؤرشف " : ""}#{item.id}
                  <ChevronLeft size={14} />
                </button>
              ))}
            </div>
          )}
          {newKind!=="prescription"&&newKind!=="question"&&<p className="medicine-market-muted">
            اسم كل عبوة تجارية يميزها عن العبوات الأخرى. الأسعار والبونص تُضاف
            حقلاً حقلاً وتخضع للمصادقة.
          </p>}
          {error && <Notice tone="error">{error}</Notice>}
          <div className="page-actions">
            <Button type="submit" disabled={busy || (newKind==="prescription"
              ?!prescriptionFile:!newName.trim())}>
              {busy ? "جارٍ التسجيل…" : newKind==="prescription"?"حفظ الوصفة للمراجعة":"إنشاء الكرت"}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => setCreateOpen(false)}
            >
              إلغاء
            </Button>
          </div>
        </form>
      </Dialog>
      <Dialog
        open={!!policy}
        onClose={() => {
          if (!busy) setPolicy(null);
        }}
        title={policy ? `نقاط ${policy.field.label}` : "سياسة النقاط"}
      >
        {policy && (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const p = policy;
              void mutate(
                () =>
                  api(`${ROOT}/policies`, {
                    method: "PUT",
                    body: {
                      kind: p.kind,
                      fieldKey: p.field.key,
                      addPoints: Number(p.add),
                      editPoints: Number(p.edit),
                      revision: p.field.policyRevision,
                    },
                  }),
                "تم حفظ سياسة نقاط الحقل.",
                () => setPolicy(null),
              );
            }}
          >
            <Field
              label="نقاط الإضافة"
              type="number"
              min={0}
              max={100000}
              step={1}
              required
              value={policy.add}
              disabled={busy}
              onChange={(e) => setPolicy({ ...policy, add: e.target.value })}
            />
            <Field
              label="نقاط التعديل"
              type="number"
              min={0}
              max={100000}
              step={1}
              required
              value={policy.edit}
              disabled={busy}
              onChange={(e) => setPolicy({ ...policy, edit: e.target.value })}
            />
            <p className="medicine-market-muted">
              يسري الضبط على الاعتمادات اللاحقة، وتبقى النقاط السابقة محفوظة.
            </p>
            {error && <Notice tone="error">{error}</Notice>}
            <Button type="submit" disabled={busy}>
              حفظ السياسة
            </Button>
          </form>
        )}
      </Dialog>
    </div>
  );
}
