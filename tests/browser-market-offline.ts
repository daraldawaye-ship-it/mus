import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import express from "express";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { chromium, type Page } from "playwright";
import { marketTypes, type MarketCard, type MarketMeta } from "../packages/contracts/src/medicine-market.ts";
import type { Pool } from "pg";
import { mountPublicDiscovery } from "../apps/api/src/market/public-discovery.ts";
import { marketNotModified, sendMarketRead } from "../apps/api/src/market/conditional-read.ts";

// Runs the real market UI, API client, IndexedDB caches and service worker against
// a disposable local server. No connection, write or invoice reaches production.
const root = resolve("apps/web");
const output = await mkdtemp(resolve(tmpdir(), "alraesy-market-offline-"));
const htmlFile = resolve(root, "market-offline-browser-test.html");
const entryFile = resolve(root, "market-offline-browser-test.tsx");
const fixture = `import React,{useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {BrowserRouter} from 'react-router-dom';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {SessionProvider,useSession,api} from './src/api';
import {OfflineStatus} from './src/OfflineStatus';
import {pendingForUser,queueOfflineOperation} from './src/offline-storage';
import {getMarketCacheScope,getMarketReadStatus} from './src/market-offline';
import {returnToOnline} from './src/connection-mode';
import {prepareInstall} from './src/app-install';
import {MedicineMarketPage} from './src/pages/MedicineMarketPage';
import './src/styles.css';
prepareInstall();
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
function Fixture(){
 const session=useSession();
 useEffect(()=>{window.marketOfflineTest={api,scope:getMarketCacheScope,status:getMarketReadStatus,
  reloadSession:session.reloadSession,logout:session.logout,returnToOnline,
  loginWithPassword:session.loginWithPassword, pendingForUser, queueOfflineOperation,
  session:()=>({userId:session.user?.id??null,visitorOnly:!!session.visitorOnly,
   offlineMode:session.offlineMode,requiresOnlineLogin:session.requiresOnlineLogin,
   loading:session.loading,error:session.error}),
  invalidate:()=>client.invalidateQueries({queryKey:['medicine-market']})};});
 if(session.loading)return <p>جارٍ بدء الاختبار المحلي…</p>;
 const command=async(action)=>{await fetch('/_offline_test/'+action,{method:'POST'});
  if(action==='disconnect'){location.reload();return;}
  if(action==='owner')await session.reloadSession();
  if(action==='reconnect')await returnToOnline();
  await client.invalidateQueries({queryKey:['medicine-market']});};
 return <><details style={{padding:'8px'}}><summary>أدوات الاختبار المحلي</summary>
  <button onClick={()=>command('price')}>تغيير سعر الاختبار</button>
  <button onClick={()=>command('disconnect')}>قطع الاتصال وإعادة الفتح</button>
  <button onClick={()=>command('reconnect')}>إعادة اتصال الاختبار</button>
  <button onClick={()=>command('owner')}>دخول مالك الاختبار</button>
  <button onClick={()=>session.logout()}>خروج حساب الاختبار</button>
  <button onClick={()=>command('deny')}>حجب قراءة الاختبار</button>
 </details>{session.user && <OfflineStatus userId={session.user.id}/>}<MedicineMarketPage/></>;
}
createRoot(document.getElementById('root')).render(<QueryClientProvider client={client}><BrowserRouter><SessionProvider><Fixture/></SessionProvider></BrowserRouter></QueryClientProvider>);
`;
await writeFile(entryFile, fixture);
await writeFile(htmlFile, '<!doctype html><html lang="ar" dir="rtl"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>الرئيسي | Alraesy</title></head><body><div id="root"></div><script type="module" src="/market-offline-browser-test.tsx"></script></body></html>');

