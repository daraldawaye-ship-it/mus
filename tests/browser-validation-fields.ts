import assert from "node:assert/strict";
import { writeFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type Browser } from "playwright";
import { createServer, type ViteDevServer } from "vite";

// Real api()/React editor, with every API response intercepted locally.
// No database, production session, or remote write is used by this regression.
const root = resolve("apps/web");
const html = resolve(root, "validation-fields-test.html");
const entry = resolve(root, "validation-fields-test.tsx");
const fields = { title: ["صحح عنوان السجل"], body: ["صحح نص الشرح"] };
let vite: ViteDevServer | undefined;
let browser: Browser | undefined;
try {
  await writeFile(html, '<!doctype html><html lang="ar" dir="rtl"><body><div id="root"></div><script type="module" src="/validation-fields-test.tsx"></script></body></html>');
  await writeFile(entry, `import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouter} from "react-router-dom";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {api,ApiFailure,SessionProvider} from "./src/api";
import {ExplanationsPage} from "./src/pages/ExplanationsPage";
window.validationApiProbe=async(path)=>{try{await api(path,{method:"POST",body:{}});return null;}
catch(error){return {isApiFailure:error instanceof ApiFailure,status:error.status,code:error.code,message:error.message,fields:error.fields};}};
const client=new QueryClient({defaultOptions:{queries:{retry:false,refetchOnWindowFocus:false}}});
createRoot(document.getElementById("root")).render(<QueryClientProvider client={client}><BrowserRouter><SessionProvider><ExplanationsPage/></SessionProvider></BrowserRouter></QueryClientProvider>);
`);
  vite = await createServer({ configFile: resolve("apps/web/vite.config.ts"), server: { host: "127.0.0.1", port: 0 } });
  await vite.listen();
  const address = vite.httpServer!.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ?? process.env.CHROMIUM_PATH;
  browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  const nodeWrites: Record<string, unknown>[] = [];
  let uploads = 0;
  const group = { id: 1, slug: "local-test", title: "شروح الاختبار", canEdit: true, defaultRead: null, defaultEdit: null };
  await page.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const send = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/api/auth/session") return send({ user: { id: 1, displayName: "اختبار محلي", kind: "admin", owner: true, archived: false, suspended: false, editor: true, monitor: true }, csrf: "local-test" });
    if (url.pathname === "/api/explanations/groups") return send({ items: [group] });
    if (url.pathname === "/api/explanations/groups/1/tree") return send({ group, items: [] });
    if (url.pathname === "/api/explanations/users") return send({ items: [] });
    if (url.pathname === "/api/explanations/nodes" && request.method() === "POST") {
      nodeWrites.push(request.postDataJSON());
      if (nodeWrites.length === 1) return send({ error: { code: "validation", message: "تحقق من الحقول المطلوبة", fields } }, 400);
      return send({ id: 11, updatedAt: "2026-01-01T00:00:00Z" }, 201);
    }
    if (url.pathname === "/api/explanations/nodes/11/assets" && request.method() === "POST") { uploads++; return send({ id: 12 }, 201); }
    if (url.pathname === "/api/explanations/nodes/11") return send({ record: { id: 11, ...nodeWrites.at(-1), canEdit: true, updatedAt: "2026-01-01T00:00:00Z" }, assets: [] });
    if (url.pathname === "/api/validation-probe") return send({ error: { code: "validation", message: "راجع المدخلات", fields: { ...fields, invalidObject: { secret: "must-not-propagate" }, invalidScalar: "not-an-array", mixed: ["رسالة آمنة", null, { secret: "must-not-propagate" }, 7, ""] } } }, 400);
    if (/^\/api\/html-(401|403|502)$/.test(url.pathname)) return route.fulfill({ status: Number(url.pathname.slice(-3)), contentType: "text/html", body: "<!doctype html><script>private-diagnostic</script>" });
    return send({ error: { code: "unexpected_test_request", message: url.pathname } }, 500);
  });
  await page.goto(`${origin}/validation-fields-test.html`);
  await page.getByRole("button", { name: "الإجراءات", exact: true }).click();
  await page.getByRole("menuitem", { name: "إضافة عنوان رئيسي", exact: true }).click();
  const title = page.getByLabel("العنوان (اختياري للفقرة)", { exact: true });
  const body = page.getByLabel("الشرح", { exact: true });
  const evidence = page.getByLabel("وجه الاستدلال (اختياري)", { exact: true });
  await title.fill("عنوان المسودة");
  await body.fill("نص المسودة الذي يجب ألا يضيع");
  await evidence.fill("دليل المسودة");
  await page.locator('input[type="file"]').setInputFiles({ name: "draft.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 local test") });
  await page.getByRole("button", { name: "حفظ السجل والمرفقات", exact: true }).click();
  const details = page.getByRole("list", { name: "أخطاء حقول السجل", exact: true });
  await details.waitFor();
  assert.equal(await details.getByRole("listitem").count(), 2);
  assert.match(await details.innerText(), /العنوان: صحح عنوان السجل/);
  assert.match(await details.innerText(), /الشرح: صحح نص الشرح/);
  assert.equal(await title.inputValue(), "عنوان المسودة");
  assert.equal(await body.inputValue(), "نص المسودة الذي يجب ألا يضيع");
  assert.equal(await evidence.inputValue(), "دليل المسودة");
  assert.equal(await title.getAttribute("aria-invalid"), "true");
  assert.equal(await body.getAttribute("aria-describedby"), "explain-field-error-body");
  assert.equal(await page.getByLabel("اسم المرفق عند العرض", { exact: true }).inputValue(), "draft.pdf");
  assert.equal(uploads, 0, "A rejected text save must not start attachment uploads");
  assert.equal(nodeWrites.length, 1, "Validation rejection must not retry the write automatically");
  await page.getByRole("button", { name: "حفظ السجل والمرفقات", exact: true }).click();
  await page.getByText("تم الحفظ وتحديث الترتيب تلقائيًا.", { exact: true }).waitFor();
  assert.deepEqual(nodeWrites[1], nodeWrites[0], "Manual retry retains the complete draft");
  assert.equal(uploads, 1);
  assert.equal(await details.count(), 0);
  const probe = (path: string) => page.evaluate((endpoint) => (window as unknown as { validationApiProbe: (path: string) => Promise<Record<string, unknown>> }).validationApiProbe(endpoint), path);
  assert.deepEqual(await probe("/validation-probe"), { isApiFailure: true, status: 400, code: "validation", message: "راجع المدخلات", fields: { ...fields, mixed: ["رسالة آمنة"] } });
  for (const status of [401, 403]) {
    const rejected = await probe(`/html-${status}`);
    assert.equal(rejected.isApiFailure, true);
    assert.equal(rejected.status, status);
    assert.equal(rejected.code, status === 401 ? "unauthorized" : "forbidden");
    assert.doesNotMatch(String(rejected.message), /DOCTYPE|private-diagnostic|script/);
    assert.equal(rejected.fields, undefined);
  }
  const badResponse = await probe("/html-502");
  assert.equal(badResponse.code, "invalid_api_response");
  assert.equal(badResponse.status, 502);
  assert.doesNotMatch(String(badResponse.message), /DOCTYPE|private-diagnostic|script/);
  assert.deepEqual(pageErrors, []);
  console.log("PASS: validation fields reach api() and the editor; draft and attachment survive; manual retry succeeds; malformed details and HTML rejections remain safe.");
} finally {
  await browser?.close();
  await vite?.close();
  await Promise.all([rm(html, { force: true }), rm(entry, { force: true })]);
}
