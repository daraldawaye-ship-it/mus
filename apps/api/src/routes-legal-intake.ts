import {canManageAllLegalCases} from "./services/legal-followup-notification-scope.ts";
import { Router, raw, type Request } from "express";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { actor, handler, id, parse } from "./http.ts";
import { HttpError, missing } from "./errors.ts";
import { transaction, type Database } from "./db.ts";
import { audit } from "./services/audit.ts";
import { ownerOnly } from "./policies/access.ts";

const limit = 20*1024*1024;
const chunkLength = 48*1024;
const positive = z.number().int().min(1).max(2147483647);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const fields = "id,case_id,assigned_case_id,uploaded_by,filename,mime_type,byte_size,sha256,notes,status,detail,record_ids,revision,created_at,updated_at";
const queueFields = fields.split(",").filter(k=>!["case_id","assigned_case_id","detail","record_ids"].includes(k)).map(k=>"u."+k).join(",");
export const legalIntakeFinishSchema = z.discriminatedUnion("status",[
  z.object({status:z.literal("review"),revision:positive,detail:z.string().trim().min(1).max(1500)}).strict(),
  z.object({status:z.enum(["complete","retained"]),revision:positive,sourceSha256:digest,pageCount:positive.max(150),
    caseId:positive.optional(),recordIds:z.array(positive).min(1).max(150),detail:z.string().trim().min(1).max(1500)}).strict(),
]);

export function legalIntakeMime(bytes:Buffer) {
  if(bytes.length < 8) return null;
  if(bytes.subarray(0,5).toString("ascii")==="%PDF-") return "application/pdf";
  if(bytes[0]===255 && bytes[1]===216 && bytes[2]===255) return "image/jpeg";
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return "image/png";
  if(bytes.length>=16&&bytes.subarray(0,4).toString("ascii")==="RIFF"&&bytes.subarray(8,12).toString("ascii")==="WEBP") return "image/webp";
  return null;
}
function current(req:Request) {
  const user=actor(req);
  if(user.suspended||user.archived||req.auth?.visitorOnly)
    throw new HttpError(403,"legal_intake_forbidden","لا تملك صلاحية رفع مرفقات القضايا");
  return user;
}
async function enabled(db:Database) {
  if((await db.query("SELECT 1 FROM page_settings WHERE page_key='public.legal-cases' AND company_id IS NULL AND enabled=false")).rowCount)
    throw new HttpError(403,"page_disabled","نظام القضايا معطل");
}
async function mayUpload(db:Database,user:ReturnType<typeof current>) {
  return await canManageAllLegalCases(db,user) || !!(await db.query("SELECT 1 FROM legal_case_access WHERE user_id=$1 AND role='editor' LIMIT 1",[user.id])).rowCount;
}
async function requireUpload(db:Database,user:ReturnType<typeof current>,caseId:number|null) {
  if(caseId!==null) return editable(db,user,caseId);
  if(!await mayUpload(db,user))throw new HttpError(403,"legal_intake_forbidden","رفع المرفقات متاح للمالك ومحرري القضايا فقط");
}
function uploadNotes(req:Request) {
  try {
    const value=decodeURIComponent(req.get("x-legal-notes")??"").replace(/\r\n?/g,"\n").trim();
    return parse(z.string().max(500).regex(/^[^\u0000-\u0008\u000b-\u001f\u007f]*$/u),value);
  } catch { throw new HttpError(400,"invalid_intake_notes","اكتب ملاحظات لا تتجاوز 500 حرف"); }
}
async function editable(db:Database,user:ReturnType<typeof current>,caseId:number) {
  if(!(await db.query("SELECT 1 FROM legal_cases c WHERE c.id=$1 AND ($2::boolean OR EXISTS (SELECT 1 FROM legal_case_access a WHERE a.case_id=c.id AND a.user_id=$3 AND a.role='editor'))",[caseId,await canManageAllLegalCases(db,user),user.id])).rowCount)
    throw new HttpError(403,"legal_intake_forbidden","الرفع متاح فقط لمن يملك تحرير هذه القضية");
}
function fileName(req:Request) {
  try {
    const value=decodeURIComponent(req.get("x-legal-filename")??"").trim();
    return parse(z.string().min(1).max(240).regex(/^[^\u0000-\u001f\u007f/\\]+$/u),value);
  } catch { throw new HttpError(400,"invalid_filename","اسم المرفق غير صالح"); }
}