const now = "2026-11-19T00:00:00.000Z";
function card(id: number, kind: MarketCard["kind"], name: string, data: Record<string, unknown> = {}): MarketCard {
  return { id, kind, name, data, status: "published", archived: false, revision: 1,
    createdAt: now, updatedAt: now, likes: 0, ratingCount: 0, ratingAverage: null,
    myLiked: false, myRating: null, createdBy: 1,
    statistics: { opens: 0, comments: 0, ratingCount: 0, ratingAverage: null, relations: {} } };
}
const image = "/api/medicine-market/images/11111111-1111-4111-8111-111111111111";
const manufacturers = [card(903, "manufacturer", "المصنع الأول"), card(904, "manufacturer", "المصنع الثاني")];
const cards = [card(901, "agent", "وكيل الأوفلاين"), card(902, "composition", "تركيب الأوفلاين"), ...manufacturers,
  ...Array.from({ length: 45 }, (_, i) => card(101 + i, "medicine", `دواء الأوفلاين ${i + 1}`, {
    englishName: `Offline medicine ${i + 1}`, purchasePrice: "125", defaultSalePrice: "150",
    image, agentId: 901, compositionId: 902,
    ...(i >= 5 ? { manufacturerId: i >= 19 ? 903 : 904 } : {}),
    ...(i===44?{keywords:"fixture-alias45"}:{}),
  }))];
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2k0AAAAASUVORK5CYII=", "base64");
const owner = { id: 71, name: "اختبار", displayName: "مالك محلي", email: "offline@example.test",
  kind: "admin", owner: true, archived: false, suspended: false, editor: true, monitor: true };
let currentUser: typeof owner | null = null;
let currentVisitorOnly = false;
let sessionRequests = 0;
let sessionResponse: { kind: "transport" } | { kind: "html" | "json"; status: number } | null = null;
let denyMarket = false;
let heldSession: Promise<void> | null = null;
let heldCardResponse: Promise<void> | null = null;
let heldRelatedResponse: Promise<void> | null = null;
const responses: { path: string; status: number; conditional: boolean }[] = [];
const app = express();
let disconnected = false;
app.use((req, _res, next) => {
  if (disconnected && req.path !== '/_offline_test/reconnect') { req.socket.destroy(); return; }
  next();
});
app.use(express.json());
app.post('/_offline_test/:command', (req, res) => {
  if(req.params.command === 'price') cards.find(c => c.id === 145)!.data.defaultSalePrice = '275';
  if(req.params.command === 'owner') currentUser = owner;
  if(req.params.command === 'deny') denyMarket = true;
  if(req.params.command === 'reconnect') { disconnected = false; denyMarket = false; }
  res.json({ ok: true });
  if(req.params.command === 'disconnect') disconnected = true;
});
app.get("/api/health", (_req, res) => res.json({ ok: true }));
const liveSession = () => ({ user: currentUser, csrf: currentUser ? "test-csrf" : null,
  visitorOnly: !!currentUser && currentVisitorOnly });
