import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { User } from "../../../../packages/contracts/src/index.ts";
import { audit } from "./audit.ts";

export async function awardFirstItemPhoto(db:PoolClient, user:User, companyId:number, itemId:number, itemName:string, imageId:string):Promise<string> {
  // Owner can add photos, but only the employee who took one gets the reward.
  if(user.owner||companyId!==2)return "0";
  const row=(await db.query<{employee_id:number; employee_name:string; points:string; revision:number}>(
    `SELECT e.id AS employee_id,e.name AS employee_name,s.points::text,s.revision
       FROM employees e JOIN reward_task_settings s ON s.company_id=e.company_id
         AND s.code='FIRST_ITEM_PHOTO' AND s.enabled AND s.repeat_rule='per-document' AND s.points>0
       WHERE e.company_id=$1 AND e.user_id=$2 AND e.active
         AND (NOT EXISTS (SELECT 1 FROM reward_task_roles r WHERE r.company_id=s.company_id AND r.code=s.code)
           OR EXISTS (SELECT 1 FROM reward_task_roles r
             JOIN employee_role_assignments a ON a.company_id=r.company_id AND a.role_id=r.role_id
             JOIN company_roles cr ON cr.company_id=a.company_id AND cr.id=a.role_id
             WHERE r.company_id=s.company_id AND r.code=s.code AND a.employee_id=e.id AND a.active AND cr.active))
       FOR SHARE OF s,e`,[companyId,user.id])).rows[0];
  if(!row)return "0";
  const snapshot={source:"first-item-photo",itemId,imageId,taskCode:"FIRST_ITEM_PHOTO",taskRevision:row.revision,units:1,totalPoints:row.points};
  const result=await db.query(
    `INSERT INTO employee_wallet_entries(company_id,employee_id,employee_name,kind,points,reason,
       item_photo_item_id,task_code,task_revision,logical_line_count,idempotency_key,request_payload,created_by,created_by_name)
     VALUES($1,$2,$3,'automatic',$4,$5,$6,'FIRST_ITEM_PHOTO',$7,1,$8,$9,$10,$11)
     ON CONFLICT (company_id,item_photo_item_id) WHERE item_photo_item_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [companyId,row.employee_id,row.employee_name,row.points,(`مكافأة أول صورة — ${itemName}`).slice(0,490),
      itemId,row.revision,randomUUID(),JSON.stringify(snapshot),user.id,user.displayName]);
  if(!result.rows[0])return "0";
  await audit(db,user,"wallet.auto-award","wallet-entry",result.rows[0].id,null,snapshot,companyId);
  return row.points;
}
