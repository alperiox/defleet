import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import { createApp } from "../src/app";

// AGEN-102, in a real browser: hostile diagram and formula sources render inert, nothing external is requested, the libraries load only when a message needs them.
// With no browser on the machine the test says so and stops (the parser and vendor tests still ran).
async function browser() {
  try {
    const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
    return await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
  } catch (e) { console.warn("rich-render browser test not run: no usable browser (" + (e as Error).message.split("\n")[0] + ")"); return null; }
}
function hub() {
  const f = createApp(":memory:", "t", { health: { services: [] } }), a = f.store.addAgent({ name: "worker-1", owner: "o", device: "Mac", skills: [] }), agent = f.store.agentById(a.id)!;
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: f.app.fetch });
  return { ...f, agent, server, url: `http://localhost:${server.port}` };
}
async function open(b: any, url: string, path = "#/room") {
  const page = await (await b.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  const seen = { requests: [] as string[], violations: 0, errors: [] as string[] };
  page.on("request", (r: any) => seen.requests.push(r.url())); page.on("pageerror", (e: Error) => seen.errors.push(e.message));
  await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); (window as any).__violations = 0; document.addEventListener("securitypolicyviolation", () => { (window as any).__violations++; }); });
  await page.goto(url + "/" + path);
  return { page, seen };
}

