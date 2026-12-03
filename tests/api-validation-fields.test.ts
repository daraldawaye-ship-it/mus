import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { api, ApiFailure } from "../apps/web/src/api.tsx";

// Exercise the real request helper without a browser, cache, or live network.
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalFetch = globalThis.fetch;
let response: () => Response;
before(() => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    matchMedia: () => ({ matches: false }), dispatchEvent: () => true,
  } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    userAgent: "local-api-test", onLine: true, maxTouchPoints: 0,
  } });
  globalThis.fetch = async (input, options) => {
    assert.equal(input, "/api/validation-test");
    assert.equal(options?.method, "POST");
    return response();
  };
});
after(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
});
const request = () => api("/validation-test", { method: "POST", body: { title: "مسودة", body: "نص" } });
const json = (error: unknown, status: number) => () => new Response(JSON.stringify({ error }), {
  status, headers: { "content-type": "application/json" },
});

test("api preserves validation fields along with message, status, and code", async () => {
  const fields = { title: ["صحح العنوان"], body: ["صحح الشرح", "النص طويل"] };
  response = json({ code: "validation", message: "راجع المدخلات", fields }, 400);
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof ApiFailure);
    assert.equal(error.message, "راجع المدخلات");
    assert.equal(error.status, 400);
    assert.equal(error.code, "validation");
    assert.deepEqual(error.fields, fields);
    return true;
  });
});

test("api keeps only field message arrays, without arbitrary detail objects", async () => {
  response = json({ code: "validation", message: "راجع المدخلات", fields: {
    title: ["رسالة آمنة", 4, null, { internal: "not-a-message" }, ""],
    body: { internal: "not-a-message" }, form: "not-an-array", evidence: [],
  } }, 400);
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof ApiFailure);
    assert.deepEqual(error.fields, { title: ["رسالة آمنة"] });
    return true;
  });
  for (const fields of [null, "raw response", ["not-a-field-map"]]) {
    response = json({ code: "validation", message: "راجع المدخلات", fields }, 400);
    await assert.rejects(request, (error: unknown) => {
      assert.ok(error instanceof ApiFailure);
      assert.equal(error.fields, undefined);
      return true;
    });
  }
});

test("api retains the existing explanation conflict contract without fields", async () => {
  response = json({ code: "explanation_conflict", message: "تغيرت النسخة" }, 409);
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof ApiFailure);
    assert.equal(error.status, 409);
    assert.equal(error.code, "explanation_conflict");
    assert.equal(error.message, "تغيرت النسخة");
    assert.equal(error.fields, undefined);
    return true;
  });
});

test("HTML 401/403 remains an authoritative rejection with no raw response", async () => {
  for (const status of [401, 403]) {
    response = () => new Response("<!doctype html><script>internal-response</script>", {
      status, headers: { "content-type": "text/html" },
    });
    await assert.rejects(request, (error: unknown) => {
      assert.ok(error instanceof ApiFailure);
      assert.equal(error.status, status);
      assert.equal(error.code, status === 401 ? "unauthorized" : "forbidden");
      assert.doesNotMatch(error.message, /DOCTYPE|script|internal-response/i);
      assert.equal(error.fields, undefined);
      return true;
    });
  }
});

test("unexpected HTML still yields the safe invalid_api_response failure", async () => {
  response = () => new Response("<!doctype html><script>internal-response</script>", {
    status: 502, headers: { "content-type": "text/html" },
  });
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof ApiFailure);
    assert.equal(error.status, 502);
    assert.equal(error.code, "invalid_api_response");
    assert.doesNotMatch(error.message, /DOCTYPE|script|internal-response/i);
    return true;
  });
});
