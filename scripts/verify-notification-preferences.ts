import { chromium } from "playwright-core";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApp } from "../src/app";

const output = resolve(process.argv[2] ?? "artifacts/notification-preferences");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const check = (ok: unknown, message: string) => { if (!ok) throw Error(message); };
try {
  for (const theme of ["light", "dark"] as const) for (const width of [390, 400, 1440]) {
    const f = createApp(":memory:", "fixture-token", { hubOwner: "owner" });
    const add = f.store.addAgent({ name: "builder", owner: "owner", device: "Fixture", skills: [] });
    const agent = f.store.agentById(add.id)!;
    const request = f.hub.askHuman(agent, { kind: "decision", text: "Choose a release window" });
    f.hub.say(agent, "dm:human", "The build is ready");
    const makeTask = (title: string) => {
      const task = f.hub.humanCreateTask({ title, project: "fixture", assignee: agent.name });
      f.hub.claim(agent, task.id);
      f.hub.attachEvidence(agent, task.id, { kind: "test", ref: "fixture" });
      return task;
    };
    const oldDone = makeTask("Old completion"), muted = makeTask("Muted completion"), blocked = makeTask("Blocked work"), enabled = makeTask("Enabled completion");
    f.hub.complete(agent, oldDone.id);
    const size = { width, height: 880 };
    const recording = process.env.RECORD_NOTIFICATIONS === "1" && width === 400 && theme === "light";
    const context = await browser.newContext({ viewport: size, colorScheme: theme, reducedMotion: "reduce",
      ...(recording ? { recordVideo: { dir: output, size } } : {}) });
    const page = await context.newPage();
    const second = await browser.newContext({ viewport: size, colorScheme: theme, reducedMotion: "reduce" });
    const other = await second.newPage();
    const errors: string[] = [];
    try {
      for (const p of [page, other]) {
        p.setDefaultTimeout(8000);
        p.on("pageerror", e => errors.push(e.message));
        await p.addInitScript(() => {
          localStorage.setItem("fleet-human-token", "fixture-token");
          localStorage.setItem("fleet-tour-done", "1");
          const shown: string[] = [];
          Object.defineProperty(window, "fixtureNotifications", { value: shown });
          Object.defineProperty(window, "Notification", { value: class {
            static permission = "granted";
            constructor(title: string) { shown.push(title); }
          } });
          Object.defineProperty(document, "hidden", { get: () => true });
        });
        await p.route("**/*", async route => {
          const req = route.request();
          if (new URL(req.url()).pathname === "/api/events") return route.fulfill({ contentType: "text/event-stream", body: ": fixture\n\n" });
          const response = await f.app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(),
            body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
          await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
        });
      }
      const feed = page.locator("#notification-feed");
      const markers = feed.locator("[data-notification-id]");
      const nav = async (view: string) => {
        await page.goto("http://fleet.test/#/" + view);
        await page.locator("#v-" + view.split("?")[0]).waitFor();
      };
      await nav("inbox?notifications=1");
      await markers.first().waitFor({ state: "attached" });
      if (width < 820) await page.locator("#burger").click();
      await feed.getByRole("button", { name: "Clear all" }).waitFor();
      await page.screenshot({ path: join(output, `feed-${width}-${theme}.png`) });
      if (recording) await page.waitForTimeout(600);

      // Open one row through its normal action. Clearing everything keeps the underlying request.
      await feed.getByRole("button", { name: /builder replied/ }).click();
      await page.locator("#compose").waitFor();
      await nav("inbox?notifications=1");
      if (width < 820 && !await page.locator("body.drawer").count()) await page.locator("#burger").click();
      await feed.getByRole("button", { name: "Clear all" }).click();
      await markers.first().waitFor({ state: "detached" });
      check((await page.locator("#v-inbox").textContent())?.includes("Choose a release window"), "Waiting request disappeared from Needs you");
      check(f.store.openRequests().some(r => r.id === request.id), "Clearing answered a request");
      await page.screenshot({ path: join(output, `cleared-${width}-${theme}.png`) });
      f.hub.say(agent, "dm:human", "Arrived after clear");
      await page.evaluate(() => (window as any).refresh());
      await markers.filter({ hasText: "Arrived after clear" }).waitFor({ state: "attached" });
      // Drain the first browser batch ahead of the preference check.
      await page.waitForFunction(() => (window as any).fixtureNotifications.length > 0);
      await page.evaluate(() => ((window as any).fixtureNotifications.length = 0));

      if (width < 820 && await page.locator("body.drawer").count()) await page.locator("#burger").click();
      await nav("settings");
      const toggle = page.getByRole("checkbox", { name: "Task completed (all notifications)" });
      check(await toggle.isChecked(), "Completion alerts should default on");
      await toggle.uncheck();
      await page.waitForFunction(() => (document.querySelector('[data-notify-done]') as HTMLInputElement)?.checked === false
        && !(document.querySelector('[data-notify-done]') as HTMLInputElement)?.disabled);
      await toggle.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, `settings-${width}-${theme}.png`) });
      if (recording) await page.waitForTimeout(600);
      await other.goto("http://fleet.test/#/settings");
      const otherToggle = other.getByRole("checkbox", { name: "Task completed (all notifications)" });
      await otherToggle.waitFor();
      check(!await otherToggle.isChecked(), "Second browser did not inherit the hub preference");
      await other.reload();
      await otherToggle.waitFor();
      check(!await otherToggle.isChecked(), "Reload lost the preference");

      f.hub.complete(agent, muted.id);
      f.hub.postStatus(agent, blocked.id, "blocked");
      await page.evaluate(() => (window as any).refresh());
      await page.waitForFunction((title: string) => (window as any).fixtureNotifications.includes(title), blocked.key + " is blocked");
      check(!(await page.evaluate(() => (window as any).fixtureNotifications as string[])).some(t => t.includes(muted.key) || t.includes("new Fleet notifications")), "Muted done triggered a browser notification or group");
      check(!f.store.unopenedNotifications().some(item => item.title.includes(muted.key)), "Muted done reached strip storage");

      await otherToggle.check();
      await other.waitForFunction(() => (document.querySelector('[data-notify-done]') as HTMLInputElement)?.checked
        && !(document.querySelector('[data-notify-done]') as HTMLInputElement)?.disabled);
      await page.evaluate(() => (window as any).refresh());
      check(await toggle.isChecked(), "First browser did not pick up re-enable");
      f.hub.complete(agent, enabled.id);
      await page.evaluate(() => (window as any).refresh());
      await page.waitForFunction((title: string) => (window as any).fixtureNotifications.includes(title), enabled.key + " is done");
      check(f.store.unopenedNotifications().some(item => item.title.includes(enabled.key)), "Re-enabled completion missing from strip");
      check(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), "Horizontal overflow");
      check(!errors.length, errors.join("\n"));
      console.log("PASS", width, theme);
    } finally {
      await second.close();
      await context.close();
      if (recording) await page.video()?.saveAs(join(output, "notification-preferences.webm"));
      f.store.db.close();
      rmSync(f.hub.dataDir, { recursive: true, force: true });
    }
  }
} finally { await browser.close(); }
