import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, useSession } from "../api";
import { Button, Notice } from "../ui";

type Statement = {id:number;title:string;body:string;author_name:string;created_at:string};
const aden=new Intl.DateTimeFormat("ar-YE",{timeZone:"Asia/Aden",dateStyle:"short",timeStyle:"short"});

export function LegalStatementsPanel({onClose}:{onClose:()=>void}) {
  const {user,offlineMode}=useSession();
  const [text,setText]=useState(""),[type,setType]=useState<"update"|"request">("update");
  const [saved,setSaved]=useState<number|null>(null),[error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const previous=useRef<{key:string;id:string}|null>(null);
  const pending=useRef(false);
  const inbox=useQuery({queryKey:["legal","statements",user?.id],queryFn:({signal})=>api<{items:Statement[]}>("/legal/statements",{signal}),enabled:!!user&&!offlineMode,gcTime:0,retry:false});
  async function transmit(){
    const body=text.trim();
    if(!body||pending.current||offlineMode)return;
    pending.current=true;setBusy(true);setError("");setSaved(null);
    try{
      const key=type+" "+body;
      if(previous.current?.key!==key)previous.current={key,id:crypto.randomUUID()};
      const response=await api<{item:Statement}>("/legal/statements",{method:"POST",body:{type,body,requestId:previous.current.id}});
      if(!response?.item?.id)throw new Error("لم يتأكد حفظ البيان.");
      setSaved(response.item.id);setText("");previous.current=null;
      void inbox.refetch();
    }catch(e){setError(e instanceof Error?e.message:"تعذر حفظ البيان.");}
    finally{setBusy(false);pending.current=false;}
  }
  return <section className="legal-entry-edit" aria-label="إضافة بيان">
    <div className="legal-actions"><strong>إضافة بيان</strong><Button variant="secondary" onClick={onClose} disabled={busy}>إغلاق</Button></div>
    <label className="legal-area"><span>نوع البيان</span><select value={type} disabled={busy} onChange={e=>setType(e.currentTarget.value==="request"?"request":"update")}><option value="update">مستجد</option><option value="request">طلب متابعة</option></select></label>
    <label className="legal-area"><span>نص البيان</span><textarea rows={3} maxLength={4000} value={text} disabled={busy} onChange={e=>setText(e.currentTarget.value)}/></label>
    {offlineMode&&<Notice tone="warning">حفظ البيان يحتاج اتصالًا بالإنترنت.</Notice>}
    {error&&<Notice tone="error">{error}</Notice>}
    {saved&&<Notice tone="success">تم حفظ البيان #{saved} للمتابعة.</Notice>}
    <div className="legal-actions"><Button onClick={()=>void transmit()} disabled={busy||offlineMode||!text.trim()}>{busy?"جارٍ الحفظ…":"حفظ البيان"}</Button></div>
    {!!inbox.data?.items.length&&<details><summary>آخر البيانات المحفوظة</summary><ul className="legal-intake-uploads">
      {inbox.data.items.map(item=><li key={item.id}><strong>{item.title} #{item.id}</strong> · {item.author_name} · <time dateTime={item.created_at}>{aden.format(new Date(item.created_at))}</time><div className="legal-preserve">{item.body}</div></li>)}
    </ul></details>}
  </section>;
}
