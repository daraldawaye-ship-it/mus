// Local fixture only: no production accounts, API calls or card writes.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import express from "express";
import {chromium} from "playwright";
const user={id:71,name:"مستخدم71",displayName:"مستخدم71",kind:"member",owner:false,editor:false,monitor:false,archived:false,suspended:false};
const make=(id,name,data,facts)=>({id,kind:"medicine",name,data,medicineListFacts:facts,status:"published",archived:false,
  createdBy:1,revision:1,createdAt:"2026-12-03T12:00:00Z",updatedAt:"2026-12-03T12:00:00Z",likes:101,ratingCount:0,ratingAverage:null,myRating:null,myLiked:false,
  statistics:{opens:5,comments:3,ratingCount:0,ratingAverage:null,relations:{alternatives:2,prescriptions:7}}});
const complete=make(7237,"فابي ديكلوفاست دي تي 50 ملغ أقراص اسم طويل جدًا لاختبار نهاية السطر",
  {englishName:"Vapi Diclofast DT 50 mg Tablets Long English Title",compositionId:40,agentId:50,defaultSalePrice:"1500",purchasePrice:"1200",
  image:"/api/medicine-market/images/40a3c831-cfc1-4d03-994f-db74675bb717"},
  {composition:"Diclofenac 50 mg Tablets",dosageForm:"أقراص",classification:"مضادات الالتهاب",agent:"وكيل",manufacturer:"مصنع"});
const blank=make(7252,"فابي جرام دي إس 100 ملغ/5 مل معلق",{},
  {composition:null,dosageForm:null,classification:null,agent:null});
