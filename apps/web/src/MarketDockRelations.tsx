import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiFailure, useScopeGuard, useSession } from "./api";
import { useMarketOffline } from "./market-query";
import { RelationPicker } from "./pages/MedicineMarketPage";
import type { MarketCard, MarketDetail } from "../../../packages/contracts/src/medicine-market";
import type { MarketDockItem } from "./MarketDockSelection";
import { Button, Dialog, Field, Notice } from "./ui";

const fields=[
  {key:"agentId",kind:"agent",label:"الوكيل"},
  {key:"compositionId",kind:"composition",label:"التركيب"},
  {key:"manufacturerId",kind:"manufacturer",label:"الشركة المصنّعة"},
] as const;
type Relation=typeof fields[number];

export function MarketDockRelations({item}:{item:MarketDockItem}) {
  const guard=useScopeGuard(`market-dock-relations:${item.id}`);
  const offline=useMarketOffline();
  const [loaded,setLoaded]=useState<MarketDetail>();
  const [loadError,setError]=useState("");
  const [retry,setRetry]=useState(0);
  const path=`/medicine-market/cards/${item.id}`;
  useEffect(()=>{
    if(offline||loaded)return;
    let active=true;
    void api<MarketDetail>(path,{marketRequireNetwork:true,signal:guard.signal}).then(next=>{
      if(!active||!guard.isCurrent())return;
      if(next.card.id!==item.id||next.card.kind!=="medicine"||next.card.status!=="published"||next.card.archived)
        throw Error("الصنف غير متاح للتعديل.");
      setLoaded(next);setError("");
    }).catch(e=>{if(active&&guard.isCurrent())setError(e instanceof Error?e.message:"تعذر تحميل الكرت.");});
    return ()=>{active=false;};
  },[path,offline,loaded,retry]);
  if(!loaded)return <div className="market-dock-stack">
    <small role={loadError?"alert":"status"}>{offline?"اتصل بالإنترنت لتعديل علاقات الصنف.":loadError||"جارٍ تحميل حقول الكرت…"}</small>
    {!offline&&loadError&&<Button type="button" size="compact" variant="secondary" onClick={()=>{setError("");setRetry(n=>n+1);}}>إعادة المحاولة</Button>}
  </div>;
  return <div className="market-dock-stack">
    {fields.map(field=><DockRelation key={field.key} itemId={item.id} field={field}
      initial={loaded.card.data[field.key]??null} offline={offline}/>)}
  </div>;
}

