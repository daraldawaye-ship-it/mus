// Use fixtures only; never publish a real announcement in a browser test.
import assert from "node:assert/strict";
import express from "express";
import { chromium } from "playwright";
const app = express(), publications = [];
app.use(express.json());
const user = {id:3,kind:"member",name:"مستخدم تجريبي",displayName:"مستخدم تجريبي",
  owner:false,editor:false,monitor:false,archived:false,suspended:false};
const entry = {key:"public.notifications",name:"تنبيهاتك العامة",path:"/notifications",
  enabled:true,visible:true,actionAccess:{view:true,edit:true},scope:"public",type:"page",section:"الموقع العام"};
app.use("/api",(req,res)=>{
  const owner=req.get("x-fixture-owner")==="1";
  if(req.path==="/auth/session")return res.json({user:{...user,owner},csrf:"fixture",visitorOnly:!owner});
  if(req.path==="/page-catalog")return res.json({items:[entry],total:1,page:1,pageSize:100});
  if(req.path==="/notifications/public-announcements"){
    publications.push(req.body);
    return res.status(201).json({recipients:3});
  }
  if(req.path==="/notifications")return res.json({items:[],total:0,unread:0,unreadGroups:0,page:1,pageSize:20,employees:[]});
  if(req.path==="/push/config")return res.json({enabled:false,publicKey:null});
  if(req.path==="/health")return res.json({ok:true});
  return res.json({items:[],total:0,page:1,pageSize:20,pages:[],companies:[],data:[]});
});
app.use(express.static("dist/public"));
app.use((_req,res)=>res.sendFile(process.cwd()+"/dist/public/index.html"));
const server=app.listen(0,"127.0.0.1");
await new Promise(resolve=>server.once("listening",resolve));
const origin="http://127.0.0.1:"+server.address().port;
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,args:["--no-sandbox"]});
try{
 for(const [width,height,owner] of [[390,844,false],[1280,900,true]]){
  const ctx=await browser.newContext({viewport:{width,height},serviceWorkers:"block",extraHTTPHeaders:owner?{"x-fixture-owner":"1"}:{}});
  await ctx.route(/.*/,r=>r.request().url().startsWith(origin)?r.continue():r.abort());
  const page=await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror",e=>console.error("pageerror",e.message));
  await page.goto(origin+"/medicine-market");
  const bell=page.getByRole("button",{name:/^الإشعارات،/});
  await bell.waitFor();
  await bell.click();
  await page.getByRole("link",{name:"جميع الإشعارات"}).click();
  await page.getByRole("button",{name:"إشعارات الجوال"}).click({timeout:5000}).catch(async e=>{console.error(page.url(),(await page.locator("body").innerText()).slice(0,1800));throw e});
  await page.getByText("إشعارات الجهاز",{exact:true}).waitFor();
  if(owner){
   const newNotice=page.getByRole("button",{name:"تنبيه عام جديد"});
   if(!(await newNotice.isVisible()))await page.getByRole("button",{name:"الإجراءات",exact:true}).click();
   await newNotice.click();
   await page.getByLabel("عنوان التنبيه").fill("تنبيه عرض تجريبي");
   await page.getByLabel("البيان",{exact:true}).fill("بيانات اختبار فقط");
   await page.getByRole("button",{name:"معاينة",exact:true}).click();
   assert.equal(publications.length,0);
   await page.getByRole("button",{name:"نشر للجميع",exact:true}).click();
   await page.getByText("الحسابات التي أضيف لها التنبيه: 3",{exact:true}).waitFor();
   assert.equal(publications[0].confirmPublish,true);
  }else assert.equal(await page.getByRole("button",{name:"تنبيه عام جديد",includeHidden:true}).count(),0);
  await ctx.close();
 }
 console.log("390px market-only and 1280px owner notification flows verified");
}finally{await browser.close();server.close();}
