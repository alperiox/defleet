import { expect, test } from "bun:test";
import { createApp } from "../src/app";

// AGEN-89: /api/state used to slice the human DMs, room and agent DMs globally (slice(-N) over every thread). A thread whose
// last message was older than the newest N messages overall came back empty and its chat was blank. The cap is now per thread.
function fixture() {
  const { app, store } = createApp(":memory:", "t");
  const agents: any[] = [];
  for (let i = 0; i < 33; i++) agents.push(store.addAgent({ name: "agent-" + i, owner: "o", device: "Mac", skills: [] }));
  const say = (thread: string, from: string, n: number, tag: string) => { for (let i = 0; i < n; i++) store.addMessage({ thread, from, text: `${tag} ${i}` }); };
  // The quiet agent talks first, so its last message is older than everything below.
  const quiet = agents[0], quietThread = `dm:${quiet.id}:human`;
  say(quietThread, "human", 16, "quiet");
  // 600 later messages across the other 32 human threads, a busy room, and a second workspace's room.
  for (let i = 1; i < 33; i++) say(`dm:${agents[i].id}:human`, "human", 19, "busy" + i);
  say("room", "human", 120, "room-default"); say("room:other", "human", 3, "room-other");
  say(`dm:${agents[1].id}:${agents[2].id}`, agents[1].id, 60, "a2a");
  const get = (path: string, token = "t") => app.request(path, { headers: { authorization: "Bearer " + token } });
  return { app, store, agents, quietThread, get };
}

test("every human DM thread keeps its latest messages, even one older than the newest 200 overall", async () => {
  const f = fixture();
  const res = await f.get("/api/state"), text = await res.text(), state = JSON.parse(text);
  expect(res.status).toBe(200);
  const byThread = (msgs: any[]) => msgs.reduce((m: Record<string, any[]>, x) => ((m[x.thread] ||= []).push(x), m), {});
  const dms = byThread(state.dms);
  expect(Object.keys(dms).length).toBe(33);
  expect(dms[f.quietThread].map((m: any) => m.text)).toEqual(Array.from({ length: 16 }, (_, i) => "quiet " + i)); // all 16, in order
  for (const msgs of Object.values(dms)) expect(msgs.length).toBeLessThanOrEqual(25);
  // the newest message of every thread is always present
  for (let i = 1; i < 33; i++) expect(dms[`dm:${f.agents[i].id}:human`].at(-1).text).toBe(`busy${i} 18`);
  expect(text.length).toBeLessThan(1_000_000);
});

test("room is capped per workspace and agent DMs per thread; truncated threads are reported", async () => {
  const f = fixture();
  const state: any = await (await f.get("/api/state")).json();
  const room = state.room.filter((m: any) => m.thread === "room"), other = state.room.filter((m: any) => m.thread === "room:other");
  expect(room.length).toBe(40); expect(room.at(-1).text).toBe("room-default 119");
  expect(other.length).toBe(3); // a quiet workspace is not pushed out by a busy one
  expect(state.agentDms.length).toBe(12);
  expect(state.truncatedThreads).toContain("room");
  expect(state.truncatedThreads).toContain(`dm:${f.agents[1].id}:${f.agents[2].id}`);
  expect(state.truncatedThreads).not.toContain(f.quietThread); // 16 <= 25: nothing older to load
  expect(state.truncatedThreads).not.toContain("room:other");
});

test("GET /api/thread pages older history and refuses bad input", async () => {
  const f = fixture();
  const state: any = await (await f.get("/api/state")).json();
  const oldest = Math.min(...state.room.filter((m: any) => m.thread === "room").map((m: any) => m.id));
  const page: any = await (await f.get(`/api/thread?thread=room&before=${oldest}&limit=50`)).json();
  expect(page.messages.length).toBe(50); expect(page.hasMore).toBe(true);
  expect(page.messages.every((m: any) => m.id < oldest && m.thread === "room")).toBe(true);
  expect(page.messages.map((m: any) => m.id)).toEqual([...page.messages.map((m: any) => m.id)].sort((a, b) => a - b));
  expect(page.messages[0].attachments).toEqual([]);
  const last: any = await (await f.get(`/api/thread?thread=room&before=${page.messages[0].id}&limit=200`)).json();
  expect(last.messages.length).toBe(30); expect(last.hasMore).toBe(false); // 120 - 40 - 50
  expect((await f.get("/api/thread?thread=tasks")).status).toBe(400);
  expect((await f.get("/api/thread?thread=room&before=abc")).status).toBe(400);
  expect((await f.get("/api/thread?thread=room", "wrong")).status).toBe(401);
});

