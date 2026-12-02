// bun scripts/verify-unread-feed.ts [output-directory]
// AGEN-109: the unread feed ("New since you last looked") clears each marker only by the item the human actually reads, through ordinary
// navigation (sidebar DM, Tasks list, Settings schedules) and not only through the feed; a cold grouped open lists everything unread.
// 390 and 1440 px, light and dark. Exit code is the verdict.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";
import { derivePushNotification } from "../src/push";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/unread-feed");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const checks: any[] = [];
let failed = false;
const need = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };

try {
  for (const colorScheme of ["light", "dark"] as const) for (const width of [1440, 390]) {
    const tag = `${colorScheme}-${width}`;
    const f = createApp(":memory:", "human-fixture", { hubOwner: "owner" });
    const mk = (name: string) => { const a = f.store.addAgent({ name, owner: "owner", device: "Mac", skills: [] }); return { id: a.id, name, row: f.store.agentById(a.id)! }; };
    const one = mk("fixture-agent"), two = mk("second-agent");
    const dm1 = f.store.addMessage({ thread: `dm:${one.id}:human`, from: one.id, text: "First agent's reply" });
    const dm2 = f.store.addMessage({ thread: `dm:${two.id}:human`, from: two.id, text: "Second agent's reply" });
    const request = f.hub.askHuman(one.row, { kind: "decision", text: "Pick a release window" });
    const done = f.hub.humanCreateTask({ title: "Finished work", project: "fixture" }); f.hub.humanStatus(done.key, "done");
    const blocked = f.hub.humanCreateTask({ title: "Stuck work", project: "fixture" }); f.hub.humanStatus(blocked.key, "blocked");
    const schedule = f.hub.createSchedule({ agent: one.id, everyMinutes: 60 });
    const names: Record<string, string> = { [one.id]: one.name, [two.id]: two.name };
    const record = (event: any) => { const p = derivePushNotification(event, { settings: { notifyTasks: true, notifySchedules: true }, agentNames: names })!; f.store.recordNotification({ ...p.data, title: p.title }); };
    // the request notification fixture is added by askHuman itself; the rest are recorded here
    record({ kind: "dm", message: { ...dm1, from: one.id, workspaceId: "default" } });
    record({ kind: "dm", message: { ...dm2, from: two.id, workspaceId: "default" } });
    record({ kind: "task", task: { ...done, status: "done", workspaceId: "default" } });
    record({ kind: "task", task: { ...blocked, status: "blocked", workspaceId: "default" } });
    record({ kind: "schedule", schedule: { id: schedule.id, name: "Check", status: "failed", workspaceId: "default" } });
    const total = f.store.unopenedCount();
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: f.app.fetch });
    const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme, reducedMotion: "reduce" });
    await ctx.addInitScript(() => { localStorage.setItem("fleet-human-token", "human-fixture"); localStorage.setItem("fleet-tour-done", "1"); });
    const page = await ctx.newPage();
    const errors: string[] = []; page.on("pageerror", (e: Error) => errors.push(e.message));
    const feed = page.locator("#notification-feed");
    const titles = async () => (await feed.locator("[data-notification-id] .grow").allTextContents()).map(t => t.trim());
    const has = async (needle: string) => (await titles()).some(t => t.includes(needle));
    const settle = () => page.waitForTimeout(400);
    const openNav = async () => { if (width <= 820) await page.locator("#burger").click(); };
    try {
      // cold grouped open: everything unread is listed, with its time and workspace, the feed already open
      await page.goto(new URL("/#/inbox?notifications=1", server.url).href);
      await feed.waitFor({ state: "attached" });
      await feed.locator("[data-notification-id]").first().waitFor({ state: "attached" });
      need(await feed.evaluate((n: HTMLDetailsElement) => n.open), "the feed is open on a grouped open");
      // AGEN-114: the block lives in the sidebar, never in the chat column; on a phone the closed state shows the count on the badge
      need(await page.locator("main #notification-feed").count() === 0 && await page.locator("aside #notification-feed").count() === 1, "feed must be in the sidebar, not the chat area");
      if (width <= 820) {
        const badge = page.locator("#mbadge");
        need(await badge.isVisible() && (await badge.innerText()).trim() === String(total), "closed drawer badge shows the unread count: " + await badge.innerText());
        await page.screenshot({ path: `${output}/closed-${tag}.png`, fullPage: true });
        await openNav(); await settle();
      }
      need((await titles()).length === total, `cold list shows all ${total}: ${await titles()}`);
      need((await feed.locator("summary").innerText()).includes(`(${total})`), "summary carries the count");
      need(await feed.locator("time").count() === total, "every line has a time");
      need(await feed.evaluate((n: HTMLElement) => { const box = n.querySelector(".notification-feed-list")!.getBoundingClientRect(); return [...n.querySelectorAll("[data-notification-id]")].every(b => { const r = b.getBoundingClientRect(); return r.right <= box.right + 1 && r.left >= box.left - 1; }); }), "a feed line sticks out of its list");
      await page.screenshot({ path: `${output}/cold-group-${tag}.png`, fullPage: true });
      need(await feed.isVisible(), "the sidebar block is visible (drawer open on phones)");
      if (width <= 820) await page.locator("#burger").click(); // close the drawer again; openNav toggles it
      await settle();

      need(await has("fixture-agent replied") && await has("second-agent replied"), "both replies are listed before reading: " + (await titles()));
      // ordinary navigation 1: opening the conversation from the sidebar clears that conversation's reply only
      await openNav();
      await page.locator("#nav .item", { hasText: "fixture-agent" }).first().click();
      await page.locator("#compose").waitFor(); await settle();
      need(!(await has("fixture-agent replied")), "reading the first agent's chat did not clear its reply: " + (await titles()));
      need(await has("second-agent replied"), "the other agent's reply must stay unread: " + (await titles()));
      // ordinary navigation 2: the Tasks list opens the task and clears that task's marker only
      await openNav();
      await page.locator("#nav .item", { hasText: /^Tasks/ }).first().click();
      await page.locator(`[data-open="#/task/${done.key}"]`).click();
      await page.locator("#title").filter({ hasText: "Finished work" }).waitFor(); await settle();
      need(!(await has(done.key + " is done")), "opening the task from the Tasks list did not clear it: " + (await titles()));
      need(await has(blocked.key + " is blocked"), "the other task must stay unread");
      // ordinary navigation 3: Settings shows the schedule, which clears its marker
      await openNav();
      await page.locator("#nav .item", { hasText: /^Settings/ }).first().click();
      await page.locator(`[data-schedule-id="${schedule.id}"]`).waitFor(); await settle();
      need(!(await titles()).some(t => /schedule/i.test(t) && !t.includes("needs you")), "seeing the schedule in Settings did not clear it: " + (await titles()));
      // what was never opened is still there, and so is the count
      const left = await titles();
      need(left.length === 3 && left.some(t => t.includes("needs you")) && left.some(t => t.includes("second-agent")) && left.some(t => t.includes(blocked.key)), "three unread remain: " + left);
      need((await feed.locator("summary").innerText()).includes("(3)"), "the count follows");
      // the clearing was saved on the hub, not only on this page
      need(f.store.unopenedCount() === 3, "hub still holds " + f.store.unopenedCount());
      await page.reload(); await feed.locator("[data-notification-id]").first().waitFor({ state: "attached" });
      await openNav(); await settle();
      if (!(await feed.evaluate((n: HTMLDetailsElement) => n.open))) await feed.locator("summary").click();
      need((await titles()).length === 3, "after a reload still three");
      await page.screenshot({ path: `${output}/after-${tag}.png`, fullPage: true });
      need(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), "sideways overflow");
      if (errors.length) throw new Error(errors.join("\n"));
      checks.push({ tag, ok: true });
    } catch (e) { failed = true; checks.push({ tag, ok: false, error: String((e as Error).message).slice(0, 800) }); await page.screenshot({ path: `${output}/FAIL-${tag}.png`, fullPage: true }).catch(() => {}); }
    finally { await ctx.close(); server.stop(true); f.store.db.close(); }
  }
} finally { await browser.close(); }
console.log(JSON.stringify(checks, null, 2));
if (failed) process.exit(1);
