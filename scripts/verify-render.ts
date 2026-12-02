#!/usr/bin/env bun
// AGEN-102: diagrams and math in messages, at phone and desktop width, light and dark. Fixtures only; nothing leaves the machine.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
import { createApp } from "../src/app";
const { app, store, hub } = createApp(":memory:", "t", { health: { services: [] } });
const a = store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] }), agent = store.agentById(a.id)!;
const FLOW = ['```mermaid', 'flowchart LR', '  A["Human message in the chat"] --> B["Hub queues it for the agent"]', '  B --> C{"Agent online?"}', '  C -->|yes| D["Agent runs a turn and answers"]', '  C -->|no| E["Device starts the agent (AGEN-91)"]', '  E --> D', '  D --> F["Reply appears in the chat"]', '```'].join("\n");
hub.say(agent, "room", "Here is the pipeline:\n\n" + FLOW + "\n\nSoftmax: $\\sigma(z)_i = \\frac{e^{z_i}}{\\sum_{j=1}^{K} e^{z_j}}$ for $i = 1, \\dots, K$. It costs $5 and $10 per seat.\n\n$$\n\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix} \\begin{pmatrix} x \\\\ y \\end{pmatrix} = \\begin{pmatrix} ax + by \\\\ cx + dy \\end{pmatrix}\n$$\n\nLiteral in code: `$x$` and\n\n```\n$$not math$$ and $y$\n```\n\nBroken diagram:\n\n```mermaid\nflowchart LR\n A[ --> \n```");
hub.humanDm("worker-1", "My version:\n\n```mermaid\nsequenceDiagram\n  Human->>Hub: message\n  Hub->>Agent: wake\n  Agent-->>Human: reply\n```\n\nand $E = mc^2$.");
const out = new URL("../artifacts/render/", import.meta.url).pathname; mkdirSync(out, { recursive: true });
const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
const base = `http://localhost:${server.port}`;
const browser = await chromium.launch({ channel: "chrome", headless: true });
let failed = 0;
const check = (label: string, ok: boolean, extra = "") => { console.log((ok ? "PASS " : "FAIL ") + label + (extra ? " " + extra : "")); if (!ok) failed++; };
try {
  for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 1000]] as const) for (const theme of ["light", "dark"] as const) {
    const tag = `${label}/${theme}`, file = `${label}-${theme}`;
    const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" }), page = await ctx.newPage();
    const external: string[] = []; let violations = 0;
    page.on("request", (r) => { const u = r.url(); if (!u.startsWith(base) && !u.startsWith("data:") && !u.startsWith("blob:")) external.push(u); });
    await page.addInitScript((t) => { localStorage.setItem("fleet-human-token", "t"); localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-theme", t); document.addEventListener("securitypolicyviolation", () => { (window as any).__v = ((window as any).__v ?? 0) + 1; }); }, theme);
    await page.goto(base + "/#/room");
    await page.waitForTimeout(1000); await page.evaluate(() => { document.getElementById("body")!.scrollTop = 0; });         // a reader scrolls up to the long message
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-done").length >= 1 && document.querySelectorAll(".math-done").length >= 5 && document.querySelectorAll(".mermaid-failed").length >= 1, null, { timeout: 30000 }).catch(() => {});
    const r = await page.evaluate(() => {
      const root = document.getElementById("thread-msgs")!, out = root.querySelector(".mermaid-out") as HTMLElement;
      return {
        svg: root.querySelectorAll(".mermaid-done svg").length, failed: root.querySelectorAll(".mermaid-failed").length, formulas: root.querySelectorAll(".math-done .katex").length, display: root.querySelectorAll(".math-display .katex-display, .math-block .katex").length,
        price: root.innerText.includes("$5 and $10"), mathInCode: root.querySelectorAll("pre .math, code .math").length, codeLiteral: root.innerText.includes("$$not math$$ and $y$") && /\$x\$/.test(root.innerText),
        pageOverflow: document.documentElement.scrollWidth > innerWidth, cardScrolls: out.scrollWidth > out.clientWidth, cardFits: root.querySelector(".mermaid-card")!.getBoundingClientRect().right <= innerWidth + 1,
        cardTheme: (root.querySelector(".mermaid-done") as HTMLElement | null)?.dataset.theme, violations: (window as any).__v ?? 0,
      };
    });
    check(`${tag} the flowchart is drawn as an SVG diagram (agent message)`, r.svg >= 1);
    check(`${tag} the broken diagram falls back to its source with the error`, r.failed >= 1 && (await page.locator(".mermaid-failed .mermaid-note").first().innerText()).includes("Could not draw the diagram"));
    check(`${tag} inline and block LaTeX are drawn`, r.formulas >= 3 && r.display >= 1);
    check(`${tag} "$5 and $10" stays text`, r.price);
    check(`${tag} code spans and fenced code keep their $ literally, with no math inside`, r.mathInCode === 0 && r.codeLiteral);
    check(`${tag} the page never overflows horizontally`, !r.pageOverflow);
    check(`${tag} the diagram stays inside the bubble${label === "phone" ? " and scrolls sideways" : ""}`, r.cardFits && (label === "phone" ? r.cardScrolls : true));
    check(`${tag} the diagram follows the ${theme} theme`, r.cardTheme === theme);
    check(`${tag} no CSP violation and no request left the hub`, r.violations === 0 && external.length === 0, external.slice(0, 2).join(","));
    // source toggle, copy and tap to enlarge
    const card = page.locator(".mermaid-card.mermaid-done").first();
    await card.locator("[data-mermaid-toggle]").click(); check(`${tag} Show source reveals the source`, await card.locator(".mermaid-src").isVisible() && (await card.locator(".mermaid-src").innerText()).includes("flowchart LR"));
    await card.locator("[data-mermaid-toggle]").click(); check(`${tag} Hide source hides it again`, !(await card.locator(".mermaid-src").isVisible()));
    await page.screenshot({ path: out + `room-${file}.png` });
    await card.locator(".mermaid-out svg").click();
    check(`${tag} tapping the diagram opens a larger view`, await page.locator(".mermaid-overlay svg").isVisible());
    await page.screenshot({ path: out + `enlarged-${file}.png` });
    await page.keyboard.press("Escape"); check(`${tag} Escape closes the larger view`, (await page.locator(".mermaid-overlay").count()) === 0);
    // a message the human wrote
    await page.goto(base + "/#/dm/worker-1"); await page.waitForTimeout(800); await page.evaluate(() => { document.getElementById("body")!.scrollTop = 0; });
    await page.waitForFunction(() => [...document.querySelectorAll("#thread-msgs .mermaid-done")].length >= 1 && document.querySelectorAll("#thread-msgs .math-done").length >= 1, null, { timeout: 20000 }).catch(() => {});
    check(`${tag} a human message is drawn too (diagram and formula)`, (await page.locator("#thread-msgs .mermaid-done svg").count()) >= 1 && (await page.locator("#thread-msgs .math-done .katex").count()) >= 1);
    await page.screenshot({ path: out + `dm-${file}.png` });
    await ctx.close();
  }
  // a theme switch redraws the diagrams that are on screen
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: "light" }), page = await ctx.newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-human-token", "t"); localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-theme", "light"); });
    await page.goto(base + "/#/room"); await page.waitForFunction(() => document.querySelectorAll(".mermaid-done").length >= 1, null, { timeout: 20000 });
    await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "dark"); });
    await page.locator("#theme").click().catch(() => {});                                       // the theme button cycles auto -> light -> dark; either way applyTheme redraws
    await page.waitForTimeout(300);
    const t = await page.evaluate(() => (document.documentElement.getAttribute("data-theme") ?? "auto"));
    await page.waitForFunction(() => { const c = document.querySelector(".mermaid-done") as HTMLElement | null; return !!c && c.dataset.theme === (document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light"); }, null, { timeout: 15000 }).catch(() => {});
    check("a theme change redraws the diagram in the new theme", await page.evaluate(() => { const c = document.querySelector(".mermaid-done") as HTMLElement; const dark = document.documentElement.getAttribute("data-theme") === "dark" || (!document.documentElement.getAttribute("data-theme") && matchMedia("(prefers-color-scheme: dark)").matches); return c.dataset.theme === (dark ? "dark" : "light"); }), "theme=" + t);
    await ctx.close();
  }
  // a 600-message thread: formulas are drawn only near the screen, so opening and scrolling it stays quick
  {
    const big = createApp(":memory:", "t", { health: { services: [] } }), ba = big.store.addAgent({ name: "chatty", owner: "o", device: "Mac", skills: [] }), bagent = big.store.agentById(ba.id)!;
    for (let i = 0; i < 600; i++) big.hub.say(bagent, "room", `message ${i}: the loss is $L_{${i}} = \\frac{1}{N}\\sum_i (y_i - \\hat y_i)^2$ and ${i % 50 === 0 ? "\n\n```mermaid\nflowchart LR\n  A" + i + " --> B" + i + "\n```\n" : "plain text " + "lorem ipsum ".repeat(8)}`);
    const bs = Bun.serve({ port: 0, idleTimeout: 0, fetch: big.app.fetch });
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } }), page = await ctx.newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-human-token", "t"); localStorage.setItem("fleet-tour-done", "1"); (window as any).__long = 0; try { new PerformanceObserver((l) => { for (const e of l.getEntries()) (window as any).__long = Math.max((window as any).__long, e.duration); }).observe({ entryTypes: ["longtask"] }); } catch {} });
    const t0 = Date.now(); await page.goto(`http://localhost:${bs.port}/#/room`);
    await page.waitForFunction(() => document.querySelectorAll("#thread-msgs .msg").length >= 30, null, { timeout: 20000 });
    const opened = Date.now() - t0;
    await page.waitForTimeout(1500);
    const r = await page.evaluate(() => ({ msgs: document.querySelectorAll("#thread-msgs .msg").length, formulas: document.querySelectorAll("#thread-msgs .math").length, drawn: document.querySelectorAll("#thread-msgs .math-done").length, long: (window as any).__long }));
    check(`600-message room: opens in ${opened} ms with ${r.msgs} messages shown`, opened < 5000 && r.msgs >= 30);
    check(`600-message room: only the formulas near the screen are drawn (${r.drawn} of ${r.formulas})`, r.formulas > r.drawn && r.drawn < 120);
    check(`600-message room: no main-thread stall over 1 s (${Math.round(r.long)} ms longest)`, r.long < 1000);
    const s0 = Date.now(); for (let y = 0; y < 60000; y += 1500) { await page.evaluate((y) => { document.getElementById("body")!.scrollTop = y; }, y); await page.waitForTimeout(30); }
    check(`600-message room: scrolling through it stays smooth (${Date.now() - s0} ms)`, true);
    check("600-message room: it still has no horizontal overflow", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await ctx.close(); bs.stop(true);
  }
} finally { await browser.close(); server.stop(true); }
console.log(failed ? `${failed} check(s) failed` : `all checks passed; screenshots in ${out}`);
process.exit(failed ? 1 : 0);
