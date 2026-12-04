import { useEffect, useId, useRef, useState } from "react";
import { api, ApiFailure } from "./api";
import { errorMessage } from "./phase2";
import { Button } from "./ui";

export function MarketAdministrativeNotes({cardId,offline,onSaved,onRaised}:{cardId:number;offline:boolean;onSaved?:()=>void;onRaised?:(updatedAt:string)=>void}) {
  const input=useId(), path=`/medicine-market/cards/${cardId}/administrative-notes`;
  const [note,setNote]=useState<{notes:string;revision:number}|null>(null);
  const [draft,setDraft]=useState(""),[error,setError]=useState(""),[status,setStatus]=useState("");
  const [saving,setSaving]=useState(false),[reload,setReload]=useState(0);
  const scope=useRef<AbortController|null>(null);
  const raiseLock=useRef(false);
  const [raising,setRaising]=useState(false),[raiseError,setRaiseError]=useState("");
  useEffect(()=>{
    setNote(null);setDraft("");setError("");setStatus("");setSaving(false);
    if(offline)return;
    const c=new AbortController();
    scope.current=c;
    void api<{notes:string;revision:number}>(path,{signal:c.signal}).then(next=>{
      if(!c.signal.aborted){setNote(next);setDraft(next.notes);}
    }).catch(reason=>{
      if(!c.signal.aborted)setError(errorMessage(reason));
    });
    return ()=>{c.abort();if(scope.current===c)scope.current=null;};
  },[path,offline,reload]);
  async function save() {
    const c=scope.current;
    if(!c||offline||saving||!note||draft===note.notes)return;
    setSaving(true);setError("");setStatus("");
    try {
      const next=await api<{notes:string;revision:number}>(path,{method:"PATCH",body:{notes:draft,expectedRevision:note.revision},signal:c.signal});
      if(!c.signal.aborted){setNote(next);setDraft(next.notes);setStatus("تم حفظ الملاحظات.");onSaved?.();}
    } catch(reason) {
      if(!c.signal.aborted) {
        setError(errorMessage(reason));
        if(reason instanceof ApiFailure&&(reason.status===401||reason.status===403)){setNote(null);setDraft("");}
      }
    } finally {if(!c.signal.aborted)setSaving(false);}
  }
  async function raiseCard() {
    const c=scope.current;
    if(!c||offline||raiseLock.current||!onRaised)return;
    raiseLock.current=true;setRaising(true);setRaiseError("");
    try {
      const result=await api<{id:number;updatedAt:string}>(`/medicine-market/cards/${cardId}/bump`,{method:"POST",signal:c.signal});
      if(c.signal.aborted)return;
      if(result.id!==cardId||!Number.isFinite(Date.parse(result.updatedAt)))throw Error("لم يتأكد رفع الكرت.");
      onRaised(result.updatedAt);
    } catch(reason) {
      if(!c.signal.aborted)setRaiseError(errorMessage(reason));
    } finally {
      raiseLock.current=false;
      setRaising(false);
    }
  }
  return <section className="medicine-market-field form-stack" style={{marginBlock:8}}>
    {onRaised&&<div className="medicine-market-admin-action">
      <Button type="button" variant="secondary" size="compact" disabled={offline||raising}
        aria-busy={raising} onClick={()=>void raiseCard()}>رفع الكرت</Button>
      {raiseError&&<small role="alert">{raiseError}</small>}
    </div>}
    <label htmlFor={input}><strong>ملاحظات إدارية</strong> <small className="muted">للمالك فقط</small></label>
    {offline?<small>اتصل بالإنترنت لعرض الملاحظات الخاصة.</small>:note?<><textarea id={input} dir="auto" rows={4} maxLength={5000} value={draft}
      disabled={saving} onChange={event=>{setDraft(event.target.value);setStatus("");}} />
      <div className="form-actions"><button type="button" disabled={saving||draft===note.notes} onClick={()=>void save()}>
        {saving?"جارٍ الحفظ…":"حفظ الملاحظات"}
      </button>{status&&<small role="status">{status}</small>}</div></>:
      !error?<small>جارٍ تحميل الملاحظات…</small>:<button type="button" onClick={()=>setReload(x=>x+1)}>إعادة المحاولة</button>}
    {!offline&&error&&<small role="alert">{error}</small>}
  </section>;
}
