// Full production web app with an isolated local API; do not use production sessions.
// Run npm run build first and set CHROMIUM_PATH when using a system Chromium.
import assert from 'node:assert/strict';
import express from 'express';
import {chromium} from 'playwright';
const u={id:71,name:'اختبار',displayName:'مالك اختبار',owner:true,archived:false,suspended:false,editor:true,monitor:true,kind:'admin'};
const card=(id,kind,name,data)=>({id,kind,name,data,status:'published',archived:false,revision:1,createdAt:'2026-11-20T12:00:00Z',updatedAt:'2026-11-20T12:00:00Z',likes:0,comments:0,ratingCount:0,ratingAverage:null,myLiked:false,createdBy:1,statistics:{opens:0,comments:0,ratingAverage:null,ratingCount:0,relations:{}}});
const c=card(43532,'composition','تركيب الاختبار',{keywords:'عبوة',image:null});
const med=card(43762,'medicine','صنف الاختبار',{englishName:'Test medication',compositionId:c.id});
const app=express();
const gets=[];
app.use('/api',(req,res)=>{
 const mode=req.headers['x-test-mode'];
 const user=mode==='owner'||mode==='visitor'?u:mode==='employee'?{...u,id:72,owner:false,kind:'employee',editor:false,monitor:false}:null;
 const p=req.path;
 const j=x=>res.set('Cache-Control','private, no-store').json(x);
 if(p==='/auth/session')return j({user,csrf:user?'test-csrf':null,visitorOnly:mode==='visitor'});
 if(p==='/health')return j({ok:true});
 if(p.endsWith('/bump')&&req.method==='POST'){if(mode!=='owner')return res.sendStatus(403);c.updatedAt='2026-12-01T16:30:00.000Z';return j({id:c.id,updatedAt:c.updatedAt});}
 if(p.endsWith('/administrative-notes')){gets.push([mode,p]);if(mode!=='owner')return res.status(403).json({error:{code:'forbidden',message:'لا صلاحية'}});return j({notes:'ملاحظة محلية '+p.split('/')[3],revision:2});}
 if(p==='/medicine-market/meta')return j({types:[{key:'composition',label:'تركيب',fields:[{key:'keywords',label:'مفاتيح البحث',type:'text'}]},{key:'medicine',label:'صنف',fields:[]}],permissions:{canContribute:!!user},references:[],userPoints:'0'});
 if(p==='/medicine-market/cards/'+c.id)return j({card:c,comments:[],contributions:[]});
 if(p==='/medicine-market/cards/'+med.id)return j({card:med,comments:[],contributions:[]});
 if(p.endsWith('/related-medicines'))return j({items:[{...med,englishName:'Test medication'}],nextCursor:null});
 if(req.method!=='GET')return j({ok:true,opens:1});
 return j({items:[],total:0,page:1,pageSize:20,pages:[],data:[],notifications:[],companies:[]});
});
app.use(express.static('dist/public'));
app.use((req,res)=>res.sendFile(process.cwd()+'/dist/public/index.html'));
const s=app.listen(0,'127.0.0.1'); await new Promise(r=>s.on('listening',r));
const b=await chromium.launch({...(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {}),args:['--no-sandbox']});
const origin='http://127.0.0.1:'+s.address().port;
try {
for(const mode of ['owner','guest','employee','visitor']){
const context=await b.newContext({extraHTTPHeaders:{'x-test-mode':mode},serviceWorkers:'block',viewport:{width:1920,height:1080}});
await context.route(/.*/,route=>route.request().url().startsWith(origin)?route.continue():route.abort());
const p=await context.newPage();
p.on('pageerror',e=>console.log('pageerror',e.message));
await p.goto(origin+'/medicine-market?card=43532');
await p.getByRole('heading',{name:c.name,exact:true}).waitFor({timeout:15000});
const management=p.locator('details.medicine-market-card-management');
const openManagement=async()=>{
  await management.waitFor({timeout:10000});
  if(!(await management.evaluate(el=>el.open)))await management.locator('summary').click();
};
if(mode==='owner')await openManagement();
const labels=p.locator('label').filter({hasText:'ملاحظات إدارية'});
const bump=p.getByRole('button',{name:'رفع الكرت',exact:true});
if(mode==='owner')await bump.waitFor({timeout:10000});
assert.equal(await bump.count(),mode==='owner'?1:0);
if(mode==='owner'){
  assert.ok(await bump.evaluate(el=>Boolean(el.compareDocumentPosition(el.closest('section').querySelector('label')) & Node.DOCUMENT_POSITION_FOLLOWING)));
  assert.equal(await bump.getAttribute('title'),null);
  const pending=p.waitForResponse(r=>r.url().endsWith('/bump')&&r.request().method()==='POST');
  await bump.click();
  assert.equal((await pending).status(),200);
  await p.locator(`time[datetime="${c.updatedAt}"]`).waitFor({timeout:10000});
}
if(mode==='owner')await p.getByText('ملاحظة محلية '+c.id,{exact:true}).waitFor({timeout:10000});
assert.equal(await labels.count(),mode==='owner'?1:0);
const before=gets.filter(x=>x[0]===mode).length;
assert.equal(before,mode==='owner'?1:0);
if(mode==='owner'){
 const m=p.getByRole('button',{name:'فتح الكرت: '+med.name,exact:true});
 if(await m.count()){
  await m.first().click();
  await p.getByRole('heading').filter({hasText:med.name}).first().waitFor();
  await openManagement();
  await p.getByText('ملاحظة محلية '+med.id,{exact:true}).waitFor({timeout:10000});
  assert.equal(await labels.count(),1);
  assert.equal(gets.length,2);
  await p.goBack();
  await p.getByRole('heading',{name:c.name,exact:true}).waitFor();
  await openManagement();
  await p.getByText('ملاحظة محلية '+c.id,{exact:true}).waitFor({timeout:10000});
  assert.equal(await labels.count(),1);
  assert.equal(gets.length,3);
  console.log('owner transition and back OK');
 }else assert.fail('related fixture link unavailable');
}
console.log(mode,'direct editor count',mode==='owner'?1:0,'direct GET count',before);
await context.close();
}
}finally{await b.close();s.close()}
