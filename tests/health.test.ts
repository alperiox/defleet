import { expect, test } from "bun:test";
import { createApp } from "../src/app";
import { analyzeLog, failedTurnsInARow, factsFromLog } from "../shared/log-tools";
import type { ServiceProbe } from "../src/health";

// AGEN-96: the Health view. Every state from the acceptance list, built from fixtures: no real service, no real model.
const GB = 1024 ** 3;
const SERVICES: ServiceProbe[] = [
  { id: "stt", label: "Speech-to-text", kind: "http", url: "http://stt.test/health" },
  { id: "ffmpeg", label: "ffmpeg installed", kind: "cmd", cmd: ["ffmpeg-check"], severity: "warn" },
];

function fixture(over: { disk?: { total: number; free: number }; down?: string[]; publicUrl?: string; tunnel?: number } = {}) {
  const down = new Set(over.down ?? []);
  const f = createApp(":memory:", "human-token", {
    publicUrl: over.publicUrl,
    health: {
      services: SERVICES, disk: async () => over.disk ?? { total: 500 * GB, free: 300 * GB }, quickCheck: () => "ok",
      fetch: (async (url: any) => { if (String(url).includes("stt.test")) return new Response("ok", { status: down.has("stt") ? 503 : 200 }); if (String(url).includes("public.test")) return new Response("", { status: over.tunnel ?? 200 }); throw new Error("unexpected " + url); }) as any,
      run: async () => !down.has("ffmpeg"),
    },
  });
  const device = f.store.addDevice("mac-1");
  f.store.touchDevice(device.id, { canManage: true, agents: [] });
  const add = (name: string, opts: { online?: boolean; facts?: any } = {}) => {
    const a = f.store.addAgent({ name, owner: "o", device: "mac-1", skills: [], deviceId: device.id });
    if (opts.online ?? true) f.store.touchAgent(a.id);
    return a;
  };
  const setFacts = (facts: any[]) => f.store.touchDevice(device.id, { canManage: true, agents: facts, agentsAt: Date.now() });
  const get = (token = "human-token") => f.app.request("/api/health", { headers: { authorization: "Bearer " + token } });
  const health = async () => (await (await get()).json()) as any;
  const item = (h: any, id: string) => [...h.hub, ...h.services, ...h.agents].find((i: any) => i.id === id);
  return { ...f, device, add, setFacts, get, health, item };
}

test("a healthy fleet is green", async () => {
  const f = fixture();
  f.add("worker-1"); f.setFacts([{ name: "worker-1", running: true, lastActivity: Date.now(), errorLine: null, cause: null, failedTurns: 0 }]);
  const h = await f.health();
  expect(h.status).toBe("green"); expect(h.bad).toBe(0); expect(h.warn).toBe(0);
  expect(f.item(h, "disk").detail).toContain("40% used"); expect(f.item(h, "svc-stt").detail).toBe("running"); expect(f.item(h, "agent-worker-1").severity).toBe("ok");
  expect(f.item(h, "db").detail).toContain("integrity ok");
});

test("a disk at 93% is red with the free space; 86% is amber", async () => {
  const red = await fixture({ disk: { total: 100 * GB, free: 7 * GB } }).health();
  expect(red.status).toBe("red"); expect(red.hub.find((i: any) => i.id === "disk")).toMatchObject({ severity: "bad", cause: "disk-full" });
  expect(red.hub.find((i: any) => i.id === "disk").detail).toContain("93% used, 7.0 GB free");
  const amber = await fixture({ disk: { total: 100 * GB, free: 14 * GB } }).health();
  expect(amber.status).toBe("amber"); expect(amber.hub.find((i: any) => i.id === "disk").severity).toBe("warn");
});

test("a stopped service is red, an optional tool is amber, and problems sort first", async () => {
  const f = fixture({ down: ["stt", "ffmpeg"] });
  const h = await f.health();
  expect(h.status).toBe("red");
  expect(h.services.map((s: any) => [s.id, s.severity])).toEqual([["svc-stt", "bad"], ["svc-ffmpeg", "warn"]]);
  expect(h.candidates.map((c: any) => c.id).some((id: string) => /^health:svc-stt:\d+$/.test(id))).toBe(true);
});

