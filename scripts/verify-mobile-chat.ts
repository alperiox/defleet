// bun scripts/verify-mobile-chat.ts [output-directory] [--allow-fail]
// AGEN-119: Mobile chat gives the message list >= 55% of the viewport (compact header, 1-line context strip, 1-row composer),
// keeps >= 44px tap targets and 16px input font (zoom lock), stays usable with keyboard open (390x450), and leaves desktop untouched.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");

const args = process.argv.slice(2);
const allowFail = args.includes("--allow-fail");
const dirArg = args.find((a) => !a.startsWith("--"));
const output = resolve(dirArg ?? "artifacts/mobile-chat");
mkdirSync(output, { recursive: true });

const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const checks: any[] = [];
let failed = false;
const need = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };

function seedChatFixture() {
  const f = createApp(":memory:", "human-test", { hubOwner: "owner" });
  const a = f.store.addAgent({ name: "m4-claude", owner: "owner", device: "m4-pro", skills: [] });
  const agent = f.store.agentById(a.id)!;
  f.store.setSessionContext(a.id, Date.now() - 600_000, 146_000, Date.now() - 60_000);
  f.store.setSessionPolicy(a.id, { contextMax: 1_000_000 });
  for (let i = 0; i < 16; i++) {
    f.store.addMessage({ thread: `dm:${agent.id}:human`, from: "human", text: `Message ${i + 1}: checking mobile chat height and readability` });
    f.store.addMessage({ thread: `dm:${agent.id}:human`, from: agent.id, text: `Reply ${i + 1}: here is a realistic agent response with enough text to wrap nicely on a phone screen.` });
  }
  return { f, agent };
}

