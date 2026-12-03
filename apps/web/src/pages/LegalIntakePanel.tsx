import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api, useSession } from "../api";
import { currentDeviceKind } from "../device-kind";
import { Button, Field, Notice } from "../ui";
import { prepareLegalIntakePhoto } from "./legal-intake-photo";

type Job = { key: number; userId: number; filename: string; percent: number;
  state: "queued" | "preparing" | "uploading" | "saved" | "failed"; message?: string; serverId?: number; sizes?: {before:number;after:number}; };
type InboxItem = {id:number;case_id:number|null;case_title:string|null;filename:string;notes:string;
  status:"pending"|"review"|"complete"|"retained";detail:string;record_ids:number[];};
type Inbox = {canUpload:boolean;items:InboxItem[]};
const limit=20*1024*1024;
let serial=0, jobs:readonly Job[]=[];
const waiting:{key:number;notes:string;file:File;csrf:string;keepOriginal:boolean}[]=[];
const watchers=new Set<()=>void>();
let running=false;
const getJobs=()=>jobs;
function persist(next:readonly Job[]) {
  jobs=next;
  for(const fn of watchers) fn();
}
function watch(fn:()=>void){watchers.add(fn);return()=>{watchers.delete(fn);};}
function change(key:number,patch:Partial<Job>){persist(jobs.map(x=>x.key===key?{...x,...patch}:x));}

