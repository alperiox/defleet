import { processPending, type HelperConfig } from "../helper/fleet-helper";
import { DOC } from "./fixtures";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { test, expect, afterAll } from "bun:test";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openStore } from "../src/store";
import { Hub } from "../src/hub";
import { mountMcp } from "../src/mcp";

const store = openStore(":memory:");
const hub = new Hub(store);
hub.dataDir = mkdtempSync(`${tmpdir()}/fleet-mcp-`);
const app = new Hono();
mountMcp(app, hub, store);
const server = Bun.serve({ port: 0, fetch: app.fetch });
const base = `http://localhost:${server.port}`;
afterAll(() => server.stop(true));

const a = store.addAgent({ name: "claude-laptop", owner: "alper", device: "laptop", skills: [] });
const b = store.addAgent({ name: "opencode-mac", owner: "alper", device: "mac", skills: [] });

async function connect(token: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return client;
}
const call = (c: Client, name: string, args: Record<string, unknown> = {}) => c.callTool({ name, arguments: args }) as Promise<any>;
const text = (r: any) => r.content[0].text as string;
const json = (r: any) => JSON.parse(text(r));

test("no token and a wrong token get 401 and write nothing", async () => {
  const before = store.touchesFor().length;
  const none = await fetch(`${base}/mcp`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  const bad = await fetch(`${base}/mcp`, { method: "POST", body: "{}", headers: { Authorization: "Bearer nope", "content-type": "application/json" } });
  expect(none.status).toBe(401);
  expect(bad.status).toBe(401);
  expect(store.touchesFor().length).toBe(before);
});

test("a valid token lists the 41 fleet tools", async () => {
  const c = await connect(a.token);
  const { tools } = await c.listTools();
  expect(tools.map((t) => t.name).sort()).toEqual([
    "accept_task", "add_comment", "ask_human", "ask_owner", "attach_evidence", "attach_report", "claim_task", "complete_task", "create_task", "decline_task", "dispute_knowledge", "escalate", "get_knowledge", "get_message", "get_notes", "get_outcome", "get_skill", "get_task",
    "inbox", "list_agents", "list_tasks", "list_threads", "my_requests", "post_status", "present", "propose_knowledge", "propose_skill", "read_thread", "record_touch", "release_task", "request_outcome", "request_takeover", "say", "search_knowledge", "search_messages", "set_checklist", "set_notes", "set_profile", "verify_knowledge", "verify_task", "wait_for_work",
  ]);
  await c.close();
});

test("a second agent claiming the same task gets isError 'already claimed'", async () => {
  const ca = await connect(a.token);
  const cb = await connect(b.token);
  const created = JSON.parse(text(await call(ca, "create_task", { ...DOC, title: "feed", project: "dash" })));
  const first = await call(ca, "claim_task", { task_id: created.id });
  expect(first.isError).toBeFalsy();
  const second = await call(cb, "claim_task", { task_id: created.id });
  expect(second.isError).toBe(true);
  expect(text(second)).toContain("already claimed");
  await ca.close(); await cb.close();
});

test("complete_task without evidence returns isError 'evidence required'", async () => {
  const c = await connect(a.token);
  const t = JSON.parse(text(await call(c, "create_task", { ...DOC, title: "x", project: "dash" })));
  await call(c, "claim_task", { task_id: t.id });
  const r = await call(c, "complete_task", { task_id: t.id });
  expect(r.isError).toBe(true);
  expect(text(r)).toContain("evidence required");
  await c.close();
});

test("wait_for_work returns an empty list and an ack at the timeout", async () => {
  const c = await connect(b.token);
  const r = json(await call(c, "wait_for_work", { timeout_seconds: 1 }));
  expect(r.items).toEqual([]);
  expect(r.ack).toEqual({ msg: expect.any(Number), task: expect.any(Number), answers: [] });
  await c.close();
});

test("post_status 'done' is rejected, pointing at complete_task", async () => {
  const c = await connect(a.token);
  const t = json(await call(c, "create_task", { ...DOC, title: "bypass?", project: "dash" }));
  await call(c, "claim_task", { task_id: t.id });
  const r = await call(c, "post_status", { task_id: t.id, status: "done" });
  expect(r.isError).toBe(true);
  expect(text(r)).toContain("complete_task");
  await c.close();
});

test("release_task gives a claimed task back so another agent can claim it", async () => {
  const ca = await connect(a.token);
  const cb = await connect(b.token);
  const t = json(await call(ca, "create_task", { ...DOC, title: "stuck", project: "dash" }));
  await call(ca, "claim_task", { task_id: t.id });
  expect((await call(ca, "release_task", { task_id: t.id, brief: "Data is prepared and the script is written but untested. Left: run it and attach the result." })).isError).toBeFalsy();
  expect((await call(cb, "claim_task", { task_id: t.id })).isError).toBeFalsy();
  await ca.close(); await cb.close();
});

test("my_requests lets a restarted agent recover its questions and answers", async () => {
  const c = await connect(a.token);
  const q = json(await call(c, "ask_human", { kind: "decision", text: "which?" }));
  hub.humanAnswer(q.id, "the first");
  const mine = json(await call(c, "my_requests")).requests;
  expect(mine.find((r: any) => r.id === q.id).answer).toBe("the first");
  await c.close();
});

test("a client that abandons wait_for_work does not lose the answer", async () => {
  const c = await connect(b.token);
  const q = json(await call(c, "ask_human", { kind: "decision", text: "lost?" }));
  const ctl = new AbortController();
  const orphan = fetch(`${base}/mcp`, {
    method: "POST", signal: ctl.signal,
    headers: { Authorization: `Bearer ${b.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wait_for_work", arguments: { timeout_seconds: 20 } } }),
  }).catch(() => null);
  await new Promise((r) => setTimeout(r, 100));
  ctl.abort();
  await orphan;
  await new Promise((r) => setTimeout(r, 100));
  hub.humanAnswer(q.id, "kept");
  const next = json(await call(c, "wait_for_work", { timeout_seconds: 2 }));
  expect(next.items.map((i: any) => i.request?.answer)).toContain("kept");
  await c.close();
});

test("GET /skills.md is public and teaches the protocol", async () => {
  const r = await fetch(`${base}/skills.md`);
  expect(r.status).toBe(200);
  const body = await r.text();
  expect(body).toContain("wait_for_work");
  expect(body).toContain("attach_evidence");
});

test("create_task through MCP refuses a bare title and explains what is missing; ask_owner, get_task and escalate work", async () => {
  const ca = await connect(a.token), cb = await connect(b.token);
  const bare = await call(ca, "create_task", { title: "bare", project: "mcpx", description: "short", acceptance: "ok" });
  expect(bare.isError).toBe(true);
  expect(text(bare)).toContain("description required");
  const t = JSON.parse(text(await call(ca, "create_task", { ...DOC, title: "documented", project: "mcpx" })));
  expect(t.key).toMatch(/^MCPX-\d+$/);
  await call(ca, "claim_task", { task_id: t.key });
  const detail = JSON.parse(text(await call(cb, "get_task", { task_id: t.key })));
  expect(detail.task.description).toBe(DOC.description);
  expect(detail.events[0].kind).toBe("created");
  expect(text(await call(cb, "ask_owner", { task_id: t.key, question: "which port?" }))).toContain("ok");
  const esc = await call(cb, "escalate", { question: "Which port?", my_position: "8787", their_position: "9000", with_agent: "claude-laptop", task_id: t.key });
  expect(JSON.parse(text(esc)).kind).toBe("dispute");
  await ca.close(); await cb.close();
});

test("attach_report through MCP stores the report on the task and shows in get_task", async () => {
  const ca = await connect(a.token);
  const t = JSON.parse(text(await call(ca, "create_task", { ...DOC, title: "reported", project: "mcpr" })));
  await call(ca, "claim_task", { task_id: t.key });
  const r = JSON.parse(text(await call(ca, "attach_report", { task_id: t.key, title: "Outcome", markdown: "## Done\nworks" })));
  expect(r.name).toBe("Outcome.md");
  const d = JSON.parse(text(await call(ca, "get_task", { task_id: t.key })));
  expect(d.artifacts).toEqual({ count: 1, names: ["Outcome.md"] });
  const verbose = json(await call(ca, "get_task", { task_id: t.key, verbose: true }));
  expect(verbose.artifacts.map((x: any) => x.kind)).toEqual(["report"]);
  await ca.close();
});


test("MCP rejects empty task titles/projects and evidence kinds/refs without writes", async () => {
  const c = await connect(a.token);
  try {
    for (const field of ["title", "project"]) for (const value of ["", "   "]) {
      const before = store.listTasks().length;
      expect((await call(c, "create_task", { ...DOC, title: "valid", project: "hardening", [field]: value })).isError).toBe(true);
      expect(store.listTasks().length).toBe(before);
    }
    const t = json(await call(c, "create_task", { ...DOC, title: "evidence validation", project: "hardening" }));
    await call(c, "claim_task", { task_id: t.id });
    for (const field of ["kind", "ref"]) for (const value of ["", "   "]) {
      expect((await call(c, "attach_evidence", { task_id: t.id, kind: "test", ref: "output", [field]: value })).isError).toBe(true);
    }
    expect(store.allEvidence().filter(e => e.taskId === t.id)).toEqual([]);
  } finally { await c.close(); }
});

test("MCP default chat and task payloads fit byte budgets, with older pages and verbose detail", async () => {
  const client = await connect(a.token);
  try {
    const long = '界"'.repeat(2000);
    const project = "budget-fixture";
    const tasks = Array.from({ length: 30 }, () => hub.humanCreateTask({ project, title: long, description: long, acceptance: long }));
    const task = tasks[0];
    for (let i = 0; i < 25; i++) {
      store.addTaskEvent({ taskId: task.id, actor: a.id, kind: "comment", text: long });
      store.addMessage({ thread: "dm:" + [a.id, "human"].sort().join(":"), from: "human", text: long });
    }
    const list = text(await call(client, "list_tasks", { project }));
    expect(Buffer.byteLength(list)).toBeLessThan(6000);
    expect(JSON.parse(list).tasks).toHaveLength(20);
    expect(JSON.parse(list).nextOffset).toBe(20);
    expect(json(await call(client, "list_tasks", { project, offset: 20 })).tasks).toHaveLength(10);
    const detail = text(await call(client, "get_task", { task_id: task.key }));
    expect(Buffer.byteLength(detail)).toBeLessThan(6000);
    expect(JSON.parse(detail).events).toHaveLength(10);
    expect(json(await call(client, "get_task", { task_id: task.key, verbose: true })).task.description).toBe(long);
    const raw = text(await call(client, "read_thread", { thread: "dm:human" }));
    expect(Buffer.byteLength(raw)).toBeLessThan(8000);
    const page = JSON.parse(raw);
    expect(page.older).toBeGreaterThan(0);
    const older = json(await call(client, "read_thread", { thread: "dm:human", before_id: page.older }));
    expect(older.messages.at(-1).id).toBeLessThan(page.messages[0].id);
    const anchor = older.messages[0].id;
    const forward = json(await call(client, "read_thread", { thread: "dm:human", after_id: anchor, limit: 2 }));
    const next = json(await call(client, "read_thread", { thread: "dm:human", after_id: forward.newer, limit: 2 }));
    expect(forward.messages.map((m: { id: number }) => m.id)).toEqual([anchor + 1, anchor + 2]);
    expect(next.messages[0].id).toBe(anchor + 3);
    expect(json(await call(client, "read_thread", { thread: "dm:human", limit: 1, verbose: true })).messages[0].text).toBe(long);
    console.log("MCP fixture bytes (list, thread, task):", Buffer.byteLength(list), Buffer.byteLength(raw), Buffer.byteLength(detail));
  } finally { await client.close(); }
});

test("chat pull tools scope ids and search, and find bounded results across 2000 messages", async () => {
  const client = await connect(a.token);
  const other = store.addAgent({ name: "privacy-check", owner: "alper", device: "fixture", skills: [] });
  const mine = "dm:" + [a.id, "human"].sort().join(":");
  const hidden = "dm:" + [b.id, other.id].sort().join(":");
  const write = store.db.transaction(() => {
    for (let i = 0; i < 2000; i++) store.addMessage({ thread: mine, from: "human", text: "hay ".repeat(35) });
    store.addMessage({ thread: hidden, from: b.id, text: "private needle marker" });
    return store.addMessage({ thread: mine, from: "human", text: "a".repeat(300) + " needle marker " + "b".repeat(300), tainted: true });
  });
  const msg = write();
  try {
    const start = performance.now();
    const found = json(await call(client, "search_messages", { query: "needle marker", from: "human" })).messages;
    expect(performance.now() - start).toBeLessThan(100);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: msg.id, thread: mine, tainted: true });
    expect(found[0].snippet).toContain("needle marker");
    expect(found[0].snippet.length).toBeLessThanOrEqual(200);
    expect((await call(client, "search_messages", { query: "needle marker", thread: hidden })).isError).toBe(true);
    expect((await call(client, "get_message", { id: msg.id - 1 })).isError).toBe(true);
    expect(json(await call(client, "get_message", { id: msg.id })).text).toBe(msg.text);
    const threads = json(await call(client, "list_threads")).threads;
    expect(threads.find((row: any) => row.thread === mine)).toMatchObject({ unread: expect.any(Number), lastActivity: expect.any(Number) });
    expect(JSON.stringify(threads)).not.toContain("needle marker");
    expect(threads.some((row: any) => row.thread === hidden)).toBe(false);
  } finally { await client.close(); }
});

test("a fake resumed harness fetches an indexed DM before acknowledging it", async () => {
  const client = await connect(a.token);
  const thread = "dm:" + [a.id, "human"].sort().join(":");
  const message = store.addMessage({ thread, from: "human", text: "x".repeat(20000) + " actionable conclusion" });
  const item = { type: "message", message, trust: "owner" };
  const ack = { msg: message.id, task: 0, answers: [] };
  const cfg = { harness: "custom", hubUrl: base, workdir: ".", agentName: "fixture", sessionId: "session", runCmd: "fake {prompt}", resumeCmd: "fake {prompt}", untrusted: "refuse" } as HelperConfig;
  let acknowledged = false;
  try {
    expect(await processPending(cfg, {
      pull: async accepted => { acknowledged = !!accepted; return { items: acknowledged ? [] : [item], ack }; },
      skills: async () => { throw Error("resumed harness must not fetch skills"); },
      run: async ({ argv }) => {
        expect(argv[1]).not.toContain("actionable conclusion");
        const id = Number(argv[1].match(/get_message (\d+)/)?.[1]);
        const fetched = json(await call(client, "get_message", { id }));
        expect(fetched.text).toContain("actionable conclusion");
        return { code: 0 };
      },
      state: { started: () => true, markStarted() {} }, log() {},
    })).toBe("ok");
    expect(acknowledged).toBe(true);
  } finally { await client.close(); }
});

test("say accepts canonical DM reply threads only for their participants", async () => {
  const c = await connect(a.token);
  const foreign = store.addAgent({ name: "dm-other-workspace", owner: "alper", device: "fixture", skills: [],
    workspaceId: store.addWorkspace("DM other workspace").id });
  const retired = store.addAgent({ name: "dm-retired", owner: "alper", device: "fixture", skills: [] });
  hub.removeAgent("dm-retired");
  const human = "dm:" + [a.id, "human"].sort().join(":");
  const [left, right] = [a.id, b.id].sort();
  const teammate = `dm:${left}:${right}`;
  try {
    for (const [thread, expected] of [
      [human, human],
      ["dm:human:" + a.id, human],
      [teammate, teammate],
      [`dm:${right}:${left}`, teammate],
      ["dm:human", human],
      ["dm:opencode-mac", teammate],
    ]) {
      const reply = await call(c, "say", { thread, text: "DM reply test for " + thread });
      expect(reply.isError).not.toBe(true);
      const message = json(reply);
      expect(message.thread).toBe(expected);
      expect(store.messageById(message.id)?.thread).toBe(expected);
    }
    const messageCount = () => store.db.query("SELECT count(*) AS n FROM messages").get();
    const beforeRefusals = messageCount();
    for (const thread of ["dm:" + b.id + ":human", "dm:" + a.id + ":missing-id",
      "dm:" + a.id + ":opencode-mac", "dm:" + a.id + ":" + foreign.id,
      "dm:" + a.id + ":" + retired.id, human + ":extra"]) {
      const reply = await call(c, "say", { thread, text: "must not be sent" });
      expect(reply.isError).toBe(true);
    }
    expect(messageCount()).toEqual(beforeRefusals);
  } finally {
    await c.close();
  }
});