try {
  for (const colorScheme of ["light", "dark"] as const) {
    for (const [width, height] of [[390, 850], [360, 740]] as const) {
      const tag = `${colorScheme}-${width}x${height}`;
      const { f } = seedChatFixture();
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: f.app.fetch });
      const ctx = await browser.newContext({ viewport: { width, height }, colorScheme, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
      await ctx.addInitScript(() => {
        localStorage.setItem("fleet-human-token", "human-test");
        localStorage.setItem("fleet-tour-done", "1");
      });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));
      try {
        await page.goto(new URL("/#/dm/m4-claude", server.url).href);
        await page.locator("#compose").waitFor();
        await page.locator(".msg").first().waitFor();
        await page.waitForTimeout(300);

        const metrics = await page.evaluate(() => {
          const rect = (sel: string) => {
            const el = document.querySelector(sel) as HTMLElement | null;
            if (!el || el.hidden) return null;
            const cs = getComputedStyle(el);
            if (cs.display === "none") return null;
            const b = el.getBoundingClientRect();
            return { width: b.width, height: b.height, top: b.top, bottom: b.bottom, left: b.left, right: b.right, fontSize: parseFloat(cs.fontSize) };
          };
          const body = rect("#body")!;
          const msgs = [...document.querySelectorAll(".msg")].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.bottom > body.top && r.top < body.bottom;
          }).length;
          return {
            vh: window.innerHeight,
            vw: window.innerWidth,
            bodyHeight: body.height,
            bodyRatio: body.height / window.innerHeight,
            visibleMsgs: msgs,
            header: rect("header.top"),
            context: rect("#chat-context"),
            composer: rect("#composer"),
            attach: rect("#attachBtn"),
            attachHint: rect("#attachmentHint"),
            dictate: rect(".composer .dictate-button"),
            send: rect("#sendBtn"),
            schedule: rect("#schedule-header"),
            newSession: rect('[data-context-action="new"]'),
            compose: rect("#compose"),
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          };
        });

        await page.screenshot({ path: `${output}/${tag}.png` });

        need(!metrics.overflow, `${tag}: horizontal overflow`);
        need(metrics.compose && metrics.compose.fontSize >= 16, `${tag}: compose font-size ${metrics.compose?.fontSize} < 16 (zoom lock)`);
        need(metrics.attach && metrics.attach.height >= 44 && metrics.attach.width >= 44, `${tag}: attach tap target < 44px`);
        need(metrics.send && metrics.send.height >= 44, `${tag}: send tap target < 44px`);
        if (metrics.dictate) need(metrics.dictate.height >= 44 && metrics.dictate.width >= 44, `${tag}: dictate tap target < 44px`);
        need(metrics.schedule && metrics.schedule.height >= 44 && metrics.schedule.width >= 44, `${tag}: schedule tap target < 44px`);
        need(metrics.newSession && metrics.newSession.height >= 44, `${tag}: new session tap target < 44px`);
        need(metrics.attachHint === null, `${tag}: desktop drop/paste hint should be hidden on mobile`);
        need(metrics.bodyRatio >= 0.55, `${tag}: message list height ${(metrics.bodyRatio * 100).toFixed(1)}% (${metrics.bodyHeight}px / ${metrics.vh}px) < 55%`);

        // Status updates control remains reachable
        await page.locator("#schedule-header").click();
        await page.locator("#checkin-slot details").waitFor();

        // Failed context action error is visible on phone
        await page.route("**/api/agents/*/session", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Helper unreachable" }) }));
        await page.locator('[data-context-action="new"]').click();
        await page.locator('[data-context-action="new"]').click();
        await page.locator("#chat-context .ctx-status").filter({ hasText: "Helper unreachable" }).waitFor();
        need(await page.locator("#chat-context .ctx-status").isVisible(), `${tag}: context error must be visible on mobile`);

        // The Status updates panel is scrolled into view when opened (AGEN-126) and fills a short viewport; close it so this check measures the keyboard layout only.
        await page.locator("#schedule-header").click();
        await page.locator("#checkin-slot details").waitFor({ state: "detached" });
        // Keyboard-open emulated viewport (~390x450)
        await page.setViewportSize({ width, height: 450 });
        await page.waitForTimeout(150);
        const kbd = await page.evaluate(() => {
          const body = document.querySelector("#body")!.getBoundingClientRect();
          const compose = document.querySelector("#compose")!.getBoundingClientRect();
          const send = document.querySelector("#sendBtn")!.getBoundingClientRect();
          const visibleMsgs = [...document.querySelectorAll(".msg")].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.bottom > body.top + 8 && r.top < body.bottom - 8;
          }).length;
          return {
            visibleMsgs,
            composeVisible: compose.top >= 0 && compose.bottom <= window.innerHeight + 1,
            sendVisible: send.top >= 0 && send.bottom <= window.innerHeight + 1,
          };
        });
        await page.screenshot({ path: `${output}/${tag}-kbd.png` });
        need(kbd.composeVisible && kbd.sendVisible, `${tag} keyboard-open: compose or send not visible`);
        need(kbd.visibleMsgs >= 2, `${tag} keyboard-open: only ${kbd.visibleMsgs} message(s) visible (< 2)`);

        if (errors.length) throw new Error(errors.join("\n"));
        checks.push({ tag, ok: true, bodyPct: +(metrics.bodyRatio * 100).toFixed(1), visibleMsgs: metrics.visibleMsgs, kbdMsgs: kbd.visibleMsgs });
      } catch (e) {
        failed = true;
        checks.push({ tag, ok: false, error: String((e as Error).message) });
      } finally {
        await ctx.close();
        server.stop(true);
        f.hub.health?.stop();
        f.store.db.close();
      }
    }
  }

  // Desktop 1440x900 check: desktop layout unchanged
  {
    const tag = "desktop-1440x900";
    const { f } = seedChatFixture();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: f.app.fetch });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "light", reducedMotion: "reduce" });
    await ctx.addInitScript(() => {
      localStorage.setItem("fleet-human-token", "human-test");
      localStorage.setItem("fleet-tour-done", "1");
    });
    const page = await ctx.newPage();
    try {
      await page.goto(new URL("/#/dm/m4-claude", server.url).href);
      await page.locator("#compose").waitFor();
      await page.waitForTimeout(300);
      const desktop = await page.evaluate(() => ({
        scheduleText: document.querySelector("#schedule-header")?.textContent?.trim(),
        hintVisible: getComputedStyle(document.querySelector("#attachmentHint")!).display !== "none",
        contextText: document.querySelector("#chat-context")?.textContent?.trim(),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      }));
      await page.screenshot({ path: `${output}/${tag}.png` });
      need(!desktop.overflow, `${tag}: horizontal overflow`);
      need(desktop.scheduleText === "Status updates", `${tag}: schedule button text changed: ${desktop.scheduleText}`);
      need(desktop.hintVisible, `${tag}: attachment hint should be visible on desktop`);
      need(desktop.contextText?.includes("146,000 / 1,000,000 tokens"), `${tag}: full context text missing on desktop: ${desktop.contextText}`);
      checks.push({ tag, ok: true });
    } catch (e) {
      failed = true;
      checks.push({ tag, ok: false, error: String((e as Error).message) });
    } finally {
      await ctx.close();
      server.stop(true);
      f.hub.health?.stop();
      f.store.db.close();
    }
  }
} finally {
  await browser.close();
}

console.log(JSON.stringify(checks, null, 2));
if (failed && !allowFail) process.exit(1);