export function legalIntakeRoutes(pool:Pool) {
  const router=Router();
  router.get("/legal/intake",handler(async(req,res)=>{
    const user=current(req);await enabled(pool);
    const query=parse(z.object({after:z.coerce.number().int().min(0).default(0),pending:z.enum(["true","false"]).optional()}).strict(),req.query);
    const [canUpload,uploads]=await Promise.all([
      mayUpload(pool,user),
      pool.query(`SELECT ${queueFields},
          CASE WHEN v.visible THEN c.id END AS case_id,
          CASE WHEN v.visible THEN c.title END AS case_title,
          CASE WHEN v.visible THEN u.detail ELSE '' END AS detail,
          CASE WHEN v.visible THEN u.record_ids ELSE '{}'::integer[] END AS record_ids
        FROM legal_intake_uploads u LEFT JOIN legal_cases c ON c.id=COALESCE(u.case_id,u.assigned_case_id)
        CROSS JOIN LATERAL (SELECT ($1::boolean OR EXISTS (SELECT 1 FROM legal_case_access a WHERE a.case_id=c.id AND a.user_id=$2 AND a.role='editor')) AS visible) v
        WHERE ($1::boolean OR u.uploaded_by=$2)
          AND (NOT $3::boolean OR u.status IN ('pending','review')) AND ($4::int=0 OR u.id<$4)
        ORDER BY u.id DESC LIMIT 30`,[user.owner,user.id,query.pending==="true",query.after]),
    ]);
    res.set("Cache-Control","no-store").json({canUpload,items:uploads.rows});
  }));
  const uploadTarget=(req:Request)=>req.params.caseId===undefined?null:id(req.params.caseId);
  router.post(["/legal/intake","/legal/cases/:caseId/intake-upload"],(req,res,next)=>{
    Promise.resolve().then(async()=>{const user=current(req);await enabled(pool);await requireUpload(pool,user,uploadTarget(req));}).then(()=>next(),next);
  },raw({type:"application/octet-stream",limit,inflate:false}),handler(async(req,res)=>{
    const user=current(req),caseId=uploadTarget(req),name=fileName(req),notes=uploadNotes(req),bytes:unknown=req.body;
    if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>limit)
      throw new HttpError(400,"invalid_intake_file","اختر ملفًا حتى 20 ميجابايت");
    const mime=legalIntakeMime(bytes);
    if(!mime)throw new HttpError(400,"invalid_intake_type","يُقبل PDF أو صورة JPG أو PNG أو WebP فقط");
    const sha=createHash("sha256").update(bytes).digest("hex");
    const item=await transaction(pool,async db=>{
      await requireUpload(db,user,caseId);
      await db.query("SELECT pg_advisory_xact_lock(1124021,$1)",[user.id]);
      const existing=(await db.query(`SELECT ${fields} FROM legal_intake_uploads WHERE case_id IS NOT DISTINCT FROM $1::int AND uploaded_by=$2 AND sha256=$3 AND ($1::int IS NOT NULL OR notes=$4)`,[caseId,user.id,sha,notes])).rows[0];
      if(existing)return existing;
      const cap=await db.query("SELECT COALESCE(SUM(byte_size),0) AS bytes FROM legal_intake_uploads WHERE uploaded_by=$1 AND status IN ('pending','review')",[user.id]);
      if(Number(cap.rows[0].bytes)+bytes.length>64*1024*1024)
        throw new HttpError(409,"legal_intake_full","تعالج المرفقات التي رفعتها قبل إضافة ملفات أخرى؛ قائمة الانتظار ممتلئة");
      return (await db.query(`INSERT INTO legal_intake_uploads (case_id,uploaded_by,filename,mime_type,content_bytes,byte_size,sha256,notes)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${fields}`,[caseId,user.id,name,mime,bytes,bytes.length,sha,notes])).rows[0];
    });
    const {assigned_case_id:_assigned,detail:_detail,record_ids:_records,...receipt}=item;
    res.set("Cache-Control","no-store").status(201).json({item:receipt});
  }));
  router.get("/legal/intake/:uploadId/chunk",handler(async(req,res)=>{
    ownerOnly(current(req));await enabled(pool);
    const key=id(req.params.uploadId);
    const offset=parse(z.coerce.number().int().min(0).max(limit),req.query.offset??0);
    const row=(await pool.query("SELECT byte_size,sha256,substring(content_bytes FROM $2::int+1 FOR $3::int) AS data FROM legal_intake_uploads WHERE id=$1",[key,offset,chunkLength])).rows[0];
    if(!row||!row.data||offset>=row.byte_size)missing();
    const next=offset+row.data.length;
    res.set("Cache-Control","no-store").json({offset,nextOffset:next<row.byte_size?next:null,total:row.byte_size,sha256:row.sha256,base64:row.data.toString("base64")});
  }));
  router.post("/legal/intake/:uploadId/finish",handler(async(req,res)=>{
    const user=current(req);ownerOnly(user);await enabled(pool);
    const key=id(req.params.uploadId),input=parse(legalIntakeFinishSchema,req.body);
    const item=await transaction(pool,async db=>{
      const old=(await db.query(`SELECT ${fields} FROM legal_intake_uploads WHERE id=$1 FOR UPDATE`,[key])).rows[0];
      if(!old)missing();
      if(old.revision!==input.revision||!["pending","review"].includes(old.status))
        throw new HttpError(409,"intake_changed","تغيرت متابعة المرفق؛ أعد قراءته أولًا");
      let recordIds:number[]=[];
      let resolvedCase:number|null=old.case_id??old.assigned_case_id;
      if(input.status!=="review"){
        if(input.caseId&&resolvedCase!==null&&input.caseId!==resolvedCase)
          throw new HttpError(409,"intake_case_conflict","القضية المقترحة لا تطابق القضية المحفوظة للمرفق");
        resolvedCase=resolvedCase??input.caseId??null;
        if(resolvedCase===null)throw new HttpError(400,"intake_case_required","حدد القضية من المستند قبل إنهاء المعالجة");
        recordIds=input.recordIds;
        if(input.sourceSha256!==old.sha256||recordIds.length!==input.pageCount||new Set(recordIds).size!==recordIds.length||
            (old.mime_type!=="application/pdf"&&input.pageCount!==1))
          throw new HttpError(400,"intake_pages","عدد صفحات الأرشيف أو بصمة الأصل غير مطابقين");
        const proof=await db.query(`SELECT r.id,r.document_review->>'sourcePage' AS page,
           r.document_review->>'automationWorkStatus' AS automation,r.document_review->>'manualWorkStatus' AS manual,
           (length(trim(r.body))>0 AND length(trim(r.content_text))>0) AS processed,
           EXISTS (SELECT 1 FROM legal_document_images i WHERE i.record_id=r.id) AS imaged
          FROM legal_records r JOIN legal_record_cases c ON c.record_id=r.id AND c.case_id=$1
          WHERE r.id=ANY($2::int[]) AND r.kind='document' AND r.source_issuer=$3
          ORDER BY r.id FOR SHARE OF r`,[resolvedCase,recordIds,"رفع مرفقات القضايا #"+key]);
        const pages=proof.rows.map(x=>Number(x.page)).sort((a,b)=>a-b);
        if(pages.length!==input.pageCount||pages.some((p,i)=>p!==i+1)||
          proof.rows.some(x=>!x.imaged||(input.status==="complete"&&(!x.processed||x.automation!=="completed"||x.manual!=="none"))))
          throw new HttpError(409,"intake_evidence_required","تحقق من حفظ صور جميع الصفحات وتفريغها ونتيجة مراجعتها قبل حذف النسخة المؤقتة");
      }
      const saved=(await db.query(`UPDATE legal_intake_uploads SET status=$2,detail=$3,record_ids=$4,
        content_bytes=CASE WHEN $2='complete' THEN NULL ELSE content_bytes END,assigned_case_id=CASE WHEN case_id IS NULL THEN $5::int ELSE assigned_case_id END,revision=revision+1,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING ${fields}`,[key,input.status,input.detail,recordIds,resolvedCase])).rows[0];
      await audit(db,user,"legal.update","legalIntake",key,{status:old.status},{status:saved.status,caseId:resolvedCase,recordIds});
      return saved;
    });
    res.set("Cache-Control","no-store").json({item});
  }));
  return router;
}
