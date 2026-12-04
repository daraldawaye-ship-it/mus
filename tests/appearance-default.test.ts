import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildThemeTokens, contrastRatio } from "../apps/web/src/theme.tsx";
import { DEFAULT_APPEARANCE } from "../packages/contracts/src/index.ts";

test("the phosphor-green dark default matches the first-paint accent", () => {
  assert.deepEqual(DEFAULT_APPEARANCE, {mode: "dark", color: "#1eff00"});
  const tokens = buildThemeTokens(DEFAULT_APPEARANCE.mode, DEFAULT_APPEARANCE.color);
  const css = readFileSync(new URL("../apps/web/src/styles.css", import.meta.url), "utf8");
  const root = css.match(/:root\s*\{([^}]+)\}/)?.[1] ?? "";
  for (const key of ["--bg","--primary","--on-primary","--focus","--border","--soft","--on-soft","--nav-active","--on-nav-active"]) {
    assert.equal(root.match(new RegExp(key + ":\\s*([^;]+);"))?.[1], tokens[key], key);
  }
  assert.equal(tokens["--primary"], "#1eff00");
  for (const mode of ["dark", "light"] as const) {
    const palette = buildThemeTokens(mode, DEFAULT_APPEARANCE.color);
    assert.ok(contrastRatio(palette["--primary"], palette["--on-primary"]) >= 4.5);
    assert.ok(contrastRatio(palette["--primary"], palette["--surface"]) >= 4.5);
    assert.ok(contrastRatio(palette["--focus"], palette["--surface"]) >= 3);
  }
  assert.equal(buildThemeTokens("dark", "#176b61")["--user-accent-color"], "#176b61");
  assert.equal(buildThemeTokens("light", "#7255b7")["--user-accent-color"], "#7255b7");
});