test("the window is contiguous: a long message closes the thread's window instead of leaving a hole", async () => {
  const { app, store } = createApp(":memory:", "t");
  const add = (text: string) => store.addMessage({ thread: "room", from: "human", text }).id;
  // five short, one message too long for the budget, then 14 short ones: the 12-message floor plus the baseline window reach the long one and stop
  const ids = [...Array.from({ length: 5 }, (_, i) => add("old " + i)), add("x".repeat(45_000)), ...Array.from({ length: 14 }, (_, i) => add("new " + i))];
  const state: any = await (await app.request("/api/state", { headers: { authorization: "Bearer t" } })).json();
  const shown = state.room.map((m: any) => m.id);
  expect(shown).toEqual(ids.slice(6));                                   // the 14 newest: the long message is not skipped over while the older short ones are kept
  expect(state.truncatedThreads).toContain("room");
  // the cursor below the oldest shown message returns the long message and the five before it: nothing is hidden
  const page: any = await (await app.request(`/api/thread?thread=room&before=${Math.min(...shown)}&limit=50`, { headers: { authorization: "Bearer t" } })).json();
  expect(page.messages.map((m: any) => m.id)).toEqual(ids.slice(0, 6)); expect(page.hasMore).toBe(false);
});

// AGEN-99: a chatty agent's replies are 1-2 k characters; a 6,000-character window showed only the newest three and hid the human's own message.
function chatty(opts: { replies: number; size?: number; humanAt?: number; ageMs?: number } = { replies: 40 }) {
  const { app, store } = createApp(":memory:", "t");
  const agent = store.addAgent({ name: "chatty", owner: "o", device: "Mac", skills: [] }), thread = `dm:${agent.id}:human`;
  const at = Date.now() - (opts.ageMs ?? 0), size = opts.size ?? 2000, ids: number[] = [];
  const total = opts.replies;
  for (let i = 0; i < total; i++) ids.push(store.addMessage({ thread, from: i === opts.humanAt ? "human" : agent.id, text: `m${i} ` + "x".repeat(size - 4) }, at + i * 1000).id);
  const get = async () => (await (await app.request("/api/state", { headers: { authorization: "Bearer t" } })).json()) as any;
  return { app, store, agent, thread, ids, get };
}

test("a chatty agent: the human's latest message and the replies after it are in the window", async () => {
  const f = chatty({ replies: 40, humanAt: 33 });                        // the human spoke 7 messages ago; every message is ~2,000 characters
  const state = await f.get();
  const shown = state.dms.filter((m: any) => m.thread === f.thread);
  expect(shown.map((m: any) => m.id)).toEqual(f.ids.slice(-shown.length));                // a contiguous suffix
  expect(shown.some((m: any) => m.from === "human")).toBe(true);                          // the human's own message is visible without "Load older"
  expect(shown.at(-1).id).toBe(f.ids.at(-1)); expect(shown.length).toBeGreaterThanOrEqual(12);
  expect(shown.reduce((n: number, m: any) => n + m.text.length, 0)).toBeLessThanOrEqual(30_000);
  expect(state.truncatedThreads).toContain(f.thread);                                      // older history is still behind the button
});

test("the window never has fewer than 12 messages, and the human's message that is too far back is still behind the budget", async () => {
  const floor = await chatty({ replies: 30, size: 5000 }).get();                          // 5,000-character replies: 30,000 characters hold six, the floor keeps twelve
  expect(floor.dms.filter((m: any) => m.text.length > 0).length).toBe(12);
  const far = chatty({ replies: 40, humanAt: 5 });                                          // the human spoke 34 replies ago: 34 x 2,000 chars is over the 30,000 budget
  const shown = (await far.get()).dms;
  expect(shown.length).toBeLessThan(34); expect(shown.some((m: any) => m.from === "human")).toBe(false);     // bounded, and still contiguous
  expect(shown.map((m: any) => m.id)).toEqual(far.ids.slice(-shown.length));
});

test("a thread quiet for a week gets the small window; an active one gets the large one", async () => {
  const quiet = await chatty({ replies: 40, humanAt: 33, ageMs: 8 * 86_400_000 }).get();
  expect(quiet.dms.length).toBeLessThanOrEqual(25); expect(quiet.dms.reduce((n: number, m: any) => n + m.text.length, 0)).toBeLessThanOrEqual(6000 + 2000 * 3);   // 6,000 characters, floor of 3
  const active = await chatty({ replies: 40, humanAt: 33, ageMs: 0 }).get();
  expect(active.dms.length).toBeGreaterThan(quiet.dms.length);
});

test("opening a chat can fetch the newest page, which is what a stale snapshot misses", async () => {
  const f = chatty({ replies: 30, humanAt: 25 });
  const newest = f.store.addMessage({ thread: f.thread, from: f.agent.id, text: "arrived after the snapshot" }).id;
  const page: any = await (await f.app.request(`/api/thread?thread=${encodeURIComponent(f.thread)}&limit=30`, { headers: { authorization: "Bearer t" } })).json();
  expect(page.messages.at(-1).id).toBe(newest); expect(page.messages.length).toBe(30); expect(page.hasMore).toBe(true);
});