app.get("/api/auth/session", async (req, res) => {
  sessionRequests++;
  if (sessionResponse?.kind === "transport") { req.socket.destroy(); return; }
  if (sessionResponse?.kind === "html") {
    res.status(sessionResponse.status).type("text/html").send("<!doctype html><title>Unavailable</title>"); return;
  }
  if (sessionResponse?.kind === "json") {
    res.status(sessionResponse.status).json({ error: { code: "forbidden", message: "انتهى تفويض الجلسة" } }); return;
  }
  if (heldSession) await heldSession;
  res.json(liveSession());
});
app.post("/api/auth/login", (req, res) => {
  if (req.body.email !== owner.email || req.body.password !== "offline-test-password") {
    res.status(401).json({ error: { code: "invalid_login", message: "بيانات الاختبار غير صحيحة" } }); return;
  }
  currentUser = owner;
  currentVisitorOnly = false;
  res.json(liveSession());
});
app.post("/api/auth/logout", (_req, res) => {
  currentUser = null;
  currentVisitorOnly = false;
  res.json({ ok: true });
});
const postedInvoices: { userId: number; key: string }[] = [];
app.post("/api/companies/2/invoices", (req, res) => {
  if (!currentUser || req.header("X-CSRF-Token") !== "test-csrf") {
    res.status(403).json({ error: { message: "no verified session" } }); return;
  }
  postedInvoices.push({ userId: currentUser.id, key: req.body.idempotencyKey });
  res.json({ id: 1 });
});
app.use("/api/medicine-market", async (req, res) => {
  if (denyMarket) { res.status(403).json({ error: { code: "forbidden", message: "السوق غير متاح لهذا الحساب" } }); return; }
  res.set("Cache-Control", "private, no-cache");
  res.once("finish", () => responses.push({ path: req.url, status: res.statusCode, conditional: !!req.get("If-None-Match") }));
  if (req.method !== "GET") { res.json({ ok: true, opens: 1 }); return; }
  if (/^\/images\/|\/image-variants\//.test(req.path)) {
    if (!marketNotModified(req, res, png)) res.type("image/png").send(png);
    return;
  }
  const json = (value: unknown) => sendMarketRead(req, res, value);
  if (req.path === "/meta") {
    const meta: MarketMeta = {
      types: marketTypes.filter(t => ["medicine", "agent", "composition"].includes(t.key)).map(t => ({ ...t,
        fields: t.fields.filter(f => f.visibility === "public" || currentUser?.owner && !currentVisitorOnly).map(f => ({ ...f, points: { add: 0, edit: 0 }, policyRevision: 1 })) })),
      permissions: { canContribute: !!currentUser, canConfigure: false, canModerate: false,
        canArchive: false, canSeeAccounting: !!currentUser && !currentVisitorOnly, canSeeMinistry: !!currentUser && !currentVisitorOnly },
      references: [], userPoints: "0",
    };
    json(meta); return;
  }
  const visible = (item: MarketCard) => ({ ...item, data: { ...item.data,
    ...(currentUser && !currentVisitorOnly ? { accountingMappings: [{ system: "بيانات المالك الخاصة", identifier: "private-owner-only" }] } : {}) } });
  if (req.path === "/cards") {
    if (heldCardResponse) await heldCardResponse;
    const kind = String(req.query.kind ?? "");
    const q = String(req.query.q ?? "").toLowerCase();
    const page = Number(req.query.page) || 1, pageSize = Number(req.query.pageSize) || 20;
    const items = cards.filter(c => (!kind || c.kind === kind) && (!q || `${c.id} ${c.name} ${c.data.englishName ?? ""}`.toLowerCase().includes(q)))
      .sort((a, b) => b.id - a.id);
    json({ items: items.slice((page - 1) * pageSize, page * pageSize).map(visible), total: items.length, page, pageSize }); return;
  }
  const related = /^\/cards\/(\d+)\/related-medicines$/.exec(req.path);
  if (related) {
    const cursor = Number(req.query.cursor) || Number.MAX_SAFE_INTEGER;
    if (related[1] === "901" && cursor === 126 && heldRelatedResponse) await heldRelatedResponse;
    const items = cards.filter(c => c.kind === "medicine" && c.id < cursor).sort((a, b) => b.id - a.id);
    const slice = items.slice(0, 20);
    json({
      items: slice.map(c => ({ ...visible(c), englishName: String(c.data.englishName) })),
      nextCursor: items.length > 20 ? slice.at(-1)!.id : null,
      ...(related[1] === "901" && {
        manufacturers: manufacturers.filter(m => slice.some(c => c.data.manufacturerId === m.id))
          .map(({ id, name }) => ({ id, name })),
      }),
    }); return;
  }
  const detail = /^\/cards\/(\d+)$/.exec(req.path);
  if (detail) {
    const item = cards.find(c => c.id === Number(detail[1]));
    if (!item) { res.status(404).json({ error: { message: "الكرت غير موجود", code: "missing" } }); return; }
    json({ card: visible(item), comments: [], contributions: [] }); return;
  }
  res.status(404).json({ error: { code: "missing", message: "مسار غير موجود في الاختبار" } });
});
app.use("/api", (_req, res) => res.json({ items: [], total: 0, page: 1, pageSize: 20 }));

