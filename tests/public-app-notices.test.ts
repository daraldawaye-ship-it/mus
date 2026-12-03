import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { marketNoticeRequest, publicNoticeCondition } from "../apps/api/src/services/public-notice-scope.ts";
import { publishPublicNoticeSchema } from "../apps/api/src/routes-notifications.ts";

test("market-only sessions can reach the public inbox and device settings, not admin, legal or company routes",()=>{
  for(const [method,path] of [["GET","/notifications"],["GET","/push/status"],["GET","/push/config"],
    ["POST","/push/subscribe"],["POST","/push/unsubscribe"],["POST","/notifications/731/action"]]){
    assert.equal(marketNoticeRequest(method,path),true);
  }
  for(const [method,path] of [["POST","/notifications/public-announcements"],["GET","/legal/cases"],
    ["GET","/notification-templates"],["GET","/companies/2/notifications"],
    ["POST","/companies/2/notifications/731/action"],["POST","/ai-tasks/legal-followup-report/1/send-owner-test"]]){
    assert.equal(marketNoticeRequest(method,path),false);
  }
  const request={code:"PUBLIC_APP_OFFER",title:"عرض عام",message:"أهلًا بكم",requestId:"1b912d67-35ca-4b09-8227-1bbf1f37a517"};
  assert(!publishPublicNoticeSchema.safeParse(request).success);
  assert(publishPublicNoticeSchema.safeParse({...request,confirmPublish:true}).success);
  assert(!publishPublicNoticeSchema.safeParse({...request,confirmPublish:true,code:"LEGAL_TASK_FOLLOWUP"}).success);
});

test("the shared SQL filter allows only public offers and visit reminders, and preserves recipient isolation",async()=>{
  const db=new PGlite();
  try{
    await db.exec(`CREATE TABLE test_notices(id int,company_id int,recipient_user_id int,code text);
    INSERT INTO test_notices VALUES (1,NULL,2,'PUBLIC_APP_OFFER'),(2,NULL,2,'PUBLIC_APP_VISIT_REMINDER'),
    (3,NULL,2,'LEGAL_TASK_FOLLOWUP'),(4,2,2,'PUBLIC_APP_OFFER'),(5,NULL,2,'CHAT_DIRECT_GLOBAL'),
    (6,NULL,3,'PUBLIC_APP_OFFER'),(7,NULL,2,'OWNER_USER_REGISTERED');`);
    assert.deepEqual((await db.query(`SELECT id FROM test_notices n WHERE n.recipient_user_id=$1 AND ${publicNoticeCondition("n")} ORDER BY id`,[2])).rows,[{id:1},{id:2}]);
  }finally{await db.close();}
});

test("web push applies the visitor-only rule both when queuing and before delivery",async()=>{
  const src=await readFile("apps/api/src/services/web-push.ts","utf8");
  assert.match(src,/row\.visitor_only \? " AND "\+publicNoticeCondition\("n"\)/);
  assert.match(src,/NOT ss\.visitor_only OR "\+publicNoticeCondition\("n"\)/);
});
