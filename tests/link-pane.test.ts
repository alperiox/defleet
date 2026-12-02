// AGEN-140 r3, in a real browser (B1/B2 regression guard): a mapped-IPv6 loopback link and a
// DNS-name-to-loopback link must never create the pane's iframe and must never reach the target.
// With no browser on the machine the test says so and stops.
import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { createApp } from "../src/app";

let browserPromise: Promise<any> | null = null;
async function browser() {
  try {
    browserPromise ??= (async () => {
      const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
      return await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
    })();
    return await browserPromise;
  } catch (e) { console.warn("link-pane browser test not run: no usable browser (" + (e as Error).message.split("\n")[0] + ")"); return null; }
}

function rig() {
  let hits = 0;
  const target = Bun.serve({ port: 0, idleTimeout: 0, fetch: () => { hits++; return new Response("secret", { headers: { "content-type": "text/html" } }); } });
  const f = createApp(":memory:", "t", { health: { services: [] } });
  const a = f.store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] }), agent = f.store.agentById(a.id)!;
  const p = target.port;
  f.hub.say(agent, "room", [
    `a [mapped v6 loopback](http://[::ffff:7f00:1]:${p}/secret) link`,
    `and a [name that resolves to loopback](http://localtest.me:${p}/dns) link`,
  ].join("\n"));
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: f.app.fetch });
  return { f, hits: () => hits, server, target, url: `http://localhost:${server.port}` };
}

async function open(b: any, url: string, width: number) {
  const page = await (await b.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } })).newPage();
  await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); localStorage.setItem("fleet-theme", "light"); });
  await page.goto(url + "/#/room");
  await page.waitForTimeout(600);
  return page;
}

for (const width of [1440, 390]) {
  test(`a mapped-IPv6 loopback link (B1) is refused in the pane without ever loading it, at ${width}px`, async () => {
    const b = await browser(); if (!b) return;
    const r = rig();
    try {
      const page = await open(b, r.url, width);
      await page.getByRole("button", { name: "Show this page" }).nth(0).click();
      await page.waitForTimeout(400);
      // B2: while the hub probe is pending there is no frame at all
      expect(await page.locator(".hpane-frame").count()).toBe(0);
      await page.waitForTimeout(4000);
      expect(await page.locator(".hpane-frame").count()).toBe(0);                    // no frame, ever
      expect(await page.locator(".web-fallback").innerText()).toContain("only reachable from the agent's machine");
      expect(r.hits()).toBe(0);                                                      // and the target saw nothing
      await page.close();
    } finally { r.target.stop(true); r.server.stop(true); }
  }, 60000);

  test(`a DNS name that resolves to loopback (B2) shows the fallback and loads nothing, at ${width}px`, async () => {
    const b = await browser(); if (!b) return;
    const r = rig();
    try {
      const page = await open(b, r.url, width);
      await page.getByRole("button", { name: "Show this page" }).nth(1).click();
      await page.waitForTimeout(400);
      expect(await page.locator(".hpane-frame").count()).toBe(0);
      await page.waitForTimeout(4000);
      expect(await page.locator(".hpane-frame").count()).toBe(0);
      const text = await page.locator(".web-fallback").innerText();
      // the probe refuses a private answer; if the machine has no DNS at all it refuses the resolution
      expect(text.includes("does not allow being shown here") || text.includes("only reachable from the agent's machine")).toBe(true);
      expect(r.hits()).toBe(0);
      await page.close();
    } finally { r.target.stop(true); r.server.stop(true); }
  }, 60000);
}
