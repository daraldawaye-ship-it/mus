import { LegalIntakePanel } from "./LegalIntakePanel";
import { LegalFollowupReport } from "./LegalFollowupReport";
import { LegalStatementsPanel } from "./LegalStatementsPanel";
import { transcriptionStates, transcriptionLabels, type TranscriptionState, type TranscriptionSummary } from "../../../../packages/contracts/src/legal-transcription";
import { documentImageTransferStates, documentImageTransferLabels, documentImageStates, documentImportanceScores, documentImageLabels, documentAutomationWorkLabels, documentManualWorkLabels, type LegalDocumentReview } from "../../../../packages/contracts/src/legal-document-review";
import { DocumentReviewCard, DocumentReviewFields, groupDocumentRows, type ReviewEntry } from "./LegalDocumentReview";
import { Fragment, useEffect, useRef, useState } from "react";
import type { LegalCaseProfile } from "../../../../packages/contracts/src/legal-case-organization";
import "./LegalCasesPage.css";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import { api, useSession } from "../api";
import { Button, Card, Field, Notice, PageHeader, Select } from "../ui";
import { errorMessage } from "../phase2";
import { LegalTaskBoard, LegalTaskPriorityControl, type LegalTaskPriority } from "./LegalTaskBoard";

type Kind = "fact"|"document"|"event"|"explanation"|"task"|"report"|"hearing"|"instruction";
type Case = {id:number;title:string;case_number:string;case_type:string;last_hearing:string|null;agency:string;drive_folder_id:string;drive_folder_url:string;stage:string;status:string;file_copy_status:string;start_date:string|null;next_hearing:string|null;priority:number;summary:string;needs_review:boolean;legacy_snapshot:unknown;revision:number;case_profile?:LegalCaseProfile|null;open_task_count?:number;has_manual_work?:boolean;has_known_gaps?:boolean};
type Entry = ReviewEntry & Partial<LegalTaskPriority> & {id:number;kind:Kind;transcription_status:TranscriptionState|null;transcription_file:boolean;title:string;body:string;content_text:string;image_urls:string[];pdf_url:string;drive_file_id:string;drive_folder_id:string;drive_folder_url:string;source_issuer:string;document_number:string;record_date:string|null;due_at:string|null;sort_order:number;status:string;assigned_to:number|null;created_by:number;created_at:string;creator_name?:string;reviewed_at:string|null;revision:number;image_count:number;legacy_snapshot:unknown};
type CaseRelation = {
 id:number;
 relation_type:string;
 evidence:string;
 source_record_ids:number[];
 related_case:Pick<Case,"id"|"title"|"case_number">;
};
type Person = {id:number;name:string};
type CaseForm = {title:string;caseNumber:string;caseType:string;lastHearing:string|null;agency:string;driveFolderId:string;driveFolderUrl:string;stage:string;status:string;fileCopyStatus:string;startDate:string|null;nextHearing:string|null;priority:number;summary:string};
type RecordForm = {documentReview?:LegalDocumentReview;kind:Kind;transcriptionStatus?:TranscriptionState;transcriptionFile?:boolean;title:string;body:string;contentText:string;imageUrls:string[];pdfUrl:string;driveFileId:string;driveFolderId:string;driveFolderUrl:string;sourceIssuer:string;documentNumber:string;recordDate:string|null;dueAt:string|null;sortOrder:number;status:string;assignedTo:number|null;caseIds:number[]};
const kinds:{id:Kind;label:string}[]=[{id:"instruction",label:"التعليمات"},{id:"explanation",label:"الشرح"},{id:"fact",label:"المعطيات"},{id:"event",label:"التسلسل الزمني"},{id:"document",label:"المستندات"},{id:"task",label:"المهام"},{id:"report",label:"تقارير المتابعة"},{id:"hearing",label:"الجلسات"}];
const globalLists=[{id:"instruction",label:"التعليمات"},{id:"event",label:"التسلسل الزمني"},{id:"fact",label:"المعطيات"},{id:"document",label:"المستندات"}] as const;
const emptyCase:CaseForm={title:"",caseNumber:"",caseType:"",lastHearing:null,agency:"",driveFolderId:"",driveFolderUrl:"",stage:"",status:"active",fileCopyStatus:"unknown",startDate:null,nextHearing:null,priority:0,summary:""};
const caseForm=(c:Case):CaseForm=>({title:c.title,caseNumber:c.case_number,caseType:c.case_type??"",lastHearing:c.last_hearing?.slice(0,10)??null,agency:c.agency,driveFolderId:c.drive_folder_id,driveFolderUrl:c.drive_folder_url,stage:c.stage,status:c.status,fileCopyStatus:c.file_copy_status,startDate:c.start_date?.slice(0,10)??null,nextHearing:c.next_hearing?.slice(0,10)??null,priority:c.priority,summary:c.summary});
const entryForm=(kind:Kind,caseId:number,e?:Entry):RecordForm=>({kind,documentReview:kind==="document"?e?.document_review:undefined,transcriptionStatus:e?.transcription_status??undefined,transcriptionFile:e?.transcription_file,title:e?.title??"",body:e?.body??"",contentText:e?.content_text??"",imageUrls:e?.image_urls??[],pdfUrl:e?.pdf_url??"",driveFileId:e?.drive_file_id??"",driveFolderId:e?.drive_folder_id??"",driveFolderUrl:e?.drive_folder_url??"",sourceIssuer:e?.source_issuer??"",documentNumber:e?.document_number??"",recordDate:e?.record_date?.slice(0,10)??null,dueAt:e?.due_at??null,sortOrder:e?.sort_order??0,status:e?.status??(kind==="task"?"pending":""),assignedTo:e?.assigned_to??null,caseIds:caseId?[caseId]:[]});
function evidenceReason(entry:Entry):string {
 const texts=[entry.body,entry.content_text].filter(Boolean);
 for(const value of texts){
  const found=value.match(/(?:وجه\\s*الاستدلال|أوجه\\s*الاستدلال|دلالة\\s*المستند|وجه\\s*الدلالة)\\s*[:：\\-–]?\\s*([^\\n\\r]+(?:\\n(?!\\s*(?:[أا]ول[اً]|ثاني[اً]|الشرح|المحتوى|المرفقات)\\s*[:：]).+)*)/i);
  if(found?.[1]?.trim())return found[1].trim();
 }
 return "";
}
function TextField({label,value,onChange,rows=3}:{label:string;value:string;onChange:(s:string)=>void;rows?:number}) {return <label className="legal-area"><span>{label}</span><textarea value={value} rows={rows} onChange={e=>onChange(e.target.value)}/></label>;}
function CaseFields({value,change,disabled}:{value:CaseForm;change:(value:CaseForm)=>void;disabled?:boolean}) {
 const set=(key:keyof CaseForm,v:string|number|null)=>change({...value,[key]:v});
 return <div className="legal-fields">
 <Field label="اسم القضية" value={value.title} onChange={e=>set("title",e.target.value)}/>
 <Field label="النوع" value={value.caseType} onChange={e=>set("caseType",e.target.value)}/>
 <Field label="رقم القضية" value={value.caseNumber} onChange={e=>set("caseNumber",e.target.value)}/>
 <Field label="المحكمة أو الجهة" value={value.agency} onChange={e=>set("agency",e.target.value)}/>
 <Field label="معرّف مجلد القضية في Drive" value={value.driveFolderId} onChange={e=>set("driveFolderId",e.target.value)}/>
 <Field label="رابط مجلد القضية في Drive" value={value.driveFolderUrl} onChange={e=>set("driveFolderUrl",e.target.value)}/>
 <Field label="المرحلة القضائية" value={value.stage} onChange={e=>set("stage",e.target.value)}/>
 <Select label="الحالة" disabled={disabled} value={value.status} onChange={e=>set("status",e.target.value)}><option value="active">فعالة</option><option value="closed">منتهية</option><option value="unknown">غير محددة</option></Select>
 <Select label="صورة الملف" value={value.fileCopyStatus} onChange={e=>set("fileCopyStatus",e.target.value)}><option value="unknown">لم تحدد</option><option value="yes">موجودة</option><option value="no">غير موجودة</option><option value="partial">ناقصة</option></Select>
 <Field label="تاريخ بداية القضية" type="date" value={value.startDate??""} onChange={e=>set("startDate",e.target.value||null)}/>
 <Field label="تاريخ الجلسة القادمة" type="date" value={value.nextHearing??""} onChange={e=>set("nextHearing",e.target.value||null)}/>
 <Field label="تاريخ آخر جلسة" type="date" value={value.lastHearing??""} onChange={e=>set("lastHearing",e.target.value||null)}/>
 <Field label="أولوية القضية: 1 الأعلى، 10 الأقل، 0 غير محددة" type="number" min={0} max={10} value={value.priority} onChange={e=>set("priority",Number(e.target.value))}/>
 <div className="legal-wide"><TextField label="ملخص القضية" value={value.summary} onChange={v=>set("summary",v)}/></div></div>;
}
function EntryFields({value,change,people,isNew}:{value:RecordForm;change:(v:RecordForm)=>void;people:Person[];isNew:boolean}) {
 const set=(key:keyof RecordForm,v:unknown)=>change({...value,[key]:v});
 return <div className="legal-fields">
 <Field label="العنوان" value={value.title} onChange={e=>set("title",e.target.value)}/>
 <Field label={value.kind==="task"?"ترتيب ثانوي عند تساوي الأولوية":"الترتيب"} type="number" min={0} value={value.sortOrder} onChange={e=>set("sortOrder",Number(e.target.value))}/>
 <div className="legal-wide"><TextField label={value.kind==="instruction"?"نص التعليمة":"الشرح التفصيلي"} value={value.body} rows={6} onChange={v=>set("body",v)}/></div>
 {(value.kind==="document")&&<>
 <DocumentReviewFields value={value.documentReview??{}} change={v=>set("documentReview",v)} isNew={isNew}/>
 <Select label="حالة التفريغ" value={value.transcriptionStatus??"unknown"} onChange={e=>set("transcriptionStatus",e.target.value)}>{transcriptionStates.map(s=><option key={s} value={s}>{transcriptionLabels[s]}</option>)}</Select>
 <Select label="يحسب في إجمالي الملفات" value={value.transcriptionFile===undefined?"auto":String(value.transcriptionFile)} onChange={e=>set("transcriptionFile",e.target.value==="auto"?undefined:e.target.value==="true")}><option value="auto">بحسب نوع البطاقة</option><option value="true">بطاقة ملف</option><option value="false">ورقة أو سجل آخر</option></Select>
 <div className="legal-wide"><TextField label="النص الكامل للمستند — مستقل عن الشرح" value={value.contentText} rows={8} onChange={v=>set("contentText",v)}/></div>
 <Field label="رابط PDF في Drive أو الموقع" value={value.pdfUrl} onChange={e=>set("pdfUrl",e.target.value)}/>
 <Field label="معرّف ملف Drive" value={value.driveFileId} onChange={e=>set("driveFileId",e.target.value)}/>
 <Field label="معرّف مجلد Drive" value={value.driveFolderId} onChange={e=>set("driveFolderId",e.target.value)}/>
 <Field label="رابط مجلد Drive" value={value.driveFolderUrl} onChange={e=>set("driveFolderUrl",e.target.value)}/>
 <Field label="الجهة المصدرة" value={value.sourceIssuer} onChange={e=>set("sourceIssuer",e.target.value)}/>
 <Field label="الرقم الرسمي للمستند" value={value.documentNumber} onChange={e=>set("documentNumber",e.target.value)}/>
 <div className="legal-wide"><TextField label="روابط الصور الخارجية (رابط HTTPS في كل سطر)" rows={2} value={value.imageUrls.join("\n")} onChange={v=>set("imageUrls",v.split("\n").map(s=>s.trim()).filter(Boolean))}/></div>
 </>}
 {value.kind!=="instruction"&&<Field label="تاريخ الواقعة أو المستند" type="date" value={value.recordDate??""} onChange={e=>set("recordDate",e.target.value||null)}/>}
 {(value.kind==="task"||value.kind==="hearing")&&<Field label="موعد المتابعة" type="datetime-local" value={value.dueAt?.slice(0,16)??""} onChange={e=>set("dueAt",e.target.value?new Date(e.target.value).toISOString():null)}/>}
 {value.kind==="task"&&<Select label="المكلف" value={value.assignedTo??""} onChange={e=>set("assignedTo",e.target.value?Number(e.target.value):null)}>
 <option value="">غير محدد</option>{people.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</Select>}
 {value.kind==="task"&&<TextField label="نتيجة الإنجاز ودليلها" value={value.contentText} onChange={v=>set("contentText",v)}/>}
 {value.kind==="task"&&<Select label="الحالة" value={value.status||"pending"} onChange={e=>set("status",e.target.value)}><option value="pending">مطلوبة</option><option value="working">جارٍ العمل</option><option value="submitted">تم الإبلاغ</option><option value="blocked">متعذرة</option><option value="waiting_human">بانتظار تدخل بشري</option><option value="waiting_source">بانتظار مصدر</option><option value="verified">تم التحقق</option></Select>}
 </div>;
}
function CaseRelationEditor({caseId,existingIds}:{caseId:number;existingIds:number[]}) {
 const {user}=useSession(),client=useQueryClient();
 const [search,setSearch]=useState(""),[other,setOther]=useState<Pick<Case,"id"|"title">|null>(null);
 const [relationType,setRelationType]=useState(""),[evidence,setEvidence]=useState(""),[sources,setSources]=useState("");
 const query=useQuery({
  queryKey:["legal","relation-candidates",user?.id,search],
  queryFn:({signal})=>api<{items:Case[]}>("/legal/cases?"+new URLSearchParams({q:search}),{signal}),
  enabled:!!user&&search.trim().length>=2&&!other,
 });
 const sourceTokens=sources.trim().split(/[\s,،]+/).filter(Boolean);
 const ids=sourceTokens.map(Number);
 const validSources=sourceTokens.every(token=>/^\d+$/.test(token))
  &&ids.every(id=>Number.isSafeInteger(id)&&id>0&&id<=2147483647)&&ids.length<=100;
 const save=useMutation({
  mutationFn:()=>api("/legal/cases/"+caseId+"/relations/"+other!.id,{
   method:"PUT",body:{revision:0,relationType,evidence,sourceRecordIds:[...new Set(ids)]},
  }),
  onSuccess:()=>{setOther(null);setSearch("");setRelationType("");setEvidence("");setSources("");
   void client.invalidateQueries({queryKey:["legal","relations"]});},
 });
 return <details className="legal-case-profile-row"><summary>ربط قضية</summary>
  <form onSubmit={event=>{event.preventDefault();if(other&&validSources)save.mutate();}}>
   {other?<div className="legal-actions"><strong>{other.title}</strong><Button type="button" variant="secondary" onClick={()=>setOther(null)}>تغيير القضية</Button></div>:
    <><Field label="ابحث عن القضية" value={search} onChange={event=>setSearch(event.target.value)}/>
    {query.error&&<Notice tone="error">{errorMessage(query.error)}</Notice>}
    {query.data?.items.filter(item=>item.id!==caseId&&!existingIds.includes(item.id)).map(item=>
     <Button key={item.id} type="button" variant="secondary" onClick={()=>setOther(item)}>{item.title}</Button>)}</>}
   <Field label="نوع العلاقة" value={relationType} required maxLength={120} onChange={event=>setRelationType(event.target.value)}/>
   <TextField label="دليل العلاقة" value={evidence} onChange={setEvidence}/>
   <Field label="أرقام سجلات الدليل" value={sources} onChange={event=>setSources(event.target.value)}/>
   {!validSources&&<Notice tone="warning">استخدم أرقام سجلات صحيحة، تفصل بينها فاصلة أو مسافة.</Notice>}
   {save.error&&<Notice tone="error">{errorMessage(save.error)}</Notice>}
   {save.isSuccess&&<Notice>حُفظت العلاقة.</Notice>}
   <Button type="submit" disabled={!other||!relationType.trim()||!evidence.trim()||evidence.length>4000||!validSources||save.isPending}>حفظ العلاقة</Button>
  </form>
 </details>;
}
export function LegalCasesPage() {
 const {user,offlineMode}=useSession(),owner=!!user?.owner,client=useQueryClient(),[params,setParams]=useSearchParams();
 const caseId=Number(params.get("case"))||0,tab=params.get("tab")||"overview";
 const [showIntake,setShowIntake]=useState(false);
 const [showStatements,setShowStatements]=useState(false);
 const statementAccess=useQuery({queryKey:["legal","statement-access",user?.id],queryFn:({signal})=>api<{canWrite:boolean;canFollowUp:boolean}>("/legal/statements?access=true",{signal}),enabled:!!user&&!owner&&!offlineMode,staleTime:60_000,retry:false});
 const canFollowUp=owner||statementAccess.data?.canFollowUp===true;
 const canWriteStatement=owner||statementAccess.data?.canWrite===true;
 const globalKind=globalLists.find(k=>k.id===params.get("list"))?.id??null;
 const [globalSearch,setGlobalSearch]=useState(""),[globalPage,setGlobalPage]=useState(1);
 const [imageTransfer,setImageTransfer]=useState("");
 const [imageFilter,setImageFilter]=useState(""),[importanceFilter,setImportanceFilter]=useState(""),[transcriptionFilter,setTranscriptionFilter]=useState("");
 const [importanceOrder,setImportanceOrder]=useState("");
 const [automationWork,setAutomationWork]=useState(""),[manualWork,setManualWork]=useState("");
 const manual=globalKind==="document"&&params.get("manual")==="1";
 const manualCase=manual?(Number(params.get("manualCase"))||null):null;
 const [expandedId,setExpandedId]=useState<number|null>(null);
 const [search,setSearch]=useState(""),[page,setPage]=useState(1),[error,setError]=useState(""),[notice,setNotice]=useState(""),[busy,setBusy]=useState(false);
 const [caseSort,setCaseSort]=useState({key:"",direction:"asc"});
 const [caseFilters,setCaseFilters]=useState({status:"",agency:"",caseType:"",work:""});
 const updateCaseFilter=(key:keyof typeof caseFilters,value:string)=>{setCaseFilters(filters=>({...filters,[key]:value}));setPage(1);};
 const sortCases=(key:string)=>{setCaseSort(current=>({key,direction:current.key===key&&current.direction==="asc"?"desc":"asc"}));setPage(1);};
 const [activePanel,setActivePanel]=useState<"cases"|"tasks">(caseId>0?"cases":"tasks");
 const noticeTasks=params.get("from")==="legal-notice"&&!caseId&&!globalKind;
 useEffect(()=>{if(noticeTasks)setActivePanel("tasks");},[noticeTasks]);
 const [unlinkedPage,setUnlinkedPage]=useState(1),[unlinkedSearch,setUnlinkedSearch]=useState("");
 const [caseEdit,setCaseEdit]=useState(false),[caseNew,setCaseNew]=useState(false),[caseDraft,setCaseDraft]=useState<CaseForm>(emptyCase);
 const [entryEdit,setEntryEdit]=useState<number|"new"|null>(null),[entryDraft,setEntryDraft]=useState<RecordForm>(entryForm("fact",0));
 const [editingRevision,setEditingRevision]=useState(0);
 const [linkAfterSave,setLinkAfterSave]=useState<number|null>(null);
 const [focus,setFocus]=useState<number|null>(null),[linkNumber,setLinkNumber]=useState(""),[accessUser,setAccessUser]=useState(""),[accessRole,setAccessRole]=useState("reporter");
 const list=useQuery({
  queryKey:["legal","cases",user?.id,search,page,caseSort,caseFilters],
  queryFn:({signal})=>{
   const query=new URLSearchParams({q:search,page:String(page),sortBy:caseSort.key,sortDir:caseSort.direction});
   Object.entries(caseFilters).forEach(([name,value])=>{if(value)query.set(name,value);});
   return api<{items:Case[];total:number;filters:{agencies:(string|null)[]|null;case_types:(string|null)[]|null}}>("/legal/cases?"+query,{signal});
  },
  enabled:!!user,
 });
 const selected=useQuery({queryKey:["legal","case",caseId,user?.id],queryFn:()=>api<{record:Case;role:string}>("/legal/cases/"+caseId),enabled:caseId>0});
 const relations=useQuery({
  queryKey:["legal","relations",caseId,user?.id],
  queryFn:({signal})=>api<{items:CaseRelation[]}>("/legal/cases/"+caseId+"/relations",{signal}),
  enabled:!!user&&caseId>0&&!globalKind&&activePanel==="cases",
 });
 const [sourceId,setSourceId]=useState<number|null>(null);
 const sourcePanel=useRef<HTMLDivElement>(null);
 const selectedPanel=useRef<HTMLDivElement>(null);
 const selectedCaseId=selected.data?.record.id;
 useEffect(()=>{if(selectedCaseId) selectedPanel.current?.scrollIntoView({block:"start"});},[selectedCaseId]);
 useEffect(()=>{if(sourceId!==null) sourcePanel.current?.scrollIntoView({block:"nearest"});},[sourceId]);
 const profile=selected.data?.record.case_profile;
 const canonical=relations.data?.items.find(item=>item.related_case.id===profile?.canonicalCaseId);
 const source=useQuery({
  queryKey:["legal","case-source",caseId,sourceId,user?.id],
  queryFn:({signal})=>api<{record:Entry}>("/legal/records/"+sourceId,{signal}),
  enabled:!!user&&sourceId!==null&&!globalKind&&activePanel==="cases",
 });
 const records=useQuery({queryKey:["legal","records",caseId,user?.id],queryFn:({signal})=>api<{items:Entry[]}>("/legal/cases/"+caseId+"/records",{signal}),enabled:caseId>0,refetchInterval:60_000});
 const all=useQuery({queryKey:["legal","all",tab,unlinkedPage,unlinkedSearch,user?.id],queryFn:()=>api<{items:Entry[];total:number;pageSize:number}>("/legal/records?"+new URLSearchParams({unlinked:"true",page:String(unlinkedPage),q:unlinkedSearch})),enabled:owner&&tab==="unlinked"});
 const globalRecords=useQuery({queryKey:["legal","global-records",user?.id,globalKind,globalPage,globalSearch,manual,manualCase,imageFilter,importanceFilter,transcriptionFilter,importanceOrder,automationWork,manualWork,imageTransfer],queryFn:({signal})=>{
  const query=new URLSearchParams({kind:globalKind!,q:globalSearch,page:String(globalPage),compact:globalKind==="fact"||globalKind==="document"?"true":"false"});
  if(globalKind==="document"){
   if(manual)query.set("manual","true");
   if(manualCase)query.set("caseId",String(manualCase));
   if(imageFilter)query.set("imageState",imageFilter);
   if(importanceFilter)query.set("importanceScore",importanceFilter);
   if(importanceOrder)query.set("importanceOrder",importanceOrder);
   if(transcriptionFilter)query.set("transcriptionState",transcriptionFilter);
   if(automationWork)query.set("automationWork",automationWork);
   if(imageTransfer)query.set("imageTransfer",imageTransfer);
   if(manualWork)query.set("manualWork",manualWork);
  }
  return api<{items:Entry[];total:number;page:number;pageSize:number}>("/legal/records?"+query,{signal});
 },enabled:!!user&&!!globalKind});
 const transcription=useQuery({queryKey:["legal","transcription-summary",user?.id],queryFn:({signal})=>api<TranscriptionSummary>("/legal/transcription-summary",{signal}),enabled:!!user&&globalKind==="document",refetchInterval:60_000});
 const expanded=useQuery({queryKey:["legal","expanded",user?.id,expandedId],queryFn:({signal})=>api<{record:Entry}>("/legal/records/"+expandedId,{signal}),enabled:!!user&&expandedId!==null});
 const people=useQuery({queryKey:["legal","people"],queryFn:()=>api<{items:Person[]}>("/legal/people"),enabled:owner});
 const links=useQuery({queryKey:["legal","linked",focus],queryFn:()=>api<{record:Entry;caseIds:number[];linkedIds:number[];images:{id:number;filename:string}[]}>("/legal/records/"+focus),enabled:!!focus});
 const access=useQuery({queryKey:["legal","access",caseId],queryFn:()=>api<{items:{user_id:number;user_name:string;role:string}[]}>("/legal/cases/"+caseId+"/access"),enabled:owner&&caseId>0&&tab==="access"});
 const editor=owner||selected.data?.role==="editor",reporter=editor||selected.data?.role==="reporter";
 const visible=(tab==="unlinked"?(all.data?.items??[]):(records.data?.items??[]).filter(e=>e.kind===tab));
 const go=(key:string,value:string)=>{if(key==="case")setSourceId(null);setParams(p=>{const next=new URLSearchParams(p);next.set(key,value);if(key==="case"){next.set("tab","overview");next.delete("list");}return next;});};
 const resetGlobalPage=()=>{setGlobalPage(1);setExpandedId(null);setFocus(null);};
 const resetGlobalContext=()=>{resetGlobalPage();setGlobalSearch("");setEntryEdit(null);setImageFilter("");setImageTransfer("");setImportanceFilter("");setTranscriptionFilter("");setImportanceOrder("");setAutomationWork("");setManualWork("");};
 const openGlobal=(kind:typeof globalLists[number]["id"]|null)=>{
  resetGlobalContext();
  setParams(p=>{const next=new URLSearchParams(p);next.delete("manual");next.delete("manualCase");if(kind)next.set("list",kind);else next.delete("list");return next;});
 };
 const openManual=(limitedCase:number|null=null)=>{
  resetGlobalContext();
  setParams(p=>{const next=new URLSearchParams(p);next.set("list","document");next.set("manual","1");if(limitedCase)next.set("manualCase",String(limitedCase));else next.delete("manualCase");return next;});
 };
 const action=async(fn:()=>Promise<void>)=>{setBusy(true);setError("");setNotice("");try{await fn();await client.invalidateQueries({queryKey:["legal"]});setNotice("حُفظ التغيير");}catch(e){setError(errorMessage(e));}finally{setBusy(false);}};
 const submitCase=()=>void action(async()=>{
  if(caseNew){const result=await api<{record:Case}>("/legal/cases",{method:"POST",body:caseDraft});go("case",String(result.record.id));}
  else if(selected.data)await api("/legal/cases/"+caseId,{method:"PUT",body:{...caseDraft,revision:selected.data.record.revision}});
  setCaseEdit(false);setCaseNew(false);
 });
 const beginEntry=(kind:Kind,e?:Entry,fromReport?:number)=>{setEntryDraft(entryForm(kind,globalKind ? 0 : caseId,e));setEditingRevision(e?.revision??0);setEntryEdit(e?e.id:"new");setLinkAfterSave(fromReport??null);setError("");};
 const beginStoredEntry=async(id:number)=>{
  setBusy(true);setError("");setNotice("");
  try {const data=await api<{record:Entry}>("/legal/records/"+id);beginEntry(data.record.kind,data.record);}
  catch(e){setError(errorMessage(e));}
  finally{setBusy(false);}
 };
 const submitEntry=()=>void action(async()=>{
  if(entryEdit==="new"){const result=await api<{record:Entry}>("/legal/records",{method:"POST",body:entryDraft});if(linkAfterSave)await api("/legal/records/"+result.record.id+"/links",{method:"POST",body:{otherId:linkAfterSave,linked:true}});setFocus(result.record.id);}
  else if(typeof entryEdit==="number"){
   const {caseIds:_,...payload}=entryDraft;
   await api("/legal/records/"+entryEdit,{method:"PUT",body:{...payload,revision:editingRevision}});
  }
  setEntryEdit(null);setLinkAfterSave(null);
 });
 const imageUpload=(entryId:number,file:File|undefined)=>{if(!file)return;if(file.size>2097152){setError("الحد 2 ميجابايت للصورة؛ استخدم Drive للملفات الكبيرة");return;}
  const reader=new FileReader();reader.onload=()=>void action(async()=>{await api("/legal/records/"+entryId+"/images",{method:"POST",body:{filename:file.name,dataUrl:String(reader.result)}});setFocus(entryId);});
  reader.onerror=()=>setError("تعذر قراءة الصورة");reader.readAsDataURL(file);
 };
 const entryEditor=entryEdit===null ? null : <div className="legal-entry-edit"><h3>{entryEdit==="new"?"إضافة":"تعديل"} {kinds.find(k=>k.id===entryDraft.kind)?.label}</h3><EntryFields key={entryEdit} value={entryDraft} change={setEntryDraft} people={people.data?.items??[]} isNew={entryEdit==="new"}/><div className="legal-actions"><Button disabled={busy||!entryDraft.title.trim()||Boolean(entryDraft.documentReview?.manualTranscription&&!entryDraft.documentReview.missingPassage?.trim())} onClick={submitEntry}>حفظ</Button><Button variant="secondary" onClick={()=>setEntryEdit(null)}>إلغاء</Button></div></div>;
 return <div className="legal-workspace">
 <PageHeader title="إدارة قضايا مصطفى" description="القضايا والشرح والمعطيات والمستندات والتقارير المرتبطة" actions={canFollowUp?<Button onClick={()=>{setActivePanel("cases");setCaseNew(true);setCaseEdit(true);setCaseDraft(emptyCase);}}>قضية جديدة</Button>:undefined}/>
 {error&&<Notice tone="error">{error}</Notice>}{notice&&<Notice tone="success">{notice}</Notice>}
 <nav className="legal-main-navigation" aria-label="التنقل في متابعة القضايا">
  <Button variant={showIntake?"primary":"secondary"} aria-expanded={showIntake} onClick={()=>setShowIntake(x=>!x)}>رفع مرفقات</Button>
  <Button variant={!globalKind&&activePanel==="tasks"?"primary":"secondary"} aria-pressed={!globalKind&&activePanel==="tasks"} onClick={()=>{openGlobal(null);setActivePanel("tasks");}}>الأولويات — المهام</Button>
  <Button variant={!globalKind&&activePanel==="cases"?"primary":"secondary"} aria-pressed={!globalKind&&activePanel==="cases"} onClick={()=>{openGlobal(null);setActivePanel("cases");}}>القضايا</Button>
  <details className="legal-actions-menu">
   <summary>إجراءات</summary>
   <div className="legal-actions-menu-items">
    <Link className="button button-secondary" to="/explanations/topics?group=mustafa-cases">شرح قضايا مصطفى</Link>
     {owner&&<Link className="button button-secondary" to="/archive?legal=1">أرشيف مرفقات القضايا</Link>}
    {globalLists.map(item=><Button key={item.id} variant={globalKind===item.id?"primary":"secondary"} aria-pressed={globalKind===item.id} onClick={()=>openGlobal(item.id)}>{item.label}</Button>)}
   </div>
  </details>
  {canWriteStatement&&<Button className="legal-statements-trigger" variant={showStatements?"primary":"secondary"} aria-expanded={showStatements} onClick={()=>setShowStatements(x=>!x)}>إضافة بيان</Button>}
 </nav>
 {canWriteStatement&&showStatements&&<LegalStatementsPanel onClose={()=>setShowStatements(false)}/>}
 {canFollowUp&&!globalKind&&activePanel==="tasks"&&<LegalFollowupReport allowed={canFollowUp}/>}
 {showIntake&&<LegalIntakePanel onClose={()=>setShowIntake(false)}/>}
 {globalKind?<Card title={manual?"يحتاج تفريغًا يدويًا"+(manualCase?" · القضية #"+manualCase:" — جميع القضايا"):globalLists.find(item=>item.id===globalKind)?.label+" — جميع القضايا"}>
 <div className="legal-directory-head">
 <Field label="بحث في القائمة" type="search" value={globalSearch} onChange={e=>{setGlobalSearch(e.target.value);setGlobalPage(1);setExpandedId(null);}} placeholder="#رقم السجل أو العنوان أو التفاصيل"/>
 {globalRecords.data&&<span>إجمالي السجلات: {globalRecords.data.total}</span>}
 </div>
 {globalKind==="document"&&<div className="legal-review-controls">
  <Button variant={manual?"primary":"secondary"} aria-pressed={manual} onClick={()=>manual?openGlobal("document"):openManual()}>{manual?"عرض كل المستندات":"يحتاج تفريغًا يدويًا"}</Button>
  {manualCase&&<Button variant="secondary" onClick={()=>openManual()}>كل القضايا</Button>}
  <Select label="حالة الصورة" value={imageFilter} onChange={e=>{setImageFilter(e.target.value);resetGlobalPage();}}><option value="">كل الصور</option>{documentImageStates.map(s=><option key={s} value={s}>{documentImageLabels[s]}</option>)}</Select>
  <Select label="نقل الصور" value={imageTransfer} onChange={e=>{setImageTransfer(e.target.value);resetGlobalPage();}}><option value="">الكل</option>{documentImageTransferStates.map(s=><option value={s} key={s}>{documentImageTransferLabels[s]}</option>)}</Select>
  <Select label="حالة التفريغ" value={transcriptionFilter} onChange={e=>{setTranscriptionFilter(e.target.value);resetGlobalPage();}}><option value="">كل حالات التفريغ</option>{transcriptionStates.map(s=><option key={s} value={s}>{transcriptionLabels[s]}</option>)}</Select>
  <Select label="أهمية النقص" value={importanceFilter} onChange={e=>{setImportanceFilter(e.target.value);resetGlobalPage();}}><option value="">كل الدرجات</option>{documentImportanceScores.map(score=><option key={score} value={score}>{score} / 10</option>)}<option value="unrated">غير مقيّمة من 10</option></Select>
  <Select label="المهام الآلية" value={automationWork} onChange={e=>{setAutomationWork(e.target.value);resetGlobalPage();}}><option value="">الكل</option>{(["completed","remaining"] as const).map(s=><option key={s} value={s}>{documentAutomationWorkLabels[s]}</option>)}<option value="unknown">غير محدد</option></Select>
  <Select label="المهام اليدوية" value={manualWork} onChange={e=>{setManualWork(e.target.value);resetGlobalPage();}}><option value="">الكل</option>{(["remaining","none"] as const).map(s=><option key={s} value={s}>{documentManualWorkLabels[s]}</option>)}<option value="unknown">غير محدد</option></Select>
  <Select label="ترتيب المستندات" value={importanceOrder} onChange={e=>{setImportanceOrder(e.target.value);resetGlobalPage();}}>
   <option value="">الترتيب المعتاد</option><option value="desc">أهمية النقص: الأعلى أولًا</option><option value="asc">أهمية النقص: الأدنى أولًا</option>
  </Select>
 </div>}
 {globalKind==="document"&&entryEditor}
 {globalKind==="document"&&!manual&&transcription.data&&<div className="legal-tags"><strong>المتبقي لاستكمال التسجيل {transcription.data.remaining}</strong>{transcriptionStates.map(s=><span key={s}>{transcriptionLabels[s]} {transcription.data!.counts[s]}</span>)}</div>}
 {globalKind==="instruction"&&owner&&<>
   <Button onClick={()=>beginEntry("instruction")}>إضافة تعليمة</Button>
   {entryEditor}
 </>}
 {globalRecords.isPending&&<Notice>جارٍ تحميل القائمة…</Notice>}
 {globalRecords.error&&<Notice tone="error">{errorMessage(globalRecords.error)} <Button variant="secondary" onClick={()=>void globalRecords.refetch()}>إعادة المحاولة</Button></Notice>}
 {!globalRecords.isPending&&globalRecords.data?.items.length===0&&<Notice>{manual?"لا توجد أوراق مميزة للتفريغ اليدوي في هذا النطاق.":"لا توجد سجلات مطابقة للبحث."}</Notice>}
 {groupDocumentRows(globalRecords.data?.items??[],manual,manualCase,Boolean(importanceOrder)).map(group=><Fragment key={group.key}>
 {group.label&&<h3 className="legal-review-group">{group.label}</h3>}
 {group.items.map(r=><article key={r.id} className="legal-entry">
 <div className="legal-entry-title"><div><small>#{r.id}{r.kind!=="instruction"&&" · "+(r.record_date?.slice(0,10)||"تاريخ غير محدد")}</small><h3>{r.title}</h3>{r.kind==="document"&&r.transcription_status&&<small>حالة التفريغ · {transcriptionLabels[r.transcription_status]}</small>}</div>
 <div className="legal-actions">
 {r.kind==="instruction"&&canFollowUp&&<Button variant="secondary" onClick={()=>beginEntry("instruction",r)}>تعديل</Button>}
 {r.kind==="document"&&canFollowUp&&<Button variant="secondary" disabled={busy} onClick={()=>void beginStoredEntry(r.id)}>تعديل بيانات المستند</Button>}
 {r.kind==="document"&&owner&&<Select aria-label={`حالة تفريغ السجل ${r.id}`} value={r.transcription_status??"unknown"} disabled={busy} onChange={e=>{const state=e.target.value;void action(async()=>{await api("/legal/transcription-status",{method:"POST",body:{entries:[{id:r.id,revision:r.revision,state,file:r.transcription_file}]}});});}}>{transcriptionStates.map(s=><option key={s} value={s}>{transcriptionLabels[s]}</option>)}</Select>}
 <Button variant="secondary" onClick={()=>setFocus(focus===r.id?null:r.id)} aria-expanded={focus===r.id}>القضايا المرتبطة</Button>
 {(r.kind==="fact"||r.kind==="document")&&<Button variant="secondary" onClick={()=>setExpandedId(expandedId===r.id?null:r.id)} aria-expanded={expandedId===r.id}>{expandedId===r.id?"إخفاء التفاصيل":"إظهار المزيد"}</Button>}
 </div></div>
 {r.kind==="document"&&<DocumentReviewCard entry={r}/>}
 {(r.kind==="fact"||r.kind==="document")&&<>
 {expandedId===r.id&&<div className="legal-directory-extra">
 {expanded.isPending&&<Notice>جارٍ تحميل التفاصيل…</Notice>}
 {expanded.error&&<Notice tone="error">{errorMessage(expanded.error)} <Button variant="secondary" onClick={()=>void expanded.refetch()}>إعادة المحاولة</Button></Notice>}
 {expanded.data?.record?.id===r.id&&<>
 <strong>الشرح</strong><p className="legal-preserve">{expanded.data.record.body||"لا يوجد شرح مسجل."}</p>
 {r.kind==="document"&&<>
 <strong>المحتوى</strong><p className="legal-preserve">{expanded.data.record.content_text||"لم يُسجل محتوى نصي للمستند."}</p>
 <strong>وجه الاستدلال</strong><p className="legal-preserve">{evidenceReason(expanded.data.record)||"لم يُسجل وجه الاستدلال بصورة مستقلة."}</p>
 </>}
 </>}
 </div>}
 {r.kind==="document"&&<div className="legal-doc">
 {r.pdf_url&&<a href={r.pdf_url} target="_blank" rel="noreferrer">فتح PDF</a>}
 {(r.image_urls??[]).map((url,i)=><a href={url} target="_blank" rel="noreferrer" key={url+i}>صورة {i+1}</a>)}
 </div>}
 </>}
 {(r.kind==="event"||r.kind==="instruction")&&r.body&&<p className="legal-directory-body">{r.body}</p>}
 {focus===r.id&&<div className="legal-linked">
 {links.isPending&&<span>جارٍ تحميل روابط السجل…</span>}
 {links.error&&<Notice tone="error">{errorMessage(links.error)}</Notice>}
 {links.data&&<>
 <div className="legal-directory-case-links"><strong>القضايا:</strong>
 {links.data.caseIds.length?links.data.caseIds.map(id=><Button key={id} variant="secondary" onClick={()=>{setFocus(null);setParams(p=>{const next=new URLSearchParams(p);next.set("case",String(id));next.set("tab",globalKind);next.delete("list");return next;});}}>فتح القضية #{id}</Button>):<span>السجل غير مرتبط بقضية بعد</span>}</div>
 {links.data.linkedIds.length>0&&<div>السجلات المرتبطة: {links.data.linkedIds.map(id=>"#"+id).join("، ")}</div>}
 {r.kind==="document"&&links.data.images.length>0&&<div className="legal-doc-images">{links.data.images.map(img=><a key={img.id} href={"/api/legal/images/"+img.id} target="_blank" rel="noreferrer"><img src={"/api/legal/images/"+img.id} alt={img.filename||"صورة المستند"}/></a>)}</div>}
 </>}
 </div>}
 </article>)}</Fragment>)}
 {globalRecords.data&&globalRecords.data.total>globalRecords.data.pageSize&&<div className="legal-actions">
 <Button variant="secondary" disabled={globalPage<=1||globalRecords.isFetching} onClick={()=>{setGlobalPage(p=>p-1);setFocus(null);setExpandedId(null);}}>السابق</Button>
 <span>صفحة {globalPage} من {Math.ceil(globalRecords.data.total/globalRecords.data.pageSize)}</span>
 <Button variant="secondary" disabled={globalPage*globalRecords.data.pageSize>=globalRecords.data.total||globalRecords.isFetching} onClick={()=>{setGlobalPage(p=>p+1);setFocus(null);setExpandedId(null);}}>التالي</Button>
 </div>}
 </Card>:<>
 {activePanel==="tasks" ? <>{entryEditor}<LegalTaskBoard key={user?.id} owner={owner} canFollowUp={canFollowUp} onEdit={id=>void beginStoredEntry(id)}/></> : <div className="legal-grid legal-case-table-layout"><Card title="القضايا"><div className="legal-case-list-controls">
 <Field label="ابحث" value={search} onChange={e=>{setSearch(e.target.value);setPage(1);}}/>
 <Select label="الحالة الإدارية" value={caseFilters.status} onChange={e=>updateCaseFilter("status",e.target.value)}>
  <option value="">الكل</option><option value="active">نشطة</option><option value="closed">مغلقة</option><option value="unknown">غير محددة</option>
 </Select>
 <Select label="الجهة" value={caseFilters.agency} onChange={e=>updateCaseFilter("agency",e.target.value)}>
  <option value="">الكل</option>{list.data?.filters?.agencies?.map(value=>value&&<option key={value}>{value}</option>)}
 </Select>
 <Select label="النوع" value={caseFilters.caseType} onChange={e=>updateCaseFilter("caseType",e.target.value)}>
  <option value="">الكل</option>{list.data?.filters?.case_types?.map(value=>value&&<option key={value}>{value}</option>)}
 </Select>
 <Select label="المتابعة" value={caseFilters.work} onChange={e=>updateCaseFilter("work",e.target.value)}>
  <option value="">الكل</option><option value="tasks">مهام قائمة</option><option value="gaps">نواقص مثبتة</option><option value="manual">متابعة يدوية</option>
 </Select>
 <button type="button" className="legal-case-summary-sort" aria-pressed={caseSort.key==="summary"} onClick={()=>sortCases("summary")}>فرز حسب الشرح <span aria-hidden="true">{caseSort.key==="summary"?(caseSort.direction==="asc"?" ↑":" ↓"):" ↕"}</span></button>
 </div>
 <div className="legal-case-table-scroll" role="region" aria-label="قائمة القضايا" tabIndex={0}>
 <table className="legal-case-table"><thead><tr>{[
 ["title","اسم القضية"],["case_number","رقم القضية"],["agency","جهة القضية"],["case_type","النوع"],["stage","الحالة"],["priority","الأولوية"],["start_date","تاريخ البداية"],["next_hearing","تاريخ الجلسة القادمة"],["last_hearing","تاريخ آخر جلسة"],["last_action","آخر إجراء"]
 ].map(([key,label])=><th scope="col" key={key} aria-sort={caseSort.key===key?(caseSort.direction==="asc"?"ascending":"descending"):"none"}><button className="legal-case-sort" onClick={()=>sortCases(key)}>{label}<span aria-hidden="true">{caseSort.key===key?(caseSort.direction==="asc"?" ↑":" ↓"):" ↕"}</span></button></th>)}<th scope="col">المتابعة</th></tr></thead>
 <tbody>{(list.data?.items??[]).map(c=><Fragment key={c.id}>
 <tr className={caseId===c.id?"selected":""}>
 <td><button className="legal-case-title-button" aria-pressed={caseId===c.id} onClick={()=>{go("case",String(c.id));setCaseEdit(false);setEntryEdit(null);setFocus(null);}}>{c.title}</button></td>
 <td>{c.case_number||"—"}</td><td>{c.agency||"—"}</td><td>{c.case_type||"—"}</td>
 <td>{c.case_profile?.currentStatusDescription||c.stage||(c.status==="closed"?"منتهية":c.status==="active"?"نشطة إداريًا":"غير محددة")}{c.stage&&<small className="legal-case-admin-status">حالة البطاقة: {c.status==="closed"?"مغلقة":c.status==="active"?"نشطة":"غير محددة"}</small>}</td>
 <td>{c.priority||"غير محددة"}</td><td>{c.start_date?.slice(0,10)||"—"}</td><td>{c.next_hearing?.slice(0,10)||"—"}</td><td>{c.last_hearing?.slice(0,10)||"—"}</td>
 <td>{c.case_profile?.lastAction?<><span>{c.case_profile.lastAction.description}</span>{c.case_profile.lastAction.date&&<small className="legal-case-admin-status">{c.case_profile.lastAction.date}</small>}</>:"—"}</td>
 <td><span>{c.open_task_count?c.open_task_count+" مهام قائمة":"—"}</span>{c.has_known_gaps&&<small className="legal-case-admin-status">نواقص مثبتة</small>}{c.has_manual_work&&<small className="legal-case-admin-status">متابعة يدوية</small>}</td>
 </tr>
 <tr className={`legal-case-description-row${caseId===c.id?" selected":""}`}>
  <td colSpan={11}>
   {c.case_profile?.executiveSummary?.trim()
    ?<div className="legal-case-summary-short"><strong>الملخص:</strong> <span>{c.case_profile.executiveSummary}</span></div>
    :c.summary?.trim()
    ?c.summary.trim().length>150
      ?<details className="legal-case-summary"><summary><strong>الشرح:</strong> <span className="legal-case-summary-preview">{c.summary.trim().slice(0,150)}…</span><span className="legal-case-summary-more">إظهار المزيد</span><span className="legal-case-summary-less">إظهار أقل</span></summary><div className="legal-preserve">{c.summary}</div></details>
      :<div className="legal-case-summary-short"><strong>الشرح:</strong> <span>{c.summary}</span></div>
    :<div className="legal-case-summary-short"><strong>الشرح:</strong> <span>—</span></div>}
  </td>
 </tr>
 </Fragment>)}{!list.isPending&&!list.error&&!list.data?.items.length&&<tr><td colSpan={11}>لا توجد قضايا مطابقة</td></tr>}</tbody></table></div>
 {list.error&&<Notice tone="error">{errorMessage(list.error)}</Notice>}
 <div className="legal-actions"><Button variant="secondary" disabled={page===1} onClick={()=>setPage(p=>p-1)}>السابق</Button><span>{page} / {Math.max(1,Math.ceil((list.data?.total??0)/30))}</span><Button variant="secondary" disabled={page*30>=(list.data?.total??0)} onClick={()=>setPage(p=>p+1)}>التالي</Button></div>
 <p>عدد القضايا: {list.data?.total??"…"}</p>
 {owner&&<Button variant="secondary" onClick={()=>go("tab","unlinked")}>سجلات تحتاج ربطًا</Button>}
 </Card>
 <div className="legal-content" ref={selectedPanel}>
 {caseNew?<Card title="إضافة قضية"><CaseFields value={caseDraft} change={setCaseDraft}/><div className="legal-actions"><Button disabled={busy||!caseDraft.title} onClick={submitCase}>حفظ القضية</Button><Button variant="secondary" onClick={()=>{setCaseNew(false);setCaseEdit(false);}}>إلغاء</Button></div></Card>:
 selected.data?<><Card title={selected.data.record.title}>
 {selected.data.record.needs_review&&<Notice tone="warning">هذا السجل منقول من الجدول العام ويحتاج استكمال بياناته ومراجعتها؛ الأصل محفوظ.</Notice>}
 {caseEdit?<><CaseFields value={caseDraft} change={setCaseDraft} disabled={!canFollowUp}/><div className="legal-actions"><Button disabled={busy||!caseDraft.title} onClick={submitCase}>حفظ</Button><Button variant="secondary" onClick={()=>setCaseEdit(false)}>إلغاء</Button></div></>:
 <><div className="legal-tags"><span>{selected.data.record.case_number||"لم يحدد الرقم"}</span><span>{selected.data.record.agency||"لم تحدد الجهة"}</span><span>{selected.data.record.status==="closed"?"منتهية":selected.data.record.status==="active"?"فعالة":"غير محددة"}</span><span>صورة الملف: {({unknown:"غير محددة",yes:"موجودة",no:"غير موجودة",partial:"ناقصة"} as Record<string,string>)[selected.data.record.file_copy_status]??"غير محددة"}</span></div>
 <div className="legal-tags"><span>النوع: {selected.data.record.case_type||"—"}</span><span>آخر جلسة: {selected.data.record.last_hearing?.slice(0,10)||"—"}</span><span>البداية: {selected.data.record.start_date?.slice(0,10)||"—"}</span><span>الجلسة: {selected.data.record.next_hearing?.slice(0,10)||"—"}</span><span>المرحلة: {selected.data.record.stage||"—"}</span></div>{canonical&&<Notice><Link to={"/legal-cases?case="+canonical.related_case.id} onClick={()=>{setSourceId(null);setCaseEdit(false);setEntryEdit(null);}}>فتح البطاقة المعتمدة: {canonical.related_case.title}</Link></Notice>}
 {profile?.currentStatusDescription&&<p className="legal-preserve">{profile.currentStatusDescription}</p>}
 {profile?.executiveSummary&&<p className="legal-preserve">{profile.executiveSummary}</p>}
 {profile?.lastAction&&<div className="legal-case-profile-row">
  <strong>آخر إجراء{profile.lastAction.date?" · "+profile.lastAction.date:""}</strong>
  <p className="legal-preserve">{profile.lastAction.description}</p>
  {profile.lastAction.sourceRecordIds.map(id=><button type="button" className="legal-case-title-button" key={id} onClick={()=>setSourceId(id)}>المصدر #{id}</button>)}
 </div>}
 {profile?.currentAction&&<div className="legal-case-profile-row"><strong>الإجراء التالي</strong><p className="legal-preserve">{profile.currentAction}</p></div>}
 {profile?.proceedingNumbers?.length?<details className="legal-case-profile-row"><summary>الأرقام الإجرائية</summary>
  <ul>{profile.proceedingNumbers.map((number,index)=><li key={index}>{number.kind} · {number.number}
   {number.sourceRecordIds.map(id=><button type="button" className="legal-case-title-button" key={id} onClick={()=>setSourceId(id)}>المصدر #{id}</button>)}
  </li>)}</ul>
 </details>:null}
 {profile?.organizationalNotes?.length?<details className="legal-case-profile-row"><summary>النواقص والملاحظات</summary><ul>{profile.organizationalNotes.map((note,index)=><li key={index}>{note}</li>)}</ul></details>:null}
 {selected.data.record.summary&&(profile?.executiveSummary
  ?<details className="legal-case-profile-row"><summary>الشرح الأصلي</summary><p className="legal-preserve">{selected.data.record.summary}</p></details>
  :<p className="legal-preserve">{selected.data.record.summary}</p>)}{selected.data.record.drive_folder_url&&<p><a href={selected.data.record.drive_folder_url} rel="noreferrer" target="_blank">فتح مجلد القضية في Google Drive</a></p>}
 {Boolean(selected.data.record.legacy_snapshot)&&<details className="legal-legacy"><summary>البيانات الأصلية المنقولة من الجدول العام</summary><pre>{JSON.stringify(selected.data.record.legacy_snapshot,null,2)}</pre></details>}
 <div className="legal-actions">{editor&&<Button variant="secondary" onClick={()=>{setCaseDraft(caseForm(selected.data!.record));setCaseEdit(true);}}>تعديل بيانات القضية</Button>}
 <Button variant="secondary" onClick={()=>void action(async()=>{const data=await api<unknown>("/legal/cases/"+caseId+"/ai-export");await navigator.clipboard.writeText(JSON.stringify(data,null,2));setNotice("تم نسخ البيانات المترابطة");})}>نسخ ملف القضية للذكاء الاصطناعي</Button></div></>}
 </Card>
 {sourceId!==null&&<div ref={sourcePanel}><Card title={source.data?.record.title??"المصدر #"+sourceId}>
  <Button variant="secondary" onClick={()=>setSourceId(null)}>إغلاق المصدر</Button>
  {source.isPending&&<Notice>جارٍ تحميل المصدر…</Notice>}
  {source.error&&<Notice tone="error">{errorMessage(source.error)}</Notice>}
  {source.data&&<><p className="legal-preserve">{source.data.record.body}</p>
  {source.data.record.content_text&&<details><summary>المحتوى الأصلي</summary><p className="legal-preserve">{source.data.record.content_text}</p></details>}</>}
 </Card></div>}
 <div className="legal-tabs">{[{id:"overview",label:"نظرة عامة"},...kinds,{id:"relations",label:"القضايا المرتبطة"},...(owner?[{id:"access",label:"الصلاحيات"},{id:"unlinked",label:"السجلات القديمة"}]:[])].map(k=><Button key={k.id} variant={tab===k.id?"primary":"secondary"} onClick={()=>{go("tab",k.id);setEntryEdit(null);}}>{k.label}{k.id!=="overview"&&(records.data?.items??[]).filter(r=>r.kind===k.id).length?" ("+(records.data?.items??[]).filter(r=>r.kind===k.id).length+")":""}</Button>)}</div>
 {tab==="overview"?<Card title="محتويات الملف"><div className="legal-overview">{kinds.map(k=><button key={k.id} onClick={()=>go("tab",k.id)}><strong>{k.label}</strong><span>{(records.data?.items??[]).filter(r=>r.kind===k.id).length}</span></button>)}</div></Card>:
 tab==="relations"?<Card title="القضايا المرتبطة">
 {relations.isPending&&<Notice>جارٍ تحميل العلاقات…</Notice>}
 {relations.error&&<Notice tone="error">{errorMessage(relations.error)}</Notice>}
 {relations.data?.items.length===0&&<Notice>لا توجد علاقات ظاهرة لهذه القضية.</Notice>}
 {editor&&relations.data&&<CaseRelationEditor key={caseId} caseId={caseId} existingIds={relations.data.items.map(item=>item.related_case.id)}/>}
 {relations.data?.items.map(item=><article className="legal-entry" key={item.id}>
  <Link to={"/legal-cases?case="+item.related_case.id} onClick={()=>{setSourceId(null);setCaseEdit(false);setEntryEdit(null);}}>{item.related_case.title}</Link>
  <div className="legal-case-profile-row"><strong>{item.relation_type}</strong><p className="legal-preserve">{item.evidence}</p></div>
  {item.source_record_ids.map(id=><button type="button" className="legal-case-title-button" key={id} onClick={()=>setSourceId(id)}>المصدر #{id}</button>)}
 </article>)}
 </Card>:
 tab==="access"&&owner?<Card title="منح صلاحيات القضايا">
 <p>الوصول لك وحدك افتراضيًا. اختر المستخدم الذي تريد تفويضه لهذه القضية تحديدًا. لن يستطيع الاطلاع على القضايا الأخرى دون إذن مستقل.</p>
 <div className="legal-actions">
 <Select label="المستخدم" value={accessUser} onChange={e=>setAccessUser(e.target.value)}>
 <option value="">اختر المستخدم</option>{(people.data?.items??[]).filter(p=>p.id!==user?.id).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
 </Select>
 <Select label="الصلاحية" value={accessRole} onChange={e=>setAccessRole(e.target.value)}>
 <option value="viewer">الاطلاع فقط</option>
 <option value="reporter">الاطلاع وإرسال تقارير</option>
 <option value="editor">الاطلاع والتعديل والمتابعة</option>
 </Select>
 <Button disabled={!accessUser||busy} onClick={()=>void action(async()=>{await api("/legal/cases/"+caseId+"/access",{method:"PUT",body:{userId:Number(accessUser),role:accessRole}});})}>منح أو تعديل الصلاحية</Button>
 </div>
 {(access.data?.items??[]).length===0&&<p>لم تُمنح أي صلاحية لمستخدم آخر في هذه القضية.</p>}
 {(access.data?.items??[]).map(a=><div className="legal-actions" key={a.user_id}><strong>{a.user_name}</strong><span>{({viewer:"اطلاع فقط",reporter:"اطلاع وتقارير",editor:"اطلاع وتعديل"} as Record<string,string>)[a.role]??a.role}</span><Button variant="danger" disabled={busy} onClick={()=>void action(async()=>{await api("/legal/cases/"+caseId+"/access",{method:"PUT",body:{userId:a.user_id,role:null}});})}>إلغاء الصلاحية</Button></div>)}
 </Card>:
 <Card title={tab==="unlinked"?"سجلات قديمة لم تربط بالقضايا":kinds.find(k=>k.id===tab)?.label||"السجلات"}>
 <div className="legal-actions">{((editor||(tab==="report"&&reporter))&&tab!=="unlinked")&&<Button onClick={()=>beginEntry(tab as Kind)}>إضافة سجل</Button>}{tab==="report"&&<span>يسمح بعدة تقارير يوميًا، دون محو ما سبق.</span>}</div>
 {tab==="unlinked"&&owner&&<><Field label="بحث في السجلات التي لم ترتبط بأي قضية" value={unlinkedSearch} onChange={e=>{setUnlinkedSearch(e.target.value);setUnlinkedPage(1);}}/>{all.isPending&&<Notice>جارٍ تحميل السجلات…</Notice>}{all.error&&<Notice tone="error">{errorMessage(all.error)}</Notice>}{all.data&&<p>السجلات غير المرتبطة: {all.data.total} — صفحة {unlinkedPage} من {Math.max(1,Math.ceil(all.data.total/all.data.pageSize))}</p>}</>}
 {entryEditor}
 {(visible.length===0&&!entryEdit&&!all.isPending)&&<Notice>لا توجد سجلات هنا حاليًا.</Notice>}
 {tab==="document"&&caseId>0&&<div className="legal-actions"><Button variant="secondary" onClick={()=>openManual(caseId)}>يحتاج تفريغًا يدويًا في هذه القضية</Button></div>}
 {visible.map(r=><article key={r.id} className="legal-entry"><div className="legal-entry-title"><div><small>#{r.id} · {r.record_date?.slice(0,10)||""}</small><h3>{r.title}</h3>{r.kind==="document"&&r.transcription_status&&<small>حالة التفريغ · {transcriptionLabels[r.transcription_status]}</small>}</div><div className="legal-actions">{editor&&<Button variant="secondary" onClick={()=>beginEntry(r.kind,r)}>تعديل</Button>}<Button variant="secondary" onClick={()=>setFocus(focus===r.id?null:r.id)}>الروابط والمرفقات</Button>{r.kind==="report"&&editor&&<Button variant="secondary" onClick={()=>beginEntry("task",undefined,r.id)}>إضافة مهمة مرتبطة بالتقرير</Button>}</div></div>
 {r.body&&<p className="legal-preserve">{r.body}</p>}
 {Boolean(r.legacy_snapshot)&&<details className="legal-legacy"><summary>جميع حقول السجل الأصلي</summary><pre>{JSON.stringify(r.legacy_snapshot,null,2)}</pre></details>}
 {r.kind==="document"&&<DocumentReviewCard entry={r}/>}
 {r.kind==="document"&&<div className="legal-doc">{r.content_text&&<details><summary>النص الكامل للمستند</summary><p className="legal-preserve">{r.content_text}</p></details>}
 {r.pdf_url&&<a target="_blank" rel="noreferrer" href={r.pdf_url}>رابط PDF</a>}
 {r.drive_file_id&&<span>Drive: {r.drive_file_id}</span>}
 {(r.image_urls??[]).map((url,i)=><a key={url+i} target="_blank" rel="noreferrer" href={url}>صورة {i+1}</a>)}
 </div>}
 {r.kind==="report"&&<p className="legal-meta">المرسل: {r.creator_name||r.created_by} · {new Date(r.created_at).toLocaleString("ar-YE")} · {r.reviewed_at?"اطُّلع عليه":"بانتظار المراجعة"} {owner&&!r.reviewed_at&&<Button variant="secondary" onClick={()=>void action(async()=>{await api("/legal/records/"+r.id+"/review",{method:"POST"});})}>اعتماد الاطلاع</Button>}</p>}
 {r.kind==="task"&&r.content_text&&<p className="legal-preserve">نتيجة الإنجاز ودليلها · {r.content_text}</p>}
 {r.kind==="task"&&<div className="legal-actions"><span>الموعد: {r.due_at?.slice(0,16)||"غير محدد"}</span>
 {r.priority!==undefined&&<span>الأولوية: {r.priority} · {r.source==="manual"?"يدوي":"تلقائي"} · {r.reason}</span>}
 {canFollowUp&&r.priority!==undefined&&<LegalTaskPriorityControl task={r as LegalTaskPriority}/>}
 <Select aria-label={`حالة المهمة ${r.id}`} value={r.status||"pending"} disabled={!owner&&r.assigned_to!==user?.id&&!editor} onChange={e=>void action(async()=>{await api("/legal/records/"+r.id+"/task-status",{method:"POST",body:{status:e.target.value}});})}><option value="pending">مطلوبة</option><option value="working">جارٍ العمل</option><option value="submitted">تم الإبلاغ</option><option value="blocked">متعذرة</option><option value="waiting_human">بانتظار تدخل بشري</option><option value="waiting_source">بانتظار مصدر</option>{canFollowUp&&<option value="verified">تم التحقق</option>}</Select></div>}
 {focus===r.id&&links.data&&<div className="legal-linked"><div>القضايا المرتبطة: {links.data.caseIds.join("، ")||"لا توجد"}</div><div>السجلات المرتبطة: {links.data.linkedIds.map(i=>"#"+i).join("، ")||"لا توجد"}</div>
 {owner&&tab==="unlinked"&&caseId>0&&<Button onClick={()=>void action(async()=>{await api("/legal/records/"+r.id+"/cases",{method:"POST",body:{caseId,linked:true}});})}>ربط بالقضية الحالية</Button>}
 {editor&&<div className="legal-actions"><Field label="رقم سجل للربط" type="number" value={linkNumber} onChange={e=>setLinkNumber(e.target.value)}/><Button disabled={!Number(linkNumber)} onClick={()=>void action(async()=>{await api("/legal/records/"+r.id+"/links",{method:"POST",body:{otherId:Number(linkNumber),linked:true}});setLinkNumber("");})}>ربط</Button></div>}
 {r.kind==="document"&&<><div className="legal-doc-images">{links.data.images.map(img=><a key={img.id} target="_blank" rel="noreferrer" href={"/api/legal/images/"+img.id}><img src={"/api/legal/images/"+img.id} alt={img.filename||"صورة مستند"}/></a>)}</div>
 {editor&&<label>رفع صورة للمستند (حتى 2MB للصورة) <input type="file" accept="image/jpeg,image/png,image/webp" onChange={e=>imageUpload(r.id,e.target.files?.[0])}/></label>}</>}
 </div>}</article>)}
 {tab==="unlinked"&&owner&&all.data&&<div className="legal-actions"><Button variant="secondary" disabled={unlinkedPage<=1} onClick={()=>{setUnlinkedPage(p=>p-1);setFocus(null);}}>السابق</Button><span>{unlinkedPage} / {Math.max(1,Math.ceil(all.data.total/all.data.pageSize))}</span><Button variant="secondary" disabled={unlinkedPage*all.data.pageSize>=all.data.total} onClick={()=>{setUnlinkedPage(p=>p+1);setFocus(null);}}>التالي</Button></div>}
 </Card>}
 </>:<Card title="اختر قضية"><p>اختر قضية من القائمة لعرض سجلاتها ومعطياتها ومستنداتها وتقاريرها.</p></Card>}
 </div></div>}</>}</div>;
}
