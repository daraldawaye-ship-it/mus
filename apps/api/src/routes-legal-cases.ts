import { legalTaskState } from "../../../packages/contracts/src/legal-task-state.ts";
import { Router } from "express";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { transaction, type Database } from "./db.ts";
import { actor, handler, id, parse } from "./http.ts";
import { currentActor, ownerOnly } from "./policies/access.ts";
import { HttpError, missing } from "./errors.ts";
import { audit } from "./services/audit.ts";
import { canManageAllLegalCases, hasLegalFollowup, readLegalPriorityReport } from "./services/legal-followup-notification-scope.ts";
import type { User } from "../../../packages/contracts/src/index.ts";
import {
  legalCaseOrganizationPatchSchema, legalCaseRelationSchema, legalCaseProfileSourceIds,
} from "../../../packages/contracts/src/legal-case-organization.ts";
import { calculateLegalTaskPriority, compareLegalTasks, type TaskPriorityInput } from "./legal-task-priority.ts";

type LegalTaskRow = QueryResultRow & TaskPriorityInput & {
  id:number;kind:string;sort_order:number;
};

import { transcriptionStates, type TranscriptionState } from "../../../packages/contracts/src/legal-transcription.ts";

const positive = z.number().int().positive().max(2147483647);
const legalTranscriptionBatchSchema=z.object({entries:z.array(z.object({id:positive,revision:positive,state:z.enum(transcriptionStates),file:z.boolean()}).strict()).min(1).max(3000)}).strict();
const legalTaskCommentSchema=z.object({body:z.string().trim().min(1).max(2000)}).strict();
const legalTaskPrioritySchema=z.object({
  priority:z.number().int().min(1).max(10).nullable(),
  revision:positive,
  reason:z.string().trim().max(2000).default(""),
}).strict();
const date = z.iso.date().nullable();
const httpsUrl = z.union([z.literal(""), z.url().refine(value => /^https:\/\//i.test(value), "الرابط يجب أن يكون HTTPS")]);
const caseSchema = z.object({
  title: z.string().trim().min(1).max(250),
  caseNumber: z.string().trim().max(120).default(""),
  agency: z.string().trim().max(250).default(""),
  driveFolderId: z.string().max(200).default(""),
  driveFolderUrl: httpsUrl.default(""),
  stage: z.string().trim().max(120).default(""),
  status: z.enum(["active","closed","unknown"]).default("active"),
  fileCopyStatus: z.enum(["unknown","yes","no","partial"]).default("unknown"),
  startDate: date.default(null),
  nextHearing: date.default(null),
  caseType: z.string().trim().max(120).optional(),
  lastHearing: date.optional(),
  priority: z.number().int().min(0).max(10).default(0),
  summary: z.string().max(100000).default(""),
}).strict();
import { documentImageStates, documentImageTransferStates, documentPriorities, documentAutomationWorkStatuses, documentManualWorkStatuses, hasPendingManualTranscription } from "../../../packages/contracts/src/legal-document-review.ts";

import { automationWorkStateSql, manualWorkStateSql, pendingManualTranscriptionSql, preserveDocumentWorkStatuses } from "./services/legal-document-work-status.ts";

export const legalDocumentWorkStatusSchema=z.object({
  revision:positive,
  automationWorkStatus:z.enum(documentAutomationWorkStatuses).optional(),
  manualWorkStatus:z.enum(documentManualWorkStatuses).optional(),
}).strict().refine(v=>v.automationWorkStatus!==undefined||v.manualWorkStatus!==undefined,"حدد حالة واحدة على الأقل");

const bulkWorkIds=z.array(positive).min(1).max(3000).refine(ids=>new Set(ids).size===ids.length,"لا تكرر رقم المستند");
export const legalAutomationWorkBulkSchema=z.discriminatedUnion("mode",[
  z.object({mode:z.literal("preview"),ids:bulkWorkIds}).strict(),
  z.object({mode:z.literal("execute"),ids:bulkWorkIds,previewDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
]);

const imageTransferReviewSchema=z.object({
  state:z.enum(["needs-transfer","covered","partial","not-applicable","unknown"]),
  evidence:z.string().trim().max(2000),
}).strict().refine(v=>v.state==="unknown"||v.evidence.length>0,"اذكر دليل التغطية أو سبب التصنيف");
export const legalDocumentImageTransferSchema=z.object({revision:positive,imageTransferReview:imageTransferReviewSchema}).strict();

const documentReviewSchema=z.object({
  imageTransferReview:imageTransferReviewSchema.optional(),
  automationWorkStatus:z.enum(documentAutomationWorkStatuses).optional(),
  manualWorkStatus:z.enum(documentManualWorkStatuses).optional(),
  documentTitle:z.string().trim().min(1).max(300).optional(),
  sourceFilename:z.string().trim().min(1).max(250).optional(),
  sourcePage:z.number().int().min(1).max(1000000).optional(),
  sourceUrl:httpsUrl.optional(),
  keywords:z.array(z.string().trim().min(1).max(80)).max(32).optional(),
  evidenceSummary:z.string().trim().max(4000).optional(),
  missingPassage:z.string().trim().max(4000).optional(),
  nextAction:z.string().trim().max(4000).optional(),
  priority:z.enum(documentPriorities).optional(),
  manualTranscription:z.boolean().optional(),
  importanceScore:z.number().int().min(1).max(10).optional(),
  hearingDate:z.iso.date().optional(),
  hearingGroup:z.string().trim().min(1).max(180).optional(),
  canonicalRecordId:z.number().int().min(1).max(2147483647).optional(),
  verifiedOn:z.iso.date().optional(),
}).strict().refine(v=>!v.manualTranscription||((v.importanceScore!==undefined||v.priority==="high")&&!!v.missingPassage),"يلزم تقييم أهمية النقص وتحديد موضعه لإضافته إلى التفريغ اليدوي");

const kindSchema = z.enum(["fact","document","event","explanation","task","report","hearing","instruction"]);
const recordSchema = z.object({
  kind: kindSchema,
  transcriptionStatus:z.enum(transcriptionStates).optional(),
  transcriptionFile:z.boolean().optional(),
  documentReview:documentReviewSchema.nullable().optional(),
  title: z.string().trim().min(1).max(300),
  body: z.string().max(250000).default(""),
  contentText: z.string().max(1000000).default(""),
  imageUrls: z.array(httpsUrl).max(50).default([]),
  pdfUrl: httpsUrl.default(""),
  driveFileId: z.string().max(200).default(""),
  driveFolderId: z.string().max(200).default(""),
  driveFolderUrl: httpsUrl.default(""),
  sourceIssuer: z.string().max(500).default(""),
  documentNumber: z.string().max(150).default(""),
  recordDate: date.default(null),
  dueAt: z.iso.datetime({offset:true}).nullable().default(null),
  sortOrder: z.number().int().min(0).max(1000000).default(0),
  status: z.string().trim().max(40).default(""),
  assignedTo: positive.nullable().default(null),
  caseIds: z.array(positive).max(100).default([]),
}).strict();
const legalCaseUpdateSchema = caseSchema.extend({revision:positive});
const legalCaseAccessSchema = z.object({
  userId:positive,
  role:z.enum(["viewer","reporter","editor"]).nullable(),
}).strict();
const legalRecordUpdateSchema = recordSchema.omit({caseIds:true}).extend({revision:positive});
const legalRecordCaseSchema = z.object({caseId:positive,linked:z.boolean()}).strict();
const legalRecordLinkSchema = z.object({otherId:positive,linked:z.boolean()}).strict();
const legalRecordTaskStatusSchema = z.object({
  status:z.enum(["pending","working","submitted","verified","blocked","waiting_human","waiting_source"]),
}).strict();
async function validateTaskVerification(db:Database,user:User,kind:string,status:string,previous:string|null,outcome:string) {
  if(kind!=="task" || status!=="verified" || previous===status)return;
  if(!await canManageAllLegalCases(db,user))ownerOnly(user);
  if(!outcome.trim())throw new HttpError(400,"missing_outcome","اكتب نتيجة الإنجاز ودليلها في المهمة قبل اعتمادها");
}
const legalRecordImageSchema = z.object({
  filename:z.string().max(250).default(""),
  dataUrl:z.string().min(30).max(3000000),
}).strict();
const legalImageMatchSchema=z.object({expectedSha256:z.string().regex(/^[0-9a-fA-F]{64}$/)}).strict();
const legalRecordImageReplaceSchema=legalRecordImageSchema.extend({
  filename:z.string().max(250).optional(),
  ...legalImageMatchSchema.shape,
});
function decodeLegalImage(dataUrl:string) {
  const match=/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if(!match) throw new HttpError(400,"invalid_image","صيغة صورة غير صالحة");
  const image=Buffer.from(match[2],"base64"),mime="image/"+match[1];
  const valid=mime==="image/png"?image.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):mime==="image/jpeg"?image[0]===255&&image[1]===216:image.subarray(0,4).toString()==="RIFF"&&image.subarray(8,12).toString()==="WEBP";
  if(!valid||!image.length||image.length>2097152) throw new HttpError(400,"invalid_image","الصورة كبيرة أو غير صالحة؛ الحد 2 ميجابايت");
  return {image,mime};
}
const legalImageMetadata=(row:QueryResultRow)=>({
  id:row.id,sha256:createHash("sha256").update(row.image_bytes).digest("hex"),
  bytes:row.image_bytes.length,mimeType:row.mime_type,filename:row.filename,
});
export const mcpBodySchemas = {
  caseSchema,
  legalCaseOrganizationPatchSchema,
  legalCaseRelationSchema,
  legalCaseUpdateSchema,
  legalCaseAccessSchema,
  recordSchema,
  legalTranscriptionBatchSchema,
  legalRecordUpdateSchema,
  legalRecordCaseSchema,
  legalRecordLinkSchema,
  legalRecordTaskStatusSchema,
  legalRecordImageSchema,
  legalRecordImageReplaceSchema,
  legalImageMatchSchema,
  legalTaskPrioritySchema,
  legalTaskCommentSchema,
};
// This action intentionally reads no body; keep that explicit in the catalog
// without adding a different validator or workflow to the existing API route.
export const mcpBodylessOperations = ["POST /legal/records/:id/review"];
const caseColumns = [
  "title","case_number","agency","drive_folder_id","drive_folder_url","stage","status","file_copy_status",
  "start_date","next_hearing","priority","summary","case_type","last_hearing",
] as const;
const caseValues = (v:z.infer<typeof caseSchema>)=>[
  v.title,v.caseNumber,v.agency,v.driveFolderId,v.driveFolderUrl,v.stage,v.status,v.fileCopyStatus,
  v.startDate,v.nextHearing,v.priority,v.summary,v.caseType??"",v.lastHearing??null,
];
const recordColumns = [
  "kind","title","body","content_text","image_urls","pdf_url",
  "drive_file_id","drive_folder_id","drive_folder_url","source_issuer",
  "document_number","record_date","due_at","sort_order","status","assigned_to",
] as const;
const recordValues = (v:z.infer<typeof recordSchema>)=>[
  v.kind,v.title,v.body,v.contentText,JSON.stringify(v.imageUrls),v.pdfUrl,
  v.driveFileId,v.driveFolderId,v.driveFolderUrl,v.sourceIssuer,
  v.documentNumber,v.recordDate,v.dueAt,v.sortOrder,v.status,v.assignedTo,
];
const number = (value:unknown)=>id(typeof value==="string"?value:"");
const userRoleRank:Record<string,number>={viewer:1,reporter:2,editor:3,owner:4};
async function level(db:Database,user:User,caseId:number) {
  if(user.owner) return "owner";
  if(user.suspended||user.archived) return "";
  if(await hasLegalFollowup(db,user)) return "editor";
  const row=await db.query("SELECT role FROM legal_case_access WHERE case_id=$1 AND user_id=$2",[caseId,user.id]);
  return (row.rows[0]?.role ?? "") as string;
}
async function canCase(db:Database,user:User,caseId:number,min:"viewer"|"reporter"|"editor"="viewer") {
  const exists=await db.query("SELECT id FROM legal_cases WHERE id=$1",[caseId]);
  if(!exists.rows.length) missing();
  const role=await level(db,user,caseId);
  if((userRoleRank[role]??0)<userRoleRank[min]) throw new HttpError(403,"legal_forbidden","لا تملك صلاحية هذه القضية");
}
async function caseRelations(db:Database,user:User,caseId:number) {
    const rows=await db.query(`SELECT relation.*,
        json_build_object('id',other.id,'title',other.title,'case_number',other.case_number,
          'case_type',other.case_type,'agency',other.agency,'status',other.status) AS related_case
      FROM legal_case_relations relation
      JOIN legal_cases other ON other.id=CASE WHEN relation.first_case_id=$1
        THEN relation.second_case_id ELSE relation.first_case_id END
      WHERE (relation.first_case_id=$1 OR relation.second_case_id=$1)
        AND ($2::boolean OR EXISTS(SELECT 1 FROM legal_case_access a
          WHERE a.case_id=other.id AND a.user_id=$3))
      ORDER BY other.title,other.id`,[caseId,await canManageAllLegalCases(db,user),user.id]);
  return rows.rows;
}
async function recordCases(db:Database,recordId:number) {
  const rows=await db.query("SELECT case_id FROM legal_record_cases WHERE record_id=$1 ORDER BY case_id",[recordId]);
  return rows.rows.map(r=>r.case_id as number);
}
async function canRecord(db:Database,user:User,recordId:number,min:"viewer"|"reporter"|"editor"="viewer") {
  const exists=await db.query("SELECT id,kind FROM legal_records WHERE id=$1",[recordId]);
  if(!exists.rows.length) missing();
  if(user.owner) return;
  const cases=await recordCases(db,recordId);
  if(await hasLegalFollowup(db,user)&&(cases.length||exists.rows[0].kind==="task")) return;
  if(!cases.length) throw new HttpError(403,"legal_forbidden","السجلات غير المرتبطة خاصة بالمالك");
  for(const caseId of cases) await canCase(db,user,caseId,min);
}
async function requireCases(db:Database,user:User,ids:number[],role:"reporter"|"editor") {
  if(new Set(ids).size!==ids.length) throw new HttpError(400,"duplicate","لا تكرر القضية");
  if(!ids.length && !user.owner) throw new HttpError(403,"legal_forbidden","حدد قضية مصرحًا لك بها");
  for(const caseId of ids) await canCase(db,user,caseId,role);
}
async function validateOrganizationSourceRecords(db:Database,user:User,ids:number[]) {
  if(!ids.length) return;
  const sources=await db.query(`SELECT r.id FROM legal_records r
    WHERE r.id=ANY($1::int[]) AND ($2::boolean OR (
      EXISTS(SELECT 1 FROM legal_record_cases rc WHERE rc.record_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM legal_record_cases rc WHERE rc.record_id=r.id
        AND NOT EXISTS(SELECT 1 FROM legal_case_access a WHERE a.case_id=rc.case_id AND a.user_id=$3))
    ))`,[ids,await canManageAllLegalCases(db,user),user.id]);
  if(sources.rows.length!==ids.length)
    throw new HttpError(400,"invalid_source","اختر سجلات مصدر موجودة ومصرحًا لك بقراءتها");
}
// The referring record grants no new access to the canonical record or image.
const documentImageJoin=(owner:string,user:string)=>`
LEFT JOIN LATERAL (
  SELECT i.id FROM legal_document_images i WHERE r.kind='document' AND i.record_id=r.id ORDER BY i.id LIMIT 1
) local_image ON true
LEFT JOIN LATERAL (
  SELECT i.id FROM legal_records original
  JOIN legal_document_images i ON i.record_id=original.id
  WHERE r.kind='document' AND local_image.id IS NULL
    AND original.id=(r.document_review->>'canonicalRecordId')::int
    AND original.kind='document'
    AND EXISTS (SELECT 1 FROM legal_record_links l WHERE l.first_record_id=LEAST(r.id,original.id) AND l.second_record_id=GREATEST(r.id,original.id))
    AND (${owner}::boolean OR (
      EXISTS (SELECT 1 FROM legal_record_cases rc WHERE rc.record_id=original.id)
      AND NOT EXISTS (
        SELECT 1 FROM legal_record_cases rc WHERE rc.record_id=original.id
          AND NOT EXISTS (SELECT 1 FROM legal_case_access a WHERE a.case_id=rc.case_id AND a.user_id=${user})
      )
    ))
  ORDER BY i.id LIMIT 1
) canonical_image ON true`;
const documentImageState=`CASE
  WHEN r.kind<>'document' THEN NULL
  WHEN local_image.id IS NOT NULL THEN 'internal'
  WHEN canonical_image.id IS NOT NULL THEN 'canonical'
  WHEN r.document_review->'imageTransferReview'->>'state'='unknown' THEN 'unverified'
  WHEN r.drive_file_id<>'' OR r.pdf_url<>'' OR COALESCE(r.document_review->>'sourceUrl','')<>'' OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(r.image_urls) AS href(value) WHERE href.value<>'')
    THEN 'external'
  ELSE 'unverified' END`;
const documentImageTransferState=`CASE WHEN r.kind<>'document' THEN NULL WHEN local_image.id IS NOT NULL OR canonical_image.id IS NOT NULL THEN 'attached' ELSE COALESCE(r.document_review->'imageTransferReview'->>'state','unknown') END`;
const documentViewColumns=`${documentImageTransferState} AS document_image_transfer_state,
${documentImageState} AS document_image_state,
COALESCE(local_image.id, canonical_image.id) AS document_image_id,
CASE WHEN r.kind='document' THEN ARRAY(SELECT rc.case_id FROM legal_record_cases rc WHERE rc.record_id=r.id ORDER BY rc.case_id) END AS document_case_ids`;

async function validateDocumentReview(db:Database,user:User,input:z.infer<typeof recordSchema>,recordId?:number) {
  if(!input.documentReview) return;
  if(input.kind!=="document") throw new HttpError(400,"invalid_kind","بيانات المستند لسجلات المستندات فقط");
  const original=input.documentReview.canonicalRecordId;
  if(original===undefined) return;
  if(recordId===undefined || original===recordId) throw new HttpError(400,"invalid_reference","اربط سجل الأصل بعد حفظ الوثيقة");
  await canRecord(db,user,original);
  const linked=await db.query(`SELECT 1 FROM legal_record_links l JOIN legal_records original ON original.id=$3
    WHERE l.first_record_id=$1 AND l.second_record_id=$2 AND original.kind='document'`,
    [Math.min(recordId,original),Math.max(recordId,original),original]);
  if(!linked.rows.length) throw new HttpError(400,"invalid_reference","حدّد سجل أصل مرتبطًا بهذه الوثيقة");
}

const forbidIfDisabled=async(db:Database)=>{
  const disabled=await db.query("SELECT 1 FROM page_settings WHERE page_key='public.legal-cases' AND company_id IS NULL AND enabled=false");
  if(disabled.rowCount) throw new HttpError(403,"page_disabled","نظام القضايا معطل");
};
const getRecord=async(db:Database,recordId:number)=>{
  const row=(await db.query("SELECT * FROM legal_records WHERE id=$1",[recordId])).rows[0];
  if(!row) missing();
  return row;
};
const followupStatementSource="بيانات متابعة القضايا";
const followupStatementArchivedStatus="مؤرشف";
export const legalFollowupStatementSchema=z.object({
  type:z.enum(["update","request"]),body:z.string().trim().min(1).max(4000),
  requestId:z.string().uuid(),
}).strict();
async function statementEditor(db:Database,user:User){
  return await canManageAllLegalCases(db,user)||(!user.suspended&&!user.archived&&!!(await db.query(
    "SELECT 1 FROM legal_case_access WHERE user_id=$1 AND role='editor' LIMIT 1",[user.id],
  )).rowCount);
}
export function legalCaseRoutes(pool:Pool):Router {
  const router=Router();
  router.get("/legal/followup-report",handler(async(req,res)=>{
    const user=await currentActor(pool,actor(req),false);
    await forbidIfDisabled(pool);
    if(req.auth?.visitorOnly||!await canManageAllLegalCases(pool,user))
      throw new HttpError(403,"legal_forbidden","تقرير الأولويات للمالك ومتابعي القضايا");
    res.set("Cache-Control","private, no-store").json({report:await readLegalPriorityReport(pool)});
  }));
  router.get("/legal/statements",handler(async(req,res)=>{
    const user=await currentActor(pool,actor(req),false);await forbidIfDisabled(pool);
    const canWrite=await statementEditor(pool,user);
    if(req.query.access==="true"){res.set("Cache-Control","private, no-store").json({canWrite,canFollowUp:await canManageAllLegalCases(pool,user)});return;}
    if(!canWrite)throw new HttpError(403,"legal_forbidden","إضافة البيانات لمحرري القضايا فقط");
    const result=await pool.query(
      `SELECT r.id,r.title,r.body,r.created_at,u.display_name AS author_name
        FROM legal_records r JOIN users u ON u.id=r.created_by
        WHERE r.kind='report' AND r.source_issuer=$1 AND ($2::boolean OR r.created_by=$3)
          AND r.status IS DISTINCT FROM $4
        ORDER BY r.id DESC LIMIT 15`,[followupStatementSource,await canManageAllLegalCases(pool,user),user.id,followupStatementArchivedStatus]);
    res.set("Cache-Control","private, no-store").json({items:result.rows});
  }));
  router.post("/legal/statements",handler(async(req,res)=>{
    const input=parse(legalFollowupStatementSchema,req.body);
    const item=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));await forbidIfDisabled(db);
      if(!await statementEditor(db,user))throw new HttpError(403,"legal_forbidden","إضافة البيانات لمحرري القضايا فقط");
      await db.query("SELECT pg_advisory_xact_lock(1124022,$1)",[user.id]);
      // Include archived rows in the retry lookup so an old request cannot recreate one.
      const prior=(await db.query(
        `SELECT id,title,body,created_at FROM legal_records WHERE kind='report' AND source_issuer=$1 AND created_by=$2 AND document_number=$3`,
        [followupStatementSource,user.id,input.requestId])).rows[0];
      const title=input.type==="request"?"طلب متابعة":"بيان مستجد";
      if(prior){
        if(prior.title!==title||prior.body!==input.body) throw new HttpError(409,"statement_changed","هذا البيان محفوظ بنص مختلف");
        return {...prior,author_name:user.displayName};
      }
      const cols=[...recordColumns,"created_by","updated_by"];
      const values=[...recordValues({
        kind:"report",title,body:input.body,contentText:"",imageUrls:[],pdfUrl:"",driveFileId:"",driveFolderId:"",driveFolderUrl:"",
        sourceIssuer:followupStatementSource,documentNumber:input.requestId,recordDate:new Date(Date.now()+3*60*60*1000).toISOString().slice(0,10),dueAt:null,sortOrder:0,status:"وارد للمتابعة",assignedTo:null,caseIds:[],
      }),user.id,user.id];
      const next=(await db.query("INSERT INTO legal_records("+cols.join(",")+") VALUES("+values.map((_,i)=>"$"+(i+1)).join(",")+") RETURNING id,title,body,created_at",values)).rows[0];
      await audit(db,user,"legal.create","legalRecord",next.id,null,{kind:"report",sourceIssuer:followupStatementSource,title});
      return {...next,author_name:user.displayName};
    });
    res.set("Cache-Control","private, no-store").status(201).json({item});
  }));
  router.get("/legal/followup-inputs",handler(async(req,res)=>{
    const user=await currentActor(pool,actor(req),false);ownerOnly(user);await forbidIfDisabled(pool);
    const q=parse(z.object({
      since:z.string().datetime({offset:true}),until:z.string().datetime({offset:true}),
      page:z.coerce.number().int().min(1).max(1000).default(1),
    }).strict(),req.query);
    if(Date.parse(q.since)>=Date.parse(q.until))throw new HttpError(400,"invalid_dates","فترة المتابعة غير صالحة");
    const {rows}=await pool.query(
      `WITH changes AS (
        SELECT CASE WHEN r.kind='fact' THEN 'fact' ELSE 'statement' END AS kind,r.id::text AS id,
          r.id AS record_id,r.title,r.body,r.updated_at AS occurred_at,r.updated_by AS user_id
          FROM legal_records r WHERE (r.kind='fact' OR
            (r.kind='report' AND r.source_issuer=$1 AND r.status IS DISTINCT FROM $5))
           AND r.updated_at>$2::timestamptz AND r.updated_at<=$3::timestamptz
        UNION ALL
        SELECT 'taskComment',c.id::text,t.id,t.title,c.body,c.created_at,c.user_id
          FROM legal_task_comments c JOIN legal_records t ON t.id=c.task_id AND t.kind='task'
         WHERE c.created_at>$2::timestamptz AND c.created_at<=$3::timestamptz
      )
      SELECT x.*,u.display_name AS author_name,
        ARRAY(SELECT c.case_id FROM legal_record_cases c WHERE c.record_id=x.record_id ORDER BY c.case_id) AS case_ids
        FROM changes x JOIN users u ON u.id=x.user_id
        ORDER BY x.occurred_at,x.kind,x.id LIMIT 51 OFFSET $4`,
      [followupStatementSource,q.since,q.until,(q.page-1)*50,followupStatementArchivedStatus],
    );
    res.set("Cache-Control","private, no-store").json({items:rows.slice(0,50),nextPage:rows.length>50?q.page+1:null});
  }));
  router.get("/legal/overview",handler(async(req,res)=>{
    const user=actor(req);
    const [cases,records]=await Promise.all([
      pool.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE status='active')::int AS active,count(*) FILTER(WHERE needs_review)::int AS needs_review FROM legal_cases c WHERE $1 OR EXISTS(SELECT 1 FROM legal_case_access a WHERE a.case_id=c.id AND a.user_id=$2)",[await canManageAllLegalCases(pool,user),user.id]),
      pool.query("SELECT kind,count(*)::int AS total FROM legal_records r WHERE $1 OR EXISTS(SELECT 1 FROM legal_record_cases rc JOIN legal_case_access a ON a.case_id=rc.case_id AND a.user_id=$2 WHERE rc.record_id=r.id) GROUP BY kind",[await canManageAllLegalCases(pool,user),user.id]),
    ]);
    res.json({cases:cases.rows[0],records:records.rows});
  }));
  router.get("/legal/transcription-summary",handler(async(req,res)=>{
    const user=actor(req);
    const result=await pool.query(`SELECT r.transcription_status AS state,count(*)::int AS amount
      FROM legal_records r WHERE r.transcription_file AND ($1::boolean OR (
        EXISTS(SELECT 1 FROM legal_record_cases rc JOIN legal_case_access a ON a.case_id=rc.case_id AND a.user_id=$2 WHERE rc.record_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM legal_record_cases rc WHERE rc.record_id=r.id AND NOT EXISTS
          (SELECT 1 FROM legal_case_access a WHERE a.case_id=rc.case_id AND a.user_id=$2))))
      GROUP BY r.transcription_status`,[await canManageAllLegalCases(pool,user),user.id]);
    const counts=Object.fromEntries(transcriptionStates.map(state=>[state,0])) as Record<TranscriptionState,number>;
    for(const row of result.rows) counts[row.state as TranscriptionState]=row.amount;
    const total=Object.values(counts).reduce((sum,count)=>sum+count,0);
    res.json({counts,total,active:total-counts.archived,remaining:counts.deferred+counts.partial+counts.unknown});
  }));
  router.post("/legal/transcription-status",handler(async(req,res)=>{
    const {entries}=parse(legalTranscriptionBatchSchema,req.body);
    const updated=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      ownerOnly(user);
      await forbidIfDisabled(db);
      const rows=[...entries].sort((a,b)=>a.id-b.id);
      if(new Set(rows.map(row=>row.id)).size!==rows.length) throw new HttpError(400,"duplicate","تكرر رقم سجل في الدفعة");
      const payload=JSON.stringify(rows);
      const before=await db.query(`SELECT id,kind,drive_file_id,revision,transcription_status,transcription_file FROM legal_records
        WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE`,[rows.map(row=>row.id)]);
      if(before.rows.length!==rows.length) missing();
      for(let i=0;i<rows.length;i++){
        const old=before.rows[i], entry=rows[i];
        if(old.kind!=="document" || (entry.file && !old.drive_file_id)) throw new HttpError(400,"invalid_document","يتطلب فهرس الملف معرّف درايف");
        if(old.revision!==entry.revision && (old.transcription_status!==entry.state || old.transcription_file!==entry.file))
          throw new HttpError(409,"conflict","تغير سجل المستند "+entry.id);
      }
      const changed=await db.query(`UPDATE legal_records r SET transcription_status=v.state,transcription_file=v.file,
        revision=r.revision+1,updated_at=now(),updated_by=$2
        FROM jsonb_to_recordset($1::jsonb) v(id integer,state text,file boolean)
        WHERE r.id=v.id AND (r.transcription_status IS DISTINCT FROM v.state OR r.transcription_file<>v.file)
        RETURNING r.id`,[payload,user.id]);
      if(changed.rows.length) await audit(db,user,"legal.update","legalRecord",rows[0].id,
        before.rows.map(r=>({id:r.id,state:r.transcription_status,file:r.transcription_file})),
        rows.map(r=>({id:r.id,state:r.state,file:r.file})));
      return changed.rows.length;
    });
    res.json({updated});
  }));
  router.get("/legal/people",handler(async(req,res)=>{
    ownerOnly(actor(req));
    const rows=await pool.query("SELECT id,display_name AS name FROM users WHERE NOT archived ORDER BY display_name LIMIT 300");
    res.json({items:rows.rows});
  }));
  router.get("/legal/cases",handler(async(req,res)=>{
    const user=actor(req),q=String(req.query.q??"").trim().slice(0,150);
    const status=req.query.status;
    if(status!==undefined && !["active","closed","unknown"].includes(String(status))) throw new HttpError(400,"invalid_query","حالة غير صالحة");
    const page=Math.max(1,Math.min(100000,Math.trunc(Number(req.query.page)||1)));
    const agency=String(req.query.agency??"").trim().slice(0,250);
    const caseType=String(req.query.caseType??"").trim().slice(0,120);
    const work=String(req.query.work??"");
    if(work&&!["tasks","gaps","manual"].includes(work)) throw new HttpError(400,"invalid_query","مرشح المتابعة غير صالح");
    const sortColumns:Record<string,string>={
      title:"NULLIF(c.title,'')",case_number:"NULLIF(c.case_number,'')",agency:"NULLIF(c.agency,'')",
      case_type:"NULLIF(c.case_type,'')",stage:`COALESCE(NULLIF(c.case_profile->>'currentStatusDescription',''),NULLIF(c.stage,''),c.status)`,
      summary:`COALESCE(NULLIF(c.case_profile->>'executiveSummary',''),NULLIF(c.summary,''))`,
      priority:"NULLIF(c.priority,0)",start_date:"c.start_date",next_hearing:"c.next_hearing",last_hearing:"c.last_hearing",
      last_action:`NULLIF(c.case_profile#>>'{lastAction,date}','')`,
    };
    const sortBy=String(req.query.sortBy??""),sortDir=String(req.query.sortDir??"asc");
    if((sortBy&&!Object.hasOwn(sortColumns,sortBy))||!["asc","desc"].includes(sortDir)) throw new HttpError(400,"invalid_query","ترتيب غير صالح");
    const orderBy=sortBy?sortColumns[sortBy]+(sortDir==="asc"?" ASC":" DESC")+" NULLS LAST,c.id DESC":"(c.priority=0) ASC,c.priority ASC,c.id DESC";
    const limit=30;
    const missing=`(c.file_copy_status IN ('no','partial') OR work.has_document_gap)`;
    const from=` FROM legal_cases c CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE r.kind='task' AND r.status IN ('pending','working','submitted','blocked','مفتوحة','قيد المتابعة'))::int AS open_task_count,
        COALESCE(bool_or(r.kind='document' AND r.document_review->>'manualWorkStatus'='remaining'),false) AS has_manual_work,
        COALESCE(bool_or(r.kind='document' AND (
          r.document_review->>'automationWorkStatus'='remaining' OR r.document_review->>'manualWorkStatus'='remaining'
        )),false) AS has_document_gap
      FROM legal_record_cases rc JOIN legal_records r ON r.id=rc.record_id
      WHERE rc.case_id=c.id AND ($1::boolean OR NOT EXISTS(
        SELECT 1 FROM legal_record_cases other WHERE other.record_id=r.id
          AND NOT EXISTS(SELECT 1 FROM legal_case_access granted WHERE granted.case_id=other.case_id AND granted.user_id=$2)
      ))
    ) work`;
    const where=` WHERE ($1::boolean OR EXISTS(SELECT 1 FROM legal_case_access a WHERE a.case_id=c.id AND a.user_id=$2))
      AND (c.title ILIKE $3 OR c.case_number ILIKE $3 OR c.agency ILIKE $3 OR c.case_type ILIKE $3 OR c.summary ILIKE $3
        OR c.case_profile->>'executiveSummary' ILIKE $3
        OR EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(c.case_profile->'proceedingNumbers','[]'::jsonb)) AS number
          WHERE concat_ws(' ',number->>'kind',number->>'number') ILIKE $3))
      AND ($4::text IS NULL OR c.status=$4)
      AND ($5::text='' OR c.agency=$5)
      AND ($6::text='' OR c.case_type=$6)
      AND ($7::text='' OR ($7='tasks' AND work.open_task_count>0) OR ($7='gaps' AND ${missing}) OR ($7='manual' AND work.has_manual_work))`;
    const args=[await canManageAllLegalCases(pool,user),user.id,"%"+q.replace(/[%_\\]/g,"\\$&")+"%",status??null,agency,caseType,work];
    const [rows,count,filters]=await Promise.all([
      pool.query(`SELECT c.*,work.open_task_count,work.has_manual_work,${missing} AS has_known_gaps`+from+where+" ORDER BY "+orderBy+" LIMIT $8 OFFSET $9",[...args,limit,(page-1)*limit]),
      pool.query("SELECT count(*)::int AS total"+from+where,args),
      pool.query(`SELECT array_agg(DISTINCT NULLIF(c.agency,'') ORDER BY NULLIF(c.agency,'')) AS agencies,
        array_agg(DISTINCT NULLIF(c.case_type,'') ORDER BY NULLIF(c.case_type,'')) AS case_types
        FROM legal_cases c WHERE $1::boolean OR EXISTS(SELECT 1 FROM legal_case_access a WHERE a.case_id=c.id AND a.user_id=$2)`,[await canManageAllLegalCases(pool,user),user.id]),
    ]);
    res.json({items:rows.rows,total:count.rows[0].total,page,pageSize:limit,filters:filters.rows[0]});
  }));
  router.post("/legal/cases",handler(async(req,res)=>{
    const input=parse(caseSchema,req.body),requested=actor(req);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,requested);
      if(!await canManageAllLegalCases(db,user)) throw new HttpError(403,"legal_forbidden","إضافة القضايا للمالك ومتابعي القضايا");
      await forbidIfDisabled(db);
      const columns=[...caseColumns,"created_by","updated_by"];
      const values=[...caseValues(input),user.id,user.id];
      const sql="INSERT INTO legal_cases("+columns.join(",")+") VALUES("+values.map((_,i)=>"$"+(i+1)).join(",")+") RETURNING *";
      const next=(await db.query(sql,values)).rows[0];
      await audit(db,user,"legal.create","legalCase",next.id,null,next);
      return next;
    });
    res.status(201).json({record});
  }));
  router.get("/legal/cases/:id",handler(async(req,res)=>{
    const user=actor(req),caseId=number(req.params.id);
    await canCase(pool,user,caseId);
    const record=(await pool.query("SELECT * FROM legal_cases WHERE id=$1",[caseId])).rows[0];
    res.json({record,role:await level(pool,user,caseId)});
  }));
  router.put("/legal/cases/:id",handler(async(req,res)=>{
    const caseId=number(req.params.id);
    const payload=parse(legalCaseUpdateSchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canCase(db,user,caseId,"editor");
      await forbidIfDisabled(db);
      const previous=(await db.query("SELECT * FROM legal_cases WHERE id=$1 FOR UPDATE",[caseId])).rows[0];
      if(previous.revision!==payload.revision) throw new HttpError(409,"conflict","عُدلت القضية من جهاز آخر؛ أعد تحميلها");
      if(previous.status!==payload.status&&!await canManageAllLegalCases(db,user)) throw new HttpError(403,"legal_forbidden","تغيير حالة القضية من اختصاص المالك");
      const values=caseValues({...payload,caseType:payload.caseType??previous.case_type,lastHearing:payload.lastHearing===undefined?previous.last_hearing:payload.lastHearing});
      const sql="UPDATE legal_cases SET "+caseColumns.map((col,i)=>col+"=$"+(i+1)).join(",")+",revision=revision+1,needs_review=false,updated_at=now(),updated_by=$"+(values.length+1)+" WHERE id=$"+(values.length+2)+" RETURNING *";
      const next=(await db.query(sql,[...values,user.id,caseId])).rows[0];
      await audit(db,user,"legal.update","legalCase",caseId,previous,next);
      return next;
    });
    res.json({record});
  }));
  router.patch("/legal/cases/:id/organization",handler(async(req,res)=>{
    const caseId=number(req.params.id),input=parse(legalCaseOrganizationPatchSchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canCase(db,user,caseId,"editor");
      await forbidIfDisabled(db);
      const canonicalId=input.caseProfile?.canonicalCaseId;
      if(canonicalId===caseId)
        throw new HttpError(400,"self_reference","لا يمكن إحالة البطاقة إلى نفسها");
      if(canonicalId!==undefined) await canCase(db,user,canonicalId);
      // Lock both ends in the same order used by relationship writes. A canonical
      // target may not point elsewhere or become the middle of a reference chain.
      const locked=(await db.query("SELECT * FROM legal_cases WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE",
        [[caseId,...(canonicalId===undefined?[]:[canonicalId])]])).rows;
      const previous=locked.find(row=>row.id===caseId)!;
      if(previous.revision!==input.revision)
        throw new HttpError(409,"conflict","عُدلت القضية؛ أعد قراءتها قبل تنظيم بياناتها");
      if(canonicalId!==undefined) {
        const canonical=locked.find(row=>row.id===canonicalId)!;
        const incoming=await db.query("SELECT id FROM legal_cases WHERE case_profile->>'canonicalCaseId'=$1 LIMIT 1",[String(caseId)]);
        if(canonical.case_profile?.canonicalCaseId!==undefined||incoming.rows.length)
          throw new HttpError(409,"reference_chain","يجب أن تشير البطاقات مباشرة إلى المرجع المعتمد دون سلسلة أو دورة إحالات");
      }
      if(input.caseProfile!==undefined)
        await validateOrganizationSourceRecords(db,user,legalCaseProfileSourceIds(input.caseProfile));
      const values:unknown[]=[],assignments:string[]=[];
      const assign=(column:string,value:unknown)=>{values.push(value);assignments.push(column+"=$"+values.length);};
      if(input.caseProfile!==undefined) assign("case_profile",JSON.stringify(input.caseProfile));
      if(input.title!==undefined) assign("title",input.title);
      if(input.caseNumber!==undefined) assign("case_number",input.caseNumber);
      if(input.agency!==undefined) assign("agency",input.agency);
      if(input.caseType!==undefined) assign("case_type",input.caseType);
      assign("updated_by",user.id);
      values.push(caseId,input.revision);
      const next=(await db.query("UPDATE legal_cases SET "+assignments.join(",")+
        ",revision=revision+1,updated_at=now() WHERE id=$"+(values.length-1)+
        " AND revision=$"+values.length+" RETURNING *",values)).rows[0];
      if(!next) throw new HttpError(409,"conflict","عُدلت القضية؛ أعد قراءتها قبل تنظيم بياناتها");
      await audit(db,user,"legal.update","legalCase",caseId,previous,next);
      return next;
    });
    res.json({record});
  }));
  router.get("/legal/cases/:id/relations",handler(async(req,res)=>{
    const user=actor(req),caseId=number(req.params.id);
    await canCase(pool,user,caseId);
    res.json({items:await caseRelations(pool,user,caseId)});
  }));
  router.put("/legal/cases/:id/relations/:otherId",handler(async(req,res)=>{
    const caseId=number(req.params.id),otherId=number(req.params.otherId);
    if(caseId===otherId) throw new HttpError(400,"self_relation","لا يمكن ربط القضية بنفسها");
    const input=parse(legalCaseRelationSchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      const [first,second]=[caseId,otherId].sort((a,b)=>a-b);
      await canCase(db,user,first,"editor");
      await canCase(db,user,second,"editor");
      await forbidIfDisabled(db);
      // Lock the pair in a stable order, including on first creation, so reversed
      // requests cannot create duplicate relationships or overwrite newer evidence.
      await db.query("SELECT id FROM legal_cases WHERE id=ANY($1::int[]) ORDER BY id FOR UPDATE",[[first,second]]);
      await validateOrganizationSourceRecords(db,user,input.sourceRecordIds);
      const previous=(await db.query("SELECT * FROM legal_case_relations WHERE first_case_id=$1 AND second_case_id=$2 FOR UPDATE",[first,second])).rows[0];
      if((previous?.revision??0)!==input.revision)
        throw new HttpError(409,"conflict","تغيرت العلاقة أو سبق إنشاؤها؛ أعد قراءتها");
      const next=previous
        ?(await db.query(`UPDATE legal_case_relations SET relation_type=$1,evidence=$2,source_record_ids=$3,
            revision=revision+1,updated_by=$4,updated_at=now()
          WHERE id=$5 AND revision=$6 RETURNING *`,[
          input.relationType,input.evidence,input.sourceRecordIds,user.id,previous.id,input.revision,
        ])).rows[0]
        :(await db.query(`INSERT INTO legal_case_relations
          (first_case_id,second_case_id,relation_type,evidence,source_record_ids,created_by,updated_by)
          VALUES($1,$2,$3,$4,$5,$6,$6) RETURNING *`,[
          first,second,input.relationType,input.evidence,input.sourceRecordIds,user.id,
        ])).rows[0];
      if(!next) throw new HttpError(409,"conflict","تغيرت العلاقة؛ أعد قراءتها");
      await audit(db,user,"legal.link","legalCaseRelation",next.id,previous??null,next);
      return next;
    });
    res.json({record});
  }));
  router.get("/legal/cases/:id/records",handler(async(req,res)=>{
    const caseId=number(req.params.id),user=actor(req);
    await canCase(pool,user,caseId);
    const rows=await pool.query<LegalTaskRow>(
      `SELECT r.*,u.display_name AS creator_name,
        (SELECT count(*)::int FROM legal_document_images i WHERE i.record_id=r.id) AS image_count,
        linked.case_title,linked.next_hearing,${documentViewColumns}
       FROM legal_records r JOIN legal_record_cases rc ON rc.record_id=r.id
       ${documentImageJoin("$2","$3")}
       LEFT JOIN users u ON u.id=r.created_by
       LEFT JOIN LATERAL (
         SELECT string_agg(c.title,' ' ORDER BY c.id) AS case_title,
           MIN(c.next_hearing)::text AS next_hearing
         FROM legal_record_cases all_cases JOIN legal_cases c ON c.id=all_cases.case_id
         WHERE all_cases.record_id=r.id
       ) linked ON true
       WHERE rc.case_id=$1 AND ($2::boolean OR NOT EXISTS(
         SELECT 1 FROM legal_record_cases other WHERE other.record_id=r.id
           AND NOT EXISTS(SELECT 1 FROM legal_case_access granted
             WHERE granted.case_id=other.case_id AND granted.user_id=$3)))
       ORDER BY CASE r.kind WHEN 'explanation' THEN 0 WHEN 'event' THEN 1 WHEN 'hearing' THEN 2 WHEN 'task' THEN 3 WHEN 'report' THEN 4 WHEN 'fact' THEN 5 ELSE 6 END,
         r.sort_order,r.record_date NULLS LAST,r.id DESC`,[caseId,await canManageAllLegalCases(pool,user),user.id]);
    const now=Date.now();
    const tasks=rows.rows.filter(row=>row.kind==="task")
      .map(row=>({...row,...calculateLegalTaskPriority(row,now)})).sort(compareLegalTasks);
    let taskIndex=0;
    // Preserve the existing grouping and order of documents, facts and reports.
    res.json({items:rows.rows.map(row=>row.kind==="task"?tasks[taskIndex++]:row)});
  }));
  router.get("/legal/cases/:id/access",handler(async(req,res)=>{
    ownerOnly(actor(req));
    const caseId=number(req.params.id);
    const rows=await pool.query("SELECT a.*,u.display_name AS user_name FROM legal_case_access a JOIN users u ON u.id=a.user_id WHERE a.case_id=$1 ORDER BY u.display_name",[caseId]);
    res.json({items:rows.rows});
  }));
  router.put("/legal/cases/:id/access",handler(async(req,res)=>{
    const caseId=number(req.params.id),input=parse(legalCaseAccessSchema,req.body);
    const access=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));ownerOnly(user);
      await canCase(db,user,caseId);
      await forbidIfDisabled(db);
      const target=(await db.query("SELECT id,owner,archived FROM users WHERE id=$1",[input.userId])).rows[0];
      if(!target||target.archived) missing();
      const old=(await db.query("SELECT * FROM legal_case_access WHERE case_id=$1 AND user_id=$2 FOR UPDATE",[caseId,input.userId])).rows[0]??null;
      if(input.role===null) await db.query("DELETE FROM legal_case_access WHERE case_id=$1 AND user_id=$2",[caseId,input.userId]);
      else await db.query("INSERT INTO legal_case_access(case_id,user_id,role,granted_by) VALUES($1,$2,$3,$4) ON CONFLICT(case_id,user_id) DO UPDATE SET role=EXCLUDED.role,granted_by=EXCLUDED.granted_by,granted_at=now()",[caseId,input.userId,input.role,user.id]);
      await audit(db,user,"legal.access","legalCase",caseId,old,{userId:input.userId,role:input.role});
      return {userId:input.userId,role:input.role};
    });
    res.json({access});
  }));
  router.get("/legal/tasks",handler(async(req,res)=>{
    const user=actor(req);
    const term=String(req.query.q??"").trim().slice(0,120);
    const canFollowUp=await canManageAllLegalCases(pool,user);
    // Follow-up is global within legal. Other users still need every linked case.
    const rows=await pool.query<LegalTaskRow>(
      `SELECT r.id,r.kind,r.title,r.body,r.status,r.due_at,r.assigned_to,r.sort_order,
        r.revision,r.task_priority,r.task_priority_reason,r.created_at,r.updated_at,
        $1::boolean AS can_follow_up,
        ($1::boolean OR (NOT $4::boolean
          AND EXISTS(SELECT 1 FROM legal_record_cases x WHERE x.record_id=r.id)
          AND NOT EXISTS(SELECT 1 FROM legal_record_cases x WHERE x.record_id=r.id
            AND NOT EXISTS(SELECT 1 FROM legal_case_access a WHERE a.case_id=x.case_id
              AND a.user_id=$2 AND a.role='editor')))) AS can_edit,
        r.content_text AS outcome,
        (SELECT u.display_name FROM users u WHERE u.id=r.assigned_to) AS assignee_name,
        (SELECT tc.body FROM legal_task_comments tc WHERE tc.task_id=r.id ORDER BY tc.created_at DESC,tc.id DESC LIMIT 1) AS latest_comment,
        (SELECT COALESCE(json_agg(json_build_object('id',d.id,'title',d.title) ORDER BY d.id),'[]'::json)
         FROM legal_record_links l JOIN legal_records d ON d.id=CASE WHEN l.first_record_id=r.id THEN l.second_record_id ELSE l.first_record_id END
         WHERE r.id IN (l.first_record_id,l.second_record_id) AND d.kind='document'
         AND ($1::boolean OR (EXISTS(SELECT 1 FROM legal_record_cases x WHERE x.record_id=d.id)
           AND NOT EXISTS(SELECT 1 FROM legal_record_cases x WHERE x.record_id=d.id AND NOT EXISTS(
             SELECT 1 FROM legal_case_access a WHERE a.case_id=x.case_id AND a.user_id=$2))))) AS documents,
        (SELECT count(*)::int FROM legal_task_comments tc WHERE tc.task_id=r.id) AS comment_count,
        COALESCE(json_agg(json_build_object('id',c.id,'title',c.title,'next_hearing',c.next_hearing)
          ORDER BY c.id) FILTER(WHERE c.id IS NOT NULL),'[]'::json) AS cases,
        MIN(c.next_hearing)::text AS next_hearing,
        string_agg(c.title,' ' ORDER BY c.id) AS case_title
       FROM legal_records r
       LEFT JOIN legal_record_cases rc ON rc.record_id=r.id
       LEFT JOIN legal_cases c ON c.id=rc.case_id
       WHERE r.kind='task' AND (r.title ILIKE $3 OR r.body ILIKE $3)
         AND ($1::boolean OR (
           EXISTS(SELECT 1 FROM legal_record_cases x
             JOIN legal_case_access a ON a.case_id=x.case_id AND a.user_id=$2
             WHERE x.record_id=r.id)
           AND NOT EXISTS(SELECT 1 FROM legal_record_cases x
             WHERE x.record_id=r.id AND NOT EXISTS(
               SELECT 1 FROM legal_case_access a WHERE a.case_id=x.case_id AND a.user_id=$2
             ))
         ))
       GROUP BY r.id`,
      [canFollowUp,user.id,"%"+term.replace(/[%_\\]/g,"\\$&")+"%",!!user.suspended || !!user.archived],
    );
    // Re-surface unresolved expired tasks on today's board as requests to enter
    // the real outcome and next hearing/action. This is a read-time projection:
    // original deadlines, historical hearing dates and record audit stay intact.
    const now=Date.now();
    const adenOffset=3*60*60*1000;
    const adenDay=(ms:number)=>new Date(ms+adenOffset).toISOString().slice(0,10);
    const today=adenDay(now);
    const asAdenDay=(value:string|Date|null|undefined)=>{
      if(!value)return null;
      if(typeof value==="string" && /^\d{4}-\d{2}-\d{2}$/.test(value))return value;
      const time=value instanceof Date?value.getTime():Date.parse(value);
      return Number.isFinite(time)?adenDay(time):null;
    };
    const items=rows.rows.map(row=>{
      const closed=["done","inactive"].includes(legalTaskState(row.status)) || row.status==="submitted";
      const oldDeadline=row.due_at?(row.due_at instanceof Date?row.due_at.getTime():Date.parse(row.due_at)):NaN;
      const missedDeadline=Number.isFinite(oldDeadline)&&oldDeadline<now;
      const hearingDay=asAdenDay(row.next_hearing);
      const missedHearing=!!hearingDay&&hearingDay<=today;
      const followUp=!closed&&(missedDeadline||missedHearing);
      return {...row,follow_up_required:followUp,original_due_at:row.due_at,
        original_next_hearing:row.next_hearing,...calculateLegalTaskPriority(row,now)};
    }).sort(compareLegalTasks);
    res.json({items,total:items.length});
  }));
  // The same access rule as viewing a legal task applies to reading and recording
  // progress comments. A user must have permission for every linked case.
  router.get("/legal/tasks/:id/comments",handler(async(req,res)=>{
    const taskId=number(req.params.id),user=actor(req);
    await canRecord(pool,user,taskId);
    const task=(await pool.query("SELECT kind FROM legal_records WHERE id=$1",[taskId])).rows[0];
    if(task?.kind!=="task")throw new HttpError(400,"invalid_kind","هذا السجل ليس مهمة");
    const pageValue=Number(req.query.page??1);
    if(!Number.isInteger(pageValue)||pageValue<1||pageValue>100000)
      throw new HttpError(400,"invalid_query","رقم الصفحة غير صالح");
    const pageSize=50;
    const [items,total]=await Promise.all([
      pool.query(
        "SELECT c.id,c.task_id,c.user_id,u.display_name AS user_name,c.body,c.created_at FROM legal_task_comments c JOIN users u ON u.id=c.user_id WHERE c.task_id=$1 ORDER BY c.created_at DESC,c.id DESC LIMIT $2 OFFSET $3",
        [taskId,pageSize,(pageValue-1)*pageSize]),
      pool.query("SELECT count(*)::int AS total FROM legal_task_comments WHERE task_id=$1",[taskId]),
    ]);
    res.json({items:items.rows,total:total.rows[0].total,page:pageValue,pageSize});
  }));
  router.post("/legal/tasks/:id/comments",handler(async(req,res)=>{
    const taskId=number(req.params.id),input=parse(legalTaskCommentSchema,req.body);
    const comment=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      if(user.suspended)throw new HttpError(403,"forbidden","الحساب موقوف");
      await canRecord(db,user,taskId);
      await forbidIfDisabled(db);
      const task=(await db.query("SELECT kind FROM legal_records WHERE id=$1",[taskId])).rows[0];
      if(task?.kind!=="task")throw new HttpError(400,"invalid_kind","هذا السجل ليس مهمة");
      const next=(await db.query(
        "INSERT INTO legal_task_comments(task_id,user_id,body) VALUES($1,$2,$3) RETURNING id,task_id,user_id,body,created_at",
        [taskId,user.id,input.body])).rows[0];
      await audit(db,user,"legal.task.comment","legalTask",taskId,null,
        {commentId:String(next.id),body:next.body});
      return {...next,id:String(next.id),user_name:user.displayName};
    });
    res.status(201).json({comment});
  }));
  router.put("/legal/tasks/:id/priority",handler(async(req,res)=>{
    const recordId=number(req.params.id);
    const input=parse(legalTaskPrioritySchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));if(!await canManageAllLegalCases(db,user))ownerOnly(user);
      await canRecord(db,user,recordId,"editor");
      await forbidIfDisabled(db);
      const old=(await db.query("SELECT * FROM legal_records WHERE id=$1 FOR UPDATE",[recordId])).rows[0];
      if(!old)missing();
      if(old.kind!=="task")throw new HttpError(400,"invalid_kind","السجل ليس مهمة");
      if(old.revision!==input.revision)throw new HttpError(409,"conflict","تغيرت المهمة؛ أعد تحميلها قبل تعديل الأولوية");
      const next=(await db.query(
        "UPDATE legal_records SET task_priority=$2,task_priority_reason=$3,revision=revision+1,updated_by=$4,updated_at=now() WHERE id=$1 RETURNING *",
        [recordId,input.priority,input.priority===null?"":input.reason,user.id],
      )).rows[0];
      await audit(db,user,"legal.update","legalRecord",recordId,old,next);
      return next;
    });
    res.json({record});
  }));
  router.get("/legal/records",handler(async(req,res)=>{
    const user=actor(req),kind=req.query.kind;
    if(kind!==undefined && !kindSchema.safeParse(kind).success) throw new HttpError(400,"invalid_query","نوع سجل غير صالح");
    const page=Number(req.query.page??1);
    if(!Number.isSafeInteger(page)||page<1||page>100000) throw new HttpError(400,"invalid_query","رقم الصفحة غير صالح");
    if(req.query.compact!==undefined && !["true","false"].includes(String(req.query.compact)))throw new HttpError(400,"invalid_query","مرشح العرض المختصر غير صالح");
    const unlinkedParam=req.query.unlinked;
    if(unlinkedParam!==undefined && !["true","false"].includes(String(unlinkedParam))) throw new HttpError(400,"invalid_query","مرشح الربط غير صالح");
    const unlinked=unlinkedParam==="true";
    if(unlinked) ownerOnly(user);
    const manual=req.query.manual;
    const priority=req.query.priority;
    const importanceScore=req.query.importanceScore;
    const importanceOrder=req.query.importanceOrder;
    const imageState=req.query.imageState;
    const transcriptionState=req.query.transcriptionState;
    const automationWork=req.query.automationWork, manualWork=req.query.manualWork, imageTransfer=req.query.imageTransfer;
    const caseParam=req.query.caseId;
    const selectedCase=caseParam===undefined?null:Number(caseParam);
    if ((manual!==undefined&&manual!=="true"&&manual!=="false")||
      (priority!==undefined&&priority!=="unrated"&&!z.enum(documentPriorities).safeParse(priority).success)||
      (importanceOrder!==undefined&&importanceOrder!=="asc"&&importanceOrder!=="desc")||
      (importanceScore!==undefined&&(typeof importanceScore!=="string"||!/^(?:[1-9]|10|unrated)$/.test(importanceScore)))||
      (imageState!==undefined&&!z.enum(documentImageStates).safeParse(imageState).success)||
      (imageTransfer!==undefined&&!z.enum(documentImageTransferStates).safeParse(imageTransfer).success)||
      (transcriptionState!==undefined&&!z.enum(transcriptionStates).safeParse(transcriptionState).success)||
      (automationWork!==undefined&&!z.enum(documentAutomationWorkStatuses).safeParse(automationWork).success)||
      (manualWork!==undefined&&!z.enum(documentManualWorkStatuses).safeParse(manualWork).success)||
      (caseParam!==undefined&&(typeof caseParam!=="string"||!/^[0-9]+$/.test(caseParam)||!Number.isSafeInteger(selectedCase)||Number(selectedCase)<1||Number(selectedCase)>2147483647)))
      throw new HttpError(400,"invalid_query","مرشح المستندات غير صالح");
    if (selectedCase!==null) await canCase(pool,user,selectedCase);
    const q=String(req.query.q??"").trim().slice(0,120),limit=unlinked?30:100;
    const digits=q.replace(/[٠-٩۰-۹]/g,d=>String(d.charCodeAt(0)-(d.charCodeAt(0)<0x06f0?0x0660:0x06f0)));
    const exactMarker=/^#\s*[0-9]+$/.test(digits);
    const parsed=exactMarker?digits.slice(1).trim():digits;
    const numeric=/^[0-9]+$/.test(parsed)?Number(parsed):0;
    const validRecordId=Number.isSafeInteger(numeric)&&numeric>=1&&numeric<=2147483647;
    const textSearch="%"+q.replace(/[%_\\]/g,"\\$&")+"%";
    const args:unknown[]=[await canManageAllLegalCases(pool,user),user.id,kind??null,exactMarker?(validRecordId?numeric:0):textSearch,unlinked,user.owner];
    const keywordMatch="(r.title ILIKE $4 OR r.body ILIKE $4 OR r.content_text ILIKE $4 OR COALESCE(r.document_review->>'documentTitle','') ILIKE $4 OR COALESCE(r.document_review->>'sourceFilename','') ILIKE $4 OR COALESCE(r.document_review->>'keywords','') ILIKE $4 OR COALESCE(r.document_review->>'evidenceSummary','') ILIKE $4 OR COALESCE(r.document_review->>'missingPassage','') ILIKE $4)";
    let searchCondition=exactMarker?"r.id=$4::int":keywordMatch;
    if(!exactMarker&&validRecordId){
      args.push(numeric);
      searchCondition="("+keywordMatch+" OR r.id=$"+args.length+"::int)";
    }
    let where="($1::boolean OR (EXISTS(SELECT 1 FROM legal_record_cases rc JOIN legal_case_access a ON a.case_id=rc.case_id AND a.user_id=$2 WHERE rc.record_id=r.id) AND NOT EXISTS(SELECT 1 FROM legal_record_cases other WHERE other.record_id=r.id AND NOT EXISTS(SELECT 1 FROM legal_case_access granted WHERE granted.case_id=other.case_id AND granted.user_id=$2)))) AND ($6::boolean OR r.kind='task' OR EXISTS(SELECT 1 FROM legal_record_cases z WHERE z.record_id=r.id)) AND ($3::text IS NULL OR r.kind=$3) AND "+searchCondition+" AND (NOT $5::boolean OR NOT EXISTS(SELECT 1 FROM legal_record_cases rc_unlinked WHERE rc_unlinked.record_id=r.id))";
    const filter=(fragment:string,value:unknown)=>{args.push(value);where+=" AND "+fragment.replace("?", "$"+args.length);};
    if (selectedCase!==null) filter("EXISTS(SELECT 1 FROM legal_record_cases rc WHERE rc.record_id=r.id AND rc.case_id=?)",selectedCase);
    if (priority!==undefined) filter("r.kind='document' AND COALESCE(r.document_review->>'priority','unrated')=?",priority);
    if (importanceScore!==undefined) filter("r.kind='document' AND COALESCE(r.document_review->>'importanceScore','unrated')=?",importanceScore);
    if (imageTransfer!==undefined) filter("("+documentImageTransferState+")=?",imageTransfer);
    if (imageState!==undefined) {
      filter("("+documentImageState+")=?",imageState);
      if(imageState==="external")where+=" AND ("+documentImageTransferState+") NOT IN ('covered','partial','not-applicable')";
    }
    if (transcriptionState!==undefined) filter("r.kind='document' AND COALESCE(r.transcription_status,'unknown')=?",transcriptionState);
    if (automationWork!==undefined) filter("r.kind='document' AND ("+automationWorkStateSql+")=?",automationWork);
    if (manualWork!==undefined) filter("r.kind='document' AND ("+manualWorkStateSql+")=?",manualWork);
    if (manual==="true") where+=" AND r.kind='document' AND "+pendingManualTranscriptionSql;
    const usualOrder = kind === "instruction" ? "r.sort_order, r.id" :
      kind === "event" ? "r.record_date DESC NULLS LAST, r.id DESC" :
      manual==="true" ? "document_case_ids, r.document_review->>'hearingDate' DESC NULLS LAST, r.document_review->>'hearingGroup' NULLS LAST, r.id DESC" : "r.id DESC";
    const orderBy=importanceOrder===undefined?usualOrder:
      "(r.document_review->>'importanceScore')::int "+(importanceOrder==="asc"?"ASC":"DESC")+" NULLS LAST, "+usualOrder;
    const imageFiltered=imageState!==undefined||imageTransfer!==undefined;
    const docs=kind==="document"||manual==="true"||imageFiltered;
    const compact=req.query.compact==="true"&&!unlinked&&(kind==="fact"||kind==="document");
    const cols=compact?"r.id,r.kind,r.title,r.record_date,r.pdf_url,r.image_urls,r.drive_file_id,r.document_review,r.transcription_status,r.transcription_file,r.revision":"r.*";
    const filteredImages=imageFiltered?documentImageJoin("$1","$2"):"";
    const [rows,count]=await Promise.all([
      pool.query("SELECT "+cols+(docs?", "+documentViewColumns:"")+" FROM legal_records r "+(docs?documentImageJoin("$1","$2"):"")+" WHERE "+where+" ORDER BY "+orderBy+" LIMIT $"+(args.length+1)+" OFFSET $"+(args.length+2),[...args,limit,(page-1)*limit]),
      pool.query("SELECT COUNT(*)::int AS total FROM legal_records r "+filteredImages+" WHERE "+where,args),
    ]);

    res.json({items:rows.rows,total:count.rows[0].total,page,pageSize:limit});
  }));
  router.get("/legal/records/:id",handler(async(req,res)=>{
    const recordId=number(req.params.id),user=actor(req);
    await canRecord(pool,user,recordId);
    const record=(await pool.query(`SELECT r.*,${documentViewColumns} FROM legal_records r
      ${documentImageJoin("$2","$3")} WHERE r.id=$1`,[recordId,await canManageAllLegalCases(pool,user),user.id])).rows[0];
    if (!record) missing();
    const [cases,links,images]=await Promise.all([
      pool.query("SELECT case_id FROM legal_record_cases WHERE record_id=$1",[recordId]),
      pool.query("SELECT CASE WHEN first_record_id=$1 THEN second_record_id ELSE first_record_id END AS record_id FROM legal_record_links WHERE first_record_id=$1 OR second_record_id=$1",[recordId]),
      pool.query("SELECT id,filename,created_at FROM legal_document_images WHERE record_id=$1 ORDER BY id",[recordId]),
    ]);
    res.json({record,caseIds:cases.rows.map(x=>x.case_id),linkedIds:links.rows.map(x=>x.record_id),images:images.rows});
  }));
  router.post("/legal/records",handler(async(req,res)=>{
    const input=parse(recordSchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      const role=input.kind==="report"?"reporter":"editor";
      await requireCases(db,user,input.caseIds,role);
      if(user.suspended) throw new HttpError(403,"forbidden","الحساب موقوف");
      await forbidIfDisabled(db);
      const file=input.transcriptionFile ?? (input.kind==="document" && !!input.driveFileId && /^ملف درايف\s*[—–-]/.test(input.title));
      if(file && (input.kind!=="document" || !input.driveFileId)) throw new HttpError(400,"invalid_file","أدخل معرف درايف لبطاقة الملف");
      await validateDocumentReview(db,user,input);
      if(input.documentReview?.manualWorkStatus==="none"&&hasPendingManualTranscription(input.documentReview,input.transcriptionStatus??null))
        throw new HttpError(409,"manual_transcription_pending","ما زال موضع للتفريغ اليدوي مسجلاً؛ أزل طلب التفريغ بعد استكماله.");
      await validateTaskVerification(db,user,input.kind,input.status,null,input.contentText);
      const columns=[...recordColumns,"transcription_status","transcription_file","created_by","updated_by","document_review"];
      const values=[...recordValues(input),input.kind==="document"?(input.transcriptionStatus??"unknown"):null,file,user.id,user.id,JSON.stringify(input.documentReview??{})];
      const next=(await db.query("INSERT INTO legal_records("+columns.join(",")+") VALUES("+values.map((_,i)=>"$"+(i+1)).join(",")+") RETURNING *",values)).rows[0];
      for(const caseId of input.caseIds) await db.query("INSERT INTO legal_record_cases(record_id,case_id) VALUES($1,$2)",[next.id,caseId]);
      await audit(db,user,"legal.create","legalRecord",next.id,null,{...next,caseIds:input.caseIds});
      return next;
    });
    res.status(201).json({record});
  }));
  router.put("/legal/records/:id",handler(async(req,res)=>{
    const recordId=number(req.params.id),input=parse(legalRecordUpdateSchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canRecord(db,user,recordId,"editor");
      await forbidIfDisabled(db);
      const old=(await db.query("SELECT * FROM legal_records WHERE id=$1 FOR UPDATE",[recordId])).rows[0];
      if(old.revision!==input.revision) throw new HttpError(409,"conflict","تغير السجل؛ أعد تحميله");
      if(old.kind!==input.kind) throw new HttpError(400,"invalid_kind","لا يمكن تغيير نوع السجل");
      await validateTaskVerification(db,user,input.kind,input.status,old.status,input.contentText);
      const file=input.transcriptionFile??old.transcription_file;
      if(file && (!input.driveFileId || input.kind!=="document")) throw new HttpError(400,"invalid_file","أدخل معرف درايف لبطاقة الملف");
      const state=input.kind==="document"?(input.transcriptionStatus??old.transcription_status??"unknown"):null;
      await validateDocumentReview(db,user,{...input,caseIds:[]},recordId);
      const review=input.documentReview===undefined?old.document_review:
        preserveDocumentWorkStatuses(old.document_review,{
          ...(old.document_review?.imageTransferReview===undefined?{}:{imageTransferReview:old.document_review.imageTransferReview}),
          ...(input.documentReview??{}),
        });
      if(input.documentReview?.manualWorkStatus==="none"&&hasPendingManualTranscription(review,state))
        throw new HttpError(409,"manual_transcription_pending","ما زال موضع للتفريغ اليدوي مسجلاً؛ أزل طلب التفريغ بعد استكماله.");
      const next=(await db.query("UPDATE legal_records SET "+recordColumns.map((c,i)=>c+"=$"+(i+1)).join(",")+",transcription_status=$17,transcription_file=$18,revision=revision+1,updated_by=$19,updated_at=now(),document_review=$21 WHERE id=$20 RETURNING *",[...recordValues({...input,caseIds:[]}),state,file,user.id,recordId,JSON.stringify(review??{})])).rows[0];
      await audit(db,user,"legal.update","legalRecord",recordId,old,next);
      return next;
    });
    res.json({record});
  }));
  router.post("/legal/document-automation-work/bulk",handler(async(req,res)=>{
    const input=parse(legalAutomationWorkBulkSchema,req.body),requested=actor(req);
    ownerOnly(requested);
    const result=await transaction(pool,async db=>{
      const user=await currentActor(db,requested);
      ownerOnly(user);
      await forbidIfDisabled(db);
      const ids=[...input.ids].sort((a,b)=>a-b);
      const eligible=(await db.query<{id:number;revision:number}>(
        `SELECT id,revision FROM legal_records
          WHERE id=ANY($1::int[]) AND kind='document'
          AND COALESCE(document_review->>'automationWorkStatus','unknown')='unknown'
          ORDER BY id ${input.mode==="execute"?"FOR UPDATE":""}`,[ids])).rows;
      const eligibleIds=eligible.map(row=>row.id);
      const count=eligible.length;
      const digest=createHash("sha256").update(JSON.stringify(["legalAutomationWorkRemaining.v1",user.id,ids,eligible])).digest("hex");
      const scope={requestedCount:ids.length,eligibleCount:count,skippedCount:ids.length-count};
      if(input.mode==="preview")return {...scope,eligibleIds,previewDigest:digest,changedCount:0};
      if(count===0)return {...scope,changedCount:0,changedIds:[]};
      if(input.previewDigest!==digest)throw new HttpError(409,"conflict","تغيّر نطاق المعاينة؛ أعد المعاينة دون تطبيق أي تعديل");
      const changed=(await db.query<{id:number}>(
        `UPDATE legal_records SET document_review=COALESCE(document_review,'{}'::jsonb)||'{"automationWorkStatus":"remaining"}'::jsonb,
           revision=revision+1,updated_by=$2,updated_at=now()
         WHERE id=ANY($1::int[]) AND kind='document'
           AND COALESCE(document_review->>'automationWorkStatus','unknown')='unknown' RETURNING id`,[eligibleIds,user.id]
      )).rows.map(row=>row.id).sort((a,b)=>a-b);
      if(changed.length!==count)throw new HttpError(409,"conflict","تغيّر عدد المستندات المطابقة؛ لم تُحفظ الدفعة");
      await audit(db,user,"legal.update","legalDocumentAutomationWorkBulk",null,
        {eligibleIds,previewDigest:digest},{automationWorkStatus:"remaining",changedIds:changed,changedCount:changed.length});
      return {...scope,changedCount:changed.length,changedIds:changed};
    });
    res.json(result);
  }));
  router.patch("/legal/records/:id/image-transfer-review",handler(async(req,res)=>{
    const recordId=number(req.params.id),input=parse(legalDocumentImageTransferSchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canRecord(db,user,recordId,"editor");
      await forbidIfDisabled(db);
      const old=(await db.query("SELECT id,kind,revision,document_review FROM legal_records WHERE id=$1 FOR UPDATE",[recordId])).rows[0];
      if(!old)missing();
      if(old.kind!=="document")throw new HttpError(400,"invalid_kind","مراجعة نقل الصور لسجلات المستندات فقط");
      if(old.revision!==input.revision)throw new HttpError(409,"conflict","تغير السجل؛ أعد تحميله");
      const fields={imageTransferReview:input.imageTransferReview};
      const next=(await db.query(
        `UPDATE legal_records SET document_review=COALESCE(document_review,'{}'::jsonb)||$1::jsonb,
            revision=revision+1,updated_by=$2,updated_at=now() WHERE id=$3 RETURNING id,revision,document_review`,
        [JSON.stringify(fields),user.id,recordId])).rows[0];
      await audit(db,user,"legal.update","legalRecord",recordId,{imageTransferReview:old.document_review?.imageTransferReview??null},fields);
      return next;
    });
    res.json({record});
  }));
  router.patch("/legal/records/:id/work-status",handler(async(req,res)=>{
    const recordId=number(req.params.id),input=parse(legalDocumentWorkStatusSchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canRecord(db,user,recordId,"editor");
      await forbidIfDisabled(db);
      const old=(await db.query("SELECT id,kind,revision,document_review,transcription_status FROM legal_records WHERE id=$1 FOR UPDATE",[recordId])).rows[0];
      if(!old)missing();
      if(old.kind!=="document")throw new HttpError(400,"invalid_kind","حالة العمل لسجلات المستندات فقط");
      if(old.revision!==input.revision)throw new HttpError(409,"conflict","تغير السجل؛ أعد تحميله");
      if(input.manualWorkStatus==="none"&&hasPendingManualTranscription(old.document_review,old.transcription_status))
        throw new HttpError(409,"manual_transcription_pending","ما زال موضع للتفريغ اليدوي مسجلاً؛ أزل طلب التفريغ بعد استكماله.");
      const fields={...(input.automationWorkStatus!==undefined?{automationWorkStatus:input.automationWorkStatus}:{}),
        ...(input.manualWorkStatus!==undefined?{manualWorkStatus:input.manualWorkStatus}:{})};
      const next=(await db.query(
        `UPDATE legal_records SET document_review=COALESCE(document_review,'{}'::jsonb)||$1::jsonb,
          revision=revision+1,updated_by=$2,updated_at=now() WHERE id=$3
          RETURNING id,revision,document_review,transcription_status`,[JSON.stringify(fields),user.id,recordId])).rows[0];
      const before=Object.fromEntries(Object.keys(fields).map(k=>[k,old.document_review?.[k]??null]));
      await audit(db,user,"legal.update","legalRecord",recordId,before,fields);
      return next;
    });
    res.json({record});
  }));
  router.post("/legal/records/:id/cases",handler(async(req,res)=>{
    const recordId=number(req.params.id),input=parse(legalRecordCaseSchema,req.body);
    await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canRecord(db,user,recordId,"editor");
      await canCase(db,user,input.caseId,"editor");
      await forbidIfDisabled(db);
      if(!input.linked&&!user.owner&&await hasLegalFollowup(db,user)) throw new HttpError(403,"legal_forbidden","صفة متابعة القضايا لا تسمح بفك الارتباط");
      if(input.linked) await db.query("INSERT INTO legal_record_cases(record_id,case_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[recordId,input.caseId]);
      else await db.query("DELETE FROM legal_record_cases WHERE record_id=$1 AND case_id=$2",[recordId,input.caseId]);
      await audit(db,user,"legal.link","legalRecord",recordId,null,{caseId:input.caseId,linked:input.linked});
    });
    res.json({ok:true});
  }));
  router.post("/legal/records/:id/links",handler(async(req,res)=>{
    const recordId=number(req.params.id),input=parse(legalRecordLinkSchema,req.body);
    if(recordId===input.otherId) throw new HttpError(400,"invalid_link","لا يمكن ربط السجل بنفسه");
    await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canRecord(db,user,recordId,"editor");
      await canRecord(db,user,input.otherId,"editor");
      await forbidIfDisabled(db);
      const a=Math.min(recordId,input.otherId),b=Math.max(recordId,input.otherId);
      if(!input.linked&&!user.owner&&await hasLegalFollowup(db,user)) throw new HttpError(403,"legal_forbidden","صفة متابعة القضايا لا تسمح بفك الارتباط");
      if(input.linked) await db.query("INSERT INTO legal_record_links(first_record_id,second_record_id,created_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",[a,b,user.id]);
      else await db.query("DELETE FROM legal_record_links WHERE first_record_id=$1 AND second_record_id=$2",[a,b]);
      await audit(db,user,"legal.link","legalRecord",recordId,null,{otherId:input.otherId,linked:input.linked});
    });
    res.json({ok:true});
  }));
  router.post("/legal/records/:id/review",handler(async(req,res)=>{
    const recordId=number(req.params.id);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));ownerOnly(user);
      await forbidIfDisabled(db);
      const old=await getRecord(db,recordId);
      if(old.kind!=="report") throw new HttpError(400,"invalid_kind","الاعتماد للتقارير فقط");
      const next=(await db.query("UPDATE legal_records SET reviewed_at=now(),revision=revision+1,updated_by=$2,updated_at=now() WHERE id=$1 RETURNING *",[recordId,user.id])).rows[0];
      await audit(db,user,"legal.update","legalRecord",recordId,old,next);
      return next;
    });
    res.json({record});
  }));
  router.post("/legal/records/:id/task-status",handler(async(req,res)=>{
    const recordId=number(req.params.id),input=parse(legalRecordTaskStatusSchema,req.body);
    const record=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canRecord(db,user,recordId,"viewer");
      const old=(await db.query("SELECT * FROM legal_records WHERE id=$1 FOR UPDATE",[recordId])).rows[0];
      if(old.kind!=="task" || (!user.owner && old.assigned_to!==user.id && !(await Promise.all((await recordCases(db,recordId)).map(caseId=>level(db,user,caseId)))).every(role=>role==="editor"))) throw new HttpError(403,"legal_forbidden","غير مسموح بتغيير هذه المهمة");
      await validateTaskVerification(db,user,old.kind,input.status,old.status,old.content_text);
      await forbidIfDisabled(db);
      const next=(await db.query("UPDATE legal_records SET status=$2,revision=revision+1,updated_by=$3,updated_at=now() WHERE id=$1 RETURNING *",[recordId,input.status,user.id])).rows[0];
      await audit(db,user,"legal.update","legalRecord",recordId,old,next);
      return next;
    });
    res.json({record});
  }));
  router.post("/legal/records/:id/images",handler(async(req,res)=>{
    const recordId=number(req.params.id);
    const input=parse(legalRecordImageSchema,req.body);
    const {image,mime}=decodeLegalImage(input.dataUrl);
    const item=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canRecord(db,user,recordId,"editor");
      await forbidIfDisabled(db);
      const record=await getRecord(db,recordId);
      if(record.kind!=="document") throw new HttpError(400,"invalid_kind","الصور لسجلات المستندات");
      const next=(await db.query("INSERT INTO legal_document_images(record_id,mime_type,image_bytes,filename,uploaded_by) VALUES($1,$2,$3,$4,$5) RETURNING id,record_id,filename,created_at",[recordId,mime,image,input.filename,user.id])).rows[0];
      await audit(db,user,"legal.create","legalImage",next.id,null,{recordId,filename:input.filename,bytes:image.length});
      return next;
    });
    res.status(201).json({item});
  }));
  router.get("/legal/records/:id/images/:imageId/metadata",handler(async(req,res)=>{
    const recordId=number(req.params.id),imageId=number(req.params.imageId),user=actor(req);
    await canRecord(pool,user,recordId);
    const row=(await pool.query("SELECT id,mime_type,image_bytes,filename FROM legal_document_images WHERE id=$1 AND record_id=$2",[imageId,recordId])).rows[0];
    if(!row) missing();
    res.setHeader("Cache-Control","private,no-store");
    res.json({item:legalImageMetadata(row)});
  }));
  router.put("/legal/records/:id/images/:imageId",handler(async(req,res)=>{
    const recordId=number(req.params.id),imageId=number(req.params.imageId);
    const input=parse(legalRecordImageReplaceSchema,req.body),{image,mime}=decodeLegalImage(input.dataUrl);
    const item=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      await canRecord(db,user,recordId,"editor");
      await forbidIfDisabled(db);
      const record=await getRecord(db,recordId);
      if(record.kind!=="document") throw new HttpError(400,"invalid_kind","الصور لسجلات المستندات");
      const old=(await db.query("SELECT id,mime_type,image_bytes,filename FROM legal_document_images WHERE id=$1 AND record_id=$2",[imageId,recordId])).rows[0];
      if(!old) missing();
      const before=legalImageMetadata(old);
      if(before.sha256!==input.expectedSha256.toLowerCase()) throw new HttpError(409,"stale_image","تغيرت الصورة؛ أعد قراءتها قبل التعديل");
      const next=(await db.query("UPDATE legal_document_images SET mime_type=$3,image_bytes=$4,filename=COALESCE($5,filename) WHERE id=$1 AND record_id=$2 AND image_bytes=$6 RETURNING id,mime_type,image_bytes,filename",[imageId,recordId,mime,image,input.filename??null,old.image_bytes])).rows[0];
      if(!next) throw new HttpError(409,"stale_image","تغيرت الصورة؛ أعد قراءتها قبل التعديل");
      const after=legalImageMetadata(next);
      await audit(db,user,"legal.update","legalImage",imageId,{recordId,...before},{recordId,...after});
      return after;
    });
    res.json({item});
  }));
  router.delete("/legal/records/:id/images/:imageId",handler(async(req,res)=>{
    const recordId=number(req.params.id),imageId=number(req.params.imageId),input=parse(legalImageMatchSchema,req.body);
    const item=await transaction(pool,async db=>{
      const user=await currentActor(db,actor(req));
      if(!user.owner&&await hasLegalFollowup(db,user)) throw new HttpError(403,"legal_forbidden","صفة متابعة القضايا لا تسمح بالحذف");
      await canRecord(db,user,recordId,"editor");
      await forbidIfDisabled(db);
      const record=await getRecord(db,recordId);
      if(record.kind!=="document") throw new HttpError(400,"invalid_kind","الصور لسجلات المستندات");
      const old=(await db.query("SELECT id,mime_type,image_bytes,filename FROM legal_document_images WHERE id=$1 AND record_id=$2",[imageId,recordId])).rows[0];
      if(!old) missing();
      const before=legalImageMetadata(old);
      if(before.sha256!==input.expectedSha256.toLowerCase()) throw new HttpError(409,"stale_image","تغيرت الصورة؛ أعد قراءتها قبل الحذف");
      const removed=await db.query("DELETE FROM legal_document_images WHERE id=$1 AND record_id=$2 AND image_bytes=$3 RETURNING id",[imageId,recordId,old.image_bytes]);
      if(!removed.rows.length) throw new HttpError(409,"stale_image","تغيرت الصورة؛ أعد قراءتها قبل الحذف");
      await audit(db,user,"legal.update","legalImage",imageId,{recordId,...before},{recordId,id:imageId,deleted:true});
      return {id:imageId,deleted:true};
    });
    res.json({item});
  }));
  router.get("/legal/images/:id",handler(async(req,res)=>{
    const imageId=number(req.params.id),user=actor(req);
    const row=(await pool.query("SELECT * FROM legal_document_images WHERE id=$1",[imageId])).rows[0];
    if(!row) missing();
    await canRecord(pool,user,row.record_id);
    res.setHeader("Cache-Control","private,no-store");
    res.setHeader("Content-Security-Policy","default-src 'none'; sandbox");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.type(row.mime_type).send(row.image_bytes);
  }));
  router.get("/legal/cases/:id/ai-export",handler(async(req,res)=>{
    const caseId=number(req.params.id),user=actor(req);
    await canCase(pool,user,caseId);
    const [record,records,linked,relations]=await Promise.all([
      pool.query("SELECT * FROM legal_cases WHERE id=$1",[caseId]),
      pool.query("SELECT r.*,u.display_name AS creator_name FROM legal_records r JOIN legal_record_cases rc ON rc.record_id=r.id JOIN users u ON u.id=r.created_by WHERE rc.case_id=$1 AND ($2::boolean OR NOT EXISTS(SELECT 1 FROM legal_record_cases other WHERE other.record_id=r.id AND NOT EXISTS(SELECT 1 FROM legal_case_access granted WHERE granted.case_id=other.case_id AND granted.user_id=$3))) ORDER BY CASE r.kind WHEN 'explanation' THEN 0 WHEN 'event' THEN 1 ELSE 2 END,r.sort_order,r.record_date NULLS LAST,r.id",[caseId,await canManageAllLegalCases(pool,user),user.id]),
      pool.query("SELECT l.first_record_id,l.second_record_id FROM legal_record_links l WHERE l.first_record_id IN(SELECT record_id FROM legal_record_cases WHERE case_id=$1) OR l.second_record_id IN(SELECT record_id FROM legal_record_cases WHERE case_id=$1)",[caseId]),
      caseRelations(pool,user,caseId),
    ]);
    res.json({version:1,case:record.rows[0],records:records.rows,links:linked.rows,relations,notes:"Original scans and external PDFs require separately authorized retrieval; text is not inferred from links."});
  }));
  return router;
}
