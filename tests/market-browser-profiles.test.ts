import assert from "node:assert/strict";
import test from "node:test";
import { createHash,randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { interestTestPool,interestTestRemote,invokeInterestRouter } from "./helpers/interest-test-runtime.ts";
import type { User } from "../packages/contracts/src/index.ts";
import type { InterestEventInput } from "../apps/api/src/services/interest-store.ts";
import type { InterestStorage } from "../apps/api/src/services/interest-storage.ts";
import { interestEventRoutes } from "../apps/api/src/routes-interest-events.ts";

const owner:User={id:1,name:"Owner",displayName:"Owner",email:"",phone:"",image:"",
 kind:"admin",owner:true,archived:false,suspended:false,editor:false,monitor:false,createdAt:""};
const member=(id:number):User=>({...owner,id,kind:"member",owner:false});
const auth=(user:User)=>({user,tokenHash:"",csrf:""});
const key=(s:string)=>createHash("sha256").update(s).digest("hex");
const description=(keyHash:string)=>({keyHash,browser:"Chrome",os:"Windows",deviceKind:"desktop_browser"});
function event(actor:number|null,visitor:string):InterestEventInput{
 return {event_uuid:randomUUID(),subject_key:actor===null?"v:"+visitor:"u:"+actor,actor_id:actor,
  visitor_id:actor===null?visitor:null,action:"page_view",target_type:"page",target_id:0,dimension_text:"",
  label:"",pathname:"/medicine-market",occurred_at:"2099-05-02T10:00:00.123456Z"};
}
test("same browser across guest and two accounts stays one profile; other browser is separate",async t=>{
 const db=new PGlite();t.after(()=>db.close());
 for(const file of ["20261129_interest_storage","20261129_zz_interest_daily","20261202_market_browser_profiles"])
  await db.exec(await readFile("apps/api/market-migrations/"+file+".sql","utf8"));
 await db.exec("INSERT INTO analytics.interest_storage_state(singleton,run_id,phase) VALUES(TRUE,'11111111-1111-4111-8111-111111111111','active')");
 const remote=interestTestRemote(interestTestPool(db),"private-market-browser-registry-test-secret",owner);
 const visitor=randomUUID(),p=description(key(visitor));
 const x=event(null,visitor);
 assert.equal((await remote.call("append",{events:[x],browserProfile:p},null)).data.saved,1);
 await db.query("UPDATE analytics.browser_profiles SET label=$1 WHERE key_hash=$2",["جهاز اختبار",p.keyHash]);
 for(const id of [12,13]){
   const y=await remote.call("append",{events:[event(id,visitor)],browserProfile:p},member(id));
   assert.equal(y.data.saved,1);
 }
 assert.equal((await remote.call("append",{events:[x],browserProfile:p},null)).data.saved,0);
 const other=randomUUID();
 assert.equal((await remote.call("append",{events:[event(null,other)],browserProfile:description(key(other))},null)).data.saved,1);
 const old=await remote.call("append",{events:[event(13,visitor)]},member(13));
 assert.equal(old.data.saved,1,"older callers without metadata still work");
 const result=await remote.call("browser-profiles");
 assert.equal(result.status,200);assert.equal(result.cache,"private, no-store");assert.equal(result.data.items.length,2);
 const profiles=result.data.items;
 const named=profiles.find((a:{label:string})=>a.label==="جهاز اختبار");
 assert.ok(named);assert.equal(named.browser,"Chrome");
 assert.ok(!JSON.stringify(result.data).includes("keyHash")&&!JSON.stringify(result.data).includes(p.keyHash));
 assert.equal((await remote.call("browser-profiles",{},member(12))).status,403);
 assert.equal((await remote.call("browser-profiles",{},null)).status,403);
 assert.equal((await remote.call("browser-profiles",{},owner,false)).status,401);
 const activities=await remote.call("activity",{query:{}});
 const same=activities.data.items.filter((v:{browserProfileId:string})=>v.browserProfileId===named.id);
 assert.deepEqual(same.map((v:{actorId:number|null})=>v.actorId),[13,12,null]);
 assert.equal(same.find((v:{actorId:number|null})=>v.actorId===null).anonymous,true);
 assert.equal(same[0].browserLabel,"جهاز اختبار");
 assert.equal(activities.data.items.filter((row:{browserProfileId:string|null})=>row.browserProfileId===null).length,1);
 const found=await remote.call("activity",{query:{},actorIds:[],guestDeviceSearch:"اختبار"});
 assert.equal(found.status,200);
 assert.deepEqual(found.data.items.map((row:{actorId:number|null;browserProfileId:string})=>[row.actorId,row.browserProfileId]),[[null,named.id]]);
 const mixed=await remote.call("activity",{query:{},actorIds:[12],guestDeviceSearch:"اختبار"});
 assert.deepEqual(mixed.data.items.map((row:{actorId:number|null})=>row.actorId),[12,null]);
 const guestOnly=await remote.call("activity",{query:{},audience:"visitors",guestDeviceSearch:"chrome · windows"});
 assert.equal(guestOnly.status,200);
 assert.equal(guestOnly.data.items.length,2);
 assert.ok(guestOnly.data.items.every((row:{anonymous:boolean})=>row.anonymous));
 const registered=await remote.call("activity",{query:{},audience:"registered"});
 assert.equal(registered.data.items.length,3);
 assert.ok(registered.data.items.every((row:{anonymous:boolean})=>!row.anonymous));
 const byCode=await remote.call("activity",{query:{},actorIds:[],guestDeviceSearch:"MKT-"+String(named.id).padStart(6,"0")});
 assert.equal(byCode.data.items.length,1);
 assert.equal(byCode.data.items[0].browserProfileId,named.id);

});
test("core discards queued events from a different account and respects privacy headers",async()=>{
 const seen:Array<{events:InterestEventInput[];browser:unknown}>=[];
 const storage:InterestStorage={
  async mode(){return "market";},
  async append(events,user,browser){seen.push({events,browser});assert.equal(events[0].actor_id,user?.id??null);return events.length;},
  async request(){throw Error("not used");},
 };
 const pool={} as Parameters<typeof interestEventRoutes>[0],router=interestEventRoutes(pool,storage);
 const visitorId=randomUUID();
 const item=(expectedActorId:number|null)=>({id:randomUUID(),expectedActorId,action:"page_view",targetType:"page",path:"/medicine-market"});
 const r=await invokeInterestRouter(router,{path:"/interest-events",auth:auth(member(13)),
  body:{visitorId,events:[item(12),item(null),item(13)]},
  headers:{"user-agent":"Mozilla/5.0 (Windows NT 10.0) Chrome/131.0"}});
 assert.equal(r.data.saved,1);assert.equal(seen[0].events.length,1);
 assert.deepEqual(Object.keys(seen[0].browser as object).sort(),["browser","deviceKind","keyHash","os"]);
 assert.ok(!JSON.stringify(seen[0].browser).includes(visitorId));
 await invokeInterestRouter(router,{path:"/interest-events",auth:auth(member(13)),body:{visitorId,events:[item(13)]},headers:{"sec-gpc":"1"}});
 assert.equal(seen[1].browser,undefined);
});
