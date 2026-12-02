import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiFailure, useScopeGuard, useSession } from "./api";
import { useMarketOffline } from "./market-query";
import { RelationPicker } from "./pages/MedicineMarketPage";
import type { MarketDetail } from "../../../packages/contracts/src/medicine-market";
import type { MarketDockItem } from "./MarketDockSelection";
import { Button } from "./ui";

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
  const lock=useRef(false);
  const attempt=useRef<{key:string;value:number}|null>(null);
  const path=`/medicine-market/cards/${itemId}`;
  const allowed=!!user?.owner&&!user.archived&&!user.suspended&&!visitorOnly&&!employeePreview;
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
      if(selected===null)return;
      const key=attempt.current?.value===selected?attempt.current.key:crypto.randomUUID();
      attempt.current={key,value:selected};
      const result=await api<MarketDetail&{contribution?:{published:boolean;status?:string}}>(path+"/contributions",{
        method:"POST",marketRequireNetwork:true,signal:guard.signal,
        body:{fieldKey:field.key,value:selected,expectedValue:expected,idempotencyKey:key},
      });
      if(!guard.isCurrent())return;
      if(result.contribution?.published&&result.card?.id===itemId&&numberId(result.card.data[field.key])===selected){
        setExpected(result.card.data[field.key]);setStatus("تم الحفظ.");
      }else if(result.contribution?.status==="pending"){
        setSelected(numberId(expected));setStatus("أُرسل التعديل للمراجعة.");
      }else throw Error("لم يتأكد حفظ التعديل.");
      attempt.current=null;
      void client.invalidateQueries({queryKey:["medicine-market",user?.id]});
    }catch(e){
      if(guard.isCurrent()){
        if(e instanceof ApiFailure&&e.code==="market_field_changed")setStale(true);
        setError(e instanceof Error?e.message:"تعذر حفظ التعديل.");
      }
    }finally{lock.current=false;if(guard.isCurrent())setBusy(false);}
  }
  const disabled=!allowed||offline||busy;
  return <div className="market-dock-relation" role="group" aria-label={`تعديل ${field.label}`}>
    <RelationPicker kind={field.kind} label={field.label} value={selected??numberId(expected)} disabled={disabled||stale}
      onChange={next=>{if(disabled||stale)return;setSelected(next??numberId(expected));setStatus("");setError("");}}/>
    {stale?<Button size="compact" type="button" variant="secondary" disabled={disabled} onClick={()=>void operate(true)}>تحديث {field.label}</Button>:
      <Button size="compact" type="button" disabled={disabled||selected===null||selected===numberId(expected)}
        onClick={()=>void operate()}>حفظ {field.label}</Button>}
    {error&&<small role="alert" className="image-upload-error">{error}</small>}
    {status&&<small role="status">{status}</small>}
  </div>;
}
