import {useState, type FormEvent} from "react";
import {useQuery, useQueryClient} from "@tanstack/react-query";
import {api, useSession} from "../api";
import {useMarketOffline} from "../market-query";
import {errorMessage} from "../phase2";
import {Button, Card, Field, Notice} from "../ui";

type Control = {days:number;revision:number};
const path="/medicine-market/owner/question-control";

export function MarketQuestionControl(){
  const {user}=useSession(),client=useQueryClient();
  const offline=useMarketOffline();
  const key=["medicine-market",user?.id,"question-control"];
  const query=useQuery({queryKey:key,queryFn:({signal})=>api<Control>(path,{signal}),enabled:!!user?.owner&&!offline,retry:false});
  const [edit,setEdit]=useState<{days:string;revision:number}|null>(null);
  const [error,setError]=useState(""),[saved,setSaved]=useState(false),[busy,setBusy]=useState(false);
  if(!user?.owner)return null;
  const value=edit?.days??String(query.data?.days??"");
  async function save(event:FormEvent){
    event.preventDefault();
    if(!edit||!query.data||busy||offline)return;
    setBusy(true);setError("");setSaved(false);
    try{
      const result=await api<Control>(path,{method:"PATCH",body:{days:Number(edit.days),revision:edit.revision}});
      client.setQueryData(key,result);setEdit(null);setSaved(true);
      await client.invalidateQueries({queryKey:["medicine-market",user?.id,"question-panel"]});
    }catch(e){
      setError(errorMessage(e));setEdit(null);
      await query.refetch();
    }finally{setBusy(false);}
  }
  return <Card title="كنترول أسئلة السوق">
    <p>المدة بين إجابتين من نفس المستخدم على نفس السؤال. الافتراضي 7 أيام.</p>
    {offline?<Notice>تعديل الإعداد متاح عند الاتصال.</Notice>:query.error?<Notice tone="error">{errorMessage(query.error)}</Notice>:query.data?
      <form className="page-actions" onSubmit={e=>void save(e)}>
        <Field label="مدة الانتظار بالأيام" type="number" min={1} max={365} step={1} required value={value} disabled={busy}
          onChange={e=>{setEdit({days:e.target.value,revision:edit?.revision??query.data.revision});setSaved(false);setError("");}}/>
        <Button type="submit" size="compact" disabled={busy||!edit||Number(value)===query.data.days}>حفظ</Button>
      </form>:<Notice>جارٍ تحميل الإعداد…</Notice>}
    {error&&<Notice tone="error">{error}</Notice>}
    {saved&&<Notice tone="success">حُفظ كنترول أسئلة السوق.</Notice>}
  </Card>;
}