test("an unreachable public address is red", async () => {
  const bad = await fixture({ publicUrl: "https://public.test", tunnel: 502 }).health();
  expect(bad.hub.find((i: any) => i.id === "tunnel")).toMatchObject({ severity: "bad", cause: "tunnel-down" });
  const ok = await fixture({ publicUrl: "https://public.test" }).health();
  expect(ok.hub.find((i: any) => i.id === "tunnel").severity).toBe("ok");
});

test("each agent problem shows the right plain-language cause and links to logs and restart", async () => {
  const f = fixture();
  const dead = f.add("dead-runner", { online: false }), login = f.add("login-expired", { online: false }), credit = f.add("no-credit", { online: false }), dns = f.add("dns-drop", { online: false }), behind = f.add("far-behind");
  for (let i = 0; i < 200; i++) f.store.addMessage({ thread: "room", from: "human", text: "m" + i });
  f.setFacts([
    { name: "dead-runner", running: false, lastActivity: null, errorLine: null, cause: "not-running", failedTurns: 0 },
    { name: "login-expired", running: true, lastActivity: 1, errorLine: "claude: OAuth session expired", cause: "login-expired", failedTurns: 0 },
    { name: "no-credit", running: true, lastActivity: 1, errorLine: "Credit balance is too low", cause: "out-of-credit", failedTurns: 4 },
    { name: "dns-drop", running: true, lastActivity: 1, errorLine: "getaddrinfo ENOTFOUND fleet.example.dev", cause: "hub-unreachable", failedTurns: 0 },
  ]);
  const h = await f.health();
  const by = (n: string) => f.item(h, "agent-" + n);
  expect(by("dead-runner")).toMatchObject({ cause: "not-running", severity: "bad", actions: ["logs", "restart"] });
  expect(by("login-expired")).toMatchObject({ cause: "login-expired", severity: "bad" }); expect(by("login-expired").detail).toContain("sign in again");
  expect(by("no-credit")).toMatchObject({ cause: "out-of-credit", severity: "bad" }); expect(by("no-credit").detail).toContain("Credit balance is too low");
  expect(by("dns-drop")).toMatchObject({ cause: "hub-unreachable", severity: "bad" });
  expect(by("far-behind")).toMatchObject({ cause: "behind", severity: "bad" }); expect(by("far-behind").extra.behind).toBeGreaterThanOrEqual(200);
  expect(by("far-behind").detail).toContain("messages are waiting");
  for (const n of ["dead-runner", "login-expired", "no-credit", "dns-drop"]) expect(by(n).actions).toEqual(["logs", "restart"]);
  expect(h.agents.slice(0, 5).every((a: any) => a.severity === "bad")).toBe(true);        // problems first
  expect(h.status).toBe("red");
});

