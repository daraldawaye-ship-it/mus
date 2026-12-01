import assert from "node:assert/strict";
import express from "express";
import sharp from "sharp";
import {chromium} from "playwright";
const image=await sharp({create:{width:720,height:1040,channels:3,background:"#cfdae1"}}).webp().toBuffer();
const user={id:1,name:"مالك تجريبي",displayName:"مالك تجريبي",owner:true,archived:false,suspended:false,kind:"admin"};
const card={id:414,kind:"agent",name:"وكيل تجريبي",data:{},status:"published",archived:false,revision:1,
  createdAt:"2026-11-20T12:00:00Z",updatedAt:"2026-11-20T12:00:00Z",likes:0,comments:0,myLiked:false,myRating:null,ratingCount:0,ratingAverage:null};
const makePhoto=position=>({id:"bbc3b3cc-1001-4259-bb31-"+String(position).padStart(12,"0"),position});
const gallery=Array.from({length:6},(_,i)=>makePhoto(i+1)), hits=[];
const app=express().use(express.json({limit:"768kb"}));
app.use("/api",(req,res)=>{
  const path=req.path, owner=req.headers["x-gallery-mode"]==="owner";
  const j=x=>res.set("Cache-Control","private,no-cache").json(x);
  if(path==="/auth/session")return j({user:owner?user:null,csrf:owner?"test":null});
  if(path==="/health")return j({ok:true});
  if(path==="/medicine-market/meta")return j({types:[{key:"agent",label:"وكيل",fields:[]}],permissions:{canContribute:owner},references:[],userPoints:"0"});
  if(path==="/medicine-market/cards/414")return j({card,comments:[],contributions:[],linkedManufacturers:[{id:1,name:"المصنّع التجريبي"}]});
  if(path==="/medicine-market/cards/414/agent-catalog"){
    if(req.method==="GET")return j({items:gallery});
    if(!owner)return res.sendStatus(403);
    assert.match(req.body.dataUrl,/^data:image\/webp;base64,/);
    const item=makePhoto(gallery.length+1);
    gallery.push(item);return j({item});
  }
  if(path.startsWith("/medicine-market/agent-catalog-images/")){
    hits.push(path);return res.type("image/webp").send(image);
  }
  return j({items:[],total:0,page:1,pageSize:20,companies:[],notifications:[]});
});
app.use(express.static("dist/public"));
app.use((_req,res)=>res.sendFile(process.cwd()+"/dist/public/index.html"));
const server=app.listen(0,"127.0.0.1");
await new Promise(r=>server.on("listening",r));
const origin="http://127.0.0.1:"+server.address().port;
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined,args:["--no-sandbox"]});
try{
  for(const scenario of [{mode:"guest",width:390,height:844},{mode:"owner",width:1440,height:920}]){
    hits.length=0;
    const context=await browser.newContext({viewport:{width:scenario.width,height:scenario.height},extraHTTPHeaders:{"x-gallery-mode":scenario.mode},serviceWorkers:"block"});
    await context.route(/.*/,r=>r.request().url().startsWith(origin)?r.continue():r.abort());
    const page=await context.newPage();
    await page.goto(origin+"/medicine-market?card=414");
    const section=page.getByRole("region",{name:"قائمة أصناف الوكيل"});
    await section.scrollIntoViewIfNeeded();
    await section.locator("img").first().waitFor();
    const measure=await section.locator(".market-agent-catalog-track").evaluate(el=> {
      const a=el.getBoundingClientRect();
      return Array.from(el.children).map(c=>{const b=c.getBoundingClientRect();return Math.max(0,Math.min(a.right,b.right)-Math.max(a.left,b.left))/b.width});
    });
    const complete=measure.filter(x=>x>0.9).length, partial=measure.find(x=>x>0.25&&x<0.75);
    if(scenario.mode==="guest"){
      assert.equal(complete,2,JSON.stringify(measure));assert.ok(partial,JSON.stringify(measure));
      assert.equal(await section.locator("input[type=file]").count(),0);
      const next=section.getByRole("button",{name:"صور تالية"});
      await next.click();
      await section.getByRole("button",{name:"صور سابقة"}).waitFor();
      await section.getByRole("button",{name:"صور سابقة"}).click();
      await section.getByRole("button",{name:"صور سابقة"}).waitFor({state:"hidden"});
    }else{
      assert.ok(complete>2,JSON.stringify(measure));
      const png=await sharp(image).png().toBuffer();
      const other=await sharp(image).negate().png().toBuffer();
      await section.locator("input[type=file]").setInputFiles([{name:"one.png",mimeType:"image/png",buffer:png},{name:"two.png",mimeType:"image/png",buffer:other}]);
      await section.getByRole("status").filter({hasText:"تم حفظ 2 من 2"}).waitFor();
      assert.equal(gallery.length,8);
    }
    assert.ok(hits.every(path=>path.endsWith("/thumbnail")));
    const mainResponse=page.waitForResponse(r=>r.url().endsWith("/main"));
    await section.getByRole("button",{name:"معاينة صفحة 1 من قائمة أصناف الوكيل",exact:true}).click();
    assert.equal((await mainResponse).status(),200);
    await page.getByRole("dialog").locator('img[src^="blob:"]').waitFor();
    assert.equal(hits.filter(path=>path.endsWith("/main")).length,1);
    console.log(scenario.mode,complete,"fully visible; main on click only");
    await context.close();
  }
}finally{await browser.close();server.close();}