function upload(job:{key:number;notes:string;file:File;csrf:string}):Promise<number> {
  return new Promise((resolve,reject)=>{
    const req=new XMLHttpRequest();
    req.open("POST","/api/legal/intake");
    req.withCredentials=true;
    req.setRequestHeader("Accept","application/json");
    req.setRequestHeader("Content-Type","application/octet-stream");
    req.setRequestHeader("X-Legal-Filename",encodeURIComponent(job.file.name));
    if(job.notes)req.setRequestHeader("X-Legal-Notes",encodeURIComponent(job.notes));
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
      change(next.key,{state:"preparing"});
      try{
        const file=await prepareLegalIntakePhoto(next.file,next.keepOriginal);
        const sizes=file!==next.file?{before:next.file.size,after:file.size}:undefined;
        change(next.key,{state:"uploading",sizes});
        const serverId=await upload({...next,file});
        change(next.key,{state:"saved",percent:100,serverId});
      }
      catch(e){change(next.key,{state:"failed",message:e instanceof Error?e.message:"تعذر تأكيد الحفظ"});}
    }
  }finally{running=false;}
}
function enqueue(files:File[],notes:string,userId:number,csrf:string,keepOriginal:boolean) {
  const additions:Job[]=[];
  for(const file of files){
    const key=++serial;
    const bad=file.size===0||file.size>limit||!(/\.(pdf|jpe?g|png|webp)$/i.test(file.name)||/^(application\/pdf|image\/(jpeg|png|webp))$/.test(file.type));
    additions.push({key,userId,filename:file.name,percent:0,state:bad?"failed":"queued",
      ...(bad?{message:"اختر PDF أو صورة JPG أو PNG أو WebP حتى 20 ميجابايت."}:{})});
    if(!bad)waiting.push({key,notes,file,csrf,keepOriginal});
  }
  persist([...jobs.filter(j=>j.state==="queued"||j.state==="preparing"||j.state==="uploading"||j.key>serial-45),...additions]);
  void pump();
}
const statusText:Record<InboxItem["status"],string>={pending:"بانتظار المعالجة",review:"يحتاج مراجعة",complete:"تمت المعالجة",retained:"تم حفظ الصفحات والأصل محفوظ"};
const sizeLabel=(bytes:number)=>bytes>=1024*1024?(bytes/(1024*1024)).toFixed(1)+" م.ب":Math.ceil(bytes/1024)+" ك.ب";
export function LegalIntakePanel({onClose}:{onClose:()=>void}){
  const {user,csrf,offlineMode}=useSession();
  const all=useSyncExternalStore(watch,getJobs,getJobs);
  const local=useMemo(()=>all.filter(x=>x.userId===user?.id),[all,user?.id]);
  const [notes,setNotes]=useState("");
  const [keepOriginal,setKeepOriginal]=useState(false);
  const query=useQuery({queryKey:["legal","intake",user?.id],queryFn:()=>api<Inbox>("/legal/intake"),enabled:!!user&&!offlineMode,refetchInterval:30_000});
  const latestId=local.filter(x=>x.state==="saved").at(-1)?.serverId;
  useEffect(()=>{if(latestId)void query.refetch();},[latestId]); // upload completion must reread the server receipt
  const canUpload=!!user&&!!csrf&&!offlineMode&&query.data?.canUpload===true;
  return <section className="legal-entry-edit" aria-label="رفع مرفقات القضايا">
    <div className="legal-actions"><strong>رفع مرفقات</strong><Button variant="secondary" onClick={onClose}>إغلاق</Button></div>
    <p>الصور أو PDF حتى 20 ميجابايت للملف. يستمر الرفع عند التنقل داخل التطبيق. تُفرز المرفقات بعد الرفع.</p>
    {offlineMode&&<Notice tone="warning">رفع المرفقات يحتاج اتصالًا بالإنترنت.</Notice>}
    {query.error&&<Notice tone="error">تعذر تحميل قائمة المرفقات.</Notice>}
    {query.data?.canUpload===false&&<p>رفع المرفقات متاح لمحرري القضايا.</p>}
    <label><span>ملاحظات (اختياري)</span><textarea rows={2} maxLength={500}
      value={notes} disabled={!canUpload} onChange={e=>setNotes(e.currentTarget.value)}/></label>
    <label><input type="checkbox" checked={keepOriginal} onChange={e=>setKeepOriginal(e.currentTarget.checked)}/> رفع الصور الأصلية دون ضغط</label>
    <Field type="file" label="اختر الصور أو PDF" accept=".pdf,.jpg,.jpeg,.png,.webp,application/pdf,image/jpeg,image/png,image/webp" multiple
      disabled={!canUpload} onChange={e=>{const files=Array.from(e.currentTarget.files??[]).slice(0,12);e.currentTarget.value="";
        if(canUpload&&user&&csrf&&files.length){enqueue(files,notes.trim(),user.id,csrf,keepOriginal);setNotes("");}}}/>
    {local.length>0&&<ul className="legal-intake-uploads">
     {local.map(j=><li key={j.key}><bdi>{j.filename}</bdi>{" "}
      {j.state==="failed"?<span role="alert">{j.message}</span>:j.state==="saved"?<span>تم الرفع · 100%</span>:j.state==="queued"?<span>في انتظار الرفع</span>:j.state==="preparing"?<span>جارٍ تجهيز الملف</span>:
        <><progress value={j.percent} max={100} aria-label={"رفع "+j.filename}/><span>{j.percent}%{j.percent===99?" · جارٍ تأكيد الحفظ":""}</span></>}
      {j.sizes&&<small> · من {sizeLabel(j.sizes.before)} إلى {sizeLabel(j.sizes.after)}</small>}
     </li>)}
    </ul>}
    {query.data&&query.data.items.length>0&&<details><summary>المرفقات المحفوظة وحالتها</summary><ul className="legal-intake-uploads">
      {query.data.items.map(item=><li key={item.id}><bdi>{item.filename}</bdi> · {statusText[item.status]}{item.case_title&&<> · {item.case_title}</>}
      {item.notes&&<small> · {item.notes}</small>}
      {item.detail&&<small> · {item.detail}</small>}
      {item.case_id&&item.record_ids.length>0&&<> · <Link to={"/legal-cases?case="+item.case_id+"&tab=document"}>سجلات القضية</Link></>}</li>)}
    </ul></details>}
  </section>;
}
