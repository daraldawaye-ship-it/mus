// Built web application + isolated fixture: no real account or network writes.
import assert from "node:assert/strict";
import express from "express";
import { chromium } from "playwright";
const app = express(), calls = [];
app.use(express.json());
const user = {id:3,kind:"member",name:"زائر",displayName:"زائر",owner:false,editor:false,monitor:false,archived:false,suspended:false,phone:"777123456"};
app.use("/api",(req,res)=>{
  if(req.path === "/auth/session") return res.json({user:null,csrf:null});
  if(req.path === "/auth/visitor/enter") {
    calls.push(["visitor",req.body]);
    if(req.body.resume) return res.json({status:"not_authenticated"});
    if(req.body.phone === "777000001") return res.json({status:"password_required"});
    return res.json({status:"authenticated",user,csrf:"fixture",visitorOnly:true});
  }
  if(req.path === "/auth/login") {
    calls.push(["login",req.body]);
    return res.status(401).json({error:{message:"محاولة اختبار",code:"invalid_login"}});
  }
  if(req.path === "/health") return res.json({ok:true});
  return res.json({items:[],total:0,page:1,pageSize:20,pages:[],companies:[],data:[]});
});
app.use(express.static("dist/public"));
app.use((_req,res)=>res.sendFile(process.cwd()+"/dist/public/index.html"));
const s=app.listen(0,"127.0.0.1");
await new Promise(r=>s.on("listening",r));
const url="http://127.0.0.1:"+s.address().port;
const b=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,args:["--no-sandbox"]});
try {
  const context=await b.newContext({serviceWorkers:"block"});
  await context.route(/.*/,r=>r.request().url().startsWith(url)?r.continue():r.abort());
  const p=await context.newPage();
  await p.goto(url+"/login");
  const phone=p.getByLabel("رقم الهاتف",{exact:true});
  await phone.waitFor();
  assert.equal(await p.locator("form input").count(),1);
  assert.equal(await p.getByLabel("الاسم (اختياري)").count(),0);
  assert.equal(await p.getByRole("button",{name:"الدخول بكلمة المرور",exact:true}).count(),0);
  assert.equal(await p.getByLabel("كلمة المرور").count(),0);
  await phone.fill("٧٧٧٠٠٠٠٠١");
  await p.getByRole("button",{name:"متابعة",exact:true}).click();
  const password=p.getByLabel("كلمة المرور",{exact:true});
  await password.waitFor();
  assert.equal(await phone.inputValue(),"777000001");
  assert.equal(await phone.getAttribute("readonly"),"");
  assert.deepEqual(calls.find(([,body])=>body.phone)?.[1],{phone:"777000001"});
  await password.click();
  await password.fill("fake-test");
  await p.getByRole("button",{name:"تسجيل الدخول",exact:true}).click();
  await p.getByText("محاولة اختبار",{exact:true}).waitFor();
  assert.deepEqual(calls.find(([kind])=>kind==="login")?.[1],{phone:"777000001",password:"fake-test"});
  await p.getByRole("button",{name:"تغيير الرقم",exact:true}).click();
  await phone.fill("777123456");
  await p.getByRole("button",{name:"متابعة",exact:true}).click();
  await p.waitForURL(url+"/");
  assert.deepEqual(calls.filter(([k,data])=>k==="visitor"&&data.phone).map(([,data])=>data),
    [{phone:"777000001"},{phone:"777123456"}]);
  assert.equal(calls.filter(([kind])=>kind==="login").length,1);
  console.log("Phone-only form, password challenge, change number, and visitor entry verified");
  await context.close();
} finally {
  await b.close();
  s.close();
}
