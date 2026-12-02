import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createApp } from "../src/app";
import { uiCsp } from "../src/security";

// AGEN-102: mermaid and KaTeX come from the hub itself, through a whitelist, at versioned immutable paths. The CSP does not change.
const { app } = createApp(":memory:", "t");
const get = (path: string) => app.request(path);
const version = (pkg: string) => JSON.parse(readFileSync(new URL(`../node_modules/${pkg}/package.json`, import.meta.url), "utf8")).version as string;

test("the installed versions are published, uncached", async () => {
  const r = await get("/vendor/versions.json"), v: any = await r.json();
  expect(r.status).toBe(200); expect(r.headers.get("cache-control")).toBe("no-store");
  expect(v.mermaid).toBe(version("mermaid")); expect(v.katex).toBe(version("katex"));
});

test("whitelisted library files are served with their type, nosniff and a year of immutable caching", async () => {
  const mk = version("katex"), mm = version("mermaid");
  for (const [path, type] of [[`/vendor/katex/${mk}/katex.mjs`, "text/javascript"], [`/vendor/katex/${mk}/katex.min.css`, "text/css"], [`/vendor/katex/${mk}/fonts/KaTeX_Main-Regular.woff2`, "font/woff2"], [`/vendor/mermaid/${mm}/mermaid.esm.min.mjs`, "text/javascript"]] as const) {
    const r = await get(path); expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain(type); expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect((await r.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  }
  // a lazily imported mermaid chunk, found through the entry file's own import
  const entry = await (await get(`/vendor/mermaid/${mm}/mermaid.esm.min.mjs`)).text();
  const chunk = /\.\/(chunks\/mermaid\.esm\.min\/[\w.-]+\.mjs)/.exec(entry)![1];
  expect((await get(`/vendor/mermaid/${mm}/${chunk}`)).status).toBe(200);
});

test("anything else is refused: wrong version, other packages, traversal, other files, other types", async () => {
  const mk = version("katex"), mm = version("mermaid");
  for (const path of [
    `/vendor/katex/0.0.1/katex.mjs`, `/vendor/mermaid/0.0.1/mermaid.esm.min.mjs`, `/vendor/lodash/${mk}/index.js`,
    `/vendor/katex/${mk}/../package.json`, `/vendor/katex/${mk}/fonts/../../package.json`, `/vendor/katex/${mk}/%2e%2e/package.json`, `/vendor/katex/${mk}/fonts/%2e%2e/%2e%2e/package.json`,
    `/vendor/katex/${mk}/katex.js`, `/vendor/katex/${mk}/contrib/auto-render.mjs`, `/vendor/katex/${mk}/README.md`, `/vendor/katex/${mk}/fonts/`,
    `/vendor/mermaid/${mm}/mermaid.js`, `/vendor/mermaid/${mm}/mermaid.min.js`, `/vendor/mermaid/${mm}/chunks/mermaid.esm/x.mjs`, `/vendor/mermaid/${mm}/package.json`, `/vendor/mermaid/${mm}/chunks/mermaid.esm.min/..%2f..%2fpackage.json`,
  ]) { const r = await get(path); expect([400, 404]).toContain(r.status); }
});

test("the Content-Security-Policy is unchanged: same origin only, no eval, no external host", async () => {
  const csp = uiCsp("N");
  expect(csp).toContain("script-src 'self' 'nonce-N'"); expect(csp).toContain("font-src 'self'"); expect(csp).toContain("style-src 'self' 'unsafe-inline'");
  expect(csp).not.toMatch(/unsafe-eval|wasm-unsafe-eval|https?:\/\/(?!localhost)/); expect(csp).toContain("connect-src 'self'");
  const served = (await get("/")).headers.get("content-security-policy") ?? "";
  expect(served).not.toMatch(/unsafe-eval|cdn|jsdelivr|unpkg|cloudflare/i);
  const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
  expect(html).not.toMatch(/https?:\/\/(?:cdn|cdnjs|unpkg|esm\.sh|cdn\.jsdelivr)/i);              // nothing in the page points at a CDN
});
