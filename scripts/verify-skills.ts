import { createRequire } from "node:module";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApp } from "../src/app";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/skills");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
try {
  for (const theme of ["light", "dark"]) for (const width of [390, 400, 1440]) {
    const { app, hub, store } = createApp(":memory:", "preview-only", { hubOwner: "owner" });
    const delivery = hub.createWorkspace("Delivery");
    const support = hub.createWorkspace("Support");
    const video = process.env.RECORD_SKILLS === "1" && width === 390 && theme === "light";
    const size = { width, height: 920 };
    const context = await browser.newContext({ viewport: size, colorScheme: theme, reducedMotion: "reduce",
      ...(video ? { recordVideo: { dir: output, size } } : {}) });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    await page.route("**/*", async (route: any) => {
      const req = route.request();
      if (new URL(req.url()).pathname === "/api/events") return route.fulfill({ contentType: "text/event-stream", body: ": preview\n\n" });
      const response = await app.fetch(new Request(req.url(), { method: req.method(), headers: req.headers(),
        body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer() }));
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
    });
    try {
      await page.goto("http://fleet.test/?token=preview-only#/inbox");
      await page.locator("#v-inbox").waitFor();
      await page.keyboard.press("g");
      await page.keyboard.press("s");
      const skills = page.locator("#v-skills");
      await skills.waitFor();
      await skills.getByRole("button", { name: "New skill" }).click();
      await skills.getByRole("textbox", { name: "Skill name" }).fill("release-notes");
      await skills.getByRole("textbox", { name: "Description" }).fill("Write a reviewable release summary");
      const body = skills.getByRole("textbox", { name: "Markdown instructions" });
      await body.fill("# Release notes\n\nGroup changes by user impact. Link each change to its task.");
      await skills.getByRole("checkbox", { name: "All workspaces" }).uncheck();
      await skills.getByRole("checkbox", { name: "Delivery" }).check();
      await skills.getByRole("checkbox", { name: "Support" }).check();
      await skills.getByRole("button", { name: "Save draft" }).click();
      const publish = skills.getByRole("button", { name: "Publish", exact: true });
      await publish.waitFor();
      if (store.skillList()[0]?.status !== "draft") throw Error("Unpublished skill is not a draft");
      await page.screenshot({ path: join(output, "draft-" + theme + "-" + width + ".png") });
      if (video) await page.waitForTimeout(700);
      await publish.click();
      const publishChanges = skills.getByRole("button", { name: "Publish changes" });
      await publishChanges.waitFor();
      await body.fill("# Revised release notes\n\nAdd a section for breaking changes.");
      await publishChanges.click();
      const v1 = skills.locator("summary").filter({ hasText: "Version 1" });
      await v1.waitFor();
      await skills.locator("summary").filter({ hasText: "Version 2" }).waitFor();
      await v1.click();
      page.once("dialog", (dialog: any) => dialog.accept());
      await skills.getByRole("button", { name: "Restore version 1" }).click();
      await skills.locator("summary").filter({ hasText: "Version 3" }).waitFor();
      if (!(await body.inputValue()).includes("Group changes by user impact.")) throw Error("Old Markdown was not restored");
      const restored = store.skillList()[0];
      if (restored.status !== "active" || JSON.stringify(restored.scope) !== JSON.stringify([delivery.id, support.id])) throw Error("Restore changed status or scope");
      const filter = skills.getByRole("combobox", { name: "Filter skills by scope" });
      await filter.selectOption("default");
      if (await skills.locator("#skill-list button").count()) throw Error("Scope filter includes an unrelated skill");
      await filter.selectOption("current");
      await page.locator("#wsSelect").selectOption(delivery.id);
      if (!page.url().endsWith("#/skills")) throw Error("Workspace switch left the global Skills view");
      await skills.locator("#skill-list").getByText("Scope · Delivery, Support").waitFor();
      if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw Error("Skills view overflows");
      await skills.getByRole("heading", { name: "Version history" }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(output, "restored-" + theme + "-" + width + ".png") });
      if (video) await page.waitForTimeout(700);
      if (errors.length) throw Error(errors.join("\n"));
      console.log("PASS", width, theme);
    } finally {
      await context.close();
      if (video) await page.video()?.saveAs(join(output, "skills-workflow.webm"));
      store.db.close();
      rmSync(hub.dataDir, { recursive: true, force: true });
    }
  }
} finally { await browser.close(); }
