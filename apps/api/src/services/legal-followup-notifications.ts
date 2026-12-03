import type {Pool,PoolClient} from "pg";
import {transaction} from "../db.ts";
import {effectiveTemplate,emitNotification} from "./notifications.ts";
import {legalFollowupNotificationCode,legalFollowupRecipient,legalFollowupTaskHref,legalPriorityReportSource,legalPriorityReportReady} from "./legal-followup-notification-scope.ts";

const fallback="توجد مهام في القضايا تحتاج إلى متابعة.";
const defaultHours=4;

export async function scanLegalFollowupNotifications(client:PoolClient) {
  if(!(await client.query("SELECT pg_try_advisory_xact_lock(hashtext(current_schema()||':legal-followup-notices')) AS ok")).rows[0]?.ok)return 0;
  const disabled=await client.query(
    "SELECT 1 FROM page_settings WHERE company_id IS NULL AND page_key IN ('public.legal-cases','public.notifications') AND enabled=false",
  );
  if(disabled.rowCount)return 0;
  const template=await effectiveTemplate(client,null,legalFollowupNotificationCode);
  if(!template?.enabled||!template.implemented)return 0;
  const hours=template.minIntervalHours??defaultHours;
  const {rows}=await client.query<{id:number;owner:boolean;active_notice_id:number|null;active_message:string|null;can_send:boolean}>(`
    SELECT u.id,u.owner,active_notice.id AS active_notice_id,active_notice.message AS active_message,
    (NOT EXISTS(SELECT 1 FROM notifications n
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
    )) AS can_send
    FROM users u
    LEFT JOIN LATERAL (
      SELECT n.id,n.message FROM notifications n WHERE n.company_id IS NULL AND n.recipient_user_id=u.id
        AND n.code=$1 AND n.stream_key='legal:follow-up' AND n.completed_at IS NULL
      ORDER BY n.id DESC LIMIT 1
    ) active_notice ON true
    WHERE ${legalFollowupRecipient("u")}
    ORDER BY u.id`,[legalFollowupNotificationCode,hours]);
  const recipients=rows.filter(row=>row.can_send||row.active_notice_id!==null);
  if(!recipients.length)return 0;
  const latest=(await client.query<{labels:{label:string;caseIds:number[]}[]|null}>(
    `SELECT d.labels FROM (
       SELECT r.id FROM legal_records r
       WHERE r.kind='report' AND r.source_issuer=$1 AND r.status=$2 AND length(btrim(r.body))>0
         AND NOT EXISTS(SELECT 1 FROM legal_record_cases c WHERE c.record_id=r.id)
       ORDER BY r.created_at DESC,r.id DESC LIMIT 1
      ) latest LEFT JOIN legal_priority_notice_digests d ON d.report_id=latest.id`,
    [legalPriorityReportSource,legalPriorityReportReady])).rows[0]?.labels??[];
  const caseIds=[...new Set(latest.flatMap(l=>l.caseIds))];
  const grants=caseIds.length?(await client.query<{user_id:number;case_id:number}>(
    "SELECT user_id,case_id FROM legal_case_access WHERE user_id=ANY($1::int[]) AND case_id=ANY($2::int[])",
    [recipients.filter(u=>!u.owner).map(u=>u.id),caseIds])).rows:[];
  const byUser=new Map<number,Set<number>>();
  for(const row of grants){
    if(!byUser.has(row.user_id))byUser.set(row.user_id,new Set());
    byUser.get(row.user_id)!.add(row.case_id);
  }
  let sent=0;
  for(const {id,owner,active_notice_id,active_message,can_send} of recipients){
    const allowed=byUser.get(id);
    const labels=latest.filter(l=>owner||(l.caseIds.length>0&&l.caseIds.every(key=>allowed?.has(key)))).map(l=>l.label);
    let message="";
    for(const label of labels){
      const next=message?message+"، "+label:label;
      if(next.length>170)break;
      message=next;
    }
    message=message||fallback;
    // Refresh the in-app notice without changing its delivery/read state or triggering another push.
    if(!can_send||sent>=100){
      if(active_notice_id!==null&&active_message!==message)await client.query(
        `UPDATE notifications SET message=$1,revision=revision+1,updated_at=clock_timestamp()
          WHERE id=$2 AND recipient_user_id=$3 AND code=$4 AND completed_at IS NULL AND message IS DISTINCT FROM $1`,
        [message,active_notice_id,id,legalFollowupNotificationCode]);
      continue;
    }
    const eventKey="legal:follow-up:"+new Date().toISOString()+":"+id;
    await emitNotification(client,{
      code:legalFollowupNotificationCode,companyId:null,subjectUserId:id,explicitSubjectOnly:true,
      subjectKey:eventKey,streamKey:"legal:follow-up",eventKey,message,href:legalFollowupTaskHref,
    });
    sent++;
  }
  return sent;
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