test("an offline device and a silent runner are amber with their own explanation", async () => {
  const f = fixture();
  f.add("orphaned", { online: false }); f.store.db.query("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now() - 900_000, f.device.id);
  const h = await f.health();
  expect(f.item(h, "agent-orphaned")).toMatchObject({ cause: "device-offline", severity: "warn" });
  expect(f.item(h, "agent-orphaned").detail).toContain("device is offline");
});

test("/api/health is human-only and carries no secret, even if a log line did", async () => {
  const f = fixture();
  const a = f.add("leaky", { online: false });
  // the device reports through the real endpoint: its parser redacts the error line again
  const report = await f.app.request("/device/report", { method: "POST", headers: { authorization: "Bearer " + f.device.token, "content-type": "application/json" }, body: JSON.stringify({ canManage: true, agents: [{ name: "leaky", running: false, lastActivity: 1, errorLine: "GET /agent/wait Authorization: Bearer supersecrettoken0123456789 password=\"hunter two three\"", cause: "failing-turns", failedTurns: 5 }] }) });
  expect(report.status).toBe(200);
  const text = await (await f.get()).text();
  expect(text).not.toContain("supersecrettoken0123456789"); expect(text).not.toContain("hunter"); expect(text).not.toContain(a.token); expect(text).not.toContain(f.device.token);
  expect(text).toContain("[redacted]");
  for (const token of [a.token, "wrong", ""]) expect([401, 403]).toContain((await f.get(token)).status);
});

test("/api/health answers fast with the cache warm and never calls spawnSync", async () => {
  const f = fixture();
  for (let i = 0; i < 30; i++) f.add("agent-" + i);
  await f.health();                                                           // first call computes the slow checks
  const real = Bun.spawnSync; let spawns = 0; (Bun as any).spawnSync = (...a: any[]) => { spawns++; return (real as any)(...a); };
  try {
    const t0 = performance.now(); for (let i = 0; i < 10; i++) await f.health(); const each = (performance.now() - t0) / 10;
    expect(each).toBeLessThan(100); expect(spawns).toBe(0);
  } finally { (Bun as any).spawnSync = real; }
});

test("/api/state carries the last health summary for the top-bar dot, and a red item becomes a notification candidate", async () => {
  const f = fixture({ disk: { total: 100 * GB, free: 5 * GB } });
  const before: any = await (await f.app.request("/api/state", { headers: { authorization: "Bearer human-token" } })).json();
  expect(before.health).toBeNull();                                            // nothing computed yet: the dot waits for the first health read
  await f.health();
  const state: any = await (await f.app.request("/api/state", { headers: { authorization: "Bearer human-token" } })).json();
  expect(state.health).toMatchObject({ status: "red", bad: 1 });
  expect(state.health.candidates[0]).toMatchObject({ kind: "health", hash: "#/health" }); expect(state.health.candidates[0].id).toMatch(/^health:disk:\d+$/);
});

test("cause hints: out of credit, failed turns in a row, and login expiry beat a later generic failure", () => {
  expect(analyzeLog("x\nAPI Error 400: Credit balance is too low to access the API", true).hint?.code).toBe("out-of-credit");
  const failing = ["ok", "trusted turn failed (exit 1); will retry", "trusted turn failed (exit 1); will retry", "trusted turn failed (exit 1); will retry"];
  expect(failedTurnsInARow(failing)).toBe(3); expect(analyzeLog(failing.join("\n"), true).hint?.code).toBe("failing-turns");
  expect(failedTurnsInARow([...failing, "turn started", "tool output: something failed"])).toBe(3);   // other output neither adds to nor resets the streak
  expect(failedTurnsInARow([...failing, "trusted turn ok"])).toBe(0);                                   // only a successful turn ends it
  expect(analyzeLog("claude: Failed to authenticate\ntrusted turn failed (x); will retry", true).hint?.code).toBe("login-expired");
  const f = factsFromLog("a", "Authorization: Bearer abcdefghijklmnop\nCredit balance is too low", false, 5);
  expect(f).toMatchObject({ name: "a", running: false, cause: "out-of-credit", failedTurns: 0 }); expect(JSON.stringify(f)).not.toContain("abcdefghijklmnop");
});

test("the device reports small per-agent facts: only agents saved for this hub, one redacted error line, no log text", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs"); const { tmpdir } = await import("node:os");
  const { agentFacts } = await import("../cli/fleet");
  const home = mkdtempSync(`${tmpdir()}/health-home-`), previous = process.env.FLEET_HOME; process.env.FLEET_HOME = home;
  try {
    mkdirSync(`${home}/agents`, { recursive: true }); mkdirSync(`${home}/logs`, { recursive: true });
    const cfg = (name: string, hubUrl: string) => JSON.stringify({ name, hubUrl, token: "agent-secret-token-1234", harness: "claude", workdir: "/x", permissions: "safe" });
    writeFileSync(`${home}/agents/mine.json`, cfg("mine", "http://this-hub.test")); writeFileSync(`${home}/agents/foreign.json`, cfg("foreign", "http://other-hub.test"));
    writeFileSync(`${home}/logs/mine.log`, ["helper: waiting", "Authorization: Bearer agent-secret-token-1234", "API Error: Credit balance is too low", "trusted turn failed (credit); will retry", "trusted turn failed (credit); will retry", "trusted turn failed (credit); will retry"].join("\n") + "\n");
    writeFileSync(`${home}/logs/foreign.log`, "the other hub's output\n");
    const facts = agentFacts({ hubUrl: "http://this-hub.test", token: "device-secret-5678" });
    expect(facts.map((f) => f.name)).toEqual(["mine"]);
    expect(facts[0]).toMatchObject({ running: false, cause: "out-of-credit", failedTurns: 3 });
    expect(facts[0].errorLine).toContain("Credit balance is too low");
    expect(JSON.stringify(facts)).not.toContain("agent-secret-token-1234"); expect(JSON.stringify(facts)).not.toContain("waiting");
    expect(JSON.stringify(facts).length).toBeLessThan(500);
  } finally { process.env.FLEET_HOME = previous; if (previous === undefined) delete process.env.FLEET_HOME; rmSync(home, { recursive: true, force: true }); }
});

