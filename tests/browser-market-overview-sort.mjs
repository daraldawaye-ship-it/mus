import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = resolve("apps/web");
const fixture = await mkdtemp(resolve(root, "overview-sort-fixture-"));
const pathname = "/" + fixture.split("/").at(-1) + "/";
let browser, server;
try {
  await writeFile(resolve(fixture, "index.html"), '<!doctype html><html lang="ar" dir="rtl"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./fixture.tsx"></script></html>');
  await writeFile(resolve(fixture, "fixture.tsx"), `
    import React from "react";
    import {createRoot} from "react-dom/client";
    import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
    import {BrowserRouter} from "react-router-dom";
    import {SessionProvider} from "../src/api";
    import {MedicineMarketPage} from "../src/pages/MedicineMarketPage";
    import "../src/styles.css";
    createRoot(document.getElementById("root")!).render(
      <QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
        <BrowserRouter><SessionProvider><MedicineMarketPage /></SessionProvider></BrowserRouter>
      </QueryClientProvider>
    );`);
  server = await createServer({ configFile: resolve(root, "vite.config.ts"), server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
  const page = await browser.newPage();
  const now = new Date().toISOString();
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    const send = json => route.fulfill({ json });
    if (url.pathname === "/api/auth/session") return send({ user: null });
    if (url.pathname === "/api/medicine-market/meta") return send({
      types: [{ key: "medicine", label: "الأصناف", fields: [] }], references: [], permissions: {canContribute: false},
    });
    if (url.pathname === "/api/medicine-market/cards") {
      const sort = url.searchParams.get("sort");
      const card = { id: sort === "recommended" ? 10 : 20, name: "اختبار " + sort,
        kind: "medicine", archived: false, status: "published", revision: 1, data: {}, createdAt: now, updatedAt: now };
      return send({ items: [card], total: 1, page: 1, pageSize: 10 });
    }
    return send({});
  });
  const start = `http://127.0.0.1:${server.httpServer.address().port}${pathname}`;
  await page.goto(start);
  await page.getByText("اختبار updated", {exact:true}).waitFor();
  await page.getByRole("button", {name:"إظهار الخيارات"}).click();
  const select = page.getByLabel("ترتيب النتائج");
  assert.equal(await select.inputValue(), "updated");
  await select.selectOption("recommended");
  await page.getByText("اختبار recommended", {exact:true}).waitFor();
  assert.equal(await select.inputValue(), "recommended");
  assert.equal(new URL(page.url()).searchParams.get("sort"), "recommended");
  await page.goto(start);
  await page.getByText("اختبار updated", {exact:true}).waitFor();
  await page.getByRole("button", {name:"إظهار الخيارات"}).click();
  assert.equal(await select.inputValue(), "updated");
  assert.equal(new URL(page.url()).searchParams.has("sort"), false);
  await page.goto(start + "?kind=medicine");
  await page.getByText("اختبار updated", {exact:true}).waitFor();
  await page.getByRole("button", {name:"إظهار الخيارات"}).click();
  assert.equal(await select.inputValue(), "updated");
  console.log("Recent is the default in both views. Choosing importance is explicit and not retained.");
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixture, { recursive: true, force: true });
}
