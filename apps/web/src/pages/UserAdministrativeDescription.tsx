import { useEffect, useRef, useState } from "react";
import { api, ApiFailure, useScopeGuard, useSession } from "../api";
import { Button, Card, Dialog, Field, Notice, PageHeader } from "../ui";

const root="/user-administrative-descriptions";
type PrivateDescription={description:string;revision:number};
type Row={id:number;displayName:string};
type Result={items:Row[];hasMore:boolean};

export function UserAdministrativeDescriptionEditor({userId}:{userId:number}) {
  const guard=useScopeGuard("user-administrative-description:"+userId);
  const [record,setRecord]=useState<PrivateDescription|null>(null);
  const [draft,setDraft]=useState("");
  const [message,setMessage]=useState("");
  const [error,setError]=useState(false);
  const [stale,setStale]=useState(false);
  const [attempt,setAttempt]=useState(0);
  const [saving,setSaving]=useState(false);
  const pending=useRef(false);
  const path=root+"/"+userId;
  useEffect(()=>{
    const controller=new AbortController();
    setRecord(null);
    setDraft("");
    setMessage("");
    setStale(false);
    void api<PrivateDescription>(path,{signal:controller.signal}).then(result=>{
      if(controller.signal.aborted||!guard.isCurrent())return;
      setRecord(result);
      setDraft(result.description);
    }).catch(()=>{
      if(controller.signal.aborted||!guard.isCurrent())return;
      setError(true);
      setMessage("تعذّر قراءة الوصف الإداري.");
    });
    return ()=>controller.abort();
  },[path,attempt]);
  async function save(){
    if(!record||stale||pending.current||record.description===draft||!guard.isCurrent())return;
    pending.current=true;setSaving(true);setMessage("");
    try{
      const next=await api<PrivateDescription>(path,{method:"PATCH",body:{description:draft,expectedRevision:record.revision},signal:guard.signal});
      if(!guard.isCurrent())return;
      setRecord(next);setDraft(next.description);setMessage("حُفظ الوصف الإداري.");setError(false);
    }catch(cause){
      if(!guard.isCurrent())return;
      if(cause instanceof ApiFailure&&[401,403,404].includes(cause.status)){
        setRecord(null);setDraft("");
      }
      if(cause instanceof ApiFailure&&cause.status===409)setStale(true);
      setError(true);
      setMessage(cause instanceof Error?cause.message:"تعذّر حفظ الوصف.");
    }finally{
      pending.current=false;
      if(guard.isCurrent())setSaving(false);
    }
  }
  return <fieldset className="form-full">
    <legend>وصف إداري</legend>
    <div className="stack">
      {record?<label className="field">
        <span>وصف إداري</span>
        <textarea rows={3} maxLength={4000} value={draft} disabled={saving}
          onChange={event=>setDraft(event.currentTarget.value)}/>
      </label>:!message&&<small role="status">جارٍ تحميل الوصف…</small>}
      {!!message&&<div role={error?"alert":"status"}>{message}</div>}
      <div className="actions">
        {record&&<Button type="button" size="compact" disabled={saving||stale||draft===record.description} onClick={()=>void save()}>
          {saving?"جارٍ الحفظ…":"حفظ الوصف"}
        </Button>}
        {(stale||!record&&error&&message)&&<Button type="button" size="compact" variant="secondary"
          onClick={()=>{setError(false);setAttempt(n=>n+1);}} disabled={saving}>تحديث الوصف</Button>}
      </div>
    </div>
  </fieldset>;
}

export function UserAdministrativeDescriptionDialog({target,close}:{target:Row|null;close:()=>void}) {
  const {offlineMode}=useSession();
  return <Dialog open={!!target&&!offlineMode} onClose={close}
    title={target?"وصف إداري: "+target.displayName:"وصف إداري"}>
    {target&&!offlineMode&&<UserAdministrativeDescriptionEditor key={target.id} userId={target.id}/>}
  </Dialog>;
}

export function UserAdministrativeDescriptionsPage() {
  const {user,visitorOnly,employeePreview,offlineMode}=useSession();
  if(!user||visitorOnly||employeePreview||offlineMode)return <Notice>الوصف الإداري متاح من جلسة مخوّلة متصلة فقط.</Notice>;
  return <DescriptionDirectory key={user.id}/>;
}
function DescriptionDirectory(){
  const [q,setQ]=useState(""),[search,setSearch]=useState(""),[page,setPage]=useState(1);
  const [result,setResult]=useState<Result|null>(null),[loadError,setLoadError]=useState(false);
  const [target,setTarget]=useState<Row|null>(null);
  useEffect(()=>{
    const controller=new AbortController();
    setResult(null);setLoadError(false);
    void api<Result>(root+"?"+new URLSearchParams({q:search,page:String(page)}),{signal:controller.signal})
      .then(next=>{if(!controller.signal.aborted)setResult(next);})
      .catch(()=>{if(!controller.signal.aborted){setLoadError(true);setTarget(null);}});
    return ()=>controller.abort();
  },[search,page]);
  return <>
    <PageHeader title="الأوصاف الإدارية للمستخدمين"/>
    <Card>
      <form className="actions" onSubmit={event=>{event.preventDefault();setPage(1);setSearch(q.trim());}}>
        <Field label="اسم المستخدم أو رقمه" type="search" value={q} maxLength={120} onChange={event=>setQ(event.target.value)}/>
        <Button type="submit" size="compact">بحث</Button>
      </form>
      {loadError?<Notice tone="error">تعذّر عرض قائمة الأوصاف الإدارية.</Notice>:
        !result?<p role="status">جارٍ التحميل…</p>:result.items.length===0?<p>لا توجد نتائج.</p>:
        <div className="table-scroll"><table className="table">
          <thead><tr><th>المعرّف</th><th>اسم الظهور</th><th>وصف إداري</th></tr></thead>
          <tbody>{result.items.map(row=><tr key={row.id}><td>{row.id}</td><td>{row.displayName}</td><td>
            <Button type="button" size="compact" variant="secondary" onClick={()=>setTarget(row)}>عرض وتعديل</Button>
          </td></tr>)}</tbody>
        </table></div>}
      <div className="actions">
        <Button type="button" size="compact" variant="secondary" disabled={page===1||!result} onClick={()=>setPage(n=>n-1)}>السابق</Button>
        <Button type="button" size="compact" variant="secondary" disabled={!result?.hasMore} onClick={()=>setPage(n=>n+1)}>التالي</Button>
      </div>
    </Card>
    <UserAdministrativeDescriptionDialog target={target} close={()=>setTarget(null)}/>
  </>;
}
