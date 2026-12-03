import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

const script=readFileSync("apps/web/public/push-sw.js","utf8");
const base="https://alraesy.example";
type WindowClient={url:string;navigate:(url:string)=>Promise<WindowClient|null>;focus:()=>Promise<unknown>};

async function click(url:string,windows:WindowClient[],openWindow:(url:string)=>Promise<unknown>){
 const handlers=new Map<string,(event:any)=>void>();
 const self={location:{origin:base},clients:{matchAll:async()=>windows,openWindow},addEventListener:(t:string,h:(event:any)=>void)=>handlers.set(t,h)};
 runInNewContext(script,{self,URL});
 let completion:Promise<unknown>|undefined,closed=false;
 handlers.get("notificationclick")!({notification:{data:{url},close:()=>{closed=true}},waitUntil:(p:Promise<unknown>)=>{completion=p}});
 assert.equal(closed,true);await completion;
}
test("legacy legal push opens exact tasks URL; if OS openWindow fails use existing app",async()=>{
 const calls:string[]=[];
 const client:WindowClient={url:base+"/",navigate:async url=>{calls.push("navigate "+url);return client},focus:async()=>{calls.push("focus")}};
 await click("/legal-cases",[client],async url=>{calls.push("open "+url);return {}});
 assert.deepEqual(calls,["open "+base+"/legal-cases?from=legal-notice"]);
 calls.length=0;
 await click("/legal-cases",[client],async()=>{throw Error("unavailable")});
 assert.deepEqual(calls,["navigate "+base+"/legal-cases?from=legal-notice","focus"]);
});
test("notification navigation retries after a stale tab and rejects cross-origin URLs",async()=>{
 const calls:string[]=[];
 const bad:WindowClient={url:base+"/",navigate:async()=>{throw Error("closed")},focus:async()=>{throw Error("should not focus a closed tab")}};
 const open=async(url:string)=>{calls.push(url);return {}};
 await click("/notifications",[bad],open);
 assert.deepEqual(calls,[base+"/notifications"]);
 await click("https://other.example/legal-cases",[],open);
 assert.deepEqual(calls,[base+"/notifications"]);
});