test("a quoted secret near the end of a long reported line is redacted before the line is clipped, and an unterminated quote fails closed", async () => {
  const f = fixture();
  f.add("longline", { online: false });
  const lines = [
    "x".repeat(200) + ' password="very-private-fragment-' + "y".repeat(120) + '" tail',     // the closing quote lies beyond the 240-character clip
    'trailing token="unterminated-secret-prefix and more words',                                // the line was cut: no closing quote at all
  ];
  for (const line of lines) {
    const r = await f.app.request("/device/report", { method: "POST", headers: { authorization: "Bearer " + f.device.token, "content-type": "application/json" }, body: JSON.stringify({ canManage: true, agents: [{ name: "longline", running: false, lastActivity: 1, errorLine: line, cause: "failing-turns", failedTurns: 3 }] }) });
    expect(r.status).toBe(200);
    const text = await (await f.get()).text();
    expect(text).not.toContain("very-private"); expect(text).not.toContain("unterminated-secret"); expect(text).not.toContain("more words");
  }
});

test("the database integrity scan runs off the main thread: a deliberately slow scan does not stall the event loop, whatever the hardware", async () => {
  const { Health } = await import("../src/health"); const { openStore } = await import("../src/store"); const { Hub } = await import("../src/hub");
  const gapDuring = async (work: () => Promise<unknown>) => {
    let last = performance.now(), maxGap = 0; const beat = setInterval(() => { const n = performance.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 5);
    await work(); clearInterval(beat); return Math.max(maxGap, performance.now() - last);
  };
  // control: the same 400 ms of work on THIS thread freezes the loop, so a small gap below really means "not on this thread"
  const onMain = await gapDuring(async () => { await Bun.sleep(1); const end = performance.now() + 400; while (performance.now() < end) { /* the scan, here */ } });
  expect(onMain).toBeGreaterThan(300);
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs"); const { tmpdir } = await import("node:os");
  const tmp = mkdtempSync(`${tmpdir()}/health-slow-`), placeholder = `${tmp}/placeholder.db`; writeFileSync(placeholder, "");        // the slow worker never opens it
  const store = openStore(":memory:"), hub = new Hub(store);
  const queries: string[] = []; const realQuery = store.db.query.bind(store.db); (store.db as any).query = (q: string) => { queries.push(q); return realQuery(q); };
  const health = new Health(hub, store, { dataDir: "/tmp", dbPath: placeholder, services: [], disk: async () => ({ total: 100, free: 90 }), dbCheckWorker: new URL("./fixtures/slow-dbcheck-worker.ts", import.meta.url).href });
  let view: any;
  const gap = await gapDuring(async () => { view = await health.view(); });
  expect(view.hub.find((i: any) => i.id === "db")?.detail).toContain("integrity ok");     // the worker answered after its 400 ms
  expect(queries.some((q) => /quick_check/i.test(q))).toBe(false);                      // never on the hub's own connection
  expect(gap).toBeLessThan(150);
  rmSync(tmp, { recursive: true, force: true });
}, 60_000);

test("the real integrity worker checks a real database file and reports a problem it finds", async () => {
  const { mkdtempSync, rmSync, writeFileSync, readFileSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { Database } = await import("bun:sqlite");
  const { Health } = await import("../src/health"); const { openStore } = await import("../src/store"); const { Hub } = await import("../src/hub");
  const dir = mkdtempSync(`${tmpdir()}/health-real-db-`), path = `${dir}/real.db`;
  try {
    const db = new Database(path); db.run("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT)"); db.run("CREATE INDEX t_a ON t(a)");
    db.transaction(() => { const ins = db.prepare("INSERT INTO t (a) VALUES (?)"); for (let i = 0; i < 20_000; i++) ins.run("row " + i); })(); db.close();
    const mk = () => { const store = openStore(":memory:"); return new Health(new Hub(store), store, { dataDir: dir, dbPath: path, services: [], disk: async () => ({ total: 100, free: 90 }) }); };
    expect((await mk().view()).hub.find((i) => i.id === "db")?.detail).toContain("integrity ok");
    const bytes = readFileSync(path); for (let i = 4096 * 3; i < 4096 * 3 + 200; i++) bytes[i] = 0xff;      // damage a page in the middle
    writeFileSync(path, bytes);
    const bad = (await mk().view()).hub.find((i) => i.id === "db");
    expect(bad?.severity).toBe("bad"); expect(bad?.detail).toContain("integrity check FAILED");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

test("turn failures are counted from the runner's own records, however much other output lies between them; a success clears them and the old error", () => {
  const pairs = Array.from({ length: 3 }, () => ["API Error: something failed", "trusted turn failed (exit 1); will retry"]).flat();
  expect(failedTurnsInARow(pairs)).toBe(3); expect(analyzeLog(pairs.join("\n"), true).hint?.code).toBe("failing-turns");
  const recovered = ["claude: Failed to authenticate", "trusted turn failed (auth); will retry", "trusted turn ok", "helper: waiting for work"];
  const a = analyzeLog(recovered.join("\n"), true);
  expect(a.hint).toBeNull(); expect(a.errorLine).toBeNull(); expect(failedTurnsInARow(recovered)).toBe(0);      // a verified recovery clears the cause
  expect(analyzeLog(["x", ...recovered, "Credit balance is too low", "trusted turn failed (credit); will retry"].join("\n"), true).hint?.code).toBe("out-of-credit");   // a new failure after it is current again
});

test("facts have an age: a stale report is unknown, a silent old log is history for an online agent, and a dead device never shows an old diagnosis", async () => {
  const f = fixture(); const H = 3_600_000;
  const login = { running: true, errorLine: "OAuth session expired", cause: "login-expired", failedTurns: 4 };
  // (1) the report itself is old: unknown, not a diagnosis
  const off = f.add("offline-old-report", { online: false });
  f.store.touchDevice(f.device.id, { canManage: true, agents: [{ name: "offline-old-report", lastActivity: Date.now() - 1000, ...login }], agentsAt: Date.now() - 600_000 });
  let h = await f.health();
  expect(f.item(h, "agent-offline-old-report")).toMatchObject({ cause: "unknown", severity: "warn" }); expect(f.item(h, "agent-offline-old-report").detail).toContain("cause is unknown");
  // (2) fresh report, online agent, but the log has been silent for days: its old error is history
  f.store.db.query("DELETE FROM agents WHERE id = ?").run(off.id);
  f.add("online-silent-log"); f.setFacts([{ name: "online-silent-log", lastActivity: 1, ...login }]);
  h = await f.health(); expect(f.item(h, "agent-online-silent-log")).toMatchObject({ severity: "ok" }); expect(f.item(h, "agent-online-silent-log").cause).toBeUndefined();
  // (3) fresh report, online agent, recent failing log: current and red
  f.setFacts([{ name: "online-silent-log", lastActivity: Date.now() - 60_000, ...login }]);
  h = await f.health(); expect(f.item(h, "agent-online-silent-log")).toMatchObject({ cause: "login-expired", severity: "bad" });
  // (4) offline agent: red while the error is fresh, amber and marked "last known" once the log is more than a day old
  f.add("offline-recent", { online: false }); f.add("offline-ancient", { online: false });
  f.setFacts([{ name: "offline-recent", lastActivity: Date.now() - 2 * H, ...login }, { name: "offline-ancient", lastActivity: Date.now() - 50 * H, ...login }]);
  h = await f.health();
  expect(f.item(h, "agent-offline-recent")).toMatchObject({ cause: "login-expired", severity: "bad" });
  expect(f.item(h, "agent-offline-ancient")).toMatchObject({ cause: "login-expired", severity: "warn" }); expect(f.item(h, "agent-offline-ancient").detail).toContain("last known");
  // (5) the device is offline: never a diagnosis from its old report
  f.store.db.query("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now() - 900_000, f.device.id);
  h = await f.health(); expect(f.item(h, "agent-offline-recent")).toMatchObject({ cause: "device-offline", severity: "warn" });
});

test("a notification is per incident: red -> green -> red notifies again, and an agent's alert belongs to its own workspace", async () => {
  const f = fixture({ disk: { total: 100 * GB, free: 5 * GB } });
  const ws = f.hub.createWorkspace("Second");
  const a = f.store.addAgent({ name: "other-ws", owner: "o", device: "mac-1", skills: [], deviceId: f.device.id, workspaceId: ws.id });
  f.setFacts([{ name: "other-ws", running: true, lastActivity: Date.now(), errorLine: "Credit balance is too low", cause: "out-of-credit", failedTurns: 5 }]);
  const first = (await f.health()).candidates;
  const credit = first.find((c: any) => c.id.startsWith("health:agent-other-ws:")); expect(credit.workspaceId).toBe(ws.id);
  expect(first.find((c: any) => c.id.startsWith("health:disk:")).workspaceId).not.toBe(ws.id);
  const id1 = credit.id;
  f.setFacts([{ name: "other-ws", running: true, lastActivity: Date.now(), errorLine: null, cause: null, failedTurns: 0 }]);               // recovered
  expect((await f.health()).candidates.some((c: any) => c.id.startsWith("health:agent-other-ws:"))).toBe(false);
  await Bun.sleep(5);
  f.setFacts([{ name: "other-ws", running: true, lastActivity: Date.now(), errorLine: "Credit balance is too low", cause: "out-of-credit", failedTurns: 5 }]);   // red again
  const id2 = (await f.health()).candidates.find((c: any) => c.id.startsWith("health:agent-other-ws:")).id;
  expect(id2).not.toBe(id1);
  expect((await f.health()).candidates.find((c: any) => c.id.startsWith("health:agent-other-ws:")).id).toBe(id2);                         // stable while the incident lasts
  void a;
});

test("a database check that could not run is unknown, not corruption; only a failed integrity result is red", async () => {
  const make = (quickCheck: () => string | Promise<string>, now = () => Date.now()) => {
    const f = createApp(":memory:", "human-token", { health: { services: [], disk: async () => ({ total: 100, free: 90 }), quickCheck, now } });
    return async () => ((await (await f.app.request("/api/health", { headers: { authorization: "Bearer human-token" } })).json()) as any);
  };
  const db = (h: any) => h.hub.find((i: any) => i.id === "db");
  const locked = await make(() => "unavailable: database is locked")();
  expect(db(locked)).toMatchObject({ severity: "warn", cause: "db-check-unavailable" }); expect(db(locked).detail).toContain("unavailable"); expect(db(locked).detail).not.toContain("FAILED"); expect(locked.status).toBe("amber");
  const threw = await make(() => { throw new Error("worker crashed"); })();
  expect(db(threw)).toMatchObject({ severity: "warn", cause: "db-check-unavailable" });
  const damaged = await make(() => "corrupt: *** in database main *** Page 3: btreeInitPage() returns error code 11")();
  expect(db(damaged)).toMatchObject({ severity: "bad", cause: "db-corrupt" }); expect(db(damaged).detail).toContain("integrity check FAILED"); expect(damaged.status).toBe("red");
  // an unavailable result is retried after a minute, not ten: it recovers when the database is readable again
  let clock = 1_000_000, answers = ["unavailable: database is locked", "ok"];
  const retry = make(() => answers.shift() ?? "ok", () => clock);
  expect(db(await retry()).severity).toBe("warn"); clock += 30_000; expect(db(await retry()).severity).toBe("warn");     // too soon: cached
  clock += 40_000; await retry(); await Bun.sleep(20);                                             // stale-while-revalidate: this call answers and refreshes behind
  expect(db(await retry()).severity).toBe("ok");
});

test("only the runner's own turn records count: the same words inside tool or model output neither reset nor add to a streak", () => {
  const failed = (i: number) => `[2026-11-17T10:0${i}:00.000Z] trusted turn failed (exit 1); will retry`;
  const streak = [failed(1), failed(2), failed(3)];
  const spoofs = ["model output: document how turn ok is logged", "[2026-11-17T10:04:00.000Z] claude: I will print trusted turn ok now", "tool: trusted turn failed was grepped", "  trusted turn ok (indented, quoted)", '"trusted turn ok"'];
  for (const spoof of spoofs) {
    const lines = [streak[0], spoof, streak[1], spoof, streak[2]];
    expect(failedTurnsInARow(lines)).toBe(3);                                                    // a quoted success does not reset, a quoted failure does not add
    expect(analyzeLog(lines.join("\n"), true).hint?.code).toBe("failing-turns");
  }
  expect(failedTurnsInARow([failed(1), "tool: trusted turn failed was grepped"])).toBe(1);
  // real records, with and without a timestamp, in either mode
  expect(failedTurnsInARow([...streak, "[2026-11-17T10:09:00.000Z] trusted turn ok"])).toBe(0);
  expect(failedTurnsInARow([...streak, "quarantine turn ok"])).toBe(0);
  expect(failedTurnsInARow(["quarantine turn failed (x); will retry", "trusted turn failed (y); will retry"])).toBe(2);
});

test("a successful idle pull clears an earlier hub error while preserving unrelated diagnoses", () => {
  const dns = "[12:00:00] drain error: getaddrinfo ENOTFOUND fleet.example.dev";
  const recovered = "[12:00:03] hub pull ok";
  expect(analyzeLog(dns, true).hint?.code).toBe("hub-unreachable");
  expect(analyzeLog([dns, "model output: hub pull ok"].join("\n"), true).hint?.code).toBe("hub-unreachable");
  expect(analyzeLog([dns, recovered].join("\n"), true)).toEqual({ errorLine: null, errorIndex: -1, hint: null });
  expect(analyzeLog([dns, recovered, dns].join("\n"), true).hint?.code).toBe("hub-unreachable");
  expect(analyzeLog(["Failed to authenticate", dns, recovered].join("\n"), true).hint?.code).toBe("login-expired");
});

// AGEN-141: a runner whose last turns all failed on one unsupported model says so, in plain words, with the model's name.
const MODEL_LINE = `ERROR: {"detail":"The 'opencode-go/glm-5.3-flash' model is not supported when using Codex with a ChatGPT account."}`;
test("failed turns that all name one unsupported model get a plain-language cause with that model", () => {
  const lines = ["trusted turn ok"]; for (let i = 0; i < 4; i++) lines.push(MODEL_LINE, "trusted turn failed (exit 1); will retry");
  const a = analyzeLog(lines.join("\n"), true);
  expect(a.hint?.code).toBe("failing-turns");
  expect(a.hint?.message).toContain("opencode-go/glm-5.3-flash"); expect(a.hint?.message).toContain("not supported"); expect(a.hint?.message).toContain("model setting");
  expect(a.errorLine).toContain("opencode-go/glm-5.3-flash");               // the line shown is the one that names the model, not the generic "failed" line
  const facts = factsFromLog("m4-codex", lines.join("\n"), true, 5);
  expect(facts).toMatchObject({ cause: "failing-turns", failedTurns: 4 }); expect(facts.errorLine).toContain("model is not supported");
});
test("different failures, or a model failure that is only a few turns of many, keep the generic message", () => {
  const mixed = ["trusted turn ok", MODEL_LINE, "trusted turn failed (exit 1); will retry", "some other crash: boom", "trusted turn failed (exit 2); will retry", "another: bang", "trusted turn failed (exit 3); will retry"];
  expect(analyzeLog(mixed.join("\n"), true).hint?.message).not.toContain("opencode-go/glm-5.3-flash");
  const two = ["x", "different 'model-a' model is not supported here", "trusted turn failed (e)", "other 'model-b' model is not supported here", "trusted turn failed (e)", "trusted turn failed (e)"];
  expect(analyzeLog(two.join("\n"), true).hint?.message).not.toContain("model-a");   // not all the same model: no single name to show
});
test("the health card names the unsupported model and what to check", async () => {
  const f = fixture();
  f.add("m4-codex"); f.setFacts([{ name: "m4-codex", running: true, lastActivity: Date.now(), errorLine: MODEL_LINE, cause: "failing-turns", failedTurns: 28 }]);
  const card = f.item(await f.health(), "agent-m4-codex");
  expect(card).toMatchObject({ severity: "bad", cause: "failing-turns" });
  expect(card.detail).toContain("opencode-go/glm-5.3-flash"); expect(card.detail).toContain("not supported by this harness"); expect(card.detail).toContain("model setting");
});
test("a failing runner with any other error line keeps the generic card text", async () => {
  const f = fixture();
  f.add("w"); f.setFacts([{ name: "w", running: true, lastActivity: Date.now(), errorLine: "ERROR: something else broke", cause: "failing-turns", failedTurns: 5 }]);
  expect(f.item(await f.health(), "agent-w").detail).toContain("Many turns failed in a row");
});
