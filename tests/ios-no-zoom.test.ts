import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");

test("touch devices get 16px fields so iOS Safari does not zoom in on focus", () => {
  expect(html).toMatch(/@media \(pointer:coarse\)[^}]*font-size:16px !important/);
});

test("the composer asks iOS for a Send key", () => {
  expect(html).toMatch(/<textarea id="compose"[^>]*enterkeyhint="send"/);
});

test("the viewport tag is never locked against user zoom", () => {
  expect(html.match(/<meta name="viewport"[^>]*>/)![0]).not.toMatch(/maximum-scale|user-scalable/);
});

// AGEN-92: the scale is locked only while a text field has focus, and unlocked again afterwards.
test("focus lock: scale is capped only while a field is focused", async () => {
  const { createRequire } = await import("node:module");
  // The repo's own playwright-core by default (PLAYWRIGHT_CORE overrides). With no browser on the machine, say so and stop
  // instead of failing the whole suite; the static checks above still ran.
  let browser: any;
  try {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
    browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
  } catch (e) { console.warn("focus-lock browser test not run: no usable browser (" + (e as Error).message.split("\n")[0] + ")"); return; }
  try {
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })).newPage();
    const script = html.match(/<script>\n\/\/ iOS zooms[\s\S]*?<\/script>/)![0].replace(/<\/?script>/g, "");
    await page.setContent('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><textarea id=a></textarea><button id=b>x</button>');
    await page.evaluate(script);
    const meta = () => page.evaluate(() => document.querySelector('meta[name="viewport"]')!.getAttribute("content")!);
    expect(await meta()).not.toMatch(/maximum-scale/);
    await page.focus("#a"); expect(await meta()).toMatch(/maximum-scale=1/);
    await page.focus("#b"); await page.waitForTimeout(150); expect(await meta()).not.toMatch(/maximum-scale/);
    await page.focus("#a"); await page.evaluate(() => (document.activeElement as HTMLElement).blur()); await page.waitForTimeout(150);
    expect(await meta()).toBe("width=device-width, initial-scale=1, viewport-fit=cover");
  } finally { await browser.close(); }
}, 30000);
