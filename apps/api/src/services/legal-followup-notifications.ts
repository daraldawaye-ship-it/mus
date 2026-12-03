import type {Pool,PoolClient} from "pg";
import {transaction} from "../db.ts";
import {effectiveTemplate,emitNotification} from "./notifications.ts";
import {legalFollowupNotificationCode,legalFollowupRecipient,legalFollowupTaskHref,legalPriorityReportSource,legalPriorityReportReady} from "./legal-followup-notification-scope.ts";

const fallback="توجد مهام في القضايا تحتاج إلى متابعة.";
const defaultHours=4;

type NoticeLabel={label:string;caseIds:number[]};
async function latestLegalNoticeLabels(client:PoolClient):Promise<NoticeLabel[]> {
  return (await client.query<{labels:{label:string;caseIds:number[]}[]|null}>(
    `SELECT d.labels FROM (
       SELECT r.id FROM legal_records r
       WHERE r.kind='report' AND r.source_issuer=$1 AND r.status=$2 AND length(btrim(r.body))>0
         AND NOT EXISTS(SELECT 1 FROM legal_record_cases c WHERE c.record_id=r.id)
       ORDER BY r.created_at DESC,r.id DESC LIMIT 1
      ) latest LEFT JOIN legal_priority_notice_digests d ON d.report_id=latest.id`,
    [legalPriorityReportSource,legalPriorityReportReady])).rows[0]?.labels??[];
}

function formatLegalNoticeLabels(latest:NoticeLabel[],owner:boolean,allowed?:Set<number>) {
  let message="";
  for(const {label,caseIds} of latest){
    if(!owner&&(!caseIds.length||!caseIds.every(id=>allowed?.has(id))))continue;
    const next=message?message+"، "+label:label;
    if(next.length>170)break;
    message=next;
  }
  return message||fallback;
}

// Keep delivery records immutable. Only the current in-app display uses the latest digest.
export async function currentLegalNoticeDisplay(client:PoolClient,user:{id:number;owner:boolean}) {
  const active=(await client.query<{id:number}>(
    `SELECT n.id FROM notifications n JOIN users u ON u.id=n.recipient_user_id WHERE u.id=$1
      AND n.company_id IS NULL AND n.code=$2 AND n.completed_at IS NULL AND ${legalFollowupRecipient("u")}
      ORDER BY n.id DESC LIMIT 1`,[user.id,legalFollowupNotificationCode])).rows[0];
  if(!active)return null;
  const labels=await latestLegalNoticeLabels(client);
  const caseIds=[...new Set(labels.flatMap(l=>l.caseIds))];
  const access=user.owner||!caseIds.length?[]:(await client.query<{case_id:number}>(
    "SELECT case_id FROM legal_case_access WHERE user_id=$1 AND case_id=ANY($2::int[])",
    [user.id,caseIds])).rows;
  return {id:active.id,message:formatLegalNoticeLabels(labels,user.owner,new Set(access.map(row=>row.case_id)))};
}

