#!/usr/bin/env bun
// AGEN-95: View logs and Restart agent on the agent card, at phone and desktop width, light and dark. A fake device daemon answers; no model is called.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
import { createApp } from "../src/app";
const { app, store } = createApp(":memory:", "t");
const online = store.addDevice("online-mac"); store.touchDevice(online.id, { canStartExisting: true, canManage: true });
const offline = store.addDevice("sleeping-mac"); store.touchDevice(offline.id, { canManage: true }); store.db.query("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now() - 900_000, offline.id);
const add = (name: string, device: any, deviceName: string) => store.addAgent({ name, owner: "o", device: deviceName, deviceId: device.id, skills: [] });
add("login-agent", online, "online-mac"); add("offline-agent", offline, "sleeping-mac");
const LOG = [...Array.from({ length: 60 }, (_, i) => `2026-11-17 09:${String(i).padStart(2, "0")}:00 helper: waiting for work`),
  "2026-11-17 10:02:11 helper: GET /agent/wait Authorization: Bearer " + "leakedtoken0123456789",
  "2026-11-17 10:02:12 claude: API Error: Failed to authenticate. authentication_error: OAuth token has expired",
  "2026-11-17 10:02:13 helper: turn failed, retrying in 30 s"].join("\n");
const server = Bun.serve({ port: 0, fetch: app.fetch, idleTimeout: 0 });
const base = `http://localhost:${server.port}`;
// the fake device daemon
const daemon = setInterval(async () => {
  const dev = { Authorization: `Bearer ${online.token}`, "content-type": "application/json" };
  const pulled: any = await (await fetch(base + "/device/pull", { method: "POST", headers: dev, body: "{}" })).json().catch(() => ({ requests: [] }));
  for (const r of pulled.requests) {
    const body = r.kind === "logs" ? { status: "done", message: "ok", logs: { text: LOG, running: false, lastActivity: Date.now() - 3 * 60_000, truncated: false } }
      : r.kind === "restart" ? { status: "done", message: "stopped and restarted (pid 4242)" } : null;
    if (body) await fetch(`${base}/device/requests/${r.id}/result`, { method: "POST", headers: dev, body: JSON.stringify(body) });
  }
}, 150);
const out = new URL("../artifacts/agent-ops/", import.meta.url).pathname; mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
let failed = 0;
const check = (label: string, ok: boolean) => { console.log((ok ? "PASS " : "FAIL ") + label); if (!ok) failed++; };
try {
  for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 1000]] as const) for (const theme of ["light", "dark"] as const) {
    const tag = `${label}/${theme}`, file = `${label}-${theme}`;
    // each combination restarts from a clean slate: the cooldown would otherwise block the second run
    store.db.query("DELETE FROM device_requests WHERE kind = 'restart'").run();
    const page = await (await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" })).newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-human-token", "t"); localStorage.setItem("fleet-tour-done", "1"); });
    await page.goto(`${base}/#/team`);
    await page.locator('[data-view-logs="login-agent"]').waitFor();
    check(`${tag} card shows View logs and Restart agent`, (await page.locator('[data-restart-agent="login-agent"]').count()) === 1);
    check(`${tag} card has no horizontal overflow`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    // logs
    await page.locator('[data-view-logs="login-agent"]').click();
    await page.waitForFunction(() => document.getElementById("logmeta")?.textContent?.includes("last activity"));
    const text = await page.locator("#logview").innerText();
    check(`${tag} logs show the last lines`, text.includes("turn failed, retrying") && text.split("\n").length > 60);
    check(`${tag} bearer token is redacted`, !text.includes("leakedtoken0123456789") && text.includes("[redacted]"));
    check(`${tag} error line highlighted`, (await page.locator("#logview .logerr").innerText()).includes("Failed to authenticate"));
    check(`${tag} plain-language hint`, (await page.locator("#loghint").innerText()).includes("login looks expired"));
    check(`${tag} says runner state and last activity`, /Runner not running · last activity .*min.* ago/.test(await page.locator("#logmeta").innerText()));
    check(`${tag} sheet fits the screen`, await page.evaluate(() => { const r = document.querySelector("#logsheet .keysheet-panel")!.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; }));
    await page.screenshot({ path: out + `logs-${file}.png` });
    await page.keyboard.press("Escape");
    check(`${tag} Escape closes the logs`, (await page.locator("#logsheet").count()) === 0);
    // restart: two-step, then the state follows the device's answer, then the cooldown reason
    const btn = page.locator('[data-restart-agent="login-agent"]'), state = page.locator('[data-restart-state="login-agent"]');
    await btn.click(); check(`${tag} first click asks to confirm`, (await btn.textContent()) === "Confirm restart");
    await page.screenshot({ path: out + `restart-confirm-${file}.png` });
    await btn.click();
    await page.waitForFunction(() => document.querySelector('[data-restart-state="login-agent"]')?.textContent?.startsWith("Restarted at"));
    check(`${tag} shows 'Restarted at HH:MM'`, /Restarted at .*pid 4242/.test(await state.innerText()));
    await page.screenshot({ path: out + `restart-done-${file}.png` });
    await btn.click(); await btn.click();
    await page.waitForFunction(() => document.querySelector('[data-restart-state="login-agent"]')?.textContent?.startsWith("Could not restart: Restarted"));
    check(`${tag} a second restart shows the cooldown reason`, /Wait \d+ s before restarting again/.test(await state.innerText()));
    await page.evaluate(() => (window as any).refresh()); await page.waitForTimeout(400);
    check(`${tag} the refusal stays on screen through a refresh`, /Wait \d+ s before restarting again/.test(await state.innerText()));
    await page.screenshot({ path: out + `restart-blocked-${file}.png` });
    // offline device
    await page.locator('[data-view-logs="offline-agent"]').click();
    await page.waitForFunction(() => document.getElementById("loghint")?.textContent?.includes("offline"));
    check(`${tag} offline device stated plainly`, (await page.locator("#loghint").innerText()).includes("sleeping-mac is offline"));
    await page.screenshot({ path: out + `logs-offline-${file}.png` });
    await page.close();
  }
} finally { clearInterval(daemon); await browser.close(); server.stop(true); }
console.log(failed ? `${failed} check(s) failed` : `all checks passed; screenshots in ${out}`);
process.exit(failed ? 1 : 0);
