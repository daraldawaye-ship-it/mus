import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import express,{type ErrorRequestHandler} from "express";
import {PGlite} from "@electric-sql/pglite";
import type {Pool} from "pg";
import type {User} from "../packages/contracts/src/index.ts";
import {mutationSecurity} from "../apps/api/src/http.ts";
import {legalIntakeRoutes} from "../apps/api/src/routes-legal-intake.ts";

test("case editor uploads privately; only owner can remove a verified staging original",async()=>{
 const db=new PGlite();
 await db.exec(`
 CREATE TABLE users(id int PRIMARY KEY);
 CREATE TABLE legal_cases(id int PRIMARY KEY,title text);
 CREATE TABLE user_site_traits(user_id int,traits text[]);
  CREATE TABLE legal_case_access(case_id int,user_id int,role text);
 CREATE TABLE page_settings(page_key text,company_id int,enabled bool);
 CREATE TABLE legal_records(id int PRIMARY KEY,kind text,body text,content_text text,source_issuer text,document_review jsonb);
 CREATE TABLE legal_record_cases(record_id int,case_id int);
 CREATE TABLE legal_document_images(record_id int);
 CREATE TABLE audit_events(actor_id int,actor_name text,scope text,company_id int,action text,target_type text,target_id int,before_value jsonb,after_value jsonb);
 INSERT INTO users VALUES(1),(15),(16);
 INSERT INTO legal_cases VALUES(20,'قضية أ'),(21,'قضية ب');
 INSERT INTO legal_case_access VALUES(20,15,'editor'),(21,15,'viewer'),(20,16,'viewer');
 `);
 await db.exec(await readFile("apps/api/migrations/20261203_legal_intake_uploads.sql","utf8"));
 await db.exec(await readFile("apps/api/migrations/20261203_z_legal_intake_size.sql","utf8"));
 await db.exec(await readFile("apps/api/migrations/20261203_zz_legal_intake_triage.sql","utf8"));
 const query=async(sql:string,args:unknown[]=[])=>{
   const r=await db.query<Record<string,unknown>>(sql,args);
   return {...r,rows:r.rows.map(x=>({...x,...(x.data instanceof Uint8Array?{data:Buffer.from(x.data)}:{})})),rowCount:r.rows.length||r.affectedRows||0};
 };
 const pool={query,connect:async()=>({query,release:()=>{}})} as unknown as Pool;
 const app=express();app.use(express.json());
 app.use((req,_res,next)=>{const id=Number(req.get("x-test-user")??"1");req.auth={user:{id,owner:id===1,displayName:"fixture",archived:false,suspended:false} as User,tokenHash:"fixture",csrf:"fixture"};next();});
 const siteOrigin="https://legal-intake.test";
 app.use(mutationSecurity(siteOrigin));
 app.post("/unrelated",(_req,res)=>res.json({ok:true}));
 app.use(legalIntakeRoutes(pool));
 const fail:ErrorRequestHandler=(err,_req,res,_next)=>{res.status(err.status??500).json({error:err.code??err.message});};
 app.use(fail);
 const s=app.listen(0,"127.0.0.1");await new Promise<void>(r=>s.once("listening",r));
 const origin="http://127.0.0.1:"+(s.address() as {port:number}).port;
 const call=async(path:string,user=1,params:RequestInit={})=>{
   const res=await fetch(origin+path,{...params,headers:{"x-test-user":String(user),"origin":siteOrigin,"x-csrf-token":"fixture",...params.headers}});
   return {status:res.status,data:await res.json()};
 };
 const pdf=Buffer.from("%PDF-1.4\nfixture");
 const upload=(caseId:number,user:number)=>call("/legal/cases/"+caseId+"/intake-upload",user,{method:"POST",headers:{"content-type":"application/octet-stream","x-legal-filename":"case.pdf"},body:new Uint8Array(pdf)});
 try{
  const binary={method:"POST",body:new Uint8Array(pdf)};
  const uploadHeaders={"content-type":"application/octet-stream","x-legal-filename":"fixture.pdf"};
  assert.equal((await call("/legal/intake",15,{...binary,headers:{...uploadHeaders,origin:"https://other.test"}})).status,403);
  assert.equal((await call("/legal/intake",15,{...binary,headers:{...uploadHeaders,"x-csrf-token":"wrong"}})).status,403);
  assert.equal((await call("/unrelated",15,{...binary,headers:uploadHeaders})).status,415);
  assert.equal((await call("/legal/intake/1/finish",1,{...binary,headers:uploadHeaders})).status,415);
  assert.equal((await call("/unrelated",15,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status,200);
  assert.equal((await upload(21,15)).status,403);
  assert.equal((await upload(20,16)).status,403);
  const received=await upload(20,15);assert.equal(received.status,201,JSON.stringify(received));
  const id=received.data.item.id;
  assert.equal((await upload(20,15)).data.item.id,id);
  assert.equal((await call("/legal/intake",16)).data.items.length,0);
  assert.equal((await call("/legal/intake",15)).data.items[0].status,"pending");
  assert.equal((await call("/legal/intake/"+id+"/chunk",15)).status,403);
  assert.equal((await call("/legal/intake/"+id+"/chunk",1)).data.base64,pdf.toString("base64"));
  const finish=(user:number,recordIds=[51])=>call("/legal/intake/"+id+"/finish",user,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({status:"complete",revision:1,sourceSha256:received.data.item.sha256,pageCount:1,recordIds,detail:"حققت الحفظ في الاختبار"})});
  assert.equal((await finish(15)).status,403);
  assert.equal((await finish(1)).status,409);
  assert.equal((await call("/legal/intake/"+id+"/chunk",1)).status,200);
  await db.query("INSERT INTO legal_records VALUES(51,'document','تحليل','تفريغ',$1,$2::jsonb)",["رفع مرفقات القضايا #"+id,JSON.stringify({sourcePage:1,manualWorkStatus:"none",automationWorkStatus:"completed"})]);
  await db.exec("INSERT INTO legal_record_cases VALUES(51,20); INSERT INTO legal_document_images VALUES(51);");
  const archived=await finish(1);assert.equal(archived.status,200,JSON.stringify(archived));
  assert.equal(archived.data.item.status,"complete");
  assert.equal((await call("/legal/intake/"+id+"/chunk",1)).status,404);
  assert.deepEqual((await db.query("SELECT record_id FROM legal_document_images")).rows,[{record_id:51}]);
  const big=new Uint8Array(20*1024*1024);big.set(Buffer.from("%PDF-1.4"));
  const max=await call("/legal/cases/20/intake-upload",15,{method:"POST",headers:{"content-type":"application/octet-stream","x-legal-filename":"maximum.pdf"},body:big});
  assert.equal(max.status,201,JSON.stringify(max));
  assert.equal(max.data.item.byte_size,20*1024*1024);

  const unsorted=(user:number,notes="هذه ملاحظة اختيارية")=>call("/legal/intake",user,{method:"POST",headers:{
    "content-type":"application/octet-stream","x-legal-filename":"triage.pdf","x-legal-notes":encodeURIComponent(notes)},body:new Uint8Array(pdf)});
  assert.equal((await call("/legal/intake",16)).data.canUpload,false);
  assert.equal((await unsorted(16)).status,403);
  assert.equal((await call("/legal/intake",15)).data.canUpload,true);
  assert.equal((await unsorted(15,"x".repeat(501))).status,400);
  const other=await unsorted(1,"");
  assert.equal(other.status,201);
  assert.equal(other.data.item.notes,"");
  const fresh=await unsorted(15);
  assert.equal(fresh.status,201,JSON.stringify(fresh));
  const freshId=fresh.data.item.id;
  assert.equal(fresh.data.item.case_id,null);
  assert.equal(fresh.data.item.notes,"هذه ملاحظة اختيارية");
  assert.equal((await unsorted(15)).data.item.id,freshId);
  assert.equal((await call("/legal/intake",15)).data.items.some((x:{id:number})=>x.id===other.data.item.id),false);
  assert.equal((await call("/legal/intake/"+freshId+"/chunk",15)).status,403);
  const finishTriage=(caseId?:number)=>call("/legal/intake/"+freshId+"/finish",1,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
    status:"complete",revision:1,caseId,sourceSha256:fresh.data.item.sha256,pageCount:1,recordIds:[52],detail:"نتيجة داخلية"
  })});
  assert.equal((await finishTriage()).status,400);
  await db.query("INSERT INTO legal_records VALUES(52,'document','تحليل','تفريغ',$1,$2::jsonb)",["رفع مرفقات القضايا #"+freshId,JSON.stringify({sourcePage:1,manualWorkStatus:"none",automationWorkStatus:"completed"})]);
  await db.exec("INSERT INTO legal_record_cases VALUES(52,21);");
  assert.equal((await finishTriage(20)).status,409);
  assert.equal((await finishTriage(21)).status,409);
  assert.equal((await call("/legal/intake/"+freshId+"/chunk",1)).status,200);
  await db.exec("INSERT INTO legal_document_images VALUES(52);");
  const sorted=await finishTriage(21);
  assert.equal(sorted.status,200,JSON.stringify(sorted));
  assert.equal(sorted.data.item.assigned_case_id,21);
  assert.equal((await call("/legal/intake/"+freshId+"/chunk",1)).status,404);
  const uploader=(await call("/legal/intake",15)).data.items.find((x:{id:number})=>x.id===freshId);
  assert.equal(uploader.case_id,null);
  assert.equal(uploader.case_title,null);
  assert.equal(uploader.detail,"");
  assert.deepEqual(uploader.record_ids,[]);
  const retry=(await unsorted(15)).data.item;
  assert.equal(retry.id,freshId);
  assert.equal(retry.assigned_case_id,undefined);
  assert.equal(retry.detail,undefined);
  const owner=(await call("/legal/intake",1)).data.items.find((x:{id:number})=>x.id===freshId);
  assert.equal(owner.case_id,21);
  assert.deepEqual(owner.record_ids,[52]);

 }finally{await new Promise<void>((r,e)=>s.close(err=>err?e(err):r()));await db.close();}
});
