// AGEN-138 (1/3): agent-uploaded HTML is served so a sandboxed iframe can show it; nothing else changes.
import { test, expect, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { createApp } from "../src/app";

const fixtures: ReturnType<typeof createApp>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) { f.store.db.close(); rmSync(f.hub.dataDir, { recursive: true, force: true }); } });
const PAGE = "<!doctype html><html><body><h1>report</h1><script>document.title='x'</script></body></html>";
function setup() {
  const f = createApp(":memory:", "human", { hubOwner: "owner" }); fixtures.push(f);
  const made: any = f.store.addAgent({ name: "worker", owner: "owner", device: "d", skills: [] });
  const agent = f.store.agentById(made.id)!;
  const agentUpload = async (name: string, body: string) => (await (await f.app.request(`/agent/artifacts?name=${encodeURIComponent(name)}`, { method: "POST", headers: { authorization: `Bearer ${made.token}` }, body })).json()) as any;
  const humanUpload = async (name: string, body: string, mime: string) => (await (await f.app.request(`/api/artifacts?name=${encodeURIComponent(name)}`, { method: "POST", headers: { authorization: "Bearer human", "content-type": mime }, body })).json()) as any;
  const state = async () => (await (await f.app.request("/api/state", { headers: { authorization: "Bearer human" } })).json()) as any;
  return { ...f, agent, made, agentUpload, humanUpload, state };
}
const attachmentOf = (state: any, id: string) => state.dms.flatMap((m: any) => m.attachments ?? []).find((a: any) => a.id === id);

test("an agent-uploaded .html is served as a sandboxed page through the signed link", async () => {
  const f = setup(); const up = await f.agentUpload("report.html", PAGE);
  f.hub.say(f.agent, "dm:human", "here is the report", [up.id]);
  const att = attachmentOf(await f.state(), up.id);
  const res = await f.app.request(att.url);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toStartWith("text/html");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  const csp = res.headers.get("content-security-policy")!;
  expect(csp).toContain("sandbox allow-scripts");
  expect(csp).not.toContain("allow-same-origin");
  for (const part of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'"]) expect(csp).toContain(part);
  expect(csp).toContain("script-src 'unsafe-inline' data: blob:");
  expect(csp).not.toMatch(/https?:/);                       // no external host is allowed anywhere
  expect(await res.text()).toBe(PAGE);
});
test("the sandbox policy also covers the agent's own download route and range requests", async () => {
  const f = setup(); const up = await f.agentUpload("a.HTML", PAGE);
  const res = await f.app.request(`/agent/artifacts/${up.id}`, { headers: { authorization: `Bearer ${f.made.token}`, range: "bytes=0-9" } });
  expect(res.status).toBe(206);
  expect(res.headers.get("content-type")).toStartWith("text/html");
  expect(res.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
});
test("the attachment payload says which files can be shown, and only agent html is one", async () => {
  const f = setup(); const html = await f.agentUpload("report.html", PAGE), txt = await f.agentUpload("notes.txt", "plain");
  const mine = await f.humanUpload("mine.html", PAGE, "text/html");
  f.hub.say(f.agent, "dm:human", "files", [html.id, txt.id]);
  await f.app.request("/api/dm/worker", { method: "POST", headers: { authorization: "Bearer human", "content-type": "application/json" }, body: JSON.stringify({ text: "mine", attachments: [mine.id] }) });
  const s = await f.state();
  expect(attachmentOf(s, html.id).viewable).toBe(true);
  expect(attachmentOf(s, txt.id).viewable).toBeFalsy();
  expect(attachmentOf(s, mine.id).viewable).toBeFalsy();
});
test("a human-uploaded html stays download-only, whatever mime it claims", async () => {
  const f = setup(); const mine = await f.humanUpload("mine.html", PAGE, "text/html");
  await f.app.request("/api/dm/worker", { method: "POST", headers: { authorization: "Bearer human", "content-type": "application/json" }, body: JSON.stringify({ text: "mine", attachments: [mine.id] }) });
  const res = await f.app.request(attachmentOf(await f.state(), mine.id).url);
  expect(res.headers.get("content-type")).toBe("application/octet-stream");
  expect(res.headers.get("content-disposition")).toStartWith("attachment;");
  expect(res.headers.get("content-security-policy") ?? "").not.toContain("sandbox allow-scripts");
});
test("other agent files are served exactly as before", async () => {
  const f = setup(); const txt = await f.agentUpload("notes.txt", "plain"), svg = await f.agentUpload("p.svg", "<svg/>");
  f.hub.say(f.agent, "dm:human", "files", [txt.id, svg.id]);
  const s = await f.state();
  const t = await f.app.request(attachmentOf(s, txt.id).url);
  expect(t.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(t.headers.get("content-security-policy") ?? "").not.toContain("sandbox allow-scripts");
  const v = await f.app.request(attachmentOf(s, svg.id).url);
  expect(v.headers.get("content-type")).toBe("image/svg+xml");
});
test("the app's own policy still refuses framing and keeps script-src and connect-src tight", async () => {
  const f = setup();
  const page = await f.app.request("/");
  const csp = page.headers.get("content-security-policy")!;
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("connect-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("default-src 'self'");      // every other frame rule keeps falling back to this
  expect(csp).toContain("frame-src https: http:");  // AGEN-140: web pages open in the pane; artifact pages stay same-origin
});
test("a task's HTML file is listed as viewable on the task detail", async () => {
  const f = setup();
  const task = f.hub.humanCreateTask({ project: "demo", title: "t", assignee: "worker" } as any); f.hub.claim(f.agent, task.id);
  const up: any = await (await f.app.request(`/agent/artifacts?name=r.html&task=${task.key}&kind=file`, { method: "POST", headers: { authorization: `Bearer ${f.made.token}` }, body: PAGE })).json();
  const detail: any = await (await f.app.request(`/api/tasks/${task.id}`, { headers: { authorization: "Bearer human" } })).json();
  const art = (detail.artifacts ?? []).find((a: any) => a.id === up.id);
  expect(art.viewable).toBe(true);
  expect(art.mime).toStartWith("text/html");     // the stored type matches how it is served
});

test("the sandbox policy is exactly the reviewed one: media from data: and blob: only, every other directive unchanged (AGEN-142)", async () => {
  const { HTML_SANDBOX_CSP } = await import("../src/artifacts");
  expect(HTML_SANDBOX_CSP).toBe("sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' data: blob:; style-src 'unsafe-inline' data:; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'");
  const media = HTML_SANDBOX_CSP.split(";").map((d) => d.trim()).find((d) => d.startsWith("media-src"))!;
  expect(media.split(" ").slice(1).sort()).toEqual(["blob:", "data:"]);           // no http, https, 'self', or wildcard
  expect(HTML_SANDBOX_CSP).not.toContain("allow-same-origin");
  expect(HTML_SANDBOX_CSP).toContain("connect-src 'none'");
});
