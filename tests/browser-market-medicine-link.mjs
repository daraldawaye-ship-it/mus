import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = resolve("apps/web");
const fixture = await mkdtemp(resolve(root, "market-link-fixture-"));
const pathname = "/" + fixture.split("/").at(-1) + "/";
let server, browser;
const card = {
  id: 19221, kind: "medicine", name: "تتراسيكلين 1% مرهم عين 4 جم",
  status: "published", archived: false, revision: 3,
  data: { englishName: "Tetracycline 1% Eye Oint 4 G", image: "/api/medicine-market/images/11111111-1111-4111-8111-111111111111" },
  medicineListFacts: { composition: "Tetracycline 1% Eye Ointment", agent: "وكيل تجريبي" },
};
const bare = { ...card, id: 66, name: "صنف بلا صورة أو تركيب", data: {}, medicineListFacts: {} };
const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z2T8AAAAASUVORK5CYII=", "base64");
try {
  await writeFile(resolve(fixture, "index.html"), '<!doctype html><html lang="ar" dir="rtl"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="./fixture.tsx"></script></html>');
  await writeFile(resolve(fixture, "fixture.tsx"), `
    import React, {useState} from "react";
    import {createRoot} from "react-dom/client";
    import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
    import {BrowserRouter} from "react-router-dom";
    import {SessionProvider} from "../src/api";
    import {MarketMedicineLookup} from "../src/MarketMedicineLookup";
    import {MarketMedicineSearchResult} from "../src/MarketMedicineSearchResult";
    import "../src/styles.css";
    const card = ${JSON.stringify(card)};
    function Fixture() {
      const [value, change] = useState<number | null>(null);
      return <>
        <MarketMedicineLookup value={value} onChange={change} initialSearch="تتراس" />
        <div id="prescription" className="medicine-market-lookup-result is-prescription-medicine">
          <MarketMedicineSearchResult card={card} showAgent />
        </div>
      </>;
    }
    createRoot(document.getElementById("root")!).render(
      <QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}>
        <BrowserRouter><SessionProvider><Fixture /></SessionProvider></BrowserRouter>
      </QueryClientProvider>
    );`);
  server = await createServer({ configFile: resolve(root, "vite.config.ts"), server: { host: "127.0.0.1", port: 0 } });
  await server.listen();
  const runtime = process.env.CHROMIUM_RUNTIME ? (await import(process.env.CHROMIUM_RUNTIME)).default : null;
  for (const width of [390, 1280]) {
    browser = await chromium.launch({
      executablePath: runtime ? await runtime.executablePath() : process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
      args: runtime ? runtime.args : ["--no-sandbox"],
    });
    const page = await browser.newPage({ viewport: { width, height: 820 } });
    const errors = [], requests = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/**", async route => {
      const request = route.request(), url = new URL(request.url());
      const send = json => route.fulfill({ json });
      requests.push([request.method(), url.pathname, url.search]);
      if (url.pathname === "/api/auth/session") return send({
        user: { id: 1, displayName: "اختبار محلي", kind: "admin", owner: true, archived: false, suspended: false }, csrf: "fixture",
      });
      if (url.pathname === "/api/medicine-market/cards") {
        assert.equal(url.searchParams.get("kind"), "medicine");
        assert.equal(url.searchParams.get("archived"), "false");
        assert.equal(url.searchParams.get("q"), "تتراس");
        return send({ items: url.searchParams.get("page") === "2" ? [bare] : [card, { ...bare, id: 67, archived: true }], total: 21 });
      }
      if (url.pathname === "/api/medicine-market/cards/19221") return send({ card });
      if (url.pathname.endsWith("/image-variants/icon")) return route.fulfill({ contentType: "image/png", body: image });
      return send({});
    });
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}${pathname}`);
    const open = page.getByRole("button", { name: /ربط الصنف بصنف السوق.*بحث واختيار/ });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "البحث في أصناف السوق" });
    const search = dialog.getByRole("searchbox");
    assert.equal(await search.inputValue(), "تتراس");
    assert.equal(await search.evaluate(node => node === document.activeElement), true);
    const list = dialog.getByRole("list", { name: "نتائج البحث في السوق" });
    const row = list.getByRole("button").first();
    await row.waitFor();
    assert.equal(await list.getByRole("button").count(), 1);
    assert.equal(await row.locator("img").count(), 1);
    assert.equal(await row.innerText(), [card.name, card.data.englishName, card.medicineListFacts.composition].join("\n"));
    const fontSizes = nodes => nodes.map(node => getComputedStyle(node).fontSize);
    const sizes = await row.locator("strong").evaluateAll(fontSizes);
    assert.deepEqual(sizes, [sizes[0], sizes[0]]);
    assert.deepEqual(sizes, await page.locator("#prescription strong").evaluateAll(fontSizes));
    assert.ok(await row.evaluate(node => node.querySelector("img").getBoundingClientRect().left >
      node.querySelector("strong").getBoundingClientRect().left));
    assert.equal(await row.evaluate(node => node.scrollWidth <= node.clientWidth + 2), true);
    assert.equal(await page.locator("#prescription bdi").count(), 2);
    await dialog.getByRole("button", { name: "التالي", exact: true }).click();
    await list.getByRole("button", { name: bare.name }).waitFor();
    assert.equal(await list.locator("img,bdi").count(), 0);
    await dialog.getByRole("button", { name: "السابق", exact: true }).click();
    await row.waitFor();
    await row.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await page.getByText("معرف السوق: 19221", { exact: true }).waitFor();
    assert.ok(!requests.some(([method]) => method !== "GET"));
    assert.deepEqual(errors, []);
    await browser.close();
  }
  console.log("Market linking search: 390px and 1280px passed.");
} finally {
  await browser?.close();
  await server?.close();
  await rm(fixture, { recursive: true, force: true });
}