test("GET /api/thread normalises odd limits instead of failing", async () => {
  const f = fixture();
  for (const limit of ["1.5", "0", "-3", "abc", "1e9", "Infinity"]) {
    const res = await f.get(`/api/thread?thread=room&limit=${limit}`);
    expect(res.status).toBe(200);
    const page: any = await res.json();
    expect(page.messages.length).toBeGreaterThanOrEqual(1); expect(page.messages.length).toBeLessThanOrEqual(200);
  }
  expect(((await (await f.get("/api/thread?thread=room&limit=1.5")).json()) as any).messages.length).toBe(1);
});

// AGEN-90: lastPerThread always keeps the newest 3 messages of a thread, so three huge messages in one thread used to put
// their full text into /api/state. Message bodies are now cut in the state copy; the full text comes from /api/message/:id.
test("huge message bodies are cut in /api/state and /api/thread, the full text is reachable by id", async () => {
  const f = fixture();
  const thread = `dm:${f.agents[5].id}:human`, huge = 300_000;
  const ids = [1, 2, 3].map((i) => f.store.addMessage({ thread, from: "human", text: String(i).repeat(huge) }).id);
  const res = await f.get("/api/state"), text = await res.text(), state = JSON.parse(text);
  expect(text.length).toBeLessThan(1_000_000);
  const shown = state.dms.filter((m: any) => ids.includes(m.id));
  expect(shown.length).toBe(3);
  for (const m of shown) { expect(m.text.length).toBe(10_000); expect(m.textTruncated).toBe(true); expect(m.textLength).toBe(huge); }
  // normal messages are untouched and carry no marker
  const normal = state.dms.find((m: any) => m.text === "quiet 3");
  expect(normal.textTruncated).toBeUndefined();
  // the thread page cuts them too
  const page: any = await (await f.get(`/api/thread?thread=${encodeURIComponent(thread)}&before=${ids[2] + 1}&limit=3`)).json();
  expect(page.messages.length).toBe(3);
  for (const m of page.messages) expect(m.text.length).toBe(10_000);
  // the full body is served by id, behind the human token
  const full: any = await (await f.get(`/api/message/${ids[1]}`)).json();
  expect(full.text).toBe("2".repeat(huge)); expect(full.textTruncated).toBeUndefined();
  expect((await f.get(`/api/message/${ids[1]}`, "wrong")).status).toBe(401);
  expect((await f.get("/api/message/abc")).status).toBe(400);
  expect((await f.get("/api/message/99999999")).status).toBe(404);
});

test("the payload stays bounded when every human chat is active and chatty", async () => {
  const { app, store } = createApp(":memory:", "t");
  for (let a = 0; a < 34; a++) {
    const agent = store.addAgent({ name: "chatty-" + a, owner: "o", device: "Mac", skills: [] }), thread = `dm:${agent.id}:human`;
    for (let i = 0; i < 80; i++) store.addMessage({ thread, from: i === 70 ? "human" : agent.id, text: `m${i} ` + "x".repeat(1996) });
  }
  const text = await (await app.request("/api/state", { headers: { authorization: "Bearer t" } })).text();
  const state = JSON.parse(text);
  // 2,000-character replies: the 30,000-character budget (15 messages) binds in every chat, so the DM part is about 34 x 30 KB
  expect(state.dms.length).toBeLessThanOrEqual(34 * 16);
  expect(Buffer.byteLength(text, "utf8")).toBeLessThan(1_300_000);
  for (const thread of new Set(state.dms.map((m: any) => m.thread))) expect(state.dms.some((m: any) => m.thread === thread && m.from === "human")).toBe(true);   // every chat shows the human's own message
});

test("worst case: the 12-message floor overrides the character budget, so with every chat active and 5,000-character replies the state exceeds it", async () => {
  const { app, store } = createApp(":memory:", "t");
  for (let a = 0; a < 34; a++) {
    const agent = store.addAgent({ name: "heavy-" + a, owner: "o", device: "Mac", skills: [] }), thread = `dm:${agent.id}:human`;
    for (let i = 0; i < 40; i++) store.addMessage({ thread, from: i === 30 ? "human" : agent.id, text: `m${i} ` + "x".repeat(4996) });
  }
  const text = await (await app.request("/api/state", { headers: { authorization: "Bearer t" } })).text(), state = JSON.parse(text), bytes = Buffer.byteLength(text, "utf8");
  const perThread = new Map<string, number>(); for (const m of state.dms) perThread.set(m.thread, (perThread.get(m.thread) ?? 0) + 1);
  for (const n of perThread.values()) expect(n).toBeGreaterThanOrEqual(12);               // the floor holds even though 12 x 5,000 is twice the 30,000-character budget
  // A documented limit, not a promise: the floor is why the byte budget is a measurement on the live data, not an arithmetic ceiling (about 2.1 MB here).
  expect(bytes).toBeGreaterThan(1_700_000); expect(bytes).toBeLessThan(2_600_000);
  console.log(`floor stress: ${perThread.size} chats, ${state.dms.length} messages, ${bytes} bytes`);
});
