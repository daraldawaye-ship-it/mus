import assert from "node:assert/strict";
import test from "node:test";
import { createMarketImageDownloadQueue } from "../apps/web/src/market-image-download-queue";

test("an opened card gets a reserved slot ahead of queued icons without increasing the normal limit", async () => {
  const queue = createMarketImageDownloadQueue();
  const started: string[] = [];
  const release = new Map<string, () => void>();
  const add = (key: string, foreground = false) => queue(async () => {
    started.push(key);
    await new Promise<void>(resolve => release.set(key, resolve));
  }, foreground ? "foreground" : "normal");
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const jobs = [add("icon1"), add("icon2"), add("icon3"), add("icon4")];
  await flush();
  assert.deepEqual(started, ["icon1","icon2","icon3"]);
  jobs.push(add("hero", true), add("another hero", true));
  await flush();
  assert.deepEqual(started, ["icon1","icon2","icon3","hero"]);
  release.get("hero")!();
  await flush();
  assert.deepEqual(started, ["icon1","icon2","icon3","hero","another hero"]);
  release.get("another hero")!();
  release.get("icon1")!();
  await flush();
  assert.deepEqual(started, ["icon1","icon2","icon3","hero","another hero","icon4"]);
  ["icon2","icon3","icon4"].forEach(key => release.get(key)!());
  await Promise.all(jobs);
});