const crowded=make(7253,"بطاقة اختبار المساحة",{agentId:50},{
  composition:null,dosageForm:null,classification:null,agent:"وكيل توريد المستحضرات والأدوية الطبية طويل الاسم جدًا لاختبار المساحة الضيقة",
  manufacturer:"المصنع المخفي عند ضيق المساحة"
});
const inFirstLine=cell=>{
  const y=cell.getBoundingClientRect();
  return [...cell.children].map(n=>n.getBoundingClientRect().top<y.bottom-.5);
};
const field=(key,label,type="text",relationKind)=>({key,label,type,visibility:"public",relationKind,points:{add:1,edit:0},policyRevision:0});
const types=[{key:"medicine",label:"الأصناف",fields:[
  field("name","اسم الصنف بالعربي"),field("englishName","اسم الصنف بالإنجليزي"),field("compositionId","التركيب","relation","composition"),
  field("agentId","الوكيل","relation","agent"),field("defaultSalePrice","سعر البيع الافتراضي","decimal"),field("purchasePrice","سعر الشراء","decimal")
]}];
const app=express();app.use(express.json());
let pending=[];
const onePixel=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z2T8AAAAASUVORK5CYII=","base64");
app.use("/api",(req,res)=>{
 const signed=req.headers.cookie?.includes("fixtureVisitor=yes");
 const p=req.path; const json=(v,status=200)=>res.status(status).set("Cache-Control","private, no-store").json(v);
 if(p==="/auth/session")return json({user:signed?user:null,csrf:signed?"fixture":null,visitorOnly:!!signed});
 if(p==="/auth/visitor/enter") {
  if(req.body?.resume)return json({status:"guest"});
  res.cookie("fixtureVisitor","yes",{httpOnly:true,sameSite:"lax"});
  return json({status:"authenticated",user,csrf:"fixture",visitorOnly:true});
 }
 if(p==="/health")return json({ok:true});
 if(p==="/medicine-market/meta")return json({types,permissions:{canContribute:!!signed},references:[],userPoints:"0"});
 if(p==="/medicine-market/cards")return json({items:[complete,blank,crowded],total:3,page:1,pageSize:10});
 if(p===`/medicine-market/cards/${blank.id}/contributions`&&req.method==="POST"){
  assert.ok(signed); assert.equal(req.headers["x-csrf-token"],"fixture");pending.push(req.body);
  return json({card:blank,contribution:{status:"pending",published:false}},201);
 }
 if(p===`/medicine-market/cards/${blank.id}`)return json({card:blank,comments:[],contributions:[]});
 if(p===`/medicine-market/cards/${complete.id}`)return json({card:complete,comments:[],contributions:[]});
 if(p.endsWith("/image-variants/icon"))return res.type("png").send(onePixel);
 return json({items:[],total:0,page:1,pageSize:20,companies:[],notifications:[]});
});
app.use(express.static("dist/public")); app.use((_req,res)=>res.sendFile(process.cwd()+"/dist/public/index.html"));
const s=app.listen(0,"127.0.0.1"); await new Promise(r=>s.on("listening",r));
const origin="http://127.0.0.1:"+s.address().port;
const options={args:["--no-sandbox"]};
if(process.env.CHROMIUM_PATH)options.executablePath=process.env.CHROMIUM_PATH;
if(process.env.CHROMIUM_RUNTIME){const x=(await import(process.env.CHROMIUM_RUNTIME)).default; options.executablePath=await x.executablePath();options.args=x.args;}
const browser=await chromium.launch(options);
try{
 const core=JSON.parse(readFileSync("dist/public/offline-core-assets.json","utf8"));
 const font=core.required.find(x=>x.includes("Lalezar")&&x.endsWith(".woff2")); assert.ok(font);
 for(const width of [390,1280]){
  const c=await browser.newContext({viewport:{width,height:900},serviceWorkers:width===390?"block":"allow"});
  if(width===1280)await c.addCookies([{name:"fixtureVisitor",value:"yes",url:origin}]);
  const foreign=[];await c.route("**/*",r=>{if(r.request().url().startsWith(origin))return r.continue();foreign.push(r.request().url());return r.abort();});
  const p=await c.newPage();p.on("pageerror",e=>console.error("pageerror",e.message));
  await p.goto(origin+"/medicine-market?kind=medicine");
  const tile=p.locator(`[data-market-medicine-tile][data-market-card-id="${complete.id}"]`);
  await tile.waitFor();
  await p.evaluate(()=>document.fonts.load('16px "Market Lalezar"',"فابي Vapi"));
  assert.ok(await p.evaluate(()=>[...document.fonts].some(f=>f.family.includes("Market Lalezar")&&f.status==="loaded")));
  assert.equal((await tile.locator(".market-medicine-tile-title bdi").count()),2);
  assert.equal((await tile.locator('[title="الإعجابات"]').count()),0);
  assert.equal((await tile.locator(".market-medicine-tile-prices > span").count()),2);
  assert.equal((await tile.locator(".market-medicine-tile-reserved").textContent()),"");
  const dims=await tile.evaluate(e=>{
    const q=s=>e.querySelector(s).getBoundingClientRect(), close=(a,b)=>Math.abs(a-b)<2;
    const a=q(".market-medicine-tile-open"),en=q(".market-medicine-tile-english");
    const b=q(".market-medicine-tile-line-two > span:first-child"),b2=q(".market-medicine-tile-line-two > span:last-child");
    const c=q(".market-medicine-tile-line-three > span:first-child"),c2=q(".market-medicine-tile-line-three > span:last-child");
    const photo=q(".market-medicine-tile-photo"),last=q(".market-medicine-tile-reserved");
    return [a.x>en.x,close(a.width,en.width),b.x>b2.x,close(b.width*3,b2.width),c.x>c2.x,close(c.width*2,c2.width*3),close(photo.top,b.top),close(photo.bottom,c.bottom),last.top>=c.bottom,getComputedStyle(e).gridTemplateRows];
  });
  assert.deepEqual(dims.slice(0,9),new Array(9).fill(true),`At ${width}: ${JSON.stringify(dims)}`);
  assert.equal(dims[9].split(" ").length,4);
  assert.deepEqual(await tile.locator(".market-medicine-tile-agent-cell").evaluate(inFirstLine),[true,true]);
  const longAgent=p.locator('[data-market-card-id="7253"] .market-medicine-tile-agent-cell');
  assert.deepEqual(await longAgent.evaluate(inFirstLine),[true,false]);
  assert.equal(foreign.filter(u=>/fonts\.googleapis|fonts\.gstatic/.test(u)).length,0);
  if(width===390) {
   const missing=p.locator(`[data-market-medicine-tile][data-market-card-id="${blank.id}"]`);
   await missing.getByRole("link",{name:"مطلوب إدخال الاسم الإنجليزي"}).click();
   await p.waitForURL(/\/login\?marketCard=7252&marketField=englishName/);
   await p.getByRole("textbox",{name:"رقم الهاتف"}).fill("777123456");
   await p.getByRole("button",{name:"متابعة",exact:true}).click();
   await p.waitForURL(/\/medicine-market\?card=7252/);
   const area=p.locator("details.medicine-market-card-management");
   await area.locator('input[type="text"]:visible').first().waitFor();
   const input=area.locator('input[type="text"]:visible').first();
   await input.fill("Vapi Gram DS 100 mg/5 mL Suspension");
   await area.getByRole("button",{name:/حفظ/}).first().click();
   await p.getByText("تم إرسال المساهمة للمصادقة.",{exact:true}).waitFor();
   assert.equal(pending.length,1); assert.equal(pending[0].fieldKey,"englishName"); assert.equal(pending[0].expectedValue,null);
  }
  if(width===1280) {
   await p.evaluate(async()=>{await navigator.serviceWorker.register("/push-sw.js",{scope:"/"}); await navigator.serviceWorker.ready;});
   await p.waitForFunction(async fontPath=>!!navigator.serviceWorker.controller&&!!await caches.match(fontPath),font,{timeout:25000});
   await c.setOffline(true);
   await p.reload();
   await tile.waitFor({timeout:12000}).catch(async e=>{console.log("offline failed",p.url(),(await p.locator("body").innerText()).slice(0,1000));throw e;});
   await p.evaluate(()=>document.fonts.load('16px "Market Lalezar"',"فابي Vapi"));
   assert.ok(await p.evaluate(()=>[...document.fonts].some(f=>f.family.includes("Market Lalezar")&&f.status==="loaded")));
   console.log("OK: offline reload with cached Lalezar and catalog card");
  }
  console.log(`OK: ${width}px layout, local font, prices, actions`);await c.close();
 }
}finally{await browser.close();s.close();}
