#!/usr/bin/env bun
// AGEN-89: every chat shows its latest messages (including a thread older than the newest 200 messages overall) and older history loads on demand.
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { createApp } from "../src/app";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const { app, store, hub } = createApp(":memory:", "t");
const agents: any[] = [];
for (let i = 0; i < 32; i++) agents.push(store.addAgent({ name: "agent-" + i, owner: "o", device: "Mac", skills: [] }));
const say = (thread: string, from: string, n: number, tag: string) => { for (let i = 0; i < n; i++) store.addMessage({ thread, from, text: `${tag} message ${i}` }); };
say(`dm:${agents[0].id}:human`, "human", 12, "quiet");      // oldest thread: nothing of it is in the newest 200 messages
for (let i = 1; i < 32; i++) say(`dm:${agents[i].id}:human`, i % 2 ? "human" : agents[i].id, 18, "busy" + i);
say(`dm:${agents[1].id}:human`, agents[1].id, 40, "long-history");    // agent-1 has 58 messages: 33 older than the window, one page of 50: older ones must load on demand
say("room", "human", 80, "room");
const hugeThread = `dm:${agents[3].id}:human`;       // AGEN-90: three 300,000-character messages in one chat
for (let i = 1; i <= 3; i++) store.addMessage({ thread: hugeThread, from: "human", text: `huge${i} start. ` + "word ".repeat(60_000) + ` huge${i} end.` });
say(`dm:${agents[1].id}:${agents[2].id}`, agents[1].id, 40, "a2a-private"); // agent-to-agent history, read only
// AGEN-99: a chatty agent whose replies are ~2,000 characters; the human spoke 7 messages ago.
const chatty = store.addAgent({ name: "chatty", owner: "o", device: "Mac", skills: [] }), chattyThread = `dm:${chatty.id}:human`;
for (let i = 0; i < 40; i++) store.addMessage({ thread: chattyThread, from: i === 33 ? "human" : chatty.id, text: (i === 33 ? "HUMAN-LAST-MESSAGE " : `reply ${i} `) + "lorem ipsum dolor sit amet ".repeat(74) });
const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: app.fetch });
const out = new URL("../artifacts/thread-history/", import.meta.url).pathname; mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
let failed = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log((ok ? "ok   " : "FAIL ") + name + (extra ? " " + extra : "")); if (!ok) failed++; };
try {
  for (const [label, width, height] of [["phone", 390, 844], ["desktop", 1440, 900]] as const) for (const theme of ["light", "dark"] as const) {
    const page = await (await browser.newContext({ viewport: { width, height }, colorScheme: theme, reducedMotion: "reduce" })).newPage();
    await page.addInitScript(() => { localStorage.setItem("fleet-tour-done", "1"); localStorage.setItem("fleet-human-token", "t"); });
    const tag = `${label}-${theme}`, text = () => page.evaluate(() => document.getElementById("thread-msgs")!.innerText);
    // 1. the quiet agent's chat is not blank
    await page.goto("http://localhost:" + server.port + "/#/dm/agent-0");
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("quiet message 11"));
    check(`${tag}: quiet thread shows its newest message`, true);
    check(`${tag}: quiet thread shows all 12 messages, no load-older button`, (await text()).includes("quiet message 0") && (await page.locator("[data-load-older]").count()) === 0);
    await page.screenshot({ path: out + `quiet-${tag}.png` });
    // 2. a long thread shows the latest messages and loads older ones on demand
    await page.goto("http://localhost:" + server.port + "/#/dm/agent-1");
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("long-history message 39"));
    const btn = page.locator("[data-load-older]");
    check(`${tag}: long thread shows the load-older button`, (await btn.count()) === 1);
    check(`${tag}: oldest messages are not loaded yet`, !(await text()).includes("busy1 message 0"));
    await page.screenshot({ path: out + `long-before-${tag}.png` });
    await btn.click();
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("busy1 message 0"), null, { timeout: 5000 }).catch(() => {});
    check(`${tag}: older messages loaded on demand`, (await text()).includes("busy1 message 0"));
    check(`${tag}: button gone once history is exhausted`, (await page.locator("[data-load-older]").count()) === 0);
    await page.screenshot({ path: out + `long-after-${tag}.png` });
    // 2b. loading older agent-to-agent history must never show up in a human chat
    await page.goto("http://localhost:" + server.port + "/#/chat/agent-1~agent-2");
    await page.waitForFunction(() => document.getElementById("v-chat")?.innerText.includes("a2a-private message 39"));
    await page.locator("[data-load-older]").click();
    await page.waitForFunction(() => document.getElementById("v-chat")?.innerText.includes("a2a-private message 0"), null, { timeout: 5000 }).catch(() => {});
    check(`${tag}: older agent-to-agent history loads in its own chat`, (await page.evaluate(() => document.getElementById("v-chat")!.innerText)).includes("a2a-private message 0"));
    await page.goto("http://localhost:" + server.port + "/#/dm/agent-1");
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("long-history message 39"));
    check(`${tag}: agent-to-agent history never appears in the human chat`, !(await text()).includes("a2a-private"));
    // 2c. a chatty agent: the human's own last message and the replies after it are visible without clicking "Load older"
    await page.goto("http://localhost:" + server.port + "/#/dm/chatty");
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("reply 39"));
    check(`${tag}: chatty agent: the human's latest message is visible without Load older`, (await text()).includes("HUMAN-LAST-MESSAGE"));
    check(`${tag}: chatty agent: the replies after it are visible`, (await text()).includes("reply 34") && (await text()).includes("reply 39"));
    check(`${tag}: chatty agent: older history is still behind the button`, (await page.locator("[data-load-older]").count()) === 1);
    await page.screenshot({ path: out + `chatty-${tag.replace(/\//g, "-")}.png` });
    // 2d. a stale snapshot: a message that state has not heard of is shown when the chat is opened (a notification link)
    await page.goto("http://localhost:" + server.port + "/#/inbox"); await page.waitForTimeout(400);
    const late = "ARRIVED-AFTER-THE-SNAPSHOT " + tag;
    store.addMessage({ thread: chattyThread, from: chatty.id, text: late });                       // no notify: the page's state does not have it
    await page.goto("http://localhost:" + server.port + "/#/dm/chatty");
    await page.waitForFunction((t) => document.getElementById("thread-msgs")?.innerText.includes(t), late, { timeout: 5000 }).catch(() => {});
    check(`${tag}: opening the chat shows a message newer than the state snapshot`, (await text()).includes(late));
    // 2e. a chat that was whole, was left, and then grew by far more than the window: no gap may be shown while "Load older" is switched off
    {
      const gapName = "gap-" + tag.replace(/\W/g, ""), gapAgent = store.addAgent({ name: gapName, owner: "o", device: "Mac", skills: [] }), gapThread = `dm:${gapAgent.id}:human`;
      for (let i = 0; i < 10; i++) store.addMessage({ thread: gapThread, from: i % 2 ? gapAgent.id : "human", text: "initial-" + i });
      hub.notify(); await page.goto("http://localhost:" + server.port + "/#/inbox"); await page.evaluate(() => (window as any).refresh());      // the new agent reaches the page's state first
      await page.goto("http://localhost:" + server.port + "/#/dm/" + gapName);
      await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("initial-9"));
      check(`${tag}: a short chat shows everything and no Load older`, (await text()).includes("initial-0") && (await page.locator("[data-load-older]").count()) === 0);
      await page.goto("http://localhost:" + server.port + "/#/inbox"); await page.waitForTimeout(300);
      for (let i = 0; i < 100; i++) store.addMessage({ thread: gapThread, from: gapAgent.id, text: `later-${i} ` + "lorem ipsum dolor sit amet ".repeat(76) });   // ~2,000-character replies
      hub.notify(); await page.evaluate(() => (window as any).refresh());                         // the page learns of the 100 new messages while it is not showing the chat
      await page.goto("http://localhost:" + server.port + "/#/dm/" + gapName);
      await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("later-99"));
      const t1 = await text();
      check(`${tag}: after the chat grew, "Load older" is available again and no hole is shown`, (await page.locator("[data-load-older]").count()) === 1 && !(t1.includes("initial-0") && !t1.includes("later-50")));
      for (let i = 0; i < 12 && (await page.locator("[data-load-older]").count()) === 1; i++) { await page.locator("[data-load-older]").evaluate((b: HTMLElement) => b.click()); await page.waitForTimeout(250); }
      const t2 = await text();
      check(`${tag}: paging back reaches the very first message and every reply in between`, t2.includes("initial-0") && (t2.match(/later-\d+ /g) || []).length === 100 && (await page.locator("[data-load-older]").count()) === 0);
    }
    // 2f. a FROZEN state snapshot: state holds 10 old messages of a chat that was never opened, 100 chatty replies then arrive in the database and the page is
    // not told. Opening the chat shows the newest page; paging must be switched on by that page (not by the stale snapshot) and must reach the middle.
    {
      const frozenName = "frozen-" + tag.replace(/\W/g, ""), frozenAgent = store.addAgent({ name: frozenName, owner: "o", device: "Mac", skills: [] }), frozenThread = `dm:${frozenAgent.id}:human`;
      for (let i = 0; i < 10; i++) store.addMessage({ thread: frozenThread, from: i % 2 ? frozenAgent.id : "human", text: "first-" + i });
      hub.notify(); await page.goto("http://localhost:" + server.port + "/#/inbox"); await page.evaluate(() => (window as any).refresh());
      for (let i = 0; i < 100; i++) store.addMessage({ thread: frozenThread, from: frozenAgent.id, text: `newer-${i} ` + "lorem ipsum dolor sit amet ".repeat(76) });      // no notify, no refresh: the page's state is frozen
      await page.goto("http://localhost:" + server.port + "/#/dm/" + frozenName);
      await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("newer-99"), null, { timeout: 8000 }).catch(() => {});
      const f1 = await text();
      check(`${tag}: frozen state: the newest page is shown`, f1.includes("newer-99"));
      check(`${tag}: frozen state: Load older is on and no hole is shown`, (await page.locator("[data-load-older]").count()) === 1 && !(f1.includes("first-0") && !f1.includes("newer-50")));
      for (let i = 0; i < 12 && (await page.locator("[data-load-older]").count()) === 1; i++) { await page.locator("[data-load-older]").evaluate((b: HTMLElement) => b.click()); await page.waitForTimeout(250); }
      const f2 = await text();
      check(`${tag}: frozen state: paging reaches the first message and every reply between`, f2.includes("first-0") && (f2.match(/newer-\d+ /g) || []).length === 100 && (await page.locator("[data-load-older]").count()) === 0);
    }
    // 2g. delivery state keeps updating in an open chat: the run must take the fresher copy of a message it already holds
    {
      const dName = "deliv-" + tag.replace(/\W/g, ""), dAgent = store.addAgent({ name: dName, owner: "o", device: "Mac", skills: [] });
      hub.humanDm(dName, "please read this " + tag); hub.notify();
      await page.goto("http://localhost:" + server.port + "/#/inbox"); await page.evaluate(() => (window as any).refresh());
      await page.goto("http://localhost:" + server.port + "/#/dm/" + dName);
      await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("please read this"), null, { timeout: 8000 }).catch(() => {});
      check(`${tag}: a new message shows as queued`, /queued/.test(await text()));
      await hub.waitForWork(store.agentById(dAgent.id)!, 0);                                     // the agent picks it up: delivery state changes
      hub.notify(); await page.evaluate(() => (window as any).refresh()); await page.waitForTimeout(400);
      check(`${tag}: the open chat takes the fresher delivery state (no longer queued)`, !/queued/.test(await text()));
    }
    // 2h. a chat with no messages at all: opening it must not break, and the first message (with an attachment-free text) must then render
    {
      const eName = "empty-" + tag.replace(/\W/g, ""), eAgent = store.addAgent({ name: eName, owner: "o", device: "Mac", skills: [] });
      hub.notify(); await page.goto("http://localhost:" + server.port + "/#/inbox"); await page.evaluate(() => (window as any).refresh());
      const errors: string[] = []; const onError = (e: Error) => errors.push(e.message); page.on("pageerror", onError);
      await page.goto("http://localhost:" + server.port + "/#/dm/" + eName); await page.waitForTimeout(600);
      check(`${tag}: an empty chat opens without an error`, errors.length === 0 && /No messages yet/i.test(await page.evaluate(() => document.body.innerText)));
      hub.notify(); await page.evaluate(() => (window as any).refresh()); await page.waitForTimeout(300);                 // any state update while the chat is still empty
      check(`${tag}: a state refresh while the chat is empty raises no error`, errors.length === 0);
      hub.humanDm(eName, "first message of an empty chat " + tag); hub.notify(); await page.evaluate(() => (window as any).refresh());
      await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("first message of an empty chat"), null, { timeout: 5000 }).catch(() => {});
      check(`${tag}: the first message of an empty chat renders, with no page error`, (await text()).includes("first message of an empty chat") && errors.length === 0);
      page.off("pageerror", onError); void eAgent;
    }
    // 3. the room
    await page.goto("http://localhost:" + server.port + "/#/room");
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("room message 79"));
    check(`${tag}: room shows newest and offers older`, (await page.locator("[data-load-older]").count()) === 1);
    await page.screenshot({ path: out + `room-${tag}.png` });
    // 4. huge messages are cut, the page stays light, and the full text is one click away
    await page.goto("http://localhost:" + server.port + "/#/dm/agent-3");
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("huge3 start"));
    const showFull = page.locator("[data-show-full]");
    check(`${tag}: three huge messages each offer 'Show full message'`, (await showFull.count()) === 3);
    check(`${tag}: cut text has no end marker yet`, !(await text()).includes("huge3 end."));
    check(`${tag}: no horizontal overflow with huge messages`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: out + `huge-before-${tag}.png` });
    await showFull.last().click();
    await page.waitForFunction(() => document.getElementById("thread-msgs")?.innerText.includes("huge3 end."), null, { timeout: 10000 }).catch(() => {});
    check(`${tag}: full text of the clicked message is shown`, (await text()).includes("huge3 end.") && (await showFull.count()) === 2);
    await page.screenshot({ path: out + `huge-after-${tag}.png` });
    await page.context().close();
  }
} finally { await browser.close(); server.stop(true); }
console.log(failed ? failed + " check(s) failed" : "all checks passed; screenshots in " + out);
process.exit(failed ? 1 : 0);
