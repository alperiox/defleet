import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createApp } from "../src/app";
import { HTML_SANDBOX_CSP } from "../src/artifacts";

test("only trusted team agents may present readable agent HTML, and old requests re-sign links", async () => {
  const { app, hub, store } = createApp(":memory:", "human-token", { hubOwner: "owner" });
  const foreign = hub.createWorkspace("Foreign");
  const mk = (name: string, owner = "owner", workspaceId = "default") => store.addAgent({ name, owner, workspaceId, device: "fixture", skills: [] });
  const presenter = mk("presenter"), teammate = mk("teammate"), outsider = mk("outsider", "guest"), elsewhere = mk("elsewhere", "owner", foreign.id);
  const upload = async (name: string, token = presenter.token, task?: string) => {
    const path = (token === "human-token" ? "/api/artifacts" : "/agent/artifacts")
      + "?name=" + encodeURIComponent(name) + (task ? "&task=" + task : "");
    const res = await app.request(path, { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "text/html" }, body: "<h1>Fixture report</h1>" });
    expect(res.status).toBe(200);
    return (await res.json()).id as string;
  };
  const call = (args: object, token = presenter.token, mode = "trusted") => app.request("/mcp", {
    method: "POST", headers: { authorization: "Bearer " + token, "x-fleet-mode": mode,
      "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "present", arguments: args } }),
  });
  const invoke = async (args: object, token?: string, mode?: string) => {
    const reply = await call(args, token, mode);
    expect(reply.status).toBe(200);
    return (await reply.json()).result;
  };
  try {
    const one = await upload("one.html");
    const start = await invoke({ artifact_id: one, title: "Report" });
    expect(start.isError).not.toBe(true);
    const result = JSON.parse(start.content[0].text);
    expect(typeof result.id).toBe("number");
    expect(result.count).toBe(1);
    expect(store.unattachedBy(presenter.id)).toBe(0);
    const notifs = store.unopenedNotifications();
    expect(notifs[0]).toMatchObject({ url: "/#/dm/presenter?message=" + result.id, title: expect.stringContaining("presenter wants to show you 1 file") });
    const human = { authorization: "Bearer human-token" };
    const details = await app.request("/api/presentations/" + result.id, { headers: human });
    expect(details.status).toBe(200);
    const presentation = await details.json();
    expect(presentation).toMatchObject({ id: result.id, title: "Report", files: [{ id: one, name: "one.html" }] });
    expect((await app.request(presentation.files[0].url)).headers.get("content-security-policy")).toBe(HTML_SANDBOX_CSP);
    expect((await app.request("/api/presentations/" + result.id, { headers: { authorization: "Bearer " + presenter.token } })).status).toBe(401);
    const state = await (await app.request("/api/state", { headers: human })).json();
    expect(state.dms.find((row: any) => row.id === result.id)?.presentation).toMatchObject({ id: result.id, count: 1 });

    const legacy = await upload("legacy.html"), shortExtension = await upload("report.htm");
    store.db.run("UPDATE artifacts SET mime=? WHERE id=?", ["text/plain; charset=utf-8", legacy]);
    for (const id of [legacy, shortExtension]) {
      const opened = await invoke({ artifact_id: id });
      expect(opened.isError).not.toBe(true);
      const requestId = JSON.parse(opened.content[0].text).id;
      const saved = await (await app.request("/api/presentations/" + requestId, { headers: human })).json();
      const file = await app.request(saved.files[0].url);
      expect(file.headers.get("content-type")).toContain("text/html");
      expect(file.headers.get("content-security-policy")).toBe(HTML_SANDBOX_CSP);
    }

    const task = hub.humanCreateTask({ project: "fixture", title: "Same workspace", assignee: "teammate" });
    hub.claim(store.agentById(teammate.id)!, task.id);
    const shared = await upload("shared.html", teammate.token, task.key);
    const files = [shared, one, ...await Promise.all(Array.from({ length: 8 }, (_, i) => upload("file-" + i + ".html")))];
    expect((await invoke({ artifact_ids: files.slice(0, 3) })).isError).not.toBe(true);
    expect((await invoke({ artifact_ids: files })).isError).not.toBe(true);
    const anchor = await invoke({ artifact_id: shared });
    expect(JSON.parse(anchor.content[0].text).taskId).toBe(task.id);
    const plain = await upload("notes.txt"), humanFile = await upload("human.html", "human-token"), unshared = await upload("private.html", teammate.token);
    const count = store.dmsWithHuman().length;
    for (const args of [{ artifact_ids: [...files, plain] }, { artifact_ids: [one, one] }, { artifact_id: plain }, { artifact_id: humanFile }, { artifact_id: unshared }, { artifact_id: "missing" }])
      expect((await invoke(args)).isError).toBe(true);
    expect((await invoke({ artifact_id: shared }, elsewhere.token)).isError).toBe(true);
    expect((await invoke({ artifact_id: one }, outsider.token)).isError).toBe(true);
    expect((await invoke({ artifact_id: one }, presenter.token, "quarantine")).isError).toBe(true);
    expect((await call({ artifact_id: one }, "human-token")).status).toBe(401);
    expect(store.dmsWithHuman()).toHaveLength(count);
    store.db.run("DELETE FROM artifacts WHERE id=?", [one]);
    expect((await app.request("/api/presentations/" + result.id, { headers: human })).status).toBe(404);
  } finally { store.db.close(); rmSync(hub.dataDir, { recursive: true, force: true }); }
});
