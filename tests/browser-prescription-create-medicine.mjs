import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = resolve("apps/web");
const fixture = await mkdtemp(resolve(root, "prescription-create-fixture-"));
const path = "/" + fixture.split("/").at(-1) + "/";
const original = [{ kind: "medicine", id: null }, { kind: "composition", id: 33 }];
const prescription = { id: 70, kind: "prescription", name: "وصفة اختبار", status: "published",
  archived: false, revision: 1, data: { prescriptionLines: original } };
const now = new Date().toISOString();
const medicine = { id: 77, kind: "medicine", name: "اسم للاختبار", data: {}, status: "published",
  archived: false, revision: 1, createdAt: now, updatedAt: now };
let server, browser;
try {
  await writeFile(resolve(fixture, "index.html"), '<!doctype html><html lang="ar" dir="rtl"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./mock.tsx"></script></html>');
  await writeFile(resolve(fixture, "mock.tsx"), `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
    import {BrowserRouter} from "react-router-dom";
    import {SessionProvider} from "../src/api";
    import {PrescriptionLinesInline} from "../src/pages/MedicineMarketPage";
    import "../src/styles.css";
    const card=${JSON.stringify(prescription)};
    createRoot(document.getElementById("root")!).render(
      <QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
        <BrowserRouter><SessionProvider>
          <PrescriptionLinesInline card={card} canEdit disabled={false} onOpen={()=>{}} />
        </SessionProvider></BrowserRouter>
      </QueryClientProvider>
    );`);
  server = await createServer({ configFile: resolve(root, "vite.config.ts"), server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
  for (const width of [390, 1280]) {
    for (const scenario of ["publish", "pending", "duplicate", "offline"]) {
      const page = await browser.newPage({ viewport: { width, height: 820 }, isMobile: width === 390, hasTouch: width === 390 });
      const actions = [], pageErrors = [];
      let attempts = 0;
      page.on("pageerror", error => { pageErrors.push(error.message); console.error(error.message); });
      await page.route("**/api/**", async route => {
        const r = route.request(), url = new URL(r.url());
        const send = json => route.fulfill({ json });
        if (url.pathname === "/api/auth/session") return send({
          user: { id: 1, displayName: "اختبار محلي", kind: "admin",
            owner: scenario !== "pending", archived: false, suspended: false }, csrf: "fixture",
        });
        if (url.pathname === "/api/medicine-market/cards") {
          if (r.method() === "POST") {
            actions.push(["create", r.postDataJSON()]);
            const status = scenario === "pending" ? "pending" : "published";
            return send({ card: { ...medicine, status } });
          }
          if (url.searchParams.get("kind") === "medicine" && url.searchParams.get("q") === "اسم للاختبار") {
            assert.equal(url.searchParams.get("lookup"),"prescription");
            attempts++;
          }
          if (url.searchParams.get("kind") === "composition") assert.equal(url.searchParams.get("lookup"),null);
          if (scenario === "offline" && url.searchParams.get("kind") === "medicine") {
            assert.equal(url.searchParams.get("lookup"),"prescription");
            const items=[{ ...medicine, data: { englishName: "Test brand" },
              medicineListFacts: { agent: "وكيل تجريبي", composition: "Paracetamol",
                prescriptionRelationTerms: ["Acetaminophen"] } }];
            return send({ items, total: 1, page: 1, pageSize: 20 });
          }
          const items = scenario === "duplicate" && url.searchParams.get("kind") === "medicine" && attempts > 1 ? [medicine] : [];
          return send({ items, total: items.length, page: 1, pageSize: 20 });
        }
        if (url.pathname === "/api/medicine-market/cards/70/contributions") {
          const payload = r.postDataJSON();
          actions.push(["link", payload]);
          return send({ card: { ...prescription, revision: 2, data: { prescriptionLines: payload.value } },
            contribution: { published: true } });
        }
        if (url.pathname.endsWith("/cards/77")) return send({ card: medicine });
        if (url.pathname.endsWith("/cards/33")) return send({ card: { ...medicine, id: 33, kind: "composition", name: "تركيب الاختبار" } });
        return send({});
      });
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}${path}`);
      await page.getByRole("button", { name: "تعديل السطر 1" }).press("Enter");
      const search = page.getByRole("combobox");
      if (scenario === "offline") {
        await search.fill("وكيل تجريبي");
        await page.getByRole("option", { name: /Test brand/ }).waitFor();
        await page.context().setOffline(true);
        await page.waitForFunction(() => !navigator.onLine);
        await search.fill("Acetaminophen test");
        await page.getByRole("option", { name: /Test brand/ }).waitFor();
        await page.getByText("نتائج من الأصناف المحفوظة على الجهاز").waitFor();
        await search.fill("unseen missing");
        await page.getByText("لا توجد مطابقات في البيانات المحفوظة").waitFor();
        assert.equal(await page.getByRole("button",{name:/كصنف جديد/}).count(),0);
        assert.deepEqual(actions,[]);
        assert.deepEqual(pageErrors,[]);
        await page.close();
        console.log(width, scenario, "OK");
        continue;
      }
      await search.fill("اسم للاختبار");
      await page.getByRole("button", { name: /إضافة.*كصنف جديد/ }).click();
      const dialog = page.getByRole("dialog", { name: "إضافة اسم صنف" });
      const name = dialog.getByLabel("اسم الصنف");
      assert.equal(await name.inputValue(), "اسم للاختبار");
      assert.equal(await name.evaluate(node => node === document.activeElement), true);
      assert.equal(actions.length, 0, "opening does not write");
      await dialog.getByRole("button", { name: "إضافة وربط" }).click();
      if (scenario === "publish") {
        await page.getByText("تم حفظ تعديل الأسطر تلقائيًا.").waitFor();
        assert.deepEqual(actions.map(row => row[0]), ["create", "link"]);
        assert.equal(actions[0][1].kind, "medicine");
        assert.equal(actions[0][1].name, "اسم للاختبار");
        assert.deepEqual(actions[1][1].expectedValue, original);
        assert.deepEqual(actions[1][1].value, [{ kind: "medicine", id: 77 }, original[1]]);
      } else if (scenario === "pending") {
        await page.getByText("أُرسل اسم الصنف للمراجعة. لم يُربط بالوصفة بعد.").waitFor();
        assert.deepEqual(actions.map(row => row[0]), ["create"]);
      } else {
        await dialog.getByText("ظهرت نتائج مطابقة. ارجع للبحث واختر الصنف الموجود.").waitFor();
        assert.deepEqual(actions, []);
        await dialog.getByRole("button", { name: "إلغاء", exact: true }).click();
        await page.getByRole("button", { name: "التركيب", exact: true }).click();
        await search.fill("لا يوجد تركيب في الاختبار");
        await page.getByText("لا توجد نتائج مطابقة").waitFor();
        assert.equal(await page.getByRole("button", { name: /إضافة.*كتركيب/ }).count(), 0);
        assert.deepEqual(actions.map(row => row[0]), ["link"], "only the normal line-mode save");
        assert.deepEqual(actions[0][1].value, [{ kind: "composition", id: null }, original[1]]);
      }
      assert.deepEqual(pageErrors, []);
      await page.close();
      console.log(width, scenario, "OK");
    }
  }
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixture, { recursive: true, force: true });
}
