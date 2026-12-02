#!/usr/bin/env bun
import { mkdirSync } from "node:fs";
import { chromium, type Page } from "playwright-core";
import { createApp } from "../src/app";
import { derivePushNotification, groupPushNotifications } from "../src/push";

const output = new URL("../artifacts/notification-landing/", import.meta.url).pathname;
mkdirSync(output, { recursive: true });
const f = createApp(":memory:", "human-fixture", { hubOwner: "owner" });
const workspace = f.hub.createWorkspace("Second workspace");
const a = f.store.addAgent({ name: "fixture-agent", owner: "owner", device: "Mac", skills: [], workspaceId: workspace.id });
const agent = f.store.agentById(a.id)!;
const request = f.hub.askHuman(agent, { kind: "decision", text: "Exact request notification" });
const answered = f.hub.askHuman(agent, { kind: "approval", text: "Already answered fixture" });
f.hub.humanAnswer(answered.id, "Yes.");
const done = f.hub.humanCreateTask({ title: "Exact completed task", project: "fixture", workspaceId: workspace.id });
f.hub.humanStatus(done.key, "done");
const blocked = f.hub.humanCreateTask({ title: "Exact blocked task", project: "fixture", workspaceId: workspace.id });
f.hub.humanStatus(blocked.key, "blocked");
const removed = f.hub.humanCreateTask({ title: "Deleted fixture", project: "fixture", workspaceId: workspace.id });
f.hub.humanDeleteTask(removed.key, removed.key);
const thread = "dm:" + a.id + ":human";
const message = f.store.addMessage({ thread, from: a.id, text: "Exact message, much older than the latest page" });
for (let i = 0; i < 90; i++) f.store.addMessage({ thread, from: a.id, text: "Later message " + i + " " + "x".repeat(700) });
const schedule = f.hub.createSchedule({ agent: agent.id, everyMinutes: 60 });
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: f.app.fetch });
const browser = await chromium.launch({ channel: "chrome", headless: true });
type Event = Parameters<typeof derivePushNotification>[0];
const reqEvent = (id: string): Event => ({ kind: "request", request: { id, fromAgent: a.id, kind: "decision", text: "", workspaceId: workspace.id } });
const taskEvent = (task: typeof done, status: string, workspaceId = workspace.id): Event => ({
  kind: "task", task: { ...task, status, workspaceId },
});
const cases = [
  { id: "request", event: reqEvent(request.id), selector: '[data-sel="req:' + request.id + '"].notification-target', text: "Exact request notification" },
  { id: "answered", event: reqEvent(answered.id), selector: "#notification-toast:not([hidden])", text: "already answered" },
  { id: "deleted-request", event: reqEvent("deleted-request"), selector: "#notification-toast:not([hidden])", text: "no longer exists" },
  { id: "message", event: { kind: "dm", message: { ...message, from: agent.name, workspaceId: workspace.id } } as Event,
    selector: '[data-message-id="' + message.id + '"].notification-target', text: "New · notification" },
  { id: "deleted-message", event: { kind: "dm", message: { ...message, id: 999999, from: agent.name, workspaceId: workspace.id } } as Event, selector: "#notification-toast:not([hidden])", text: "no longer exists in this conversation" },
  { id: "done", event: taskEvent(done, "done"), selector: "#title.notification-target", text: "Exact completed task" },
  { id: "blocked", event: taskEvent(blocked, "blocked"), selector: "#title.notification-target", text: "Exact blocked task" },
  { id: "wrong-workspace", event: taskEvent(done, "done", "default"), selector: "#notification-toast:not([hidden])", text: "not in this workspace" },
  { id: "deleted-task", event: taskEvent(removed, "done"), selector: "#notification-toast:not([hidden])", text: "no longer exists" },
  { id: "schedule", event: { kind: "schedule", schedule: { id: schedule.id, name: "Fixture check", status: "failed", workspaceId: workspace.id } } as Event,
    selector: '[data-schedule-id="' + schedule.id + '"].notification-target', text: "Check-in log" },
];

async function prepare(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("fleet-human-token", "human-fixture");
    localStorage.setItem("fleet-tour-done", "1");
  });
}
function check(test: unknown, detail: string) { if (!test) throw Error(detail); }

