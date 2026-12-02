import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(import.meta.dir, "..");
const files = ["README.md", "docs/index.html", "docs/workflows.html"];
const features = ["html-pane", "html-fallback", "skills", "checklist", "status-panel", "health",
  "workspace-delete", "code-mirror", "voice", "notifications", "code-block-cap"];
const overview = ["tour", "cast", "start", "update"];
const capabilities = ["onboarding", "join", "task", "talk", "stop", "disagree", "outcome", "knowledge",
  "code", "outside", "workspaces", "lease", "delegation", "devices", "models", "alerts", "rules"];
const draft = process.argv.includes("--structure");
const output = process.env.PUBLIC_SITE_SHOTS;
const errors: string[] = [];
let index = "";
for (const name of files) {
  const html = await Bun.file(resolve(root, name)).text();
  if (name === "docs/index.html") index = html;
  const links = [...html.matchAll(/(?:href|src|srcset)="([^"]+)"|\]\(([^)\s]+)\)/g)]
    .map(match => match[1] ?? match[2]);
  for (const link of links) {
    if (/^(?:[a-z]+:|\/\/)/i.test(link)) continue;
    const [path, anchor] = link.split("#");
    const target = path ? resolve(root, name.startsWith("docs/") ? "docs" : ".", path.split("?")[0]) : resolve(root, name);
    if (!await Bun.file(target).exists() && !(await Bun.file(resolve(target, "index.html")).exists())) {
      try { if ((await Bun.file(target).stat()).isDirectory()) continue; } catch {}
      errors.push(name + " missing " + link);
      continue;
    }
    if (anchor && /\.(html|md)$/.test(target)) {
      const body = await Bun.file(target).text();
      const heading = /^#+\s+(.+)$/gm;
      const slugs = [...body.matchAll(heading)].map(m => m[1].toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-"));
      if (!body.includes('id="' + anchor + '"') && !slugs.includes(anchor)) errors.push(name + " missing anchor " + link);
    }
  }
  if (!draft) for (const feature of features) {
    const expected = name === "README.md" ? [feature + "-1440-light.png"]
      : [390, 1440].flatMap(width => ["light", "dark"].map(theme => feature + "-" + width + "-" + theme + ".png"));
    for (const file of expected) if (!html.includes(file)) errors.push(name + " missing media reference " + file);
  }
}
const music = Bun.file(resolve(root, "docs/media/fleet-tour-music.mp4"));
const version = createHash("sha256").update(new Uint8Array(await music.arrayBuffer())).digest("hex").slice(0, 12);
if (!index.includes("fleet-tour-music.mp4?v=" + version)) errors.push("Tour video cache query is stale");
for (const error of new Set(errors)) console.error("FAIL " + error);

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
  const path = new URL(req.url).pathname;
  const file = Bun.file(resolve(root, "docs", "." + (path === "/" ? "/index.html" : path)));
  return file.exists().then(exists => exists ? new Response(file) : new Response("Missing", { status: 404 }));
} });
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
try {
  if (output) await mkdir(output, { recursive: true });
  for (const width of [390, 1440]) for (const colorScheme of ["light", "dark"] as const) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme });
    page.setDefaultTimeout(4_000);
    const tab = (name: string) => page.getByRole("tab", { name, exact: true });
    let mediaRequests = 0;
    page.on("request", request => { if (request.url().includes("/media/fleet-tour-")) mediaRequests++; });
    await page.goto(server.url + "#capabilities");
    assert.equal(await tab("Capabilities").getAttribute("aria-selected"), "true");
    assert.equal(await page.locator("video").count(), 0);
    assert.equal(mediaRequests, 0);
    await page.goto(server.url + "#workflow-8");
    await page.locator("#code").waitFor();
    assert.equal(await tab("Capabilities").getAttribute("aria-selected"), "true");
    for (const [name, anchors] of [["Overview", overview], ["Capabilities", capabilities]] as const) {
      for (const anchor of anchors) {
        await page.goto(server.url + "#" + anchor);
        await tab(name).waitFor();
        assert.equal(await tab(name).getAttribute("aria-selected"), "true", anchor);
        await page.locator("#" + anchor).waitFor();
      }
    }
    await page.goto(server.url.href);
    assert.equal(await tab("Overview").getAttribute("aria-selected"), "true");
    assert.equal(await page.locator("#code").isVisible(), false);
    await page.locator("#tour video").waitFor();
    await page.locator("#tour .note").filter({ hasText: "“Deep Urban” from Mixkit" }).waitFor();
    await page.waitForFunction(() => (document.querySelector("video") as HTMLVideoElement).readyState > 0);
    if (output) await page.screenshot({ path: resolve(output, `overview-${width}-${colorScheme}.png`) });
    await tab("Overview").focus();
    await page.keyboard.press("ArrowRight");
    await page.waitForURL("**/#capabilities");
    await page.locator('#capabilities-tab[aria-selected="true"]').waitFor();
    assert.equal(await tab("Capabilities").getAttribute("aria-selected"), "true");
    assert.equal(await page.locator("video").count(), 0);
    assert.equal(await page.evaluate(() => document.activeElement?.id), "capabilities-tab");
    await page.keyboard.press("ArrowLeft");
    await page.waitForURL("**/#overview");
    await page.locator('#overview-tab[aria-selected="true"]').waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.id), "overview-tab");
    await page.goBack();
    await page.locator('#capabilities-tab[aria-selected="true"]').waitFor();
    await page.goBack();
    await page.locator('#overview-tab[aria-selected="true"]').waitFor();
    assert.equal(await tab("Overview").getAttribute("aria-selected"), "true");
    await tab("Capabilities").click();
    await page.locator('#capabilities-tab[aria-selected="true"]').waitFor();
    assert.equal(await tab("Capabilities").getAttribute("aria-selected"), "true");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (!draft) {
      await page.evaluate(async () => {
        const images = [...document.images].filter(img => img.getClientRects().length);
        await Promise.all(images.map(async img => { img.loading = "eager"; await img.decode(); }));
      });
    }
    if (output) await page.screenshot({ path: resolve(output, `capabilities-${width}-${colorScheme}.png`) });
    await page.emulateMedia({ media: "print" });
    await page.locator("#overview").waitFor();
    await page.locator("#capabilities").waitFor();
    await page.close();
    console.log("PASS", width, colorScheme, "legacy anchors, tabs, history and video");
  }
  const fallback = await browser.newPage({ javaScriptEnabled: false });
  await fallback.goto(server.url.href);
  await fallback.locator("#tour").waitFor();
  await fallback.locator("#code").waitFor();
  await fallback.close();
} finally { await browser.close(); server.stop(true); }
if (errors.length) process.exitCode = 1;
