import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api, useSession } from "../api";
import { currentDeviceKind } from "../device-kind";
import { Button, Field, Notice } from "../ui";

type Job = { key: number; userId: number; caseId: number; filename: string; percent: number;
  state: "queued" | "uploading" | "saved" | "failed"; message?: string; serverId?: number; };
type InboxItem = {id:number;case_id:number;case_title:string;filename:string;
  status:"pending"|"review"|"complete"|"retained";detail:string;record_ids:number[];};
type Inbox = {cases:{id:number;title:string}[];items:InboxItem[]};
const limit=20*1024*1024;
let serial=0, jobs:readonly Job[]=[];
const waiting:{key:number;caseId:number;file:File;csrf:string}[]=[];
const watchers=new Set<()=>void>();
let running=false;
const getJobs=()=>jobs;
function persist(next:readonly Job[]) {
  jobs=next;
  for(const fn of watchers) fn();
}
function watch(fn:()=>void){watchers.add(fn);return()=>{watchers.delete(fn);};}
function change(key:number,patch:Partial<Job>){persist(jobs.map(x=>x.key===key?{...x,...patch}:x));}

function upload(job:{key:number;caseId:number;file:File;csrf:string}):Promise<number> {
  return new Promise((resolve,reject)=>{
    const req=new XMLHttpRequest();
    req.open("POST","/api/legal/cases/"+job.caseId+"/intake-upload");
    req.withCredentials=true;
    req.setRequestHeader("Accept","application/json");
    req.setRequestHeader("Content-Type","application/octet-stream");
    req.setRequestHeader("X-Legal-Filename",encodeURIComponent(job.file.name));
    req.setRequestHeader("X-CSRF-Token",job.csrf);
    req.setRequestHeader("X-Alraesy-Device",currentDeviceKind());
    req.upload.onprogress=e=>{if(e.lengthComputable&&e.total>0)change(job.key,{percent:Math.min(99,Math.floor(e.loaded*100/e.total))});};
    req.onload=()=>{
      let reply:{item?:{id?:number};error?:{message?:string}}={};
      try{reply=JSON.parse(req.responseText);}catch{/* no acknowledged upload */}
      const saved=reply.item?.id;
      if(req.status>=200&&req.status<300&&typeof saved==="number"&&Number.isSafeInteger(saved)&&saved>0)resolve(saved);
      else reject(new Error(reply.error?.message??"لم يؤكد الموقع حفظ المرفق. راجع القائمة أو أعد اختيار الملف."));
    };
    req.onerror=req.onabort=()=>reject(new Error("لم يتأكد حفظ المرفق بعد الانقطاع. راجع القائمة أو أعد اختيار الملف."));
    req.send(job.file);
  });
}
async function pump(){
  if(running)return;
  running=true;
  try{
    for(let next=waiting.shift();next;next=waiting.shift()){
      change(next.key,{state:"uploading"});
      try{const serverId=await upload(next);change(next.key,{state:"saved",percent:100,serverId});}
      catch(e){change(next.key,{state:"failed",message:e instanceof Error?e.message:"تعذر تأكيد الحفظ"});}
    }
  }finally{running=false;}
}
function enqueue(files:File[],caseId:number,userId:number,csrf:string) {
  const additions:Job[]=[];
  for(const file of files){
    const key=++serial;
    const bad=file.size===0||file.size>limit||!(/\.(pdf|jpe?g|png|webp)$/i.test(file.name)||/^(application\/pdf|image\/(jpeg|png|webp))$/.test(file.type));
    additions.push({key,userId,caseId,filename:file.name,percent:0,state:bad?"failed":"queued",
      ...(bad?{message:"اختر PDF أو صورة JPG أو PNG أو WebP حتى 20 ميجابايت."}:{})});
    if(!bad)waiting.push({key,caseId,file,csrf});
  }
  persist([...jobs.filter(j=>j.state==="queued"||j.state==="uploading"||j.key>serial-45),...additions]);
  void pump();
}
const statusText:Record<InboxItem["status"],string>={pending:"بانتظار المعالجة",review:"يحتاج مراجعة",complete:"تمت المعالجة",retained:"تم حفظ الصفحات والأصل محفوظ"};
export function LegalIntakePanel({initialCaseId,onClose}:{initialCaseId:number;onClose:()=>void}){
  const {user,csrf,offlineMode}=useSession();
  const all=useSyncExternalStore(watch,getJobs,getJobs);
  const local=useMemo(()=>all.filter(x=>x.userId===user?.id),[all,user?.id]);
  const [caseId,setCase]=useState(initialCaseId);
  const query=useQuery({queryKey:["legal","intake",user?.id],queryFn:()=>api<Inbox>("/legal/intake"),enabled:!!user&&!offlineMode,refetchInterval:30_000});
  const latestId=local.filter(x=>x.state==="saved").at(-1)?.serverId;
  useEffect(()=>{if(latestId)void query.refetch();},[latestId]); // upload completion must reread the server receipt
  const selected=query.data?.cases.some(x=>x.id===caseId)?caseId:0;
  const canUpload=!!user&&!!csrf&&!offlineMode&&!!selected;
  return <section className="legal-entry-edit" aria-label="رفع مرفقات القضية">
    <div className="legal-actions"><strong>رفع مرفقات</strong><Button variant="secondary" onClick={onClose}>إغلاق</Button></div>
    <p>اختر القضية أولًا. الصور أو PDF حتى 20 ميجابايت للملف. يستمر الرفع عند التنقل داخل التطبيق، وتُحفظ المرفقات في قائمة المعالجة.</p>
    {offlineMode&&<Notice tone="warning">رفع المرفقات يحتاج اتصالًا بالإنترنت.</Notice>}
    {query.error&&<Notice tone="error">تعذر تحميل قائمة المرفقات.</Notice>}
    <label><span>القضية</span> <select value={selected} onChange={e=>setCase(Number(e.target.value))}>
      <option value={0}>اختر القضية</option>
      {query.data?.cases.map(c=><option key={c.id} value={c.id}>{c.title}</option>)}
    </select></label>
    {query.data?.cases.length===0&&<p>لا توجد قضايا تملك صلاحية تحريرها.</p>}
    <Field type="file" label="اختر الصور أو PDF" accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" multiple
      disabled={!canUpload} onChange={e=>{const files=Array.from(e.currentTarget.files??[]).slice(0,12);e.currentTarget.value="";
        if(canUpload&&user&&csrf&&files.length)enqueue(files,selected,user.id,csrf);}}/>
    {local.length>0&&<ul className="legal-intake-uploads">
     {local.map(j=><li key={j.key}><bdi>{j.filename}</bdi>{" "}
      {j.state==="failed"?<span role="alert">{j.message}</span>:j.state==="saved"?<span>تم الرفع · 100%</span>:j.state==="queued"?<span>في انتظار الرفع</span>:
        <><progress value={j.percent} max={100} aria-label={"رفع "+j.filename}/><span>{j.percent}%{j.percent===99?" · جارٍ تأكيد الحفظ":""}</span></>}
     </li>)}
    </ul>}
    {query.data&&query.data.items.length>0&&<details><summary>المرفقات المحفوظة وحالتها</summary><ul className="legal-intake-uploads">
      {query.data.items.map(item=><li key={item.id}><bdi>{item.filename}</bdi> · {statusText[item.status]} · {item.case_title}
      {item.detail&&<small> · {item.detail}</small>}
      {item.record_ids.length>0&&<> · <Link to={"/legal-cases?case="+item.case_id+"&tab=document"}>سجلات القضية</Link></>}</li>)}
    </ul></details>}
  </section>;
}
