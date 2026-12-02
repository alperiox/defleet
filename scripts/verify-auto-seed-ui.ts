// bun scripts/verify-auto-seed-ui.ts [output-directory]
// AGEN-117: Settings shows the "New projects" auto-seed switch for the active workspace, it saves to the hub, and it survives a reload.
// 390 and 1440 px, light and dark. Exit code is the verdict.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/auto-seed-ui"); mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const checks: any[] = []; let failed = false;
const need = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };
try {
  for (const colorScheme of ["light", "dark"] as const) for (const width of [1440, 390]) {
    const tag = `${colorScheme}-${width}`;
    const f = createApp(":memory:", "human-fixture", { hubOwner: "owner" });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: f.app.fetch });
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, reducedMotion: "reduce" });
    await ctx.addInitScript(() => { localStorage.setItem("fleet-human-token", "human-fixture"); localStorage.setItem("fleet-tour-done", "1"); });
    const page = await ctx.newPage(); const errors: string[] = []; page.on("pageerror", (e: Error) => errors.push(e.message));
    try {
      await page.goto(new URL("/#/settings", server.url).href);
      const box = page.locator("[data-auto-seed]"); const toggle = page.locator("#auto-seed-toggle");
      await box.waitFor();
      need(await toggle.isChecked(), "auto-seed is on by default");
      need(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), "sideways overflow");
      await box.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${output}/settings-on-${tag}.png` });
      await toggle.uncheck(); await page.waitForTimeout(400);
      need(f.store.getWorkspace("default")!.autoSeed === false, "the hub saved the switch off");
      await page.reload(); await box.waitFor();
      need(!(await toggle.isChecked()), "off survives a reload");
      await box.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${output}/settings-off-${tag}.png` });
      if (errors.length) throw new Error(errors.join("\n"));
      checks.push({ tag, ok: true });
    } catch (e) { failed = true; checks.push({ tag, ok: false, error: String((e as Error).message).slice(0, 600) }); await page.screenshot({ path: `${output}/FAIL-${tag}.png`, fullPage: true }).catch(() => {}); }
    finally { await ctx.close(); server.stop(true); f.hub.health?.stop(); f.store.db.close(); }
  }
} finally { await browser.close(); }
console.log(JSON.stringify(checks, null, 2)); if (failed) process.exit(1);