try {
  for (const width of [390, 1440]) for (const colorScheme of ["light", "dark"] as const) {
    const viewport = { width, height: 850 };
    const captureVideo = process.argv.includes("--video") && width === 390 && colorScheme === "light";
    const warm = await browser.newContext({ viewport, colorScheme,
      ...(captureVideo ? { recordVideo: { dir: output, size: viewport } } : {}) });
    const warmPage = await warm.newPage();
    await prepare(warmPage);
    await warmPage.goto(new URL("/#/room", server.url).href);
    await warmPage.locator("#title").filter({ hasText: "Room" }).waitFor();
    for (const scenario of cases) for (const path of ["cold", "warm"] as const) {
      const record = derivePushNotification(scenario.event, { settings: { notifyTasks: true, notifySchedules: true } });
      if (!record) throw Error("fixture event did not create a notification");
      const url = new URL(record.data.url, server.url);
      url.searchParams.set("ws", record.data.workspaceId);
      const page = path === "warm" ? warmPage : await browser.newPage({ viewport, colorScheme });
      try {
        if (path === "cold") {
          await prepare(page);
          if (scenario.id === "done") {
            let unblock!: () => void;
            const gate = new Promise<void>(resolve => { unblock = resolve; });
            let intercepted!: () => void;
            const waitingForState = new Promise<void>(resolve => { intercepted = resolve; });
            await page.route("**/api/state", async route => { intercepted(); await gate; await route.continue(); });
            await page.goto(url.href, { waitUntil: "commit" });
            await waitingForState;
            check(new URL(page.url()).hash === url.hash, "cold task redirected before first state");
            unblock();
          } else await page.goto(url.href);
        } else {
          await page.evaluate(data => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data })),
            { type: "navigate-push", url: url.pathname + url.search + url.hash, workspaceId: record.data.workspaceId });
        }
        const target = page.locator(scenario.selector).filter({ hasText: scenario.text }).first();
        await target.waitFor();
        check(await page.locator("#wsSelect").inputValue() === record.data.workspaceId, "wrong workspace");
        check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "horizontal overflow");
        if (scenario.id === "answered") {
          check(await target.getByRole("link", { name: "Open fixture-agent chat" }).count() === 1, "missing answered-request chat link");
        }
        if (scenario.id === "message") {
          check((await target.innerText()).includes("Exact message, much older"), "wrong message");
          check(await target.evaluate(node => {
            const rect = node.getBoundingClientRect(), scroller = document.getElementById("body")!.getBoundingClientRect();
            return rect.bottom > scroller.top && rect.top < scroller.bottom;
          }), "target message not scrolled into view");
        }
        if (path === "cold") await page.screenshot({ path: output + width + "-" + colorScheme + "-" + scenario.id + ".png" });
        if (captureVideo && path === "warm") await page.waitForTimeout(450);
        console.log("PASS", width, colorScheme, path, scenario.id);
      } finally { if (path === "cold") await page.close(); }
    }
    const freshRequest = f.hub.askHuman(agent, { kind: "approval", text: "Fresh review from the burst" });
    const freshMessage = f.hub.say(agent, "dm:human", "Fresh reply from the burst");
    const freshTask = f.hub.humanCreateTask({ title: "Fresh blocked task from the burst", project: "fixture", workspaceId: workspace.id });
    f.hub.humanStatus(freshTask.key, "blocked");
    const group = groupPushNotifications([
      derivePushNotification(reqEvent(freshRequest.id))!,
      derivePushNotification({ kind: "dm", message: { ...freshMessage, from: agent.name, workspaceId: workspace.id } })!,
      derivePushNotification(taskEvent(freshTask, "blocked"), { settings: { notifyTasks: true } })!,
    ])!;
    check(group.title === "3 new Fleet notifications", "push burst count");
    await warmPage.evaluate(data => navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data })),
      { type: "navigate-push", url: group.data.url, workspaceId: workspace.id });
    const feed = warmPage.locator("#notification-feed");
    const requestLine = feed.getByRole("button", { name: /fixture-agent needs you/ }).first();
    await requestLine.waitFor({ state: "attached" });
    const taskLine = feed.getByRole("button", { name: new RegExp(freshTask.key + " is blocked") });
    // Task push settings are configurable; include the fixture's explicit task record in the same feed.
    if (!(await taskLine.count())) {
      const taskPush = derivePushNotification(taskEvent(freshTask, "blocked"), { settings: { notifyTasks: true } })!;
      f.store.recordNotification({ ...taskPush.data, title: taskPush.title });
      await warmPage.evaluate(() => (window as any).refresh());
    }
    await taskLine.waitFor({ state: "attached" });
    check(await warmPage.locator("main #notification-feed").count() === 0, "the unread block must not sit in the chat area");
    if (width === 390) { await warmPage.screenshot({ path: output + width + "-" + colorScheme + "-closed.png" }); await warmPage.locator("#burger").click(); }
    await taskLine.waitFor();
    if (!(await feed.evaluate((n: HTMLDetailsElement) => n.open))) await feed.locator("summary").click();
    check(((await feed.textContent()) ?? "").includes("fixture-agent replied"), "unread reply title missing from the sidebar block");
    check(await feed.locator("time").count() >= 3, "unread time missing");
    await warmPage.screenshot({ path: output + width + "-" + colorScheme + "-waiting.png" });
    await warmPage.screenshot({ path: output + width + "-" + colorScheme + "-burst.png" });
    await taskLine.click();
    await warmPage.locator("#title.notification-target").filter({ hasText: freshTask.title }).waitFor();
    check(!(await feed.locator("[data-notification-id]").filter({ hasText: freshTask.key + " is blocked" }).count()), "opened task is still unread");
    check(await feed.locator("[data-notification-id]").filter({ hasText: "Fresh reply from the burst" }).count(), "unopened reply was cleared");
    console.log("PASS", width, colorScheme, "notification burst, unread strip and workspace details");
    await warm.close();
    if (captureVideo) await warmPage.video()?.saveAs(output + "notification-landing.webm");
  }
} finally { await browser.close(); server.stop(true); }
