// bun scripts/verify-checklist.ts [output-directory]
// AGEN-121: task view shows checklist with ticks and doing item; agent list and DM header show compact "done/total · doing: <item>"
// without adding height to the mobile chat header (AGEN-119). 1440 and 390 px, light and dark.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");

const output = resolve(process.argv[2] ?? "artifacts/checklist");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const checks: any[] = [];
let failed = false;
const need = (ok: unknown, msg: string) => { if (!ok) throw new Error(msg); };

try {
  for (const colorScheme of ["light", "dark"] as const) {
    for (const width of [1440, 390]) {
      const tag = `${colorScheme}-${width}`;
      const f = createApp(":memory:", "human-test", { hubOwner: "owner" });
      const a = f.store.addAgent({ name: "m4-antigravity", owner: "owner", device: "m4-pro", skills: [] });
      const agent = f.store.agentById(a.id)!;
      const task = f.hub.humanCreateTask({
        title: "Add agent checklists",
        project: "agent-fleet",
        description: "Keep a todo list per task.",
        acceptance: "Shown in task view and agent header.",
      });
      f.hub.claim(agent, task.key);
      f.hub.postStatus(agent, task.key, "in_progress", "implementing");
      f.hub.setChecklist(agent, task.key, [
        { text: "Add task_checklists table in SQLite", status: "done" },
        { text: "Register set_checklist MCP tool", status: "done" },
        { text: "Render checklist in task view and agent header", status: "doing" },
        { text: "Run Playwright checks", status: "pending" },
        { text: "Request independent review", status: "pending" },
      ]);
      f.store.addMessage({ thread: `dm:${agent.id}:human`, from: agent.id, text: "Working through the checklist now." });

      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: f.app.fetch });
      const ctx = await browser.newContext({ viewport: { width, height: 850 }, colorScheme, reducedMotion: "reduce" });
      await ctx.addInitScript(() => {
        localStorage.setItem("fleet-human-token", "human-test");
        localStorage.setItem("fleet-tour-done", "1");
      });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e: Error) => errors.push(e.message));

      try {
        // 1. Task view
        await page.goto(new URL(`/#/task/${task.key}`, server.url).href);
        const box = page.locator("[data-task-checklist]");
        await box.waitFor();
        const taskText = await page.locator("#v-task").innerText();
        need(taskText.includes("Checklist (2/5)") || taskText.includes("CHECKLIST (2/5)"), `${tag}: checklist heading missing`);
        need(await box.locator(".agent-checklist-item.done").count() === 2, `${tag}: expected 2 done items`);
        need(await box.locator(".agent-checklist-item.doing").count() === 1, `${tag}: expected 1 doing item`);
        need(await box.locator(".agent-checklist-item.pending").count() === 2, `${tag}: expected 2 pending items`);
        need(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), `${tag}: task view overflow`);
        await page.screenshot({ path: `${output}/task-${tag}.png` });

        // 2. DM chat header + sidebar agent list
        await page.goto(new URL(`/#/dm/${agent.name}`, server.url).href);
        await page.locator("#compose").waitFor();
        const metaText = (await page.locator("#meta").innerText()).trim();
        need(metaText.includes("2/5 · doing: Render checklist in task view and agent header"), `${tag}: DM header missing checklist summary: ${metaText}`);
        const headerH = await page.locator("header.top").evaluate((el: HTMLElement) => el.getBoundingClientRect().height);
        if (width <= 820) {
          need(headerH <= 58, `${tag}: mobile chat header grew to ${headerH}px (> 58px)`);
          await page.locator("#burger").click();
          await page.waitForTimeout(200);
        }
        const navText = await page.locator("#nav").innerText();
        need(navText.includes("2/5 · doing: Render checklist in task view and agent header"), `${tag}: sidebar agent item missing checklist summary`);
        need(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), `${tag}: dm view overflow`);
        await page.screenshot({ path: `${output}/dm-${tag}.png` });

        if (errors.length) throw new Error(errors.join("\n"));
        checks.push({ tag, ok: true, headerH });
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
} finally {
  await browser.close();
}

console.log(JSON.stringify(checks, null, 2));
if (failed) process.exit(1);