export async function scanLegalFollowupNotifications(client:PoolClient) {
  if(!(await client.query("SELECT pg_try_advisory_xact_lock(hashtext(current_schema()||':legal-followup-notices')) AS ok")).rows[0]?.ok)return 0;
  const disabled=await client.query(
    "SELECT 1 FROM page_settings WHERE company_id IS NULL AND page_key IN ('public.legal-cases','public.notifications') AND enabled=false",
  );
  if(disabled.rowCount)return 0;
  const template=await effectiveTemplate(client,null,legalFollowupNotificationCode);
  if(!template?.enabled||!template.implemented)return 0;
  const hours=template.minIntervalHours??defaultHours;
  const {rows}=await client.query<{id:number;owner:boolean}>(`
    SELECT u.id,u.owner FROM users u WHERE ${legalFollowupRecipient("u")}
    AND NOT EXISTS(SELECT 1 FROM notifications n
      WHERE n.company_id IS NULL AND n.recipient_user_id=u.id AND n.code=$1
      AND ((NOT n.silent_update AND n.created_at>clock_timestamp()-$2::int*interval '1 hour')
        OR n.last_reminded_at>clock_timestamp()-$2::int*interval '1 hour'))
    AND EXISTS(SELECT 1 FROM legal_records t WHERE t.kind='task'
      AND COALESCE(t.status,'') NOT IN ('verified','done','completed','submitted','حُرر الحجز — 5/5 موثق','انتهت الدفعة — الحجز محرر')
      AND COALESCE(t.status,'') !~ '^(superseded$|ملغى$|تاريخي|أرشفة|مؤجل)'
      AND (t.due_at<clock_timestamp() OR EXISTS(
        SELECT 1 FROM legal_record_cases rc JOIN legal_cases c ON c.id=rc.case_id
        WHERE rc.record_id=t.id AND c.next_hearing<=(clock_timestamp() AT TIME ZONE 'Asia/Aden')::date
      ))
      AND (u.owner OR (EXISTS(SELECT 1 FROM legal_record_cases rc WHERE rc.record_id=t.id)
        AND NOT EXISTS(SELECT 1 FROM legal_record_cases rc WHERE rc.record_id=t.id AND NOT EXISTS(
          SELECT 1 FROM legal_case_access a WHERE a.case_id=rc.case_id AND a.user_id=u.id
        ))))
    ) ORDER BY u.id LIMIT 100`,[legalFollowupNotificationCode,hours]);
  if(!rows.length)return 0;
  const latest=await latestLegalNoticeLabels(client);
  const caseIds=[...new Set(latest.flatMap(l=>l.caseIds))];
  const grants=caseIds.length?(await client.query<{user_id:number;case_id:number}>(
    "SELECT user_id,case_id FROM legal_case_access WHERE user_id=ANY($1::int[]) AND case_id=ANY($2::int[])",
    [rows.filter(u=>!u.owner).map(u=>u.id),caseIds])).rows:[];
  const byUser=new Map<number,Set<number>>();
  for(const row of grants){
    if(!byUser.has(row.user_id))byUser.set(row.user_id,new Set());
    byUser.get(row.user_id)!.add(row.case_id);
  }
  for(const {id,owner} of rows){
    const allowed=byUser.get(id);
    const message=formatLegalNoticeLabels(latest,owner,allowed);
    const eventKey="legal:follow-up:"+new Date().toISOString()+":"+id;
    await emitNotification(client,{
      code:legalFollowupNotificationCode,companyId:null,subjectUserId:id,explicitSubjectOnly:true,
      subjectKey:eventKey,streamKey:"legal:follow-up",eventKey,message:message||fallback,href:legalFollowupTaskHref,
    });
  }
  return rows.length;
}

// Only the authenticated owner can request a test, once per published report.
export async function sendLegalFollowupOwnerTest(client:PoolClient,ownerId:number,reportId:number) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema()||':legal-followup-notices'))");
  const eventKey=`legal:follow-up:owner-test:${reportId}:${ownerId}`;
  const find=async()=>(await client.query<{id:number;created_at:Date}>(
    "SELECT id,created_at FROM notifications WHERE company_id IS NULL AND code=$1 AND recipient_user_id=$2 AND event_key=$3",
    [legalFollowupNotificationCode,ownerId,eventKey])).rows[0]??null;
  const previous=await find();
  if(previous)return {notification:previous,reused:true};
  const disabled=await client.query(
    "SELECT 1 FROM page_settings WHERE company_id IS NULL AND page_key IN ('public.legal-cases','public.notifications') AND enabled=false",
  );
  if(disabled.rowCount)return null;
  const latest=(await client.query<{id:number;labels:NoticeLabel[]|null}>(
    `SELECT r.id,d.labels FROM legal_records r LEFT JOIN legal_priority_notice_digests d ON d.report_id=r.id
     WHERE r.kind='report' AND r.source_issuer=$1 AND r.status=$2 AND length(btrim(r.body))>0
       AND NOT EXISTS(SELECT 1 FROM legal_record_cases c WHERE c.record_id=r.id)
     ORDER BY r.created_at DESC,r.id DESC LIMIT 1`,
    [legalPriorityReportSource,legalPriorityReportReady])).rows[0];
  if(latest?.id!==reportId||!latest.labels?.length)return null;
  const message=formatLegalNoticeLabels(latest.labels,true);
  await emitNotification(client,{
    code:legalFollowupNotificationCode,companyId:null,subjectUserId:ownerId,explicitSubjectOnly:true,
    manualLegalOwnerTest:true,subjectKey:eventKey,streamKey:"legal:follow-up",eventKey,message:message||fallback,href:legalFollowupTaskHref,
  });
  const notification=await find();
  return notification?{notification,reused:false}:null;
}

export function startLegalFollowupNotifications(pool:Pool):()=>Promise<void>{
  let stopped=false,running:Promise<unknown>|null=null;
  const tick=()=>{
    if(stopped||running||pool.waitingCount>0)return;
    running=transaction(pool,scanLegalFollowupNotifications)
      .catch(()=>console.error("LEGAL_FOLLOWUP_NOTIFICATION_WORKER_FAILED"))
      .finally(()=>{running=null});
  };
  const timer=setInterval(tick,60_000);timer.unref();
  tick();
  return async()=>{stopped=true;clearInterval(timer);await running};
}
