import assert from "node:assert/strict";
import {createServer} from "vite";
import {chromium} from "playwright";
import {writeFileSync, unlinkSync} from "node:fs";
// This diagnostic uses actual outbox, connection status and session components in
// Chromium with a mock API. It confirms the current gap, not a production outage.
const fixtures = new Map([
 [ "apps/web/offline-503-fixture.html", `<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/src/offline-503-fixture.tsx"></script>
` ],
 [ "apps/web/src/offline-503-fixture.tsx", `import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter} from "react-router-dom";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {SessionProvider,api,hasVerifiedSyncSession,useSession} from "./api";
import {OfflineStatus} from "./OfflineStatus";
import {pendingForUser,queueOfflineOperation} from "./offline-storage";
import {connectionSnapshot} from "./connection-mode";
const userId=71, companyId=2, path="/companies/2/invoices";
const q=new QueryClient({defaultOptions:{queries:{retry:false}}});
Object.assign(window,{fixture:{hasVerifiedSyncSession,connectionSnapshot,
  pending:()=>pendingForUser(userId),
  restore:()=>window.dispatchEvent(new Event("alraesy-auth-restored")),
  async submit(key:string){
    const payload={idempotencyKey:key,kind:"sale",fixture:true};
    try {await api(path,{method:"POST",body:payload}); return "posted";}
    catch(e){if(!(e instanceof Error)||!("status" in e)||e.status!==503)throw e;
      await queueOfflineOperation(userId,companyId,"invoice",path,payload);return "queued";}
  }
}});
function Bootstrap(){
  const {user}=useSession();
  return <>{user&&<OfflineStatus userId={user.id}/>}</>;
}
createRoot(document.getElementById("root")!).render(<BrowserRouter><QueryClientProvider client={q}><SessionProvider><Bootstrap/></SessionProvider></QueryClientProvider></BrowserRouter>);
` ],
]);
const created=[];
for(const [file,body] of fixtures){
  try { writeFileSync(file,body,{flag:"wx"}); created.push(file); }
  catch(err){for(const prior of created)unlinkSync(prior);throw err;}
}
process.on("exit",()=>{for(const file of created)unlinkSync(file);});
const opts={args:["--no-sandbox"]};
if(process.env.CHROMIUM_PATH)opts.executablePath=process.env.CHROMIUM_PATH;
if(process.env.CHROMIUM_RUNTIME){
  const bundled=(await import(process.env.CHROMIUM_RUNTIME)).default;
  opts.executablePath=await bundled.executablePath();opts.args=bundled.args;
}
const u={id:71,name:"Fixture",displayName:"Fixture",owner:true,archived:false,suspended:false,editor:true,monitor:true,kind:"admin"};
const server=await createServer({configFile:"apps/web/vite.config.ts",server:{host:"127.0.0.1",port:0}});
await server.listen();
const origin="http://127.0.0.1:"+server.httpServer.address().port;
const b=await chromium.launch(opts);
try{
 for(const lostReply of [false,true]){
  const posts=[],committed=new Set();
  const c=await b.newContext({serviceWorkers:"block"});
  const k=lostReply?"ce367ec0-67f6-4ad1-92a1-2c1f87741000":"ce367ec0-67f6-4ad1-92a1-2c1f87740999";
  await c.route("**/*",async route=>{
   const req=route.request();const url=new URL(req.url());
   if(url.origin!==origin)return route.abort();
   if(!url.pathname.startsWith("/api/"))return route.continue();
   const answer=(json,status=200)=>route.fulfill({json,status});
   if(url.pathname==="/api/auth/session")return answer({user:u,csrf:"fixture",visitorOnly:false});
   if(url.pathname==="/api/companies/2/invoices"&&req.method()==="POST"){
    const p=req.postDataJSON();assert.equal(p.idempotencyKey,k);posts.push(p);
    if(posts.length===1){if(lostReply)committed.add(k);return answer({error:{code:"temporary",message:"Fixture 503"}},503);}
    committed.add(k);return answer({invoice:{id:1000}});
   }
   return answer(url.pathname==="/api/health"?{ok:true}:{items:[],companies:[],notifications:[]});
  });
  const page=await c.newPage();page.on("pageerror",e=>console.error("pageerror",e.message));
  await page.goto(origin+"/offline-503-fixture.html");
  await page.waitForFunction(()=>window.fixture?.hasVerifiedSyncSession()&&document.querySelector("[data-alraesy-offline-instance]"));
  assert.equal(await page.evaluate(key=>window.fixture.submit(key),k),"queued");
  assert.equal(await page.evaluate(()=>window.fixture.connectionSnapshot()),"online");
  await page.evaluate(()=>fetch("/api/health").then(r=>r.json()));
  await page.waitForTimeout(6000);
  assert.equal(posts.length,1);
  assert.equal(await page.evaluate(async()=>(await window.fixture.pending()).length),1);
  await page.evaluate(()=>window.fixture.restore());
  await page.waitForFunction(async()=>!(await window.fixture.pending()).length);
  assert.equal(posts.length,2);assert.equal(committed.size,1);assert.deepEqual(posts[0],posts[1]);
  console.log(lostReply?"committed then lost reply":"initial 503 without commit",": confirmed gap and same-key replay after trigger");
  await c.close();
 }
}finally{await b.close();await server.close();}
