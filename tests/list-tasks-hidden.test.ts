// AGEN-132: the default list_tasks result leaves out work other agents have in flight; it must say how much, without leaking other workspaces.
import { test, expect, afterAll } from "bun:test";
import { Hono } from "hono";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openStore } from "../src/store";
import { Hub } from "../src/hub";
import { mountMcp } from "../src/mcp";

const store = openStore(":memory:");
const hub = new Hub(store);
hub.dataDir = mkdtempSync(`${tmpdir()}/fleet-hidden-`);
const app = new Hono(); mountMcp(app, hub, store);
const server = Bun.serve({ port: 0, fetch: app.fetch });
afterAll(() => server.stop(true));
const other = store.addWorkspace("Other workspace");
const mkAgent = (name: string, workspaceId?: string) => { const m: any = store.addAgent({ name, owner: "o", device: "d", skills: [], ...(workspaceId ? { workspaceId } : {}) }); return Object.assign(store.agentById(m.id)!, { token: m.token as string }); };
const x = mkAgent("caller"), y = mkAgent("peer"), z = mkAgent("foreigner", other.id);
store.ensureProject("hid", "default"); store.ensureProject("hid2", "default"); store.ensureProject("hid-foreign", other.id);
const connect = async (token: string) => { const c = new Client({ name: "t", version: "0" }); await c.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:${server.port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })); return c; };
const list = async (token: string, args: Record<string, unknown> = {}) => { const c = await connect(token); try { return JSON.parse(((await c.callTool({ name: "list_tasks", arguments: args })) as any).content[0].text); } finally { await c.close(); } };
const mk = (project: string, title: string, owner?: any, status?: "in_progress" | "blocked" | "done" | "backlog") => {
  const t = hub.humanCreateTask({ project, title, ...(status === "backlog" ? { backlog: true } : {}) } as any);
  if (owner) { hub.claim(owner, t.id); if (status === "in_progress" || status === "blocked" || status === "done") store.db.query("UPDATE tasks SET status=? WHERE id=?").run(status, t.id); }
  return t;
};

const open = mk("hid", "open one");
const mine = mk("hid", "claimed by the caller", x);
const claimedY = mk("hid", "claimed by the peer", y);
const progressY = mk("hid", "in progress by the peer", y, "in_progress");
const blockedY = mk("hid", "blocked by the peer", y, "blocked");
mk("hid", "done by the peer", y, "done");
mk("hid", "parked in the backlog", undefined, "backlog");
const otherProject = mk("hid2", "claimed by the peer in another project", y);
mk("hid-foreign", "claimed in another workspace", z);
const keys = (r: any) => r.tasks.map((t: any) => t.key).sort();

test("the default result is unchanged, and counts only accessible in-flight work of other agents", async () => {
  const r = await list(x.token);
  expect(keys(r)).toEqual([open.key, mine.key].sort());            // which tasks are listed does not change
  expect(r.hiddenInFlight.count).toBe(4);                            // claimed, in_progress, blocked (hid) + claimed (hid2); not done, not backlog, not the caller's own, not the other workspace
  expect(typeof r.hiddenInFlight.hint).toBe("string");
  expect(r.hiddenInFlight.hint).toContain("get_task");
  expect(r.hiddenInFlight.hint).toContain("status=");
});
test("a project filter narrows the count to that project", async () => {
  const r = await list(x.token, { project: "hid" });
  expect(r.hiddenInFlight.count).toBe(3);
  expect(keys(r)).toEqual([open.key, mine.key].sort());
  expect((await list(x.token, { project: "hid2" })).hiddenInFlight.count).toBe(1);
});
test("paging does not change the count", async () => {
  const r = await list(x.token, { project: "hid", limit: 1 });
  expect(r.tasks).toHaveLength(1);
  expect(r.hiddenInFlight.count).toBe(3);
  expect((await list(x.token, { project: "hid", limit: 1, offset: 1 })).hiddenInFlight.count).toBe(3);
});
test("an explicit status filter or verbose gets no hint", async () => {
  expect((await list(x.token, { status: "claimed" })).hiddenInFlight).toBeUndefined();
  expect((await list(x.token, { status: "open" })).hiddenInFlight).toBeUndefined();
  expect((await list(x.token, { verbose: true })).hiddenInFlight).toBeUndefined();
  expect(keys(await list(x.token, { status: "claimed" }))).toContain(claimedY.key);
});
test("nothing hidden means no field", async () => {
  expect((await list(y.token, { project: "hid" })).hiddenInFlight?.count ?? 0).toBe(1);   // y sees x's claimed task as hidden: counts the other agent's work only
  expect((await list(x.token, { project: "no-such-project" })).hiddenInFlight).toBeUndefined();
});
test("another workspace never sees or counts this workspace's work, and vice versa", async () => {
  const r = await list(z.token);
  expect(r.hiddenInFlight).toBeUndefined();
  expect(keys(r)).not.toContain(claimedY.key);
  expect(JSON.stringify(await list(x.token))).not.toContain("another workspace");
  expect([progressY.key, blockedY.key, otherProject.key].every(k => k)).toBe(true);
});
