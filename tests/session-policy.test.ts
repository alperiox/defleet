import { test, expect, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { createApp } from "../src/app";
import { effectivePolicy, choosePath, parseOverride, DEFAULT_CONTEXT_MAX, sessionDue } from "../shared/session-policy";

// AGEN-106: the thresholds, the stored events and the per-agent usage the Usage page reads.
const fixtures: ReturnType<typeof createApp>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) { f.store.db.close(); rmSync(f.hub.dataDir, { recursive: true, force: true }); } });
function setup() {
  const f = createApp(":memory:", "human", { hubOwner: "owner" }); fixtures.push(f);
  const a = f.store.addAgent({ name: "worker", owner: "owner", device: "d", skills: [] });
  const b = f.store.addAgent({ name: "other", owner: "owner", device: "d", skills: [] });
  const outside = f.store.addAgent({ name: "outside", owner: "guest", device: "d", skills: [] });
  const call = (method: string, path: string, body?: unknown, token = "human") => f.app.request(path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { ...f, a, b, outside, call };
}
const selfPolicy = async (f: ReturnType<typeof setup>, agent: { token: string }) => {
  const res = await f.call("POST", "/agent/pull", { ack: { msg: 0, task: 0, answers: [] } }, agent.token);
  expect(res.status).toBe(200);
  const { sessionPolicy, sessionPolicyOverrides } = ((await res.json()) as any).self;
  expect(sessionPolicyOverrides).toEqual({ hub: f.store.sessionPolicy("hub"), agent: f.store.sessionPolicy(agent.token === f.a.token ? f.a.id : f.b.id) });
  return sessionPolicy;
};

test("token threshold honors model windows, legacy values and explicit overrides", () => {
  expect(DEFAULT_CONTEXT_MAX).toBe(200_000);
  expect(effectivePolicy()).toEqual({ contextMax: 200_000 });
  expect(effectivePolicy(null, null, 200_000)).toEqual({ contextMax: 160_000 });
  expect(effectivePolicy(null, null, Number.NaN)).toEqual({ contextMax: 200_000 });
  expect(effectivePolicy({ contextMax: 90_000 }, { contextMax: -1 }, 1_000_000)).toEqual({ contextMax: 90_000 });
  expect(effectivePolicy({ contextMax: 90_000 }, { contextMax: 50_000 }, 1_000_000)).toEqual({ contextMax: 50_000 });
  expect(sessionDue(800_000, effectivePolicy(null, null, 1_000_000))).toBeNull();
  expect(() => parseOverride({ contextMax: 5 })).toThrow(/contextMax must be/);
  expect(parseOverride({ sessionAgeMs: "4h" })).toEqual({});
  expect(parseOverride({ contextMax: null })).toEqual({ contextMax: null });
});

test("the policy table: rotate when notes are fresh and nothing is claimed, compact otherwise, wait when claimed without notes", () => {
  expect(choosePath({ hasClaim: false, notesFresh: true })).toEqual({ first: "rotate", fallbackRotate: false });
  expect(choosePath({ hasClaim: true, notesFresh: true })).toEqual({ first: "compact", fallbackRotate: true });
  expect(choosePath({ hasClaim: false, notesFresh: false })).toEqual({ first: "compact", fallbackRotate: true });
  expect(choosePath({ hasClaim: true, notesFresh: false })).toEqual({ first: "compact", fallbackRotate: false });
});

test("the hub setting and a per-agent override reach the agent's pull; null clears; humans only", async () => {
  const f = setup();
  expect(await selfPolicy(f, f.a)).toEqual({ contextMax: 200_000 });
  expect((await f.call("PUT", "/api/session-policy", { contextMax: 90_000 })).status).toBe(200);
  expect((await f.call("PUT", "/api/agents/worker/session-policy", { contextMax: 40_000, sessionAgeMs: 7_200_000 })).status).toBe(200);
  expect(await selfPolicy(f, f.a)).toEqual({ contextMax: 40_000 });
  expect(await selfPolicy(f, f.b)).toEqual({ contextMax: 90_000 });
  const view: any = await (await f.call("GET", "/api/session-policy")).json();
  expect(view.hub.contextMax).toBe(90_000); expect(view.agents.worker.override).toEqual({ contextMax: 40_000 }); expect(view.agents.outside).toBeUndefined();
  await f.call("PUT", "/api/agents/worker/session-policy", { contextMax: null, sessionAgeMs: null });
  expect(await selfPolicy(f, f.a)).toEqual({ contextMax: 90_000 });
  expect((await f.call("PUT", "/api/session-policy", { contextMax: 12 })).status).toBe(400);
  expect((await f.call("PUT", "/api/agents/nobody/session-policy", {})).status).toBe(404);
  expect((await f.call("PUT", "/api/agents/outside/session-policy", { contextMax: 50_000 })).status).toBe(404);
  for (const token of [f.a.token, "wrong"]) {
    expect((await f.call("PUT", "/api/session-policy", { contextMax: 50_000 }, token)).status).toBeGreaterThanOrEqual(401);
    expect((await f.call("GET", "/api/usage/agents", undefined, token)).status).toBeGreaterThanOrEqual(401);
  }
});

test("session events and wakes are stored per agent and summed per day, in the human's time zone", async () => {
  const f = setup();
  const post = (path: string, body: unknown, token = f.a.token, headers: Record<string, string> = {}) => f.app.request(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  expect((await post("/agent/wake-usage", { contextAtWake: 10_000, tokens: 12_000 })).status).toBe(200);
  expect((await post("/agent/wake-usage", { contextAtWake: 30_000, tokens: 32_000 })).status).toBe(200);
  expect((await post("/agent/wake-usage", { contextAtWake: null, tokens: 500 })).status).toBe(200);
  expect((await post("/agent/session-event", { path: "rotate", reason: "context", before: 71_000, after: null })).status).toBe(200);
  expect((await post("/agent/session-event", { path: "compact", reason: "age", before: 20_000, after: 1500 })).status).toBe(200);
  expect((await post("/agent/wake-usage", { contextAtWake: 1, tokens: 1 }, f.b.token)).status).toBe(200);
  const view: any = await (await f.call("GET", "/api/usage/agents?days=7")).json();
  const worker = view.rows.filter((r: any) => r.agent === "worker");
  expect(worker).toHaveLength(1);
  expect(worker[0]).toMatchObject({ wakes: 3, tokens: 44_500, avgContext: 20_000, maxContext: 30_000, rotations: 1, compactions: 1 });
  expect(view.rows.find((r: any) => r.agent === "other").tokens).toBe(1);
  expect(view.events.find((e: any) => e.path === "compact")).toMatchObject({ agent: "worker", reason: "age", beforeTokens: 20_000, afterTokens: 1500 });
  expect(view.events.find((e: any) => e.path === "rotate")).toMatchObject({ beforeTokens: 71_000, afterTokens: null });
  // a zone far east puts "now" on the next calendar day for some hours: the day label follows the requested zone
  const east: any = await (await f.call("GET", "/api/usage/agents?tzMin=840")).json(), west: any = await (await f.call("GET", "/api/usage/agents?tzMin=-840")).json();
  // the label is the calendar date in that zone, not the UTC date of the zone's midnight
  expect(east.rows.find((r: any) => r.agent === "worker").day).toBe(new Date(Date.now() + 840 * 60_000).toISOString().slice(0, 10));
  expect(west.rows.find((r: any) => r.agent === "worker").day).toBe(new Date(Date.now() - 840 * 60_000).toISOString().slice(0, 10));
  expect(east.rows.find((r: any) => r.agent === "worker").dayStart).not.toBe(west.rows.find((r: any) => r.agent === "worker").dayStart);
});

test("malformed, quarantined and outside reports are refused and store nothing", async () => {
  const f = setup();
  const post = (path: string, body: unknown, token: string, headers: Record<string, string> = {}) => f.app.request(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  for (const body of [{ tokens: -1, contextAtWake: 1 }, { tokens: 1.5, contextAtWake: null }, { tokens: 1 }, { tokens: "9", contextAtWake: 1 }]) expect((await post("/agent/wake-usage", body, f.a.token)).status).toBe(400);
  for (const body of [{ path: "delete", reason: "age", before: 1, after: 1 }, { path: "rotate", reason: "because", before: 1, after: 1 }, { path: "rotate", reason: "age", before: -4, after: null }, {}]) expect((await post("/agent/session-event", body, f.a.token)).status).toBe(400);
  expect((await post("/agent/wake-usage", { tokens: 5, contextAtWake: 1 }, f.a.token, { "x-fleet-mode": "quarantine" })).status).toBe(403);
  expect((await post("/agent/session-event", { path: "rotate", reason: "age", before: 1, after: null }, f.outside.token)).status).toBe(403);
  const view: any = await (await f.call("GET", "/api/usage/agents")).json();
  expect(view.rows).toEqual([]); expect(view.events).toEqual([]);
});

test("Health shows each agent's limits and warns against the effective ones, not a fixed 120k", async () => {
  const f = setup();
  f.store.setSessionContext(f.a.id, Date.now() - 60_000, 205_000, null);
  f.store.setSessionContext(f.b.id, Date.now() - 60_000, 75_000, null);
  f.store.setSessionPolicy(f.b.id, { contextMax: 100_000 });
  const view: any = await (await f.call("GET", "/api/health")).json();
  const item = (name: string) => view.agents.find((i: any) => i.agent === name).extra;
  expect(item("worker")).toMatchObject({ contextMax: 200_000, contextWarning: true, policyOverridden: false });
  expect(item("other")).toMatchObject({ contextMax: 100_000, contextWarning: false, policyOverridden: true });
});

test("revoking an agent drops its override", () => {
  const f = setup();
  f.store.setSessionPolicy(f.a.id, { contextMax: 50_000 });
  f.store.revokeAgent("worker");
  expect(f.store.sessionPolicy(f.a.id)).toEqual({});
});

test("daily usage preserves legacy totals and aggregates the known segments separately", async () => {
  const f = setup();
  const post = (path: string, body: unknown) => f.app.request(path, { method: "POST", headers: { authorization: "Bearer " + f.a.token, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await post("/agent/wake-usage", { contextAtWake: null, tokens: 25 })).status).toBe(200);
  expect((await post("/agent/wake-usage", { contextAtWake: null, tokens: 100, breakdown: { freshInput: 10, cacheWrite: 20, cacheRead: 60, output: 10 } })).status).toBe(200);
  expect((await post("/agent/wake-usage", { contextAtWake: null, tokens: 10, breakdown: { freshInput: 1, cacheWrite: 0, cacheRead: 4, output: 5 } })).status).toBe(200);
  expect((await post("/agent/wake-usage", { contextAtWake: null, tokens: 999, breakdown: { freshInput: 1, cacheWrite: 0, cacheRead: 4, output: 5 } })).status).toBe(400);
  const view = await (await f.call("GET", "/api/usage/agents")).json();
  expect(view.rows.find((r: any) => r.agent === "worker")).toMatchObject({ tokens: 135, unknownTokens: 25,
    breakdown: { freshInput: 11, cacheWrite: 20, cacheRead: 64, output: 15 } });
  const context = { startedAt: Date.now() - 60000, rotatedAt: null };
  await post("/agent/context", { ...context, contextTokens: 1340000 });
  expect(f.store.sessionContext(f.a.id)?.contextTokens).toBeNull();
  await post("/agent/context", { ...context, contextTokens: 63300, promptMeasured: true });
  const health = await (await f.call("GET", "/api/health")).json();
  expect(health.agents.find((row: any) => row.id === "agent-worker")?.extra.contextTokens).toBe(63300);
});

test("Health leaves old unmeasured sessions healthy and uses a reported model window", async () => {
  const f = setup();
  const now = Date.now();
  const body = { startedAt: now - 60_000, rotatedAt: null, promptMeasured: true };
  const post = (context: object) => f.call("POST", "/agent/context", { ...body, ...context }, f.a.token);
  const item = async () => {
    const view: any = await (await f.call("GET", "/api/health")).json();
    return view.agents.find((row: any) => row.agent === "worker");
  };
  f.store.touchAgent(f.a.id);
  expect((await post({ startedAt: now - 24 * 3_600_000, contextTokens: null })).status).toBe(200);
  expect(await item()).toMatchObject({ severity: "ok", extra: { contextTokens: null, contextMax: 200_000, contextWarning: false } });
  expect((await post({ contextTokens: 75_000, contextWindow: 200_000 })).status).toBe(200);
  expect(await item()).toMatchObject({ severity: "ok", extra: { contextMax: 160_000, contextWarning: false } });
  expect(await selfPolicy(f, f.a)).toMatchObject({ contextMax: 160_000 });
  f.store.setSessionPolicy(f.a.id, { contextMax: 70_000 });
  expect(await item()).toMatchObject({ severity: "warn", extra: { contextMax: 70_000, contextWarning: true } });
});

test("Health ignores elapsed time and uses 80% of a known window or 200k for unknown windows", async () => {
  const f = setup();
  const now = Date.now();
  f.store.touchAgent(f.a.id);
  f.store.db.run("INSERT INTO session_policy (scope, context_max, session_age_ms) VALUES (?, NULL, ?)", [f.a.id, 3_600_000]);
  const check = async (tokens: number, window: number | null, limit: number, warning: boolean) => {
    f.store.setSessionContext(f.a.id, now - 15 * 3_600_000, tokens, null, now - 13 * 3_600_000, true, window);
    const health = await (await f.call("GET", "/api/health")).json();
    const item = health.agents.find((row: any) => row.agent === "worker");
    expect(item.extra).toMatchObject({ contextMax: limit, contextWarning: warning });
    expect(item.extra).not.toHaveProperty("sessionAgeMs");
  };
  await check(37_000, null, 200_000, false);
  await check(799_000, 1_000_000, 800_000, false);
  await check(801_000, 1_000_000, 800_000, true);
  await check(199_000, null, 200_000, false);
  await check(201_000, null, 200_000, true);
  f.store.setSessionPolicy("hub", { contextMax: 90_000 });
  await check(91_000, 1_000_000, 90_000, true);
  f.store.setSessionPolicy(f.a.id, { contextMax: 100_000 });
  await check(91_000, 1_000_000, 100_000, false);
});
