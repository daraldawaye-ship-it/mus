import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validOfflineSession, compareItemsBySavedSales } from "../apps/web/src/offline-storage.ts";
import { sharedReferenceRefreshDue } from "../apps/web/src/offline-shared.ts";

test("push worker never caches API requests", () => {
  const text=readFileSync("apps/web/public/push-sw.js","utf8");
  assert.match(text,/url\.pathname\.startsWith\("\/api\/"\)/);
  assert.match(text,/request\.method !== "GET"/);
  assert.doesNotMatch(text,/fetch\([^\n]+method:\s*["']POST/);
});

test("offline outbox accepts invoices, vouchers, answers and scoped cashbox posts", () => {
  const text=readFileSync("apps/web/src/offline-storage.ts","utf8");
  assert.match(text,/type OfflineKind = "invoice" \| "voucher" \| "answer" \| "cashbox"/);
  assert.doesNotMatch(text,/type OfflineKind[^\n]*"question"/);
  assert.match(text,/questions\\\/\\d\+\\\/answers/);
});

test("offline cashbox movement replays the exact key and computes variance on the server", () => {
  const outbox=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const commerce=readFileSync("apps/web/src/pages/CommercePages.tsx","utf8");
  const server=readFileSync("apps/api/src/services/cashbox-operations.ts","utf8");
  assert.ok(outbox.includes('kind === "cashbox" && (companyId === null'));
  assert.ok(outbox.includes('existing.userId !== userId'));
  assert.ok(outbox.includes('sales/cashbox-operations'));
  assert.ok(commerce.includes('queueOfflineOperation(user.id,companyId,"cashbox",path,payload)'));
  assert.ok(commerce.includes('if (isOfflineNow() || sessionRequiresLogin())'));
  assert.ok(commerce.includes('uncertain && await saveCashboxOnDevice()'));
  assert.ok(commerce.includes('سيؤكد الخادم الرصيد'));
  assert.ok(server.includes('idempotency_key=$2'));
  assert.ok(server.includes('variance=book-amount'));
});

test("invoice, vouchers and employee cashbox restore authorized defaults without network", () => {
  const phase2=readFileSync("apps/web/src/phase2.tsx","utf8");
  const commerce=readFileSync("apps/web/src/pages/CommercePages.tsx","utf8");
  const finance=readFileSync("apps/web/src/pages/FinancePages.tsx","utf8");
  const controls=readFileSync("apps/web/src/control.ts","utf8");
  const warm=readFileSync("apps/web/src/offline-shared-master.ts","utf8");
  const status=readFileSync("apps/web/src/OfflineStatus.tsx","utf8");
  assert.match(phase2,/useDefaultYerCurrency/);
  assert.match(phase2,/useDefaultCompanyBranch/);
  assert.match(phase2,/networkMode: "always"/);
  assert.match(phase2,/for\(const code of \["HQ","MAIN"\]\)/);
  assert.match(phase2,/\$\{resource\}\?type=branches/);
  assert.match(controls,/networkMode: "always"/);
  assert.match(commerce,/const defaultBranch = useDefaultCompanyBranch\(companyId\)/);
  assert.match(commerce,/networkMode: "always"/);
  assert.match(commerce,/kind === "purchase" \? showroomQuery\.data\.items\.find/);
  assert.match(commerce,/purchaseDefaultId/);
  assert.match(commerce,/sessionRequiresLogin\(\)/);
  assert.match(finance,/useDefaultCompanyBranch\(companyId, "financial-options"\)/);
  assert.match(finance,/useEmployeeCashbox\(context\)/);
  assert.match(finance,/sessionRequiresLogin\(\)/);
  assert.match(finance,/setBranch\(defaultBranch\)/);
  assert.match(warm,/refreshOfflineDocumentDefaults/);
  assert.match(warm,/await rememberRead\(path,result\)/);
  assert.match(warm,/offlineUser\(\)!==userId/);
  assert.match(status,/refreshOfflineDocumentDefaults\(userId,companyId\)/);
  // Never guess IDs or set money amounts when the server provided no master card.
  assert.doesNotMatch(commerce,/currencyId:\s*1,\s*branchId:\s*1/);
  assert.match(commerce,/getFullYear\(\)/);
  assert.match(finance,/getFullYear\(\)/);
});

test("only confirmed server responses can post financial documents", () => {
  const finance=readFileSync("apps/web/src/pages/FinancePages.tsx","utf8");
  const commerce=readFileSync("apps/web/src/pages/CommercePages.tsx","utf8");
  assert.match(finance,/queueOfflineOperation/);
  assert.match(commerce,/queueOfflineOperation/);
  assert.match(finance,/محليًا فقط/);
  assert.match(commerce,/لم تتغير الأرصدة أو المخزون بعد/);
});

test("browser shows no download controls and application detects its display mode", () => {
  const status=readFileSync("apps/web/src/OfflineStatus.tsx","utf8");
  const setup=readFileSync("apps/web/src/AppSetup.tsx","utf8");
  const install=readFileSync("apps/web/src/app-install.ts","utf8");
  assert.match(status,/if \(!isAppWindow\(\)\) return null;/);
  assert.match(status,/syncPending/);
  assert.match(status,/item-changes/);
  assert.match(setup,/<details className="app-install-guide">/);
  assert.match(setup,/<DevicePushBootstrap/);
  assert.match(install,/export const isAppWindow/);
  assert.match(install,/updateViaCache: "none"/);
});
test("new worker installation rotates only the static shell cache", () => {
  const worker=readFileSync("apps/web/public/push-sw.js","utf8");
  assert.match(worker,/alraesy-static-offline-20261030-v5/);
  assert.doesNotMatch(worker,/caches\.delete\(shellCache\)/);
  assert.match(worker,/url\.pathname\.startsWith\("\/api\/"\)/);
});

test("worker refreshes only overview after upgrade, not unsaved invoice forms", () => {
  const worker=readFileSync("apps/web/public/push-sw.js","utf8");
  assert.doesNotMatch(worker,/client\.navigate\(url\.href\)/);
  assert.match(worker,/keys\.slice\(0,-3\)/);
  assert.doesNotMatch(worker,/caches\.delete\(.*alraesy-device-v1/);
});

test("invoice and work routes render before nonblocking device setup", () => {
  const app=readFileSync("apps/web/src/App.tsx","utf8");
  const setup=readFileSync("apps/web/src/AppSetup.tsx","utf8");
  const style=readFileSync("apps/web/src/styles.css","utf8");
  const main=app.indexOf('<main className="main-content"');
  const routes=app.indexOf("<Routes>",main);
  const endRoutes=app.indexOf("</Routes>",routes);
  const device=app.indexOf("<AppSetup",main);
  const endMain=app.indexOf("</main>",main);
  assert.ok(main>=0 && routes>main && endRoutes>routes);
  assert.ok(device>endRoutes && endMain>device,
    "Device download status must never reserve space above an invoice");
  assert.match(style,/\.app-device-setup:not\(:has\(/);
  assert.match(style,/display: none !important;/);
  assert.match(setup,/<OfflineStatus/);
  assert.match(setup,/<DevicePushBootstrap/);
  const status=readFileSync("apps/web/src/OfflineStatus.tsx","utf8");
  assert.match(status,/window\.setInterval\(resume, 120_000\)/);
  assert.match(status,/scheduleNextBatch/);
  assert.match(status,/return null;/);
});

test("offline sales, purchases, receipts and payments require a complete cached release", () => {
  const worker = readFileSync("apps/web/public/push-sw.js", "utf8");
  const install = readFileSync("apps/web/src/app-install.ts", "utf8");
  const main = readFileSync("apps/web/src/main.tsx", "utf8");
  // The two invoice kinds use CommercePages, both voucher kinds FinancePages.
  for (const expected of [
    "CommercePages-", "FinancePages-", "offline-assets.json", "offline-core-assets.json",
    "await Promise.all(assets.slice", 'await cache.put("/", htmlResponse)',
    "assertStaticResponse(path, response)",
    "if (warmingBundle) return warmingBundle",
  ]) assert.ok(worker.includes(expected), expected);
  assert.ok(install.includes("alraesy:warm-static"));
  assert.ok(install.includes('addEventListener("online", warmStaticAssets)'));
  assert.ok(main.includes("errorElement: <RouteLoadError />"));
  // No authenticated API responses or financial POSTs are ever stored.
  assert.ok(worker.includes('url.pathname.startsWith("/api/")'));
  assert.ok(worker.includes('request.method !== "GET"'));
  assert.ok(!worker.includes('method: "POST"'));
});

test("only a recent unrevoked local identity can resume without network", () => {
  const now=Date.UTC(2026,9,30);
  const previous={user:{id:7,suspended:false,archived:false},savedAt:now-3600000};
  assert.equal(validOfflineSession(previous,now),true);
  assert.equal(validOfflineSession({...previous,savedAt:now-8*86400000},now),false);
  assert.equal(validOfflineSession({...previous,savedAt:now+1000},now),false);
  assert.equal(validOfflineSession({...previous,user:{...previous.user,suspended:true}},now),false);
  assert.equal(validOfflineSession({...previous,user:{...previous.user,archived:true}},now),false);
  assert.equal(validOfflineSession({...previous,user:{...previous.user,id:0}},now),false);
  assert.equal(validOfflineSession(null,now),false);
});

test("offline bootstrap never trusts a denied server session or caches credentials", () => {
  const api=readFileSync("apps/web/src/api.tsx","utf8");
  const store=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const shared=readFileSync("apps/web/src/offline-shared.ts","utf8");
  assert.match(api,/readOfflineSession\(\)/);
  assert.match(api,/restoreOfflineSharedGrants\(user\.id\)/);
  assert.match(api,/error\.status === 401 \|\| error\.status === 403/);
  assert.match(api,/clearOfflineSession\(\)/);
  assert.match(api,/window\.addEventListener\("alraesy-network-restored", onReturn\)/);
  assert.match(store,/offline-session/);
  assert.match(store,/OFFLINE_SESSION_MAX_AGE_MS = 7/);
  assert.match(store,/page-catalog/);
  assert.doesNotMatch(store,/writeOne\("offline-session"[\s\S]{0,200}csrf:/);
  assert.match(shared,/grants\.clear\(\)/);
  assert.match(shared,/clearOfflineSharedGrants/);
});

test("multiple employees can sign out and authenticate locally without leaking server sessions", () => {
  const storage=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const session=readFileSync("apps/web/src/api.tsx","utf8");
  const login=readFileSync("apps/web/src/pages/PublicPages.tsx","utf8");
  const status=readFileSync("apps/web/src/OfflineStatus.tsx","utf8");
  const security=readFileSync("apps/api/src/http.ts","utf8");
  const app=readFileSync("apps/web/src/App.tsx","utf8");
  assert.match(storage,/alraesy-offline-accounts-v1/);
  assert.match(storage,/OFFLINE_PBKDF2_ITERATIONS = 350_000/);
  assert.match(storage,/crypto\.subtle\.deriveBits/);
  assert.match(storage,/authenticateOfflineAccount/);
  assert.match(storage,/enrollOfflineAccount/);
  assert.match(storage,/validOfflineSession\(\{user:account\.user,savedAt:account\.verifiedAt\},now\)/);
  assert.match(storage,/lockedUntil=now\+60_000/);
  assert.match(storage,/setOfflineLoginRequired\(required:boolean, clearActive=false\)/);
  assert.match(storage,/if\(clearActive\) tx\.objectStore\("verified"\)\.delete\("last"\)/);
  assert.match(session,/serverSignedOut = true/);
  assert.match(session,/freshOnlineLoginRequired = !serverSignedOut/);
  assert.match(session,/await setOfflineLoginRequired\(!serverSignedOut,true\)/);
  assert.match(session,/await authenticateOfflineAccount\(identity,password\)/);
  assert.match(session,/await saveOfflineSession\(offlineUserRecord\)/);
  assert.match(session,/freshOnlineLoginRequired && !anonymousMarketRead &&\s*path !== "\/auth\/login"/);
  assert.match(session,/if \(freshOnlineLoginRequired\) throw new Error/);
  assert.match(session,/const response = await fetch\("\/api\/auth\/session"/);
  assert.match(session,/result\?\.user\?\.id !== activeUserId \|\| !result\.csrf/);
  assert.match(status,/function offlineForSession\(\) \{ return isOfflineNow\(\) \|\| sessionRequiresLogin\(\) \|\| !hasVerifiedSyncSession\(\); \}/);
  assert.match(status,/if \(!offlineForSession\(\)\) void syncPending/);
  assert.match(status,/alraesy-auth-restored/);
  assert.match(login,/await loginWithPassword\(loginId,draft\.password\)/);
  assert.match(login,/if \(user && !requiresOnlineLogin\)/);
  assert.match(app,/requiresOnlineLogin &&/);
  // Existing cookie may belong to the last employee. Only credential-based
  // login is exempt; Origin, JSON and all other mutation CSRF checks remain.
  assert.match(security,/req\.headers\.origin !== origin/);
  assert.match(security,/req\.path !== "\/auth\/login"/);
  assert.match(security,/req\.headers\["x-csrf-token"\] !== req\.auth\.csrf/);
});

test("offline navigation refreshes latest shell instead of serving old cached login", () => {
  const worker=readFileSync("apps/web/public/push-sw.js","utf8");
  assert.match(worker,/alraesy-static-offline-20261030-v5/);
  assert.match(worker,/fetch\(request, \{cache: "no-store"\}\)/);
  assert.match(worker,/cache\.put\("\/", htmlResponse\)/);
  assert.match(worker,/shell\.match\("\/"\)/);
  assert.doesNotMatch(worker,/return await caches\.match\("\/"\)/);
  assert.match(worker,/url\.pathname\.startsWith\("\/api\/"\)/);
  assert.doesNotMatch(worker,/client\.navigate\(url\.href\)/);
});
test("offline identity is independent of catalog upgrade and recovers from outages", () => {
  const storage=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const session=readFileSync("apps/web/src/api.tsx","utf8");
  assert.match(storage,/alraesy-offline-identity-v1/);
  assert.match(storage,/resumeDatabase/);
  assert.match(storage,/resumeWrite/);
  assert.match(storage,/resumeRead/);
  assert.match(storage,/resumeClear/);
  assert.match(session,/error\.status === 401 \|\| error\.status === 403/);
  assert.match(session,/error\.status >= 500/);
  assert.match(session,/restoreOfflineSharedGrants/);
});

test("offline question history is private to user/scope and refreshed after synchronization", () => {
  const storage=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const page=readFileSync("apps/web/src/pages/QuestionsPage.tsx","utf8");
  const sync=readFileSync("apps/web/src/offline-my-history.ts","utf8");
  const routes=readFileSync("apps/api/src/routes-questions.ts","utf8");
  assert.match(storage,/personalAnswerHistory/);
  assert.match(storage,/activeUser !== userId/);
  assert.match(storage,/answerHistoryPath\(scope, questionId\)/);
  assert.match(storage,/rememberQuestionHistory/);
  assert.match(storage,/row\.kind === "answer"/);
  assert.match(page,/outcomeFor\(question/);
  assert.match(page,/personalAnswerHistory\(currentUser, scope\)/);
  assert.match(page,/storePersonalAnswer\(user\.id,scope/);
  assert.match(sync,/\/questions\/my-history/);
  assert.match(routes,/a\.user_id=\$1/);
  assert.match(routes,/latest/i);
});

test("offline appearance, page directory and top shortcuts use user-scoped caches", () => {
  const storage=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const theme=readFileSync("apps/web/src/theme.tsx","utf8");
  const shortcuts=readFileSync("apps/web/src/UserShortcuts.tsx","utf8");
  const menu=readFileSync("apps/web/src/UserShortcutMenuGrid.tsx","utf8");
  const directory=readFileSync("apps/web/src/page-directory.tsx","utf8");
  assert.match(storage,/\/appearance/);
  assert.match(storage,/\/my-shortcuts/);
  assert.match(storage,/\/page-catalog/);
  assert.match(storage,/saveAppearanceDraft/);
  assert.match(storage,/readAppearanceDraft/);
  assert.match(theme,/readAppearanceDraft/);
  assert.match(theme,/clearAppearanceDraft/);
  assert.match(theme,/window\.addEventListener\("online",onOnline\)/);
  assert.match(shortcuts,/rememberRead\(url\(companyId\),updated\)/);
  assert.match(menu,/entry\.actionAccess\.view/);
  assert.match(directory,/actionAccess\.view/);
});

test("saved monthly sale frequency sorts offline item cards without re-reading invoices", () => {
  const month={ "11":"8","12":"3","13":"8","14":"-2" };
  const cards=[
    {id:12,code:"012",barcode:null},
    {id:14,code:"014",barcode:null},
    {id:13,code:"013",barcode:"EXACT"},
    {id:11,code:"011",barcode:null},
  ];
  assert.deepEqual([...cards].sort((a,b)=>
    compareItemsBySavedSales(a,b,month)).map(row=>row.id),[11,13,12,14]);
  assert.equal([...cards].sort((a,b)=>
    compareItemsBySavedSales(a,b,month,"EXACT"))[0]?.id,13);
  const snapshot=readFileSync("apps/web/src/offline-sale-rank-sync.ts","utf8");
  const local=readFileSync("apps/web/src/offline-shared-items.ts","utf8");
  const storage=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const ui=readFileSync("apps/web/src/OfflineStatus.tsx","utf8");
  assert.match(snapshot,/if\(complete\?\.asOfDate===day\)return/);
  assert.match(snapshot,/saveSaleRankSnapshot/);
  assert.match(snapshot,/for\(let i=0;i<6/);
  assert.match(local,/readSaleRankSnapshot/);
  assert.match(storage,/activeUser!==userId/);
  assert.match(ui,/refreshDailySaleRanks/);
});

test("the default sales account uses only the logged in employee cashbox, including cached reads", () => {
  const storage=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const cashbox=readFileSync("apps/web/src/employee-cashbox.ts","utf8");
  const editor=readFileSync("apps/web/src/pages/CommercePages.tsx","utf8");
  const ranking=readFileSync("apps/api/src/services/item-sale-ranking.ts","utf8");
  assert.match(storage,/my-sales-cashbox/);
  assert.match(cashbox,/employeeId/);
  assert.match(cashbox,/my-sales-cashbox/);
  assert.match(editor,/initialInvoiceAccount\(kind, defaultCashbox, configuredPurchaseAccount\)/);
  assert.match(editor,/accountManuallyChosen\.current/);
  assert.match(ranking,/page\.key==="company\.sales"/);
  assert.doesNotMatch(ranking,/\["company\.sales","company\.purchases","company\.invoice"\]/);
});


test("offline question cache refreshes completed pages with correct public grant scope", () => {
  const shared=readFileSync("apps/web/src/offline-shared.ts","utf8");
  const questions=readFileSync("apps/web/src/offline-shared-extra.ts","utf8");
  const pack=readFileSync("apps/web/src/offline-question-pack.ts","utf8");
  const saveProgress=shared.slice(shared.indexOf("export async function saveSharedProgress"));
  assert.match(saveProgress,/companyId===0\?"public":companyId/);
  assert.doesNotMatch(questions,/if\(saved\?\.complete\) continue/);
  assert.match(questions,/saved\?\.complete\?1/);
  assert.match(questions,/allDone\?1:position/);
  assert.doesNotMatch(pack,/progress\.complete\?\[\]:/);
  assert.match(pack,/Math\.max\(2,progress\.nextPage\)/);
  assert.match(pack,/complete\?2:page\+1/);
  assert.match(pack,/gradeOfflineQuestion/);
  assert.match(pack,/item\.revision===question\.revision/);
});

test("offline invoices reuse downloaded doctors and calculate saved clearance rows", () => {
  const shared=readFileSync("apps/web/src/offline-shared.ts","utf8");
  const master=readFileSync("apps/web/src/offline-shared-master.ts","utf8");
  const api=readFileSync("apps/web/src/api.tsx","utf8");
  const commerce=readFileSync("apps/web/src/pages/CommercePages.tsx","utf8");
  const status=readFileSync("apps/web/src/OfflineStatus.tsx","utf8");
  const alerts=readFileSync("apps/web/src/InvoiceSaleAlerts.tsx","utf8");
  assert.match(shared,/lookupDownloadedDoctors/);
  assert.match(shared,/grants\.has\(userId\+":"\+companyId\+":doctors"\)/);
  assert.match(shared,/IDBKeyRange\.bound\(prefix,prefix/);
  assert.match(master,/refreshSharedDoctorDirectory/);
  assert.match(master,/sharedReferenceRefreshDue\(previous\)/);
  assert.match(status,/refreshSharedDoctorDirectory\(userId,companyId\)/);
  assert.match(api,/lookupDownloadedDoctors<T>\(path,id\)/);
  assert.match(commerce,/networkMode:"always"/);
  assert.match(commerce,/saleCustomerNumber: kind === "sale"/);
  assert.match(commerce,/doctorName: kind === "sale"/);
  assert.match(commerce,/if \(isOfflineNow\(\) \|\| sessionRequiresLogin\(\)\)/);
  assert.match(commerce,/queueOfflineOperation\(user\.id, companyId, "invoice"/);
  assert.match(commerce,/calculateInvoiceTotals/);
  assert.match(commerce,/تصريف \{rate\}%/);
  assert.match(alerts,/currentClearanceRate/);
  assert.match(alerts,/networkMode:"always"/);
});

test("offline points show last confirmed wallet balance without granting unposted rewards", () => {
  const storage=readFileSync("apps/web/src/offline-storage.ts","utf8");
  const wallet=readFileSync("apps/web/src/WalletIndicator.tsx","utf8");
  const directory=readFileSync("apps/web/src/page-directory.tsx","utf8");
  assert.match(storage,/wallet\\\/summary/);
  assert.match(storage,/sales-item-alerts/);
  assert.match(wallet,/networkMode: "always"/);
  assert.match(wallet,/آخر رصيد محفوظ دون إنترنت/);
  assert.match(wallet,/Never add provisional invoice or question points/);
  assert.match(directory,/networkMode: "always"/);
});

test("completed reference catalogs rescan daily, but not on every poll", () => {
  const day=24*60*60*1000;
  const now=Date.UTC(2026,9,31);
  assert.equal(sharedReferenceRefreshDue(null,now),true);
  assert.equal(sharedReferenceRefreshDue({page:3,complete:false},now),true);
  assert.equal(sharedReferenceRefreshDue({page:1,complete:true},now),true);
  assert.equal(sharedReferenceRefreshDue({page:1,complete:true,refreshedAt:now-120000},now),false);
  assert.equal(sharedReferenceRefreshDue({page:1,complete:true,refreshedAt:now-day},now),true);
  assert.equal(sharedReferenceRefreshDue({page:1,complete:true,refreshedAt:now+1},now),true);
  const master=readFileSync("apps/web/src/offline-shared-master.ts","utf8");
  const extra=readFileSync("apps/web/src/offline-shared-extra.ts","utf8");
  assert.ok(master.includes("sharedReferenceRefreshDue(previous)"));
  assert.ok(master.includes("previous?.complete?1:"));
  assert.ok(extra.includes("sharedReferenceRefreshDue(saved)"));
  assert.ok(extra.includes("saved?.complete?1:"));
});
