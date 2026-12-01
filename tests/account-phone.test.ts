import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { canonicalAccountMobile, accountPhoneAliases, pickPhoneLogin } from "../packages/contracts/src/account-phone.ts";
import { loginSchema, companySchema } from "../packages/contracts/src/index.ts";
import { assertPhoneAvailable, phoneForAccountWrite } from "../apps/api/src/services/phone-identity.ts";

test("all supported Yemen forms and contact punctuation save as nine digits",()=>{
  for(const input of [
    "777281577","00967777281577","+967777281577","777 281 577","777-281-577",
    "٧٧٧٢٨١٥٧٧","۰۰۹۶۷ ۷۷۷–۲۸۱–۵۷۷","\u200f+٩٦٧ ٧٧٧ ٢٨١ ٥٧٧",
  ]) assert.equal(phoneForAccountWrite(input),"777281577");
  for(const input of ["77728157","7772815770","677281577","+96777728157","009677772815770","+967267281577","77728x1577"])
    assert.throws(()=>phoneForAccountWrite(input), { code:"invalid_account_mobile" });
  assert.equal(phoneForAccountWrite("+966 50 123 4567"),"+966501234567");
  assert.equal(phoneForAccountWrite("00966 50 123 4567"),"00966501234567");
});

test("stored legacy login and company contact formats are left independent",()=>{
  assert.equal(loginSchema.parse({phone:"٧٧٧٦٢٩٨٠١٢",password:"test"}).phone,"7776298012");
  assert.equal(companySchema.parse({name:"شركة",phone:"0123456",address:""}).phone,"0123456");
  assert.equal(canonicalAccountMobile("7776298012"),null);
});

test("legacy aliases prevent duplicates; password login keeps exact matches and rejects ambiguous fallbacks",async()=>{
  const values=accountPhoneAliases("777281577");
  const rows=[{phone_login_key:"+967777281577"},{phone_login_key:"00967777281577"}];
  assert.deepEqual(values,["777281577","+967777281577","00967777281577"]);
  assert.equal(pickPhoneLogin(rows,"777281577"),undefined);
  assert.equal(pickPhoneLogin(rows,"+967777281577"),rows[0]);
  assert.equal(pickPhoneLogin([rows[1]],"777281577"),rows[1]);
  const db={query:async(q:string,p:unknown[])=>{
    assert.match(q,/phone=ANY/);assert.deepEqual(p,[values,25]);
    return {rows:[{id:51}]};
  }} as unknown as PoolClient;
  await assert.rejects(assertPhoneAvailable(db,"777281577",25),{code:"phone_in_use"});
});