function DockRelation({itemId,field,initial,offline}:{itemId:number;field:Relation;initial:unknown;offline:boolean}) {
  const {user,visitorOnly,employeePreview}=useSession();
  const client=useQueryClient();
  const guard=useScopeGuard(`market-dock-relation:${itemId}:${field.key}`);
  const [expected,setExpected]=useState(initial);
  const numberId=(value:unknown)=>Number.isSafeInteger(Number(value))&&Number(value)>0?Number(value):null;
  const [selected,setSelected]=useState<number|null>(()=>numberId(initial));
  const [busy,setBusy]=useState(false),[stale,setStale]=useState(false);
  const [status,setStatus]=useState(""),[error,setError]=useState("");
  const [createName,setCreateName]=useState<string|null>(null);
  const [createError,setCreateError]=useState("");
  const lock=useRef(false);
  const createAttempt=useRef<{name:string;key:string}|null>(null);
  const attempt=useRef<{key:string;value:number}|null>(null);
  const path=`/medicine-market/cards/${itemId}`;
  const allowed=!!user?.owner&&!user.archived&&!user.suspended&&!visitorOnly&&!employeePreview;
  async function saveLink(value:number) {
    const key=attempt.current?.value===value?attempt.current.key:crypto.randomUUID();
    attempt.current={key,value:value};
    const result=await api<MarketDetail&{contribution?:{published:boolean;status?:string}}>(path+"/contributions",{
      method:"POST",marketRequireNetwork:true,signal:guard.signal,
      body:{fieldKey:field.key,value:value,expectedValue:expected,idempotencyKey:key},
    });
    if(!guard.isCurrent())return;
    if(result.contribution?.published&&result.card?.id===itemId&&numberId(result.card.data[field.key])===value){
      setExpected(result.card.data[field.key]);setStatus("تم الحفظ.");
    }else if(result.contribution?.status==="pending"){
      setSelected(numberId(expected));setStatus("أُرسل التعديل للمراجعة.");
    }else throw Error("لم يتأكد حفظ التعديل.");
    attempt.current=null;
    void client.invalidateQueries({queryKey:["medicine-market",user?.id]});
  }
  async function createAndLink(event:FormEvent) {
    event.preventDefault();
    const name=createName?.trim();
    if(!name||!allowed||offline||stale||lock.current||!guard.isCurrent())return;
    lock.current=true;setBusy(true);setCreateError("");setError("");setStatus("");
    let createdCard=false;
    try{
      const prior=createAttempt.current;
      if(prior?.name!==name){
        const query=new URLSearchParams({kind:field.kind,q:name,page:"1",pageSize:"20"});
        const matches=await api<{total:number}>(`/medicine-market/cards?${query}`,{
          marketRequireNetwork:true,signal:guard.signal,
        });
        if(!guard.isCurrent())return;
        if(matches.total!==0){
          setCreateError("ظهرت نتائج مطابقة. ارجع للبحث واختر الكرت الموجود.");return;
        }
      }
      const key=prior?.name===name?prior.key:crypto.randomUUID();
      createAttempt.current={name,key};
      const {card}=await api<{card:MarketCard}>("/medicine-market/cards",{
        method:"POST",marketRequireNetwork:true,signal:guard.signal,
        body:{kind:field.kind,name,idempotencyKey:key},
      });
      if(!guard.isCurrent())return;
      if(card.kind!==field.kind||!numberId(card.id))throw Error("لم يتأكد إنشاء الكرت.");
      createdCard=true;
      createAttempt.current=null;setCreateName(null);
      void client.invalidateQueries({queryKey:["medicine-market",user?.id]});
      if(card.status!=="published"||card.archived){
        setStatus("تم تسجيل الكرت للمراجعة؛ لم يُربط قبل اعتماده.");return;
      }
      setSelected(card.id);
      await saveLink(card.id);
    }catch(e){
      if(!guard.isCurrent())return;
      const message=e instanceof Error?e.message:"تعذر حفظ التعديل.";
      if(createdCard){
        if(e instanceof ApiFailure&&e.code==="market_field_changed")setStale(true);
        setError("أُنشئ الكرت الجديد، لكن لم يتأكد الربط: "+message);
      }else setCreateError(message);
    }finally{lock.current=false;if(guard.isCurrent())setBusy(false);}
  }
  async function operate(refresh=false){
    if(!allowed||offline||lock.current||!guard.isCurrent()||(!refresh&&(stale||selected===null||selected===numberId(expected))))return;
    lock.current=true;setBusy(true);setError("");setStatus("");
    try{
      if(refresh){
        const {card}=await api<MarketDetail>(path,{marketRequireNetwork:true,signal:guard.signal});
        if(!guard.isCurrent())return;
        if(card.id!==itemId||card.kind!=="medicine"||card.archived||card.status!=="published")throw Error("الصنف غير متاح للتعديل.");
        const fresh=card.data[field.key]??null;
        setExpected(fresh);setSelected(numberId(fresh));attempt.current=null;setStale(false);
        return;
      }
      if(selected!==null)await saveLink(selected);
    }catch(e){
      if(guard.isCurrent()){
        if(e instanceof ApiFailure&&e.code==="market_field_changed")setStale(true);
        setError(e instanceof Error?e.message:"تعذر حفظ التعديل.");
      }
    }finally{lock.current=false;if(guard.isCurrent())setBusy(false);}
  }
  const disabled=!allowed||offline||busy;
  const createLabel=field.kind==="agent"?"وكيل":field.kind==="composition"?"تركيب":"شركة مصنّعة";
  const closeCreator=()=>{if(!lock.current)setCreateName(null);};
  return <div className="market-dock-relation" role="group" aria-label={`تعديل ${field.label}`}>
    <RelationPicker kind={field.kind} label={field.label} value={selected??numberId(expected)} disabled={disabled||stale}
      onCreate={name=>{if(!disabled&&!stale){setCreateError("");setCreateName(name);}}}
      onChange={next=>{if(disabled||stale)return;setSelected(next??numberId(expected));setStatus("");setError("");}}/>
    {stale?<Button size="compact" type="button" variant="secondary" disabled={disabled} onClick={()=>void operate(true)}>تحديث {field.label}</Button>:
      <Button size="compact" type="button" disabled={disabled||selected===null||selected===numberId(expected)}
        onClick={()=>void operate()}>حفظ {field.label}</Button>}
    {error&&<small role="alert" className="image-upload-error">{error}</small>}
    {status&&<small role="status">{status}</small>}
    {createName!==null&&createPortal(<Dialog open title={`إضافة ${createLabel}`}
      onClose={closeCreator} className="medicine-market-dialog">
      <form className="stack" onSubmit={event=>void createAndLink(event)}>
        <Field label="اسم الكرت" value={createName} required maxLength={250} autoFocus
          disabled={disabled} onChange={event=>setCreateName(event.target.value)}/>
        <small className="medicine-market-muted">يُربط بالصنف الحالي إذا نُشر مباشرة.</small>
        {createError&&<Notice tone="error">{createError}</Notice>}
        <div className="page-actions">
          <Button type="submit" disabled={disabled||!createName.trim()}>
            {busy?"جارٍ الحفظ…":"إنشاء وربط"}
          </Button>
          <Button type="button" variant="secondary" disabled={busy} onClick={closeCreator}>إلغاء</Button>
        </div>
      </form>
    </Dialog>,document.body)}
  </div>;
}
