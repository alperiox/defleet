// bun scripts/verify-agent-usage.ts [output-directory]
// AGEN-106: the Usage page's per-agent token section and the Health page's rotation limits, at 390 and 1440 px in light and dark.
// Routes Chromium requests straight to Hono: in-process with no listener. Exit code is the verdict.
import { createRequire } from "node:module";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/agent-usage");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const checks: unknown[] = [];
let failed = false;

try {
  for (const theme of ["light", "dark"]) for (const width of [1440, 390]) {
    const { app, hub, store } = createApp(":memory:", "preview-only");
    const now = Date.now(), DAY = 86_400_000;
    const names = ["m4-codex", "m4-test-agent", "a-very-long-agent-name-for-narrow-screens"];
    const agents = names.map(name => store.addAgent({ name, owner: "owner", device: "mac", skills: [] }));
    agents.forEach((a, i) => {
      for (let d = 6; d >= 0; d--) for (let w = 0; w < (d === 3 ? 0 : 3 + i); w++) {
        const tokens = 40_000 * (1 + w) + 25_000 * (6 - d) * (i + 1);
        const breakdown = d === 2 ? undefined : { freshInput: tokens / 10, cacheWrite: tokens / 5, cacheRead: tokens * .6, output: tokens / 10 };
        store.recordWake(a.id, { at: now - d * DAY, contextAtWake: w === 0 && d % 2 ? null : 20_000 + 9_000 * w + 1_000 * d, tokens, breakdown });
      }
      store.recordSessionEvent(a.id, { path: "rotate", reason: "context", before: 74_000 + i * 1_000, after: null, at: now - 2 * 3_600_000 - i * 60_000 });
      if (i === 0) store.recordSessionEvent(a.id, { path: "compact", reason: "age", before: 41_000, after: 3_900, at: now - 5 * 3_600_000 });
    });
    store.setSessionPolicy(agents[1].id, { contextMax: 50_000 });
    store.setSessionContext(agents[0].id, now - 3_600_000, 201_000, null);

    const video = process.env.RECORD_USAGE === "1" && width === 390 && theme === "light";
    const context = await browser.newContext({ viewport: { width, height: 1200 }, colorScheme: theme, reducedMotion: "reduce",
      ...(video ? { recordVideo: { dir: output, size: { width, height: 1200 } } } : {}) });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.route("**/*", async (route: any) => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": preview\n\n" });
      const response = await app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(), body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    });
    try {
      await page.goto("http://fleet.test/?token=preview-only#/usage");
      await page.locator("[data-ua-agent]").first().waitFor({ timeout: 10_000 });
      const need = async (cond: boolean, msg: string) => { if (!cond) throw new Error(`${theme} ${width}px: ${msg}`); };
      await need(await page.locator("[data-ua-agent]").count() === 3, "expected three agents");
      const text: string = await page.locator("[data-agent-usage]").innerText();
      for (const part of ["Default limit: 80% of the model window, or 200,000 tokens if unknown.", "avg context at wake", "1 rotation", "1 compaction", "today ", "limit 50.0k (override)", "rotated (context size)", "compacted (session age)", "74.0k → fresh", "41.0k → 3.9k"]) await need(text.includes(part), `missing "${part}" in:\n${text}`);
      await need(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), "sideways overflow");
      await need(!/today 0 tokens/.test(text), "today's tokens were not matched to today's bar (day labels disagree)");
      await need(await page.locator(".ua-bar:not(.none)").count() === 18, "expected 6 days with data for each of 3 agents (one day is a deliberate gap)");
      await need(await page.locator(".ua-bar").count() >= 21, "bars missing");
      const daily = page.locator('[data-ua-agent="m4-test-agent"]');
      const legacy = daily.getByRole("button", { name: /Unknown split/ });
      if (video) await page.waitForTimeout(700);
      await legacy.click();
      await need((await daily.locator("[data-usage-day-detail]").innerText()).includes("Unknown split"), "legacy split is not shown after tap");
      const measured = daily.getByRole("button", { name: /Fresh input.*Cache write.*Cache read.*Output/ }).last();
      if (video) await page.waitForTimeout(900);
      await measured.click();
      await need(await measured.locator("[data-token-kind]").count() === 4, "measured bar needs all four segments");
      await need((await daily.locator("[data-usage-day-detail]").innerText()).includes("Cache read"), "exact breakdown not shown after tap");
      await page.screenshot({ path: `${output}/usage-${theme}-${width}.png`, fullPage: true });

      if (video) await page.waitForTimeout(900);
      await page.goto("http://fleet.test/?token=preview-only#/health");
      await page.locator("[data-session-context]").first().waitFor({ timeout: 10_000 });
      const health: string = await page.locator("#v-health").innerText();
      for (const part of ["201,000 context tokens (limit 200,000 tokens)", "session above context threshold"]) await need(health.includes(part), `health missing "${part}"`);
      await need(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), "health sideways overflow");
      await page.screenshot({ path: `${output}/health-${theme}-${width}.png`, fullPage: true });
      if (errors.length) throw new Error(errors.join("\n"));
      checks.push({ theme, width, ok: true });
    } catch (e) { failed = true; checks.push({ theme, width, ok: false, error: String((e as Error).message).slice(0, 600) }); }
    finally { await context.close(); if (video) await page.video()?.saveAs(`${output}/usage-breakdown.webm`); store.db.close(); rmSync(hub.dataDir, { recursive: true, force: true }); }
  }
} finally { await browser.close(); }
await Bun.write(`${output}/checks.json`, JSON.stringify(checks, null, 2));
console.log(JSON.stringify(checks, null, 2));
if (failed) process.exit(1);
