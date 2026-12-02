// AGEN-140 (3/3): web links open in the sandboxed pane with a clear fallback when a site refuses framing.
// Server side: URL classification + a frameability probe with SSRF guards; present accepts {url,title?}.
import { expect, test, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { createApp } from "../src/app";
import { classifyLink, probeLink } from "../src/linkcheck";

const fixtures: ReturnType<typeof createApp>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) { f.store.db.close(); rmSync(f.hub.dataDir, { recursive: true, force: true }); } });

// ---- classifyLink: pure URL rules ----
test("http and https links classify as frameable candidates", () => {
  for (const url of ["https://example.com/page", "http://example.com", "https://example.com:8443/a?b=1#x"])
    expect(classifyLink(url).kind).toBe("ok");
});
test("non-web schemes are refused outright", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,<b>x</b>", "file:///etc/passwd", "about:blank", "chrome://settings", "ftp://example.com/f", "//example.com/x", "example.com/no-scheme", "https://"])
    expect(classifyLink(url).kind).toBe("refused");
});
test("invalid URLs are refused", () => {
  for (const url of ["http://exa mple.com", "https://exa\nmple.com", "not a url at all"])
    expect(classifyLink(url).kind).toBe("refused");
});
test("addresses unreachable from the hub classify as local", () => {
  for (const url of ["http://localhost:3000/x", "http://127.0.0.1:8080", "http://192.168.1.5/x", "http://10.0.0.3",
    "http://172.16.0.9", "http://172.31.255.254", "http://169.254.3.2", "http://0.0.0.0", "http://myhost:8080",
    "http://printer.local", "http://[::1]:9000", "http://[fe80::1]/x", "http://[fc00::dead]/x", "http://[::ffff:127.0.0.1]/x"])
    expect(classifyLink(url).kind).toBe("local");
  expect(classifyLink("https://example.com").kind).toBe("ok");       // sanity: not over-refusing
});

// ---- probeLink: header check with SSRF guards (injectable fetch/resolve for offline tests) ----
function fixtureServer(handler: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  return { url: `http://web.test:${server.port}/`, close: () => server.stop(true), port: server.port };
}
// Maps the fake public names at the real loopback fixture, so every guard runs against a real request path.
const loopbackFetch = (real: typeof fetch) => (input: any, init?: any) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  if (u.hostname === "web.test" || u.hostname === "inner.test") u.hostname = "127.0.0.1";
  return real(u, init);
};
// pubResolve: any host resolves public; mixedResolve: inner.test resolves private, for redirect-hop checks.
const pubResolve = async (host: string) => [{ address: "203.0.113.7", family: 4 as const }];
const mixedResolve = async (host: string) => [{ address: host === "inner.test" ? "192.168.0.1" : "203.0.113.7", family: 4 as const }];
const privResolve = async (host: string) => [{ address: "192.168.0.1", family: 4 as const }];

test("a plain public page is frameable", async () => {
  const s = fixtureServer(() => new Response("<h1>ok</h1>", { headers: { "content-type": "text/html" } }));
  try {
    const r = await probeLink(s.url, { resolve: pubResolve, fetch: loopbackFetch(global.fetch) });
    expect(r.frameable).toBe(true);
    expect(r.reason).toBeUndefined();
  } finally { s.close(); }
});
test("X-Frame-Options DENY and frame-ancestors 'none' are refused up front", async () => {
  const deny = fixtureServer(() => new Response("<h1>no</h1>", { headers: { "x-frame-options": "DENY" } }));
  const anc = fixtureServer(() => new Response("<h1>no</h1>", { headers: { "content-security-policy": "frame-ancestors 'none'" } }));
  const same = fixtureServer(() => new Response("<h1>no</h1>", { headers: { "x-frame-options": "SAMEORIGIN" } }));
  try {
    for (const f of [deny, anc, same]) {
      const r = await probeLink(f.url, { resolve: pubResolve, fetch: loopbackFetch(global.fetch) });
      expect(r.frameable).toBe(false);
      expect(r.reason).toBeTruthy();
    }
  } finally { deny.close(); anc.close(); same.close(); }
});
test("the probe refuses private and loopback targets before fetching (SSRF guard)", async () => {
  let hit = false;
  const s = fixtureServer(() => { hit = true; return new Response("x"); });
  try {
    const r = await probeLink(s.url, { resolve: async () => [{ address: "127.0.0.1", family: 4 }], fetch: loopbackFetch(global.fetch) });
    expect(r.frameable).toBe(false);
    expect(r.reason).toContain("private");
    expect(hit).toBe(false);                                  // nothing was requested
  } finally { s.close(); }
});
test("a redirect to a private address is refused, hops are capped, and each hop is re-checked", async () => {
  const hop = (target: string) => new Response(null, { status: 302, headers: { location: target } });
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req): Response => {
    const u = new URL(req.url);
    if (u.pathname === "/to-private") return hop(`http://inner.test:${server.port}/final`);
    if (u.pathname === "/loop1") return hop(`http://web.test:${server.port}/loop2`);
    if (u.pathname === "/loop2") return hop(`http://web.test:${server.port}/loop3`);
    if (u.pathname === "/loop3") return hop(`http://web.test:${server.port}/loop4`);
    if (u.pathname === "/loop4") return hop(`http://web.test:${server.port}/final`);
    return new Response("<h1>final</h1>");
  }});
  try {
    const toPrivate = await probeLink(`http://web.test:${server.port}/to-private`, { resolve: mixedResolve, fetch: loopbackFetch(global.fetch) });
    expect(toPrivate.frameable).toBe(false);
    expect(toPrivate.reason).toContain("private");
    // 5 hops with a cap of 3: the chain must stop, not follow forever
    const capped = await probeLink(`http://web.test:${server.port}/loop1`, { resolve: pubResolve, fetch: loopbackFetch(global.fetch) });
    expect(capped.frameable).toBe(false);
    expect(capped.reason).toContain("redirect");
  } finally { server.stop(true); }
});
test("a DNS name that resolves to a private address is refused before any request", async () => {
  let hit = false;
  const s = fixtureServer(() => { hit = true; return new Response("x"); });
  try {
    const r = await probeLink(s.url, { resolve: privResolve, fetch: loopbackFetch(global.fetch) });
    expect(r.frameable).toBe(false);
    expect(r.reason).toContain("private");
    expect(hit).toBe(false);
  } finally { s.close(); }
});
test("a very slow site times out quickly and reports it (the UI falls back on its own timer too)", async () => {
  const s = fixtureServer(async () => { await Bun.sleep(5000); return new Response("late"); });
  try {
    const r = await probeLink(s.url, { resolve: pubResolve, fetch: loopbackFetch(global.fetch), perHopTimeoutMs: 100 });
    expect(r.frameable).toBe(false);
    expect(r.reason).toContain("time");
  } finally { s.close(); }
});

