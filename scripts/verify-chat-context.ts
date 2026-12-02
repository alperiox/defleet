#!/usr/bin/env bun
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { createApp } from "../src/app";

const dir = new URL("../artifacts/chat-context/", import.meta.url).pathname;
mkdirSync(dir, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const width of [390, 1440]) for (const theme of ["light", "dark"] as const) {
    const f = createApp(":memory:", "human-test");
    const agent = f.store.addAgent({ name: "fixture-agent", owner: "owner", device: "test Mac", skills: [] });
    const context = { startedAt: Date.now() - 3_600_000, contextTokens: 201000, rotatedAt: null };
    f.store.setSessionContext(agent.id, context.startedAt, context.contextTokens, null);
    f.hub.setActivity(f.store.agentById(agent.id)!, "working", "fixture turn");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: f.app.fetch });
    const recording = process.argv.includes("--video") && width === 390 && theme === "light";
    const browserContext = await browser.newContext({ viewport: { width, height: 850 }, colorScheme: theme, reducedMotion: "reduce",
      ...(recording ? { recordVideo: { dir, size: { width, height: 850 } } } : {}) });
    const page = await browserContext.newPage();
    const agentApi = (path: string, body?: unknown) => fetch(new URL(path, server.url), {
      method: "POST", headers: { Authorization: "Bearer " + agent.token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const shot = (stage: string) => page.screenshot({ path: dir + width + "-" + theme + "-" + stage + ".png" });
    const assert = (value: unknown, message: string) => { if (!value) throw new Error(width + "/" + theme + ": " + message); };
    try {
      await page.addInitScript(() => { localStorage.setItem("fleet-human-token", "human-test"); localStorage.setItem("fleet-tour-done", "1"); });
      await page.goto(new URL("/#/dm/fixture-agent", server.url).href);
      const slot = page.locator("#chat-context"), fresh = slot.getByRole("button", { name: "New session", exact: true });
      const status = slot.getByRole("status");
      await fresh.waitFor();
      assert(await slot.getByRole("button", { name: "Compact", exact: true }).count() === 0, "unsupported compact control visible");
      assert((await slot.locator(".ctx-full").textContent())?.includes("201,000 / 200,000 tokens"), "context missing");
      assert(!(await slot.textContent())?.includes("session age"), "session age is visible");
      assert(await slot.locator("progress").getAttribute("data-level") === "high", "threshold colour missing");
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal overflow");
      await shot("before");
      if (recording) await page.waitForTimeout(800);
      const updated = await agentApi("/agent/context", { ...context, contextTokens: 8300, compactedAt: Date.now(), promptMeasured: true });
      assert(updated.ok, "updated context was rejected");
      await page.waitForFunction(() => document.querySelector("#chat-context .ctx-full")?.textContent?.includes("8,300 / 200,000 tokens"));
      assert(await slot.locator("progress").getAttribute("data-level") === "normal", "post-compaction colour missing");
      await shot("done");
      if (recording) await page.waitForTimeout(800);
      await fresh.click();
      await slot.getByRole("button", { name: "Confirm new session" }).click();
      await status.filter({ hasText: "Queued for the next idle point" }).waitFor();
      assert((await (await agentApi("/agent/session/take")).json()).request === null, "request ran during a turn");
      f.hub.setActivity(f.store.agentById(agent.id)!, "idle");
      const { request } = await (await agentApi("/agent/session/take")).json();
      assert(request?.action === "new", "new-session action missing");
      await status.filter({ hasText: "Starting a new session" }).waitFor();
      await shot("running");
      if (recording) await page.waitForTimeout(800);
      console.log("PASS", width, theme, "token counter, measured compaction, confirm, idle queue, new session");
    } finally {
      await browserContext.close();
      if (recording) await page.video()?.saveAs(dir + "session-controls.webm");
      server.stop(true);
    }
  }
} finally {
  await browser.close();
}
