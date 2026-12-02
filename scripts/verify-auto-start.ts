import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
import { createApp } from "../src/app";
const { app, store, hub } = createApp(":memory:", "t");
const d = store.addDevice("online-mac"); store.touchDevice(d.id, { canStartExisting: true });
const add = (name: string, enabled = true) => { const a = store.addAgent({ name, owner: "o", device: "online-mac", deviceId: d.id, skills: [] }); store.setAutoStart(a.id, enabled); return a; };
const starting = add("starting-agent"), failed = add("failed-agent"), confirm = add("confirm-agent"), off = add("opt-in-off", false);
hub.humanDm(starting.id, "start"); hub.humanDm(failed.id, "start"); hub.humanDm(confirm.id, "start");
store.setDeviceRequest(store.agentStartRequests(failed.id)[0].id, "failed", "saved folder is no longer allowed");
store.setDeviceRequest(store.agentStartRequests(confirm.id)[0].id, "awaiting-confirmation", "large backlog; run fleet device confirm abc123");
const out = new URL("../artifacts/auto-start/", import.meta.url).pathname; mkdirSync(out, { recursive: true });
const server = Bun.serve({ port: 0, fetch: app.fetch, idleTimeout: 0 });
const browser = await chromium.launch({ channel: "chrome", headless: true });
let failedChecks = 0;
function check(label: string, ok: boolean) { console.log((ok ? "PASS " : "FAIL ") + label); if (!ok) failedChecks++; }
try {
  for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 1000]] as const) for (const theme of ["light", "dark"] as const) {
    const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce", ...(label === "desktop" && theme === "light" ? { recordVideo: { dir: out + "video", size: { width, height } } } : {}) });
    const page = await context.newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-human-token", "t"); localStorage.setItem("fleet-tour-done", "1"); });
    await page.goto(`http://localhost:${server.port}/#/team`);
    await page.locator('[data-auto-start="starting-agent"]').waitFor();
    check(`${label}/${theme} starting`, (await page.locator('[data-auto-start-state="starting-agent"]').innerText()).includes("Starting"));
    check(`${label}/${theme} failure`, (await page.locator('[data-auto-start-state="failed-agent"]').innerText()).includes("Could not start: saved folder"));
    check(`${label}/${theme} confirmation`, (await page.locator('[data-auto-start-state="confirm-agent"]').innerText()).includes("Waiting for confirmation"));
    check(`${label}/${theme} default off`, !(await page.locator('[data-auto-start="opt-in-off"]').isChecked()));
    check(`${label}/${theme} no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: out + `${label}-${theme}.png`, fullPage: true });
    if (label === "desktop" && theme === "light") {
      await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/agents/opt-in-off/auto-start") && r.request().method() === "POST"), page.locator('[data-auto-start="opt-in-off"]').check()]);
      await page.waitForFunction(() => (document.querySelector('[data-auto-start="opt-in-off"]') as HTMLInputElement)?.checked);
      hub.humanDm(off.id, "hello, please wake up"); hub.notify();
      await page.waitForFunction(() => document.querySelector('[data-auto-start-state="opt-in-off"]')?.textContent?.includes("Starting"));
      check("opt-in toggle causes next human message to start", store.agentStartRequests(off.id).length === 1);
      await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/agents/opt-in-off/auto-start") && r.request().method() === "POST"), page.locator('[data-auto-start="opt-in-off"]').uncheck()]);
      await page.waitForFunction(() => !(document.querySelector('[data-auto-start="opt-in-off"]') as HTMLInputElement)?.checked);
      check("disabling cancels request", store.openDeviceRequests(d.id).every(r => r.agentId !== off.id));
    }
    await context.close();
  }
} finally { await browser.close(); server.stop(true); }
process.exit(failedChecks ? 1 : 0);