// ---- present {url}: the agent path ----
function setup() {
  const f = createApp(":memory:", "human", { hubOwner: "owner" }); fixtures.push(f);
  const made: any = f.store.addAgent({ name: "worker", owner: "owner", device: "d", skills: [] });
  const agent = f.store.agentById(made.id)!;
  const call = (args: object, mode = "trusted") => Promise.resolve(f.app.request("/mcp", {
    method: "POST", headers: { authorization: `Bearer ${made.token}`, "x-fleet-mode": mode,
      "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "present", arguments: args } }),
  })).then(r => r.json()).then(j => j.result);
  return { ...f, agent, made, call };
}
test("present {url} sends the human a message carrying the link", async () => {
  const f = setup();
  const s = fixtureServer(() => new Response("<h1>public</h1>"));
  try {
    const result = JSON.parse((await f.call({ url: s.url, title: "Docs" })).content[0].text);
    expect(result.status).toBe("sent");
    const state = await (await f.app.request("/api/state", { headers: { authorization: "Bearer human" } })).json();
    const msg = state.dms.at(-1);
    expect(msg.from).toBe(f.agent.id);
    expect(msg.text).toContain(s.url);
    expect(msg.text).toContain("Docs");
  } finally { s.close(); }
});
test("present {url} refuses local, private and non-web links with a clear reason and no message", async () => {
  const f = setup();
  for (const url of ["http://localhost:3000/admin", "http://192.168.0.10/x", "javascript:alert(1)", "file:///etc/passwd", "not a url"]) {
    const result = JSON.parse((await f.call({ url })).content[0].text);
    expect(result.status).toBe("refused");
    expect(result.reason).toBeTruthy();
  }
  const state = await (await f.app.request("/api/state", { headers: { authorization: "Bearer human" } })).json();
  expect(state.dms.filter((m: any) => m.from === "worker")).toHaveLength(0);   // nothing was sent
});
test("present {url} stays trusted-team-only, like file presenting", async () => {
  const f = setup();
  const result = JSON.parse((await f.call({ url: "https://example.com" }, "quarantine")).content[0].text);
  expect(result.status).toBe("refused");
  expect(result.reason).toContain("trusted");
});

// ---- /api/link-check: the human path (the UI asks before loading an iframe) ----
test("link-check answers the classification for a human and refuses agents", async () => {
  const f = setup();
  const s = fixtureServer(() => new Response("<h1>deny</h1>", { headers: { "x-frame-options": "DENY" } }));
  try {
    const res = await f.app.request(`/api/link-check?url=${encodeURIComponent(s.url)}`, { headers: { authorization: "Bearer human" } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.frameable).toBe(false);
    expect(body.reason).toBeTruthy();
    const local = await (await f.app.request(`/api/link-check?url=${encodeURIComponent("http://localhost:3000")}`, { headers: { authorization: "Bearer human" } })).json();
    expect(local.kind).toBe("local");
    expect((await f.app.request(`/api/link-check?url=${encodeURIComponent("https://example.com")}`, { headers: { authorization: "Bearer " + f.made.token } })).status).toBe(401);
    expect((await f.app.request("/api/link-check?url=https://example.com")).status).toBe(401);
    expect((await f.app.request(`/api/link-check?url=${encodeURIComponent("javascript:alert(1)")}`, { headers: { authorization: "Bearer human" } })).status).toBe(400);
  } finally { s.close(); }
});

// ---- the app CSP gains frame-src for web pages, everything else unchanged ----
test("the app CSP now allows http(s) frames but still refuses being framed itself", async () => {
  const f = createApp(":memory:", "human", { hubOwner: "owner" }); fixtures.push(f);
  const csp = (await f.app.request("/")).headers.get("content-security-policy")!;
  expect(csp).toContain("frame-src https: http:");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("connect-src 'self'");
});
