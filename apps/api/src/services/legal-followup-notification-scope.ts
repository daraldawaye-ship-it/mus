import type {Database} from "../db.ts";
export const legalFollowupNotificationCode="LEGAL_TASK_FOLLOWUP";
export const legalFollowupTrait="legalCasesFollowup";
export const legalFollowupRecipient=(u:"u"|"legal_recipient")=>`NOT ${u}.archived AND NOT ${u}.suspended
 AND (${u}.owner OR EXISTS(SELECT 1 FROM user_site_traits traits
  WHERE traits.user_id=${u}.id AND '${legalFollowupTrait}'=ANY(traits.traits)))`;
export const legalFollowupTaskHref="/legal-cases?from=legal-notice";
export const legalPriorityReportSource="تقرير أولويات متابعة القضايا #1525";
export const legalPriorityReportReady="جاهز للعرض";

type LegalActor={id:number;owner:boolean;suspended?:boolean;archived?:boolean};

// Deliberately a legal-section capability, never an elevation of user.owner.
export async function hasLegalFollowup(db:Database,user:LegalActor) {
  return !user.archived&&!user.suspended&&!!(await db.query(
    "SELECT 1 FROM user_site_traits WHERE user_id=$1 AND $2=ANY(traits)",
    [user.id,legalFollowupTrait],
  )).rowCount;
}
export async function canManageAllLegalCases(db:Database,user:LegalActor) {
  return !user.archived&&!user.suspended&&(user.owner||await hasLegalFollowup(db,user));
}
export async function readLegalPriorityReport(db:Database) {
  const {rows}=await db.query<{id:number;body:string;created_at:Date|string}>(
    `SELECT r.id, LEFT(r.body,4000) AS body,r.created_at FROM legal_records r
      WHERE r.kind='report' AND r.source_issuer=$1 AND r.status=$2 AND length(btrim(r.body))>0
        AND NOT EXISTS (SELECT 1 FROM legal_record_cases c WHERE c.record_id=r.id)
      ORDER BY r.created_at DESC,r.id DESC LIMIT 1`,[legalPriorityReportSource,legalPriorityReportReady]);
  const report=rows[0];
  return report?{id:report.id,publishedAt:new Date(report.created_at).toISOString(),summary:report.body}:null;
}
