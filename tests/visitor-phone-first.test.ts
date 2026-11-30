import assert from "node:assert/strict";
import test from "node:test";
import type { Database } from "../apps/api/src/db.ts";
import { visitorAccountStatus } from "../apps/api/src/routes-visitor-entry.ts";

const regular = {id:3,kind:"member",owner:false,editor:false,monitor:false,
  archived:false,suspended:false,last_company_id:null,phone_verified_at:null,phone:"777123456"};
const mock = (employed:boolean) => ({query:async (q:string,args:unknown[])=>{
  assert.match(q,/FROM employees WHERE user_id/);
  assert.deepEqual(args,[regular.id]);
  return {rows:[{employed}]};
}} as unknown as Database);

test("phone-only entry never substitutes for required account authentication", async()=>{
  assert.equal((await visitorAccountStatus(mock(false),regular)).hardProtected,false);
  assert.equal((await visitorAccountStatus(mock(true),regular)).hardProtected,true);
  for (const flags of [{owner:true},{editor:true},{monitor:true},{kind:"admin"},
    {kind:"supervisor"},{archived:true},{suspended:true}])
    assert.equal((await visitorAccountStatus(mock(false),{...regular,...flags})).hardProtected,true);
});