let server: ReturnType<typeof app.listen> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let testPage: Page | undefined;
async function api(page: Page, path: string, fresh = false) {
  return page.evaluate(async ({ path, fresh }) => (window as any).marketOfflineTest.api(path, { marketFresh: fresh }), { path, fresh });
}
async function cacheReady(page: Page, path: string) {
  await page.waitForFunction(path => !!(window as any).marketOfflineTest?.status(path)?.savedAt, path);
}
async function sessionReady(page: Page, expected: {
  userId: number | null; offlineMode?: boolean; visitorOnly?: boolean; requiresOnlineLogin?: boolean;
}) {
  await page.waitForFunction(expected => {
    const session = (window as any).marketOfflineTest?.session();
    return session && !session.loading && Object.entries(expected).every(([key, value]) => session[key] === value);
  }, expected);
}
async function signInOwner(page: Page) {
  await page.evaluate(() => (window as any).marketOfflineTest.loginWithPassword("offline@example.test", "offline-test-password"));
  await sessionReady(page, { userId: owner.id, offlineMode: false, visitorOnly: false, requiresOnlineLogin: false });
}
try {
  await build({ configFile: false, root, plugins: [react()], publicDir: false,
    logLevel: "error", build: { outDir: output, emptyOutDir: true,
      rollupOptions: { input: htmlFile } } });
  const html = await readFile(resolve(output, "market-offline-browser-test.html"), "utf8");
  const assets = (await readdir(resolve(output, "assets"))).filter(f => /\.(js|css)$/.test(f)).map(f => "/assets/" + f);
  // The real worker additionally insists on the two operational route chunks;
  // these harmless fixture chunks allow exercising its atomic shell publication.
  assets.push("/assets/CommercePages-fixture.js", "/assets/FinancePages-fixture.js");
  app.get(["/assets/CommercePages-fixture.js", "/assets/FinancePages-fixture.js"], (_req, res) => res.type("application/javascript").send("/* test shell route */"));
  app.get("/offline-core-assets.json", (_req, res) => res.json({ required: assets, optional: [] }));
  app.get("/offline-assets.json", (_req, res) => res.json(assets));
  app.get("/push-sw.js", (_req, res) => res.type("application/javascript").sendFile(resolve(root, "public/push-sw.js")));
  app.get(["/site-icon.png", "/site-icon-512.png"], (_req, res) => res.type("image/png").send(png));
  app.get("/site.webmanifest", (_req, res) => res.type("application/manifest+json").send('{}'));
  mountPublicDiscovery(app,"https://fixture.example",resolve(output,"market-offline-browser-test.html"),
    {query:async()=>({rows:[]})} as unknown as Pick<Pool,"query">,undefined,async (kind,id)=>{
      const item=kind==="card"?cards.find(x=>x.id===id):undefined;
      return item?{title:item.name,description:"صفحة عامة تجريبية",image,links:[]}:null;
    });
  app.use(express.static(output));
  app.get("/{*path}", (_req, res) => res.type("text/html").send(html));
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server!.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  if (process.env.MARKET_OFFLINE_SERVE_ONLY === '1') {
    console.log(`MARKET_OFFLINE_TEST_SERVER ${origin}`);
    await new Promise<void>(() => {});
  }
  browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), headless: true, args: ["--no-sandbox"] });
  const context = await browser.newContext({ viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true });
  context.setDefaultTimeout(15000);
  const page = await context.newPage();
  testPage = page;
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`${origin}/?kind=medicine`);
  await page.getByRole("button", { name: "فتح الكرت: دواء الأوفلاين 45", exact: true }).waitFor();
  const listPath = "/medicine-market/cards?kind=medicine&q=&page=1&pageSize=18&archived=false&sort=recommended";
  await cacheReady(page, listPath);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.getByRole("button", { name: "فتح الكرت: دواء الأوفلاين 45", exact: true }).scrollIntoViewIfNeeded();
  await page.waitForFunction(() => Array.from(document.querySelectorAll(".market-card-photo-icon img")).some(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0));
  const shared=await fetch(origin+"/medicine-market?card=145").then(r=>r.text());
  assert.match(shared,/<title>دواء الأوفلاين 45<\/title>/);
  assert.match(shared,/property="og:title" content="دواء الأوفلاين 45"/);
  console.log("PASS initial catalogue, share metadata and image preparation");

  // A cold navigation reads saved cards before a slow background refresh finishes.
  cards.find(c => c.id === 145)!.data.defaultSalePrice = "275";
  let releaseCardResponse!: () => void;
  heldCardResponse = new Promise<void>(resolve => { releaseCardResponse = resolve; });
  await page.reload({ waitUntil: "domcontentloaded" });
  const first = page.getByRole("button", { name: "فتح الكرت: دواء الأوفلاين 45", exact: true });
  await first.waitFor();
  assert.match(await first.locator("xpath=ancestor::article[1]").getByTitle("سعر البيع الافتراضي",{exact:true}).innerText(), /150/,
    "Saved catalogue must appear while its new response is still held by the server");
  heldCardResponse = null;
  releaseCardResponse();
  await page.waitForFunction(() => document.querySelector('[title="سعر البيع الافتراضي"]')?.textContent?.includes("275"));
  await api(page, listPath, true);
  assert(responses.some(r => r.path.startsWith("/cards?") && r.status === 304 && r.conditional), "Unchanged JSON must use conditional 304 validation");
  console.log("PASS immediate cached display, background refresh and conditional 304");

  // Download two relation batches, leaving the third deliberately unvisited.
  await api(page, "/medicine-market/cards?kind=medicine&pageSize=45", true);
  let releaseRelatedResponse!: () => void;
  heldRelatedResponse = new Promise<void>(resolve => { releaseRelatedResponse = resolve; });
  const nextRelatedPath = "/medicine-market/cards/901/related-medicines?cursor=126";
  const pendingRelated = page.waitForRequest(request => request.url() === origin + "/api" + nextRelatedPath);
  await page.goto(`${origin}/?card=901`);
  await page.locator(".medicine-market-detail-heading").waitFor();
  await page.locator(".market-related-medicines .market-compact-card").first().waitFor();
  const manufacturerGroups = page.locator(".market-related-manufacturers > div");
  await manufacturerGroups.getByRole("heading", { name: "المصنع الأول", exact: true }).waitFor();
  const footer = page.locator(".market-related-medicines .market-catalog-section-footer");
  // Bring the footer within prefetch distance but leave it out of the viewport.
  await footer.evaluate(element => {
    const rect = element.getBoundingClientRect();
    if (rect.top > window.innerHeight + 420)
      window.scrollBy(0, rect.top - window.innerHeight - 400);
  });
  await pendingRelated;
  assert.ok(await footer.evaluate(element => element.getBoundingClientRect().top > window.innerHeight),
    "The next agent page starts before the footer enters the viewport");
  await footer.getByText("جارٍ تحميل المزيد…", { exact: true }).waitFor({ state: "attached" });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  assert.deepEqual(await manufacturerGroups.getByRole("heading", { level: 3 }).allTextContents(), ["المصنع الأول"]);
  assert.equal(await manufacturerGroups.nth(0).locator(".market-compact-card").count(), 20);
  heldRelatedResponse = null;
  releaseRelatedResponse();
  await page.waitForFunction(() => document.querySelectorAll(".market-related-medicines .market-compact-card").length >= 40);
  await cacheReady(page, nextRelatedPath);
  assert.deepEqual(await manufacturerGroups.getByRole("heading", { level: 3 }).allTextContents(), ["المصنع الأول", "المصنع الثاني"]);
  assert.equal(await manufacturerGroups.nth(0).locator(".market-compact-card").count(), 26);
  assert.equal(await manufacturerGroups.nth(1).locator(".market-compact-card").count(), 14);
  console.log("PASS related medicine batches saved independently");

  await context.setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(".medicine-market-detail-heading").waitFor();
  await page.locator(".market-related-medicines .market-compact-card").first().waitFor();
  if (await page.locator(".market-related-medicines .market-compact-card").count() < 40) {
    await page.locator(".market-related-medicines .market-catalog-section-footer").scrollIntoViewIfNeeded();
  }
  await page.waitForFunction(() => document.querySelectorAll(".market-related-medicines .market-compact-card").length >= 40);
  assert.deepEqual(await manufacturerGroups.getByRole("heading", { level: 3 }).allTextContents(), ["المصنع الأول", "المصنع الثاني"]);
  assert.match(await page.locator("body").innerText(), /المحفوظ|محفوظ|دون إنترنت/);
  const savedCard = page.getByRole("button", { name: "فتح الكرت: دواء الأوفلاين 45", exact: true });
  await savedCard.click();
  // The medicine detail uses a single heading with separate Arabic and English lines.
  const savedHeading = page.locator(".medicine-market-detail-heading").getByRole("heading", { level: 2 });
  const savedArabic = savedHeading.getByText("دواء الأوفلاين 45", { exact: true });
  const savedEnglish = savedHeading.getByText("Offline medicine 45", { exact: true });
  await Promise.all([savedArabic.waitFor(), savedEnglish.waitFor()]);
  assert.equal(await savedEnglish.getAttribute("lang"), "en");
  assert.equal(await savedEnglish.getAttribute("dir"), "ltr");
  assert.match(await page.locator("body").innerText(), /جزئي|التفاصيل|المحمّل|المحمل/);
  await page.waitForFunction(() => Array.from(document.querySelectorAll("img")).some(img =>
    img.src.startsWith("blob:") && img.complete && img.naturalWidth > 0));
  // Local search may produce only the subset downloaded on this device.
  const search = await api(page, "/medicine-market/cards?kind=medicine&q=Offline%20medicine%2045&page=1&pageSize=18");
  assert((search as { items: MarketCard[] }).items.some(c => c.id === 145));
  const alias = await api(page, "/medicine-market/cards?kind=medicine&q=fixture-alias45&page=1&pageSize=18");
  assert((alias as { items: MarketCard[] }).items.some(c => c.id === 145));
  await assert.rejects(api(page, "/medicine-market/cards/987654"));
  await assert.rejects(api(page, "/medicine-market/contributions?mine=true"));
  console.log("PASS real offline shell reload, relation pages, card-from-list and local search");

  await mkdir(resolve('artifacts'), { recursive: true });
  await page.screenshot({ path: resolve('artifacts', "market-offline-phone.png"), fullPage: true });
  const geometry = await page.evaluate(() => ({ inner: innerWidth, width: document.documentElement.scrollWidth }));
  assert(geometry.width <= geometry.inner + 1, JSON.stringify(geometry));
  await context.setOffline(false);
  await page.evaluate(() => (window as any).marketOfflineTest.returnToOnline());
  currentUser = owner;
  await page.evaluate(() => (window as any).marketOfflineTest.reloadSession());
  await sessionReady(page, { userId: owner.id, offlineMode: false });
  const privateDetail = await api(page, "/medicine-market/cards/145", true) as { card: MarketCard };
  assert.equal((privateDetail.card.data.accountingMappings as { identifier: string }[])[0]!.identifier, "private-owner-only");
  const oldScope = await page.evaluate(() => (window as any).marketOfflineTest.scope());

  // An ordinary browser must retain its verified identity across a real
  // offline reload. A guest-only market test cannot detect a forced logout.
  assert.equal(await page.evaluate(() => window.matchMedia("(display-mode: standalone)").matches), false);
  await context.setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await sessionReady(page, { userId: owner.id, offlineMode: true, visitorOnly: false, requiresOnlineLogin: false });
  assert.equal(await page.evaluate(() => (window as any).marketOfflineTest.scope()), oldScope);
  const offlineOwnerDetail = await api(page, "/medicine-market/cards/145") as { card: MarketCard };
  assert.equal((offlineOwnerDetail.card.data.accountingMappings as { identifier: string }[])[0]!.identifier, "private-owner-only");
  // The worker must not substitute its cached HTML shell for any API request.
  assert.equal(await page.evaluate(async () => {
    try { await fetch("/api/auth/session"); return false; } catch { return true; }
  }), true);
  console.log("PASS authenticated browser offline reload keeps identity, scope and saved data");

  await context.setOffline(false);
  await page.evaluate(() => (window as any).marketOfflineTest.returnToOnline());
  await sessionReady(page, { userId: owner.id, offlineMode: false });

  // A connected LAN can lose the server while navigator.onLine stays true.
  sessionResponse = { kind: "transport" };
  await page.reload({ waitUntil: "domcontentloaded" });
  await sessionReady(page, { userId: owner.id, offlineMode: true });
  assert.equal(await page.evaluate(() => navigator.onLine), true);
  assert.equal(await page.evaluate(() => (window as any).marketOfflineTest.scope()), oldScope);
  const requestsBeforeReconnect = sessionRequests;
  sessionResponse = null;
  await page.evaluate(async () => {
    (window as any).marketRestoredEvents = 0;
    window.addEventListener("alraesy-network-restored", () => { (window as any).marketRestoredEvents++; });
    await (window as any).marketOfflineTest.returnToOnline();
  });
  await sessionReady(page, { userId: owner.id, offlineMode: false });
  assert(sessionRequests > requestsBeforeReconnect, "Actual network recovery must revalidate the server session");
  assert((await page.evaluate(() => (window as any).marketRestoredEvents)) > 0,
    "Recovery must be exercised through alraesy-network-restored, without a browser online event");
  console.log("PASS connected-LAN outage resumes locally and revalidates on actual network recovery");

  for (const status of [200, 503]) {
    sessionResponse = { kind: "html", status };
    await page.reload({ waitUntil: "domcontentloaded" });
    await sessionReady(page, { userId: owner.id, offlineMode: true });
    assert.equal(await page.evaluate(() => (window as any).marketOfflineTest.scope()), oldScope);
  }
  sessionResponse = null;
  await page.evaluate(() => (window as any).marketOfflineTest.reloadSession());
  await sessionReady(page, { userId: owner.id, offlineMode: false });
  console.log("PASS temporary HTML session responses preserve the verified local identity");

  currentVisitorOnly = true;
  await page.evaluate(() => (window as any).marketOfflineTest.reloadSession());
  await sessionReady(page, { userId: owner.id, visitorOnly: true, offlineMode: false });
  const visitorScope = await page.evaluate(() => (window as any).marketOfflineTest.scope());
  assert.notEqual(visitorScope, oldScope);
  const visitorDetail = await api(page, "/medicine-market/cards/145", true) as { card: MarketCard };
  assert.equal(visitorDetail.card.data.accountingMappings, undefined);
  await context.setOffline(true);
  await page.reload({ waitUntil: "domcontentloaded" });
  await sessionReady(page, { userId: owner.id, visitorOnly: true, offlineMode: true });
  assert.equal(await page.evaluate(() => (window as any).marketOfflineTest.scope()), visitorScope);
  assert.equal(((await api(page, "/medicine-market/cards/145")) as { card: MarketCard }).card.data.accountingMappings, undefined);
  console.log("PASS visitor-only identity and cache scope survive an offline reload without private fields");

  await context.setOffline(false);
  await page.evaluate(() => (window as any).marketOfflineTest.returnToOnline());
  await sessionReady(page, { userId: owner.id, visitorOnly: true, offlineMode: false });
  // Changing from visitor to a full employee scope is an explicit sign-in.
  await signInOwner(page);
  await api(page, "/medicine-market/cards/145", true);
  await page.evaluate(() => (window as any).marketOfflineTest.logout());
  await sessionReady(page, { userId: null });
  assert.notEqual(await page.evaluate(() => (window as any).marketOfflineTest.scope()), oldScope);
  const publicDetail = await api(page, "/medicine-market/cards/145", true) as { card: MarketCard };
  assert.equal(publicDetail.card.data.accountingMappings, undefined);
  console.log("PASS private account separation and logout isolation");

  await signInOwner(page);
  await context.setOffline(true);
  await page.evaluate(() => (window as any).marketOfflineTest.logout());
  await page.reload({ waitUntil: "domcontentloaded" });
  await sessionReady(page, { userId: null });
  assert.equal(await page.evaluate(() => (window as any).marketOfflineTest.scope()), "guest");
  // The old live cookie still exists; reconnecting must not undo local logout.
  assert.equal(currentUser?.id, owner.id);
  await context.setOffline(false);
  await page.evaluate(() => (window as any).marketOfflineTest.returnToOnline());
  await page.reload({ waitUntil: "domcontentloaded" });
  await sessionReady(page, { userId: null });
  console.log("PASS explicit offline logout stays signed out after reload and reconnect");

  await signInOwner(page);
  await context.setOffline(true);
  await page.evaluate(() => (window as any).marketOfflineTest.loginWithPassword("offline@example.test", "offline-test-password"));
  await sessionReady(page, { userId: owner.id, offlineMode: true, requiresOnlineLogin: true });
  const invoiceKey = "ab123456-1234-4234-8234-123456789abc";
  await page.evaluate(({ userId, key }) => (window as any).marketOfflineTest.queueOfflineOperation(
    userId, 2, "invoice", "/companies/2/invoices", { idempotencyKey: key }
  ), { userId: owner.id, key: invoiceKey });
  // A different employee's valid cookie cannot be used to send this invoice.
  currentUser = { ...owner, id: owner.id + 1 };
  const requestsBeforeDifferentUser = sessionRequests;
  await context.setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  await page.waitForTimeout(750);
  assert.ok(sessionRequests > requestsBeforeDifferentUser);
  await sessionReady(page, { userId: owner.id, requiresOnlineLogin: true });
  assert.equal(postedInvoices.length, 0);
  assert.equal(await page.evaluate(userId => (window as any).marketOfflineTest.pendingForUser(userId).then((r: unknown[]) => r.length), owner.id), 1);
  for (const reply of [null, owner]) {
    currentUser = reply;
    currentVisitorOnly = !!reply;
    const before = sessionRequests;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    for (let i=0; i<20 && sessionRequests===before; i++) await page.waitForTimeout(50);
    assert.ok(sessionRequests > before);
    await page.waitForTimeout(250);
    await sessionReady(page, { userId: owner.id, offlineMode: true, requiresOnlineLogin: true });
    assert.equal(postedInvoices.length, 0);
  }
  currentUser = owner;
  currentVisitorOnly = false;
  let releaseSession!: () => void;
  heldSession = new Promise<void>(resolve => { releaseSession = resolve; });
  const requestsBeforeDelayedSession = sessionRequests;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  for (let i=0; i<20 && sessionRequests===requestsBeforeDelayedSession; i++) await page.waitForTimeout(50);
  assert.ok(sessionRequests > requestsBeforeDelayedSession);
  assert.equal(postedInvoices.length, 0);
  heldSession = null;
  releaseSession();
  await sessionReady(page, { userId: owner.id, offlineMode: false, requiresOnlineLogin: false });
  await page.waitForFunction(userId => (window as any).marketOfflineTest.pendingForUser(userId).then((r: unknown[]) => r.length === 0), owner.id);
  assert.deepEqual(postedInvoices, [{ userId: owner.id, key: invoiceKey }]);
  console.log("PASS automatic reconnect keeps wrong employee locked, then syncs invoice once under matching authenticated employee");

  for (const denial of [{ kind: "json", status: 401 }, { kind: "html", status: 403 }] as const) {
    sessionResponse = null;
    await signInOwner(page);
    await api(page, "/medicine-market/cards/145", true);
    sessionResponse = denial;
    await page.reload({ waitUntil: "domcontentloaded" });
    await sessionReady(page, { userId: null, offlineMode: false });
    await context.setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await sessionReady(page, { userId: null });
    assert.equal(await page.evaluate(() => (window as any).marketOfflineTest.scope()), "guest");
    await context.setOffline(false);
    await page.evaluate(() => (window as any).marketOfflineTest.returnToOnline());
  }
  console.log("PASS 401 JSON and 403 HTML revoke local identity and cannot resume offline");

  sessionResponse = null;
  currentUser = null;
  await page.evaluate(() => (window as any).marketOfflineTest.reloadSession());
  await sessionReady(page, { userId: null });
  await api(page, "/medicine-market/cards/145", true);
  denyMarket = true;
  await assert.rejects(api(page, "/medicine-market/cards/145", true));
  await context.setOffline(true);
  await assert.rejects(api(page, "/medicine-market/cards/145"), "Permission rejection must revoke the saved card");
  console.log("PASS explicit permission rejection never falls back to old data");
  assert.deepEqual(errors, [], errors.join("\n"));
  console.log("MARKET_OFFLINE_BROWSER_OK");
} catch (error) {
  if (testPage && !testPage.isClosed()) {
    await mkdir(resolve('artifacts'), { recursive: true });
    await testPage.screenshot({ path: resolve('artifacts', 'market-offline-failure.png'), fullPage: true }).catch(() => {});
    console.error((await testPage.locator('body').innerText().catch(() => '')).slice(0, 5000));
  }
  throw error;
} finally {
  if (browser) await browser.close();
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); }
  await Promise.all([rm(htmlFile, { force: true }), rm(entryFile, { force: true })]);
  await rm(output, { recursive: true, force: true });
}