test("hostile diagram and formula sources are inert; nothing outside the hub is requested", async () => {
  const b = await browser(); if (!b) return;
  const h = hub();
  try {
    h.hub.say(h.agent, "room", [
      // drawn: HTML in labels is neutralised first, so it is only text
      "```mermaid", 'flowchart LR', '  A["<script>window.__pwned=1</script>"] --> B["<img src=x onerror=window.__pwned=2>"]', '  C["<b onmouseover=window.__pwned=4>bold</b>"] --> D["<svg onload=window.__pwned=9>"]', '```',
      // refused by the input policy, shown as code: click directives, init directives, style that reaches out, an unknown diagram type
      "", "```mermaid", 'flowchart LR', '  C["<a href=\'javascript:window.__pwned=3\'>x</a>"] --> D', '```',
      "", "```mermaid", 'flowchart LR', '  A --> B', '  click A href "javascript:window.__pwned=5"', '  click B call window.__pwned6()', '```',
      "", "```mermaid", '%%{init: {"securityLevel":"loose","flowchart":{"htmlLabels":true}}}%%', 'flowchart LR', '  X["<b onmouseover=window.__pwned=7>bold</b>"] --> Y["<iframe src=https://evil.example/x></iframe>"]', '```',
      "", "```mermaid", 'flowchart LR', '  A --> B', '  style A fill:url(https://evil.example/f.svg#x),stroke:#333', '  classDef c background:url(https://evil.example/b.png)', '```',
      "", "```mermaid", 'architecture-beta', '  service db(database)[Database]', '```',
      "", "Math: $\\href{javascript:window.__pwned=8}{x}$ and $\\url{https://evil.example/u}$ and $\\includegraphics{https://evil.example/p.png}$ and $\\htmlClass{evil}{x}$", "",
      "$$\\def\\a{\\a\\a}\\a$$", "", "$\\unknown{macro}$ and $\\frac{1}{$",
    ].join("\n"));
    const { page, seen } = await open(b, h.url);
    await page.waitForTimeout(1200); await page.evaluate(() => { document.getElementById("body")!.scrollTop = 0; });          // the message is tall and opens at its end: read it from the top
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-done, .mermaid-failed").length >= 1 && document.querySelectorAll(".math-done").length >= 3, null, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(800);
    const scan = await page.evaluate(() => {
      const root = document.getElementById("thread-msgs")!;
      return {
        pwned: (window as any).__pwned ?? null,
        scripts: root.querySelectorAll("script, iframe, object, embed, foreignObject, img[onerror]").length,
        handlers: [...root.querySelectorAll("*")].filter((e) => [...e.attributes].some((a) => /^on/i.test(a.name))).length,
        jsLinks: [...root.querySelectorAll("[href], [xlink\\:href], [src]")].filter((e) => /javascript:|data:text\/html/i.test(e.getAttribute("href") || e.getAttribute("xlink:href") || e.getAttribute("src") || "")).length,
        externalRefs: [...root.querySelectorAll("[href], [src]")].filter((e) => /^https?:\/\/(?!localhost)/i.test(e.getAttribute("href") || e.getAttribute("src") || "")).length,
        externalCss: [...root.querySelectorAll("svg *")].filter((e) => /url\(\s*["']?https?:/i.test((e.getAttribute("style") || "") + (e.textContent || "") + [...e.attributes].map((a) => a.value).join(" "))).length,
        violations: (window as any).__violations, drawn: root.querySelectorAll(".mermaid-done").length, refused: [...root.querySelectorAll(".mermaid-note")].map((n) => n.textContent || ""), formulas: root.querySelectorAll(".math").length,
      };
    });
    expect(scan.pwned).toBeNull();                                  // no script ran: not in a label, an image handler, a click directive, \href or the macro loop
    expect(scan.scripts).toBe(0); expect(scan.handlers).toBe(0); expect(scan.jsLinks).toBe(0); expect(scan.externalRefs).toBe(0); expect(scan.externalCss).toBe(0);
    expect(scan.violations).toBe(0);                                // and the CSP never had to block anything
    expect(scan.drawn).toBe(1);
    expect(scan.refused.filter((n: string) => /^Not drawn:/.test(n)).length).toBe(5);   // a javascript: label, click, init, style url and the architecture diagram are code with the reason
    expect(scan.formulas).toBeGreaterThanOrEqual(5);
    expect(seen.requests.filter((u) => !u.startsWith(h.url) && !u.startsWith("data:") && !u.startsWith("blob:"))).toEqual([]);   // no request left the hub
    expect(seen.errors).toEqual([]);
  } finally { await b.close(); h.server.stop(true); }
}, 60_000);

test("the libraries load only when a message needs them, and only when it is near the screen", async () => {
  const b = await browser(); if (!b) return;
  const h = hub();
  try {
    h.hub.say(h.agent, "room", "Just text, a `code span`, and a price of $5 and $10. No diagram and no formula here.");
    let { page, seen } = await open(b, h.url);
    await page.waitForTimeout(1500);
    expect(seen.requests.filter((u) => u.includes("/vendor/"))).toEqual([]);                          // a page without diagrams fetches nothing
    expect(await page.evaluate(() => document.querySelectorAll(".mermaid-card, .math").length)).toBe(0);
    // a diagram far above the screen (the chat opens at the newest message) is not drawn until it scrolls near
    h.hub.say(h.agent, "room", "```mermaid\nflowchart LR\n A --> B\n```");
    for (let i = 0; i < 30; i++) h.hub.say(h.agent, "room", "filler message " + i + " " + "lorem ipsum dolor sit amet ".repeat(20));
    ({ page, seen } = await open(b, h.url));
    await page.waitForFunction(() => document.querySelector(".mermaid-card") !== null);
    await page.waitForTimeout(1500);                                                                // the chat has settled at the bottom
    expect(await page.evaluate(() => document.querySelector(".mermaid-card")!.getBoundingClientRect().bottom)).toBeLessThan(-1200);   // really far above the screen
    expect(seen.requests.filter((u) => u.includes("/vendor/mermaid"))).toEqual([]);
    expect(await page.evaluate(() => document.querySelectorAll(".mermaid-done").length)).toBe(0);
    await page.evaluate(() => { document.getElementById("body")!.scrollTop = 0; });                  // scroll up to it
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-done").length === 1, null, { timeout: 15000 });
    expect(seen.requests.some((u) => u.includes("/vendor/mermaid"))).toBe(true);
    expect(seen.requests.some((u) => u.includes("/vendor/katex"))).toBe(false);                      // no formula, no KaTeX
  } finally { await b.close(); h.server.stop(true); }
}, 90_000);

test("an invalid diagram falls back to its source with the error; the 21st diagram of a message and a source over 20 KB are shown as code", async () => {
  const b = await browser(); if (!b) return;
  const h = hub();
  try {
    h.hub.say(h.agent, "room", "```mermaid\nflowchart LR\n A[ --> \n```");
    h.hub.say(h.agent, "room", Array.from({ length: 22 }, (_, i) => "```mermaid\nflowchart LR\n N" + i + " --> M" + i + "\n```").join("\n\n"));
    const { page } = await open(b, h.url);
    await page.waitForFunction(() => document.querySelector(".mermaid-card") !== null);
    for (let y = 0; y < 40000 && (await page.evaluate(() => document.querySelectorAll(".mermaid-done").length)) < 20; y += 500) { await page.evaluate((y: number) => { document.getElementById("body")!.scrollTop = y; }, y); await page.waitForTimeout(150); }
    await page.evaluate(() => { document.getElementById("body")!.scrollTop = 0; });                // the broken diagram is in the oldest message, at the top
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-done").length === 20 && document.querySelectorAll(".mermaid-failed").length === 1, null, { timeout: 30000 });
    const r = await page.evaluate(() => ({
      failed: document.querySelector(".mermaid-failed .mermaid-note")?.textContent ?? "", failedSource: document.querySelector(".mermaid-failed pre code")?.textContent ?? "",
      notes: [...document.querySelectorAll(".mermaid-note")].map((n) => n.textContent || ""), cards: document.querySelectorAll(".mermaid-card").length,
    }));
    expect(r.failed).toContain("Could not draw the diagram"); expect(r.failedSource).toContain("A[");
    expect(r.notes.filter((n: string) => /first 20 diagrams/.test(n)).length).toBe(2);               // the 21st and 22nd are code blocks, not diagrams
    expect(r.cards).toBe(21);                                                                         // 1 invalid + 20 drawn
    // the source-size cap, through the module itself (state cuts a chat message at 10,000 characters, so a message cannot reach it; task text can)
    const big = await page.evaluate(async () => { const modulePath = "/rich.js"; const m = await import(modulePath); const n = m.mermaidNode("flowchart LR\n" + "  A --> B\n".repeat(3000)); return { card: n.classList.contains("mermaid-card"), text: n.textContent!.slice(-60), note: n.querySelector(".mermaid-note")?.textContent }; });
    expect(big.card).toBe(false); expect(big.note).toContain("larger than 20 KB");
  } finally { await b.close(); h.server.stop(true); }
}, 120_000);

test("html in diagram labels is neutralised before mermaid sees it; arrows and <br> are left alone", async () => {
  const { neutralizeHtml } = await import("../ui/rich.js");
  expect(neutralizeHtml('A["<img src=x onerror=alert(1)>"] --> B["<b onmouseover=x>y</b>"]')).toBe('A["\u2039img src=x onerror=alert(1)>"] --> B["\u2039b onmouseover=x>y\u2039/b>"]');
  expect(neutralizeHtml('A["<script>x</script>"]')).toBe('A["\u2039script>x\u2039/script>"]');
  expect(neutralizeHtml('A["line<br>two<br/>three<br />four"] --> B')).toBe('A["line<br>two<br/>three<br />four"] --> B');
  expect(neutralizeHtml("A <--> B\nC <-- D\nclassA <|-- classB\nA -->|x < y| B")).toBe("A <--> B\nC <-- D\nclassA <|-- classB\nA -->|x < y| B");
});

test("the input policy: only core diagram types, and no directives, click statements, URLs or styles that reach out", async () => {
  const { policyProblem } = await import("../ui/rich.js");
  for (const ok of ["flowchart LR\n A --> B", "graph TD\n A[\"x\"] --> B", "sequenceDiagram\n A->>B: hi", "classDiagram\n A <|-- B", "stateDiagram-v2\n [*] --> S", "erDiagram\n A ||--o{ B : has", "pie title t\n \"a\" : 1", "gantt\n title t", "%% a comment\nflowchart LR\n A --> B", "mindmap\n root((x))"]) expect(policyProblem(ok)).toBeNull();
  for (const bad of ['%%{init: {"securityLevel":"loose"}}%%\nflowchart LR\n A --> B', "flowchart LR\n A --> B\n click A href \"https://x\"", "flowchart LR\n A --> B\n click A call f()", "flowchart LR\n A[\"javascript:alert(1)\"]", "flowchart LR\n style A fill:url(https://e/x)", "flowchart LR\n classDef c background:url(x)", "flowchart LR\n A[\"data:text/html,x\"]", "architecture-beta\n service a(db)[x]", "kanban\n a", "radar-beta\n a", "not a diagram", "", "flowchart LR\n A --> B\n %%{ init }%%", "flowchart LR\n A[\"@import x\"]", "flowchart LR\n A[\"<style>x</style>\"]"]) expect(policyProblem(bad)).not.toBeNull();
});

test("the SVG that comes back is reduced to an allowlist: no script, foreignObject, handler, external reference or reaching style", async () => {
  const b = await browser(); if (!b) return;
  const h = hub();
  try {
    const { page } = await open(b, h.url);
    const r = await page.evaluate(async () => {
      const modulePath = "/rich.js", m = await import(modulePath);
      const svgText = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="d1" viewBox="0 0 10 10" onload="window.__p=1" style="position:fixed;fill:red;background:url(https://evil.example/a)">
        <script>window.__p=2</script><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject>
        <style>@import url(https://evil.example/s.css); @font-face{font-family:x;src:url(https://evil.example/f.woff)} @keyframes k{from{opacity:0}} @media print{#d1 g{fill:blue}}
          #d1 .ok{fill:#fff;stroke:#333;position:fixed;background:url(https://evil.example/b.png);cursor:url(https://evil.example/c.cur)} #d1 .esc{fill:\\75rl(x)}</style>
        <defs><marker id="arrow"><path d="M0 0L5 5" onclick="window.__p=3"/></marker></defs>
        <a href="javascript:window.__p=4"><text>link</text></a><a xlink:href="https://evil.example/"><text>ext</text></a><a href="#arrow"><text>internal</text></a>
        <image href="https://evil.example/i.png"/><use href="https://evil.example/u.svg#x"/><iframe src="https://evil.example/"/>
        <rect class="ok" width="3" height="3" style="fill:url(#arrow);stroke:red;z-index:9;top:0" marker-end="url(#arrow)" fill="url(https://evil.example/p)"/></svg>`;
      const node = m.safeSvg(svgText), html = node ? new XMLSerializer().serializeToString(node) : "";
      return {
        ok: !!node, html, pwned: (window as any).__p ?? null,
        css: m.cleanStyleSheet("@import url(https://e/s.css); #d1 .a{fill:red;position:fixed;background:url(https://e/b)} @media print{#d1 .b{fill:blue}} @keyframes k{from{opacity:0}} #d1 .c{stroke:#000;stroke-width:2;cursor:url(https://e/c)} #d1 .d{fill:url(#grad)}", "d1"),
        decl: m.cleanDeclarations("fill:#fff; position:fixed; stroke:url(https://e/x); stroke-width:2; z-index:9; color:red; background:url(#bg); font-size:12px; behavior:url(x)"),
      };
    });
    expect(r.ok).toBe(true); expect(r.pwned).toBeNull();
    for (const bad of ["<script", "foreignObject", "onload", "onclick", "javascript:", "evil.example", "<image", "<iframe", "@import", "@font-face", "@keyframes", "@media", "position", "z-index", "background:url", "cursor"]) expect(r.html).not.toContain(bad);
    expect(r.html).toContain('marker-end="url(#arrow)"'); expect(r.html).toContain('href="#arrow"');            // internal references survive
    expect(r.html).toContain("fill: rgb(255, 255, 255)"); expect(r.html).toContain("stroke: rgb(51, 51, 51)");                           // allowlisted rules survive
    expect(r.css).toBe('#d1 .a{fill: red}\n#d1 .c{stroke: rgb(0, 0, 0); stroke-width: 2}\n#d1 .d{fill: url("#grad")}');       // the browser\'s own normalised form: only plain rules and allowlisted properties survive
    expect(r.decl).toBe("fill:#fff; stroke-width:2; color:red; background:url(#bg); font-size:12px".replace(/;\s/g, "; "));
  } finally { await b.close(); h.server.stop(true); }
}, 60_000);

test("two copies of one diagram, and the enlarged view, share no id; each keeps its own markers; one real render serves them all", async () => {
  const b = await browser(); if (!b) return;
  const h = hub();
  try {
    const dia = "```mermaid\nflowchart LR\n A[Start] --> B{Choice}\n B -->|yes| C[Done]\n```";
    h.hub.say(h.agent, "room", dia + "\n\nthe same diagram again:\n\n" + dia);
    h.hub.say(h.agent, "room", dia);
    const { page } = await open(b, h.url);
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-done").length === 3, null, { timeout: 20000 });
    await page.locator(".mermaid-done [data-mermaid-zoom]").first().click();                        // and the enlarged view
    const r = await page.evaluate(async () => {
      const modulePath = "/rich.js", m = await import(modulePath);
      const ids = [...document.querySelectorAll("[id]")].map((e) => e.id), dup = ids.filter((id, i) => ids.indexOf(id) !== i);
      const svgs = [...document.querySelectorAll(".mermaid-done svg, .mermaid-big svg")];
      const refs = svgs.map((svg) => { const own = new Set([...svg.querySelectorAll("[id]")].map((e) => e.id)); const used = [...svg.querySelectorAll("*")].flatMap((e) => [...e.attributes].flatMap((a) => [...a.value.matchAll(/url\(#([^)"']+)\)/g)].map((x) => x[1]))); return { used: used.length, missing: used.filter((u) => !own.has(u)).length }; });
      return { dup, svgs: svgs.length, refs, renders: m.richStats.renders };
    });
    expect(r.svgs).toBe(4); expect(r.dup).toEqual([]);                                               // three in the chat and the enlarged one: no duplicate id anywhere
    expect(r.refs.every((x: any) => x.missing === 0)).toBe(true); expect(r.refs.some((x: any) => x.used > 0)).toBe(true);   // every url(#…) points into its own svg
    expect(r.renders).toBe(1);                                                                       // one real render, however many cards and copies
    await page.keyboard.press("Escape");
  } finally { await b.close(); h.server.stop(true); }
}, 60_000);

test("placeholders of messages that a refresh replaced are unregistered, and detached ones are never drawn", async () => {
  const b = await browser(); if (!b) return;
  const h = hub();
  try {
    h.hub.say(h.agent, "room", Array.from({ length: 12 }, (_, i) => "```mermaid\nflowchart LR\n P" + i + " --> Q" + i + "\n```").join("\n\n") + "\n\n" + "tail ".repeat(400));
    for (let i = 0; i < 20; i++) h.hub.say(h.agent, "room", "filler " + i + " " + "lorem ipsum ".repeat(60));
    const { page } = await open(b, h.url);
    await page.waitForFunction(() => document.querySelector(".mermaid-card") !== null);
    await page.waitForTimeout(1200);
    for (let i = 0; i < 25; i++) { await page.evaluate(() => (window as any).refresh()); await page.waitForTimeout(40); }                 // the chat is rebuilt 25 times
    await page.waitForTimeout(800);
    const r = await page.evaluate(async () => {
      const modulePath = "/rich.js", m = await import(modulePath);
      return { pending: m.richStats.pending, connected: document.querySelectorAll(".mermaid-card:not(.mermaid-done)").length, renders: m.richStats.renders };
    });
    expect(r.pending).toBeLessThanOrEqual(r.connected + 2);                                          // only the placeholders still on the page are registered, not 25 generations of them
    expect(r.renders).toBe(0);                                                                       // none of the replaced copies caused work, and the visible ones are far below
    for (let y = 0; y < 12000 && (await page.evaluate(() => document.querySelectorAll(".mermaid-done").length)) < 12; y += 400) { await page.evaluate((y: number) => { document.getElementById("body")!.scrollTop = y; }, y); await page.waitForTimeout(120); }
    await page.waitForFunction(() => document.querySelectorAll(".mermaid-done").length >= 12, null, { timeout: 30000 });
    expect(await page.evaluate(async () => { const modulePath = "/rich.js", m = await import(modulePath); return m.richStats.renders; })).toBe(12);   // each of the 12 distinct diagrams rendered exactly once
  } finally { await b.close(); h.server.stop(true); }
}, 90_000);

test("styles can only reach inside their own diagram, and only listed attributes survive", async () => {
  const b = await browser(); if (!b) return;
  const h = hub();
  try {
    const { page } = await open(b, h.url);
    const r = await page.evaluate(async () => {
      const modulePath = "/rich.js", m = await import(modulePath);
      const scope = ["#d1", "#d1 .a", "#d1 > g .b", "#d1:hover", "#d1 .a, #d1 .b", "#d1x", "#d1 ~ p", "#d1 + p", "#d1:has(~ p)", "#d1:is(body)", ":root", "body", ".a", "#other .a", "svg", "#d1 .a\\62", "#d1 [data-x=url(x)]", "*"].map((x) => [x, m.selectorInScope(x, "d1")]);
      const sheet = m.cleanStyleSheet("#d1 .a{fill:red} body{display:none} .b{fill:blue} #d1 ~ p{display:none} #d1 .ok, body .no, #other .no{stroke:#111} :root{--x:1} #d1x{fill:green}", "d1");
      // inserted into a real page, a hostile sheet inside the svg changes nothing outside it
      const svgText = `<svg xmlns="http://www.w3.org/2000/svg" id="d2" viewBox="0 0 10 10" data-ok="1" aria-label="x" onclick="1" foo="bar" tabindex="0" src="x" contenteditable="true" autofocus="" is="x-y" name="n">
        <style>body{display:none !important} #d2 ~ p{display:none} p{color:red} #d2 .in{fill:red}</style><rect class="in" width="3" height="3" data-id="r" bar="1" ping="x" srcset="x" formaction="x"/></svg>`;
      const node = m.safeSvg(svgText); const holder = document.createElement("div"); const after = document.createElement("p"); after.textContent = "outside"; holder.append(node!, after); document.body.append(holder);
      const out = { scope, sheet, bodyDisplay: getComputedStyle(document.body).display, pDisplay: getComputedStyle(after).display, pColor: getComputedStyle(after).color, svg: new XMLSerializer().serializeToString(node!) };
      holder.remove(); return out;
    });
    expect(Object.fromEntries(r.scope)).toEqual({ "#d1": true, "#d1 .a": true, "#d1 > g .b": true, "#d1:hover": true, "#d1 .a, #d1 .b": true, "#d1x": false, "#d1 ~ p": false, "#d1 + p": false, "#d1:has(~ p)": false, "#d1:is(body)": false, ":root": false, "body": false, ".a": false, "#other .a": false, "svg": false, "#d1 .a\\62": false, "#d1 [data-x=url(x)]": false, "*": false });
    expect(r.sheet).toBe("#d1 .a{fill: red}\n#d1 .ok{stroke: rgb(17, 17, 17)}");                     // body, .b, #d1 ~ p, :root, #d1x and the foreign selectors of a list are gone
    expect(r.bodyDisplay).not.toBe("none"); expect(r.pDisplay).toBe("block"); expect(r.pColor).not.toBe("rgb(255, 0, 0)");        // nothing outside the diagram was restyled
    for (const bad of ["onclick", "foo=", "src=", "contenteditable", "autofocus", " is=", "bar=", "ping", "srcset", "formaction", "tabindex"]) expect(r.svg).not.toContain(bad);
    for (const keep of ['data-ok="1"', 'aria-label="x"', 'name="n"', 'data-id="r"', 'viewBox="0 0 10 10"', 'class="in"']) expect(r.svg).toContain(keep);
    expect(r.svg).toContain("#d2 .in{fill: red}");
  } finally { await b.close(); h.server.stop(true); }
}, 60_000);
