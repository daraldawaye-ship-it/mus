import { useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { medicineImageMaxBytes } from "../../../packages/contracts/src/medicine-image-limits.ts";
import { api, useScopeGuard } from "./api";
import { MarketProductImage } from "./MarketProductImage";
import { MarketImagePicker } from "./MarketImagePicker";

import { prepareMarketImage } from "./prepareMarketImage";
export { prepareMarketImage } from "./prepareMarketImage";

type Uploaded={url:string;bytes:number;width:number;height:number};

export function MarketImageUpload({
  cardId,value,onChange,disabled=false,onBusyChange,medicine=false,prescription=false,publishPrescriptionImage=false,modern=false,trigger,
}:{
  cardId:number;
  value:unknown;
  onChange:(value:string|null)=>void;
  disabled?:boolean;
  onBusyChange?:(busy:boolean)=>void;
  medicine?:boolean;
  prescription?:boolean;
  publishPrescriptionImage?:boolean;
  modern?:boolean;
  trigger?:(choose:()=>void,disabled:boolean)=>ReactNode;
}){
  const input=useRef<HTMLInputElement>(null), uploading=useRef(false);
  const guard=useScopeGuard(`market-image-upload:${cardId}`);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [size,setSize]=useState<number|null>(null);
  const preview=typeof value==="string" &&
    (/^https:\/\//i.test(value)||/^\/api\/medicine-market\/images\/[a-f0-9-]{36}$/.test(value))
      ?value:null;
  async function saveImage(file:File){
    if(disabled||uploading.current||!guard.isCurrent())return false;
    uploading.current=true;
    setBusy(true);onBusyChange?.(true);setError("");setSize(null);
    try{
      const compressed=await prepareMarketImage(file,medicine?"medicine":prescription?"prescription":"card");
      if(!guard.isCurrent())return false;
      const result=await api<Uploaded>("/medicine-market/cards/"+cardId+"/images",{
        method:"POST",signal:guard.signal,marketRequireNetwork:true,body:{dataUrl:compressed.dataUrl},
      });
      if(!guard.isCurrent())return false;
      onChange(result.url);
      setSize(result.bytes);
      return true;
    }catch(cause){
      if(guard.isCurrent())setError(cause instanceof Error?cause.message:"تعذر ضغط الصورة أو رفعها");
      return false;
    }finally{
      uploading.current=false;
      if(guard.isCurrent()){setBusy(false);onBusyChange?.(false);}
    }
  }
  function upload(event:ChangeEvent<HTMLInputElement>){
    const file=event.target.files?.[0];
    event.target.value="";
    if(file)void saveImage(file);
  }
  const field=<input ref={input} type="file" accept="image/*,.gif" hidden={!!trigger}
    aria-label={prescription?"اختر صورة بديلة للوصفة":"اختر صورة للكرت"}
    onChange={(event)=>void upload(event)} disabled={disabled||busy}/>;
  if(trigger)return <>
    {field}
    {trigger(()=>input.current?.click(),disabled||busy)}
    {busy&&<small role="status">جارٍ تجهيز الصورة ورفعها…</small>}
    {error&&<small role="alert" className="image-upload-error">{error}</small>}
  </>;
  return <div className="field image-upload">
    <label>{prescription?"صورة الوصفة الطبية — قابلة للاستبدال":"صورة الكرت — رفع من الجهاز"}</label>
    {prescription&&<small className="muted">
      {publishPrescriptionImage
        ?"ستظهر الصورة البديلة للعامة فور الحفظ. تأكد أن المعاينة لا تُظهر اسم المريض أو بياناته الشخصية."
        :"الصورة المرفوعة تظل خاصة قيد مراجعة الإدارة. يمكنك حفظها وتعديلها ثم رفع صورة بديلة قبل اعتماد النشر."}
    </small>}
    <div className="image-upload-controls">
      {preview&&<MarketProductImage className="image-upload-preview" src={preview}
        trimLegacyPadding={!prescription}
        style={{maxWidth:260,maxHeight:380,width:"auto",height:"auto",objectFit:"contain"}}
        alt={prescription?"معاينة الوصفة":"معاينة صورة الكرت"}/>}
      {!modern&&field}
      {preview&&!prescription&&<button type="button" disabled={disabled||busy}
        onClick={()=>{onChange(null);setSize(null);setError("");}}>إزالة الصورة</button>}
    </div>
    {modern&&<MarketImagePicker disabled={disabled} busy={busy} onSave={saveImage}
      saveLabel={publishPrescriptionImage?"حفظ ونشر الصورة":undefined}/>}
    <small className="muted">
      WebP حتى {medicine ? medicineImageMaxBytes/1000 : 200} كيلوبايت و1200 بكسل، مع أيقونة حتى 16 كيلوبايت و64 بكسل.
      GIF مسموحة وتُحفظ صورة ثابتة؛ لا يُحفظ الملف الأصلي أو نسخة معاينة ثالثة.
    </small>
    {busy&&<small aria-live="polite">جارٍ تجهيز الصورة ورفعها…</small>}
    {size!==null&&!busy&&<small aria-live="polite">حجم الصورة المرفوعة: {Math.round(size/(medicine?1000:1024))} كيلوبايت.</small>}
    {error&&<small role="alert" className="image-upload-error">{error}</small>}
  </div>;
}
