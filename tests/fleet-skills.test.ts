import { afterEach, expect, test } from "bun:test";
import { readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../src/app";
import { buildPrompt, processPending, type HelperConfig } from "../helper/fleet-helper";

const fixtures: ReturnType<typeof createApp>[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) {
    f.store.db.close();
    rmSync(f.hub.dataDir, { recursive: true, force: true });
  }
});
const fields = { name: "release-notes", description: "Summarize releases", owner: "human", body: "# First version\n", scope: "all" };

function setup() {
  const f = createApp(":memory:", "human-token", { hubOwner: "owner" });
  fixtures.push(f);
  const ws = f.hub.createWorkspace("Second"), outside = f.hub.createWorkspace("Third");
  const add = (name: string, workspaceId = "default", owner = "owner") => f.store.addAgent({ name, owner, device: "fixture", skills: [], workspaceId });
  const a = add("agent-a"), b = add("agent-b", ws.id), c = add("agent-c", outside.id), guest = add("guest", "default", "outside");
  const http = (path: string, token = "human-token", body?: unknown, mode?: string) =>
    f.app.request(path, { method: body === undefined ? "GET" : "POST", headers: { Authorization: "Bearer " + token,
      "content-type": "application/json", ...(mode ? { "x-fleet-mode": mode } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const rpc = async (token: string, name: string, args: unknown, mode?: string) => {
    const res = await f.app.request("/mcp", { method: "POST", headers: { Authorization: "Bearer " + token,
      "content-type": "application/json", accept: "application/json, text/event-stream", ...(mode ? { "x-fleet-mode": mode } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return (await res.json()).result;
  };
  return { ...f, ws, a, b, c, guest, http, rpc };
}

test("MCP proposals are hidden; human publication scopes fetches and records last use", async () => {
  const f = setup();
  const args = { ...fields, scope: ["default", f.ws.id] };
  const created = JSON.parse((await f.rpc(f.a.token, "propose_skill", args)).content[0].text);
  expect(created).toMatchObject({ status: "proposed", verified: true });
  const ref = "/api/skills/" + created.id;
  expect((await f.http(ref)).status).toBe(200);
  expect((await (await f.http(ref)).json()).owner).toBe("agent-a");
  expect((await f.rpc(f.a.token, "get_skill", { name: fields.name })).isError).toBe(true);
  expect(await (await f.http("/agent/skills", f.a.token)).json()).toEqual({ skills: [] });
  for (const action of ["publish", "archive", "edit", "restore"]) expect((await f.http(ref + "/" + action, f.a.token, {})).status).toBe(403);
  expect((await f.http(ref + "/publish", "human-token", {})).status).toBe(200);
  const names = { skills: [{ name: fields.name, description: fields.description }] };
  expect(await (await f.http("/agent/skills", f.a.token)).json()).toEqual(names);
  expect(await (await f.http("/agent/skills", f.b.token)).json()).toEqual(names);
  expect(await (await f.http("/agent/skills", f.c.token)).json()).toEqual({ skills: [] });
  expect((await f.http("/agent/skills", f.guest.token)).status).toBe(403);
  expect((await f.http("/agent/skills", f.a.token, undefined, "quarantine")).status).toBe(403);
  expect((await f.rpc(f.c.token, "get_skill", { name: fields.name })).isError).toBe(true);
  expect(JSON.parse((await f.rpc(f.b.token, "get_skill", { name: fields.name })).content[0].text)).toEqual({ body: fields.body });
  expect((await (await f.http(ref)).json()).lastUsedAt).toBeGreaterThan(0);
});

test("publish, edit, archive, and restore keep immutable versions and maintain Markdown exports", async () => {
  const f = setup();
  const created = await (await f.http("/api/skills", "human-token", fields)).json();
  const ref = "/api/skills/" + created.id, output = join(f.hub.dataDir, "skills", fields.name + ".md");
  expect(existsSync(output)).toBe(false);
  const save = async (action: string, input: unknown = {}) => (await f.http(ref + "/" + action, "human-token", input)).json();
  expect(await save("publish")).toMatchObject({ status: "active", exported: true });
  expect((await (await f.http("/agent/skills", f.c.token)).json()).skills).toHaveLength(1);
  expect(readFileSync(output, "utf8")).toBe(fields.body);
  expect(await save("edit", { body: "# Revision two\n" })).toMatchObject({ status: "active", exported: true });
  expect(readFileSync(output, "utf8")).toBe("# Revision two\n");
  await save("archive");
  expect(existsSync(output)).toBe(false);
  await save("restore", { version: 1 });
  expect(readFileSync(output, "utf8")).toBe(fields.body);
  const { versions } = await (await f.http(ref + "/versions")).json();
  expect(versions.map((v: any) => [v.version, v.status, v.body, v.actor])).toEqual([
    [4, "active", fields.body, "human"], [3, "archived", "# Revision two\n", "human"],
    [2, "active", "# Revision two\n", "human"], [1, "active", fields.body, "human"],
  ]);
});

test("invalid skills are stored unverified, never served, and Health reports a warning without a body", async () => {
  const f = setup();
  const add = async (input: unknown) => (await f.http("/api/skills", "human-token", input)).json();
  const invalid = await add({ ...fields, name: "unverified", body: "password=fixtureexample0123" });
  expect(invalid).toMatchObject({ status: "proposed", verified: false, issues: ["Potential secret detected."] });
  await f.http("/api/skills/" + invalid.id + "/publish", "human-token", {});
  expect((await f.rpc(f.a.token, "get_skill", { name: "unverified" })).isError).toBe(true);
  expect(await (await f.http("/agent/skills", f.a.token)).json()).toEqual({ skills: [] });
  const good = await add(fields), dup = await add(fields);
  expect(dup.verified).toBe(false);
  const ref = "/api/skills/" + good.id;
  await f.http(ref + "/publish", "human-token", {});
  expect(existsSync(join(f.hub.dataDir, "skills", fields.name + ".md"))).toBe(true);
  await f.http(ref + "/edit", "human-token", { body: invalid.body });
  expect(existsSync(join(f.hub.dataDir, "skills", fields.name + ".md"))).toBe(false);
  const health = await (await f.http("/api/health")).json();
  expect(health.skills.find((row: any) => row.label === "unverified"))
    .toMatchObject({ group: "skill", severity: "warn", extra: { status: "active", verified: false, lastUsedAt: null } });
  expect(JSON.stringify(health.skills)).not.toContain("fixtureexample0123");
  expect(health.candidates.some((row: any) => row.id.includes(invalid.id))).toBe(false);
});

test("first-turn skill list has a bounded name-and-description cost and zero entries preserve prompt bytes", async () => {
  const cfg = { harness: "custom", hubUrl: "http://fixture", workdir: ".", runCmd: "fixture {prompt}", resumeCmd: "fixture {prompt}", untrusted: "refuse" } as HelperConfig;
  const body = "first-turn instructions";
  const items = [{ type: "message", message: { id: 1, thread: "dm:x:human", from: "human", text: "hi" } }];
  const base = buildPrompt(items, cfg, body);
  expect(buildPrompt(items, cfg, body, "trusted", undefined, undefined, [])).toBe(base);
  const names = Array.from({ length: 8 }, (_, i) => ({ name: "example-" + i + "-" + "a".repeat(18), description: "x".repeat(64), body: "NEVER INLINE" }));
  const first = buildPrompt(items, cfg, body, "trusted", undefined, undefined, names);
  expect(Buffer.byteLength(first) - Buffer.byteLength(base)).toBeLessThan(100 * names.length + 58);
  expect(first).not.toContain("NEVER INLINE");
  expect(first).toContain(names[0].name + ": " + names[0].description);
  expect(buildPrompt(items, cfg, null, "trusted", undefined, undefined, names)).not.toContain(names[0].name);
  let reads = 0, started = false;
  const ack = { msg: 1, task: 0, answers: [] }, prompts: string[] = [];
  let pulls = 0;
  const io = { pull: async () => ({ items: pulls++ % 2 === 0 ? items : [], ack }), skills: async () => body,
    skillNames: async () => { reads++; return names; }, run: async (cmd: { argv: string[] }) => { prompts.push(cmd.argv[1]); return { code: 0 }; },
    log() {}, state: { started: () => started, markStarted: () => { started = true; } } };
  await processPending(cfg, io);
  await processPending(cfg, io);
  expect(reads).toBe(1);
  expect(prompts[0]).toContain(names[0].name);
  expect(prompts[1]).not.toContain(names[0].name);
});

test("human drafts remain private until publish, including after a draft edit", async () => {
  const f = setup();
  const draft = await (await f.http("/api/skills", "human-token", { ...fields, draft: true, scope: ["default"] })).json();
  expect(draft.status).toBe("draft");
  const ref = "/api/skills/" + draft.id;
  expect((await f.http(ref + "/publish", f.a.token, {})).status).toBe(403);
  expect((await (await f.http(ref + "/edit", "human-token", { body: "# Revised draft" })).json()).status).toBe("draft");
  expect(await (await f.http("/agent/skills", f.a.token)).json()).toEqual({ skills: [] });
  expect((await (await f.http(ref + "/publish", "human-token", {})).json()).status).toBe("active");
  expect((await (await f.http("/agent/skills", f.a.token)).json()).skills).toHaveLength(1);
  expect(await (await f.http("/agent/skills", f.b.token)).json()).toEqual({ skills: [] });
  expect((await f.http(ref + "/edit", "human-token", { body: "", requireVerified: true })).status).toBe(400);
  expect(f.store.skillByRef(draft.id)?.body).toBe("# Revised draft");
  await f.http(ref + "/edit", "human-token", { scope: "all" });
  expect((await (await f.http("/agent/skills", f.a.token)).json()).skills).toHaveLength(1);
  expect((await (await f.http("/agent/skills", f.b.token)).json()).skills).toHaveLength(1);
});
