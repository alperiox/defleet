import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { createApp } from "../src/app";
import { redactLog, analyzeLog, tailLines, secretsFromEnv } from "../shared/log-tools";
import { stopAgent, processStart, restartExistingOnDevice, readAgentLog, runOnce, logsForRequest, type AgentConfig } from "../cli/fleet";
import { running } from "./fixtures/process-running";

// AGEN-95: agent logs and a forced restart, both human-only and both carried out by the agent's own device. No model is called.

function fixture(online = true) {
  const f = createApp(":memory:", "human-token");
  const d = f.store.addDevice("test-device");
  f.store.touchDevice(d.id, { canStartExisting: true, canManage: true, roots: ["/work"] });
  if (!online) f.store.db.query("UPDATE devices SET last_seen = ? WHERE id = ?").run(Date.now() - 600_000, d.id);
  const a = f.store.addAgent({ name: "sleeper", owner: "owner", device: "test-device", skills: [], deviceId: d.id });
  const post = (path: string, body: object = {}, token = "human-token") => f.app.request(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  // A fake device daemon: pulls what is waiting and answers every logs request with `text`.
  const answerLogs = async (text: string, extra: object = {}) => {
    const pulled: any = await (await post("/device/pull", {}, d.token)).json();
    const out = [];
    for (const r of pulled.requests.filter((r: any) => r.kind === "logs")) out.push(await post(`/device/requests/${r.id}/result`, { status: "done", message: "ok", logs: { text, running: true, lastActivity: 1_700_000_000_000, truncated: false, ...extra } }, d.token));
    return out;
  };
  return { ...f, d, a, post, answerLogs };
}

test("log redaction removes bearer tokens, key=value secrets, JWTs, provider keys and known secret values", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdEFGHijkl123456";
  const raw = [
    "GET /agent/pull Authorization: Bearer abc123SECRETtoken456",
    "FLEET_TOKEN=tok_live_9f8e7d6c5b4a and token: \"xyz789secretvalue\"",
    "jwt " + jwt, "key sk-ant-api03-ABCDEFGHIJKLMNOP12345",
    "env value my-private-env-value-123 leaked", "a normal line",
  ].join("\n");
  const out = redactLog(raw, ["my-private-env-value-123"]);
  for (const secret of ["abc123SECRETtoken456", "tok_live_9f8e7d6c5b4a", "xyz789secretvalue", jwt, "sk-ant-api03-ABCDEFGHIJKLMNOP12345", "my-private-env-value-123"]) expect(out).not.toContain(secret);
  expect(out).toContain("a normal line");
  expect(secretsFromEnv({ MY_API_KEY: "supersecretvalue", PATH: "/usr/bin", SHORT_TOKEN: "abc" })).toEqual(["supersecretvalue"]);
});

test("the tail keeps the last 200 lines; analysis highlights the last error and explains common causes", () => {
  const lines = Array.from({ length: 500 }, (_, i) => "line " + i);
  const t = tailLines(lines.join("\n"));
  expect(t.text.split("\n")).toHaveLength(200); expect(t.text.split("\n")[0]).toBe("line 300"); expect(t.truncated).toBe(true);
  const auth = analyzeLog(["ok", "API Error: Failed to authenticate. authentication_error", "retrying"].join("\n"), true);
  expect(auth.hint?.code).toBe("login-expired"); expect(auth.errorLine).toContain("Failed to authenticate"); expect(auth.errorIndex).toBe(1);
  expect(analyzeLog("error: getaddrinfo ENOTFOUND fleet.example.dev", true).hint?.code).toBe("hub-unreachable");
  expect(analyzeLog("all quiet", false).hint?.code).toBe("not-running");
  expect(analyzeLog("all quiet", true).hint).toBeNull();
});

test("View logs: the card gets the last lines redacted again by the hub, and nothing is stored", async () => {
  const f = fixture();
  const secret = "Bearer leakedtoken0123456789";
  const pending = f.post("/api/agents/sleeper/logs");
  await Bun.sleep(200);
  const [ack] = await f.answerLogs(["start", "Failed to authenticate: " + secret, "end"].join("\n"));   // the device forgot to redact
  expect(ack.status).toBe(200);
  const res = await pending, body: any = await res.json();
  expect(res.status).toBe(200);
  expect(body.text).not.toContain("leakedtoken0123456789"); expect(body.text).toContain("Failed to authenticate");
  expect(body.errorLine).toContain("Failed to authenticate"); expect(body.hint.code).toBe("login-expired"); expect(body.lastActivity).toBe(1_700_000_000_000);
  // not persisted: no table of the hub database contains the log text
  for (const t of f.store.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as any[]) {
    const dump = JSON.stringify(f.store.db.query(`SELECT * FROM "${t.name}"`).all());
    expect(dump).not.toContain("Failed to authenticate"); expect(dump).not.toContain("leakedtoken");
  }
  // a second read asks the device again; the first result was consumed
  expect((f as any).hub.takeLogResult(JSON.parse(JSON.stringify((f.store.agentRequests(f.a.id, "logs")[0]).id)))).toBeNull();
});

test("logs and restart are human-only: agent tokens and no token are refused", async () => {
  const f = fixture();
  for (const path of ["/api/agents/sleeper/logs", "/api/agents/sleeper/restart"]) {
    for (const token of [f.a.token, "wrong", ""]) { const r = await f.post(path, {}, token); expect([401, 403]).toContain(r.status); }
  }
  expect(f.store.agentRequests(f.a.id, "restart")).toHaveLength(0); expect(f.store.agentRequests(f.a.id, "logs")).toHaveLength(0);
});

test("an offline device is stated plainly, for logs and for restart", async () => {
  const f = fixture(false);
  for (const path of ["/api/agents/sleeper/logs", "/api/agents/sleeper/restart"]) {
    const r = await f.post(path), body: any = await r.json();
    expect(r.status).toBe(409); expect(body.error).toContain("test-device is offline");
  }
  expect(f.store.listDeviceRequests().filter((r) => r.kind === "logs" || r.kind === "restart")).toHaveLength(0);
});

test("restart: one at a time, a visible reason inside the cooldown, and the state follows the device's answer", async () => {
  const f = fixture();
  expect((await f.post("/api/agents/sleeper/restart")).status).toBe(200);
  const again: any = await (await f.post("/api/agents/sleeper/restart")).json();
  expect(again.error).toContain("already in progress");
  expect((f as any).hub.restartState(f.store.agentById(f.a.id)!)?.state).toBe("restarting");
  const pulled: any = await (await f.post("/device/pull", {}, f.d.token)).json();
  const req = pulled.requests.find((r: any) => r.kind === "restart"); expect(req.payload).toEqual({ agentName: "sleeper" });
  await f.post(`/device/requests/${req.id}/result`, { status: "done", message: "stopped and restarted (pid 4242)" }, f.d.token);
  expect((f as any).hub.restartState(f.store.agentById(f.a.id)!)).toMatchObject({ state: "restarted", message: "stopped and restarted (pid 4242)" });
  const blocked = await f.post("/api/agents/sleeper/restart"), body: any = await blocked.json();
  expect(blocked.status).toBe(429); expect(body.error).toMatch(/Restarted \d+ s ago\. Wait \d+ s/);
  // the state is part of /api/state for the card
  const state: any = await (await f.app.request("/api/state", { headers: { authorization: "Bearer human-token" } })).json();
  expect(state.agents.find((x: any) => x.name === "sleeper").restartState.state).toBe("restarted");
});

test("restart: a failed attempt shows the device's reason, and the hourly cap blocks the seventh", async () => {
  const f = fixture();
  for (let i = 0; i < 6; i++) {
    expect((await f.post("/api/agents/sleeper/restart")).status).toBe(200);
    const pulled: any = await (await f.post("/device/pull", {}, f.d.token)).json();
    await f.post(`/device/requests/${pulled.requests.find((r: any) => r.kind === "restart").id}/result`, { status: "failed", message: "the runner exited right after starting" }, f.d.token);
    f.store.db.query("UPDATE device_requests SET created_at = created_at - 200000 WHERE kind = 'restart'").run();     // past the cooldown, still inside the hour
  }
  expect((f as any).hub.restartState(f.store.agentById(f.a.id)!)).toMatchObject({ state: "failed", message: "the runner exited right after starting" });
  const blocked: any = await (await f.post("/api/agents/sleeper/restart")).json();
  expect(blocked.error).toContain("Restart limit reached");
});

test("restart on the device: open permissions wait for local confirmation; a changed identity or hub fails closed", async () => {
  const dir = mkdtempSync(`${tmpdir()}/agent-ops-work-`);
  const cfg = { hubUrl: "http://hub.test", roots: [dir] };
  const local: AgentConfig = { name: "sleeper", hubUrl: "http://hub.test", token: "t", harness: "custom" as any, workdir: dir, permissions: "open" as any } as any;
  const calls: string[] = [];
  const ops = { stop: async (n: string) => { calls.push("stop " + n); return true; }, start: (n: string) => { calls.push("start " + n); return 4242; }, running: () => 4242 };
  expect((await restartExistingOnDevice(cfg, { agentName: "sleeper" }, local, false, ops)).status).toBe("awaiting-confirmation");
  expect(calls).toEqual([]);
  expect((await restartExistingOnDevice(cfg, { agentName: "other" }, local, true, ops)).status).toBe("failed");
  expect((await restartExistingOnDevice({ ...cfg, hubUrl: "http://evil.test" }, { agentName: "sleeper" }, local, true, ops)).status).toBe("failed");
  expect(calls).toEqual([]);
  const ok = await restartExistingOnDevice(cfg, { agentName: "sleeper" }, local, true, ops);
  expect(ok).toEqual({ status: "done", message: "stopped and restarted (pid 4242)" }); expect(calls).toEqual(["stop sleeper", "start sleeper"]);
  rmSync(dir, { recursive: true, force: true });
});

test("forced stop kills the whole process group, including a child that ignores SIGTERM", async () => {
  const home = mkdtempSync(`${tmpdir()}/agent-ops-home-`);
  const previous = process.env.FLEET_HOME; process.env.FLEET_HOME = home;
  mkdirSync(`${home}/run`, { recursive: true });
  // The "runner" is a shell in its own process group; its hung child ignores SIGTERM, as a stuck turn process would.
  const runner = spawn("sh", ["-c", `(trap '' TERM; exec sleep 300) & echo $! > ${home}/child.pid; wait`], { detached: true, stdio: "ignore" });
  runner.unref();
  writeFileSync(`${home}/run/hung.pid`, String(runner.pid)); writeFileSync(`${home}/run/hung.pid.start`, processStart(runner.pid!)!);
  let child = 0;
  try {
    for (let i = 0; i < 50 && !existsSync(`${home}/child.pid`); i++) await Bun.sleep(50);
    child = Number(readFileSync(`${home}/child.pid`, "utf8"));
    expect(() => process.kill(child, 0)).not.toThrow();
    expect(await stopAgent("hung", 500)).toBe(true);
    await Bun.sleep(100);
    expect(running(runner.pid!)).toBe(false);
    expect(running(child)).toBe(false);          // the leader died on SIGTERM; the hung child needed SIGKILL
    expect(existsSync(`${home}/run/hung.pid`)).toBe(false);
  } finally {
    if (child) try { process.kill(child, "SIGKILL"); } catch {}
    try { process.kill(-runner.pid!, "SIGKILL"); } catch {}
    process.env.FLEET_HOME = previous; if (previous === undefined) delete process.env.FLEET_HOME;
    rmSync(home, { recursive: true, force: true });
  }
});

test("the device reads only the log tail, redacting the agent's own token and the device token", () => {
  const dir = mkdtempSync(`${tmpdir()}/agent-ops-log-`), file = `${dir}/a.log`;
  writeFileSync(file, "x".repeat(300_000) + "\n" + Array.from({ length: 250 }, (_, i) => i === 240 ? "agent token agenttoken-ABCDEFGH leaked, device devtoken-12345678" : "line " + i).join("\n") + "\n");
  const out = readAgentLog("a", { token: "agenttoken-ABCDEFGH" } as any, "devtoken-12345678", file);
  expect(out.text.split("\n")).toHaveLength(200); expect(out.truncated).toBe(true);
  expect(out.text).not.toContain("agenttoken-ABCDEFGH"); expect(out.text).not.toContain("devtoken-12345678");
  expect(out.lastActivity).toBeGreaterThan(0); expect(out.running).toBe(false);
  expect(readAgentLog("missing", null, "d", `${dir}/none.log`)).toMatchObject({ text: "", lastActivity: null });
  rmSync(dir, { recursive: true, force: true });
});

test("a destructive restart runs once per request: a lost result is replayed, never re-executed", async () => {
  const dir = mkdtempSync(`${tmpdir()}/agent-ops-once-`), file = `${dir}/completed.json`;
  let runs = 0;
  const act = async () => { runs++; return { status: "done" as const, message: "stopped and restarted (pid 7)" }; };
  const first = await runOnce(file, "req-1", act);
  expect(first).toEqual({ status: "done", message: "stopped and restarted (pid 7)", replayed: false }); expect(runs).toBe(1);
  // the POST of that result was lost; the hub hands the same request out again
  const again = await runOnce(file, "req-1", act);
  expect(again).toEqual({ status: "done", message: "stopped and restarted (pid 7)", replayed: true }); expect(runs).toBe(1);
  // a different request is a different command
  await runOnce(file, "req-2", act); expect(runs).toBe(2);
  // a failure is recorded too, and not retried
  const failed = await runOnce(file, "req-3", async () => { runs++; throw new Error("boom"); });
  expect(failed).toMatchObject({ status: "failed", message: "boom" }); await runOnce(file, "req-3", act); expect(runs).toBe(3);
  // the daemon died mid-action: reported as interrupted, not run again
  writeFileSync(file, JSON.stringify({ "req-4": { status: "running", message: "", at: Date.now() } }));
  const hung = await runOnce(file, "req-4", act);
  expect(hung.status).toBe("failed"); expect(hung.message).toContain("interrupted"); expect(runs).toBe(3);
  // a wait for local confirmation is not an action and is not recorded
  expect(await runOnce(file, "req-5", async () => ({ status: "awaiting-confirmation" as const, message: "confirm" }))).toMatchObject({ status: "awaiting-confirmation" });
  expect(await runOnce(file, "req-5", act)).toMatchObject({ status: "done", replayed: false }); expect(runs).toBe(4);
  rmSync(dir, { recursive: true, force: true });
});

test("a log request is answered only for an agent saved for this hub, even when its folder is gone", () => {
  const home = mkdtempSync(`${tmpdir()}/agent-ops-id-`), previous = process.env.FLEET_HOME; process.env.FLEET_HOME = home;
  try {
    mkdirSync(`${home}/agents`, { recursive: true }); mkdirSync(`${home}/logs`, { recursive: true });
    writeFileSync(`${home}/agents/shared-name.json`, JSON.stringify({ name: "shared-name", hubUrl: "http://other-hub.test", token: "t", harness: "custom", workdir: "/gone", permissions: "safe" }));
    writeFileSync(`${home}/logs/shared-name.log`, "output of the OTHER hub's runner\n");
    expect(() => logsForRequest({ hubUrl: "http://this-hub.test", token: "dev" }, "shared-name")).toThrow("identity or hub does not match");
    expect(() => logsForRequest({ hubUrl: "http://this-hub.test", token: "dev" }, "not-saved")).toThrow("not configured");
    writeFileSync(`${home}/agents/shared-name.json`, JSON.stringify({ name: "shared-name", hubUrl: "http://this-hub.test/", token: "t", harness: "custom", workdir: "/gone", permissions: "safe" }));
    expect(logsForRequest({ hubUrl: "http://this-hub.test", token: "dev" }, "shared-name").text).toContain("runner");   // a missing folder does not hide the log
  } finally { process.env.FLEET_HOME = previous; if (previous === undefined) delete process.env.FLEET_HOME; rmSync(home, { recursive: true, force: true }); }
});

// ---- pid trust: a pid file is a claim, not proof ----
function withHome<T>(fn: (home: string) => Promise<T> | T) {
  const home = mkdtempSync(`${tmpdir()}/agent-ops-pid-`), previous = process.env.FLEET_HOME; process.env.FLEET_HOME = home; mkdirSync(`${home}/run`, { recursive: true });
  const done = () => { process.env.FLEET_HOME = previous; if (previous === undefined) delete process.env.FLEET_HOME; rmSync(home, { recursive: true, force: true }); };
  return Promise.resolve(fn(home)).finally(done);
}
const stranger = () => { const c = spawn("sleep", ["300"], { detached: true, stdio: "ignore" }); c.unref(); return c.pid!; };
const alive = running;       // zombie-aware (see tests/fixtures/process-running.ts)

test("a stale or reused pid is never killed: an unrelated process group survives and the pid file is dropped", () => withHome(async (home) => {
  const other = stranger();
  try {
    writeFileSync(`${home}/run/ghost.pid`, String(other));                                   // an old pid file, no start time recorded: its command is `sleep`, not a fleet runner
    expect(await stopAgent("ghost", 300)).toBe(false); expect(alive(other)).toBe(true); expect(existsSync(`${home}/run/ghost.pid`)).toBe(false);
    writeFileSync(`${home}/run/ghost.pid`, String(other)); writeFileSync(`${home}/run/ghost.pid.start`, "Mon Jan  1 00:00:00 2001");   // a recorded start time that is not this process's
    expect(await stopAgent("ghost", 300)).toBe(false); expect(alive(other)).toBe(true);
    for (const bad of ["0", "1", "-5", "abc", String(process.pid)]) { writeFileSync(`${home}/run/ghost.pid`, bad); expect(await stopAgent("ghost", 100)).toBe(false); }
    expect(alive(other)).toBe(true);
  } finally { try { process.kill(-other, "SIGKILL"); } catch {} }
}));

test("an orphaned group is killed only when every member carries this run's token; otherwise it is left alone and the stop fails", () => withHome(async (home) => {
  const token = "tok" + Date.now().toString(36);
  const runner = spawn("sh", ["-c", `(trap '' TERM; exec sleep 300) & echo $! > ${home}/child.pid; wait`], { detached: true, stdio: "ignore", env: { ...process.env, FLEET_RUN_TOKEN: token } });
  runner.unref();
  for (let i = 0; i < 50 && !existsSync(`${home}/child.pid`); i++) await Bun.sleep(50);
  const child = Number(readFileSync(`${home}/child.pid`, "utf8"));
  try {
    writeFileSync(`${home}/run/orphan.pid`, String(runner.pid)); writeFileSync(`${home}/run/orphan.pid.start`, JSON.stringify({ start: processStart(runner.pid!), token }));
    process.kill(runner.pid!, "SIGKILL"); await Bun.sleep(200);                                // the leader dies; the child that ignores SIGTERM lives on in the group
    expect(alive(child)).toBe(true);
    await expect(stopAgent("orphan", 200, process.kill, () => false)).rejects.toThrow("owner cannot be verified");   // one member without the token: untouched
    expect(alive(child)).toBe(true); expect(existsSync(`${home}/run/orphan.pid`)).toBe(true);
    // Reading another process's environment is platform-specific (/proc, or ps -E on macOS) and not always permitted, so the reader is injected here:
    // the check that matters is that ownership comes from the run token and from nothing else.
    const seen: Array<[number, string]> = [];
    const tokenOf = (pid: number, t: string) => (seen.push([pid, t]), pid === child);
    expect(await stopAgent("orphan", 300, process.kill, tokenOf)).toBe(true); await Bun.sleep(100);
    expect(seen).toEqual([[child, token]]); expect(alive(child)).toBe(false);
  } finally { try { process.kill(child, "SIGKILL"); } catch {} }
}));

test("an unrelated orphaned group is never killed, even with a stale record: the stop fails and keeps the pid file", () => withHome(async (home) => {
  // a stranger's group whose leader died, a pid file naming that leader, and an old record with a start time earlier than the group
  const other = spawn("sh", ["-c", `(exec sleep 300) & wait`], { detached: true, stdio: "ignore" }); other.unref(); await Bun.sleep(150);
  try {
    process.kill(other.pid!, "SIGKILL"); await Bun.sleep(150);
    for (const record of [null, "Mon Jan  1 00:00:00 2001", JSON.stringify({ start: "Mon Jan  1 00:00:00 2001", token: "not-this-groups-token" })]) {
      writeFileSync(`${home}/run/ghost.pid`, String(other.pid));
      if (record) writeFileSync(`${home}/run/ghost.pid.start`, record); else rmSync(`${home}/run/ghost.pid.start`, { force: true });
      await expect(stopAgent("ghost", 200)).rejects.toThrow("owner cannot be verified");
      expect(existsSync(`${home}/run/ghost.pid`)).toBe(true);
    }
    expect(() => process.kill(-other.pid!, 0)).not.toThrow();           // the stranger's sleep is still running
  } finally { try { process.kill(-other.pid!, "SIGKILL"); } catch {} }
}));

test("when termination fails the stop throws, keeps the pid file, and a restart does not start a second copy", () => withHome(async (home) => {
  const runner = spawn("sh", ["-c", "sleep 300"], { detached: true, stdio: "ignore" }); runner.unref();
  try {
    writeFileSync(`${home}/run/stuck.pid`, String(runner.pid)); writeFileSync(`${home}/run/stuck.pid.start`, processStart(runner.pid!)!);
    const refused = () => { const e: any = new Error("operation not permitted"); e.code = "EPERM"; throw e; };
    await expect(stopAgent("stuck", 200, refused as any)).rejects.toThrow("could not stop stuck");
    expect(existsSync(`${home}/run/stuck.pid`)).toBe(true); expect(alive(runner.pid!)).toBe(true);
    const dir = mkdtempSync(`${tmpdir()}/agent-ops-w-`); let started = 0;
    const local: any = { name: "stuck", hubUrl: "http://hub.test", token: "t", harness: "claude", workdir: dir, permissions: "safe" };
    const out = await restartExistingOnDevice({ hubUrl: "http://hub.test", roots: [dir] }, { agentName: "stuck" }, local, true, { stop: (n) => stopAgent(n, 200, refused as any), start: () => (started++, 1), running: () => 1 });
    expect(out.status).toBe("failed"); expect(out.message).toContain("not starting a second copy"); expect(started).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  } finally { try { process.kill(-runner.pid!, "SIGKILL"); } catch {} }
}));

test("redaction covers multi-word quoted values, whole Authorization headers and cookies", () => {
  const out = redactLog([
    'password="correct horse battery staple"', "passphrase='open sesame please now'", "Authorization: Token my-secret-token-123456",
    "Authorization: Digest username=bob, response=abcdef0123456789", "Cookie: sid=abc123def456; theme=dark", "Set-Cookie: sessionid=zzz999yyy888; Path=/",
    '{"api_key": "two words here", "name": "kept"}', "session_id=9f8e7d6c5b4a", "tokens counted: 5",
  ].join("\n"));
  for (const leaked of ["correct", "horse", "staple", "open sesame", "my-secret-token-123456", "abcdef0123456789", "abc123def456", "zzz999yyy888", "two words here", "9f8e7d6c5b4a"]) expect(out).not.toContain(leaked);
  expect(out).toContain('"name": "kept"'); expect(out).toContain("tokens counted: 5");
});

test("the log cap counts UTF-8 bytes and never cuts a character", () => {
  const t = tailLines("界".repeat(70_000));
  expect(Buffer.byteLength(t.text, "utf8")).toBeLessThanOrEqual(64 * 1024); expect(t.text).not.toContain("\uFFFD"); expect(t.truncated).toBe(true);
  const mixed = tailLines(Array.from({ length: 150 }, (_, i) => `日本語のログ行 ${i} ` + "é".repeat(600)).join("\n"));
  expect(Buffer.byteLength(mixed.text, "utf8")).toBeLessThanOrEqual(64 * 1024); expect(mixed.text).not.toContain("\uFFFD");
});

test("the restart journal is written atomically and an unreadable journal stops the command instead of repeating it", async () => {
  const dir = mkdtempSync(`${tmpdir()}/agent-ops-journal-`), file = `${dir}/completed.json`;
  let runs = 0; const act = async () => { runs++; return { status: "done" as const, message: "ok" }; };
  await runOnce(file, "req-1", act); expect(runs).toBe(1);
  expect(readdirSync(dir)).toEqual(["completed.json"]);                       // no temp file left behind
  writeFileSync(file, '{"req-1":{"status":"done","mess');                   // a write interrupted by a crash
  await expect(runOnce(file, "req-1", act)).rejects.toThrow("restart journal");
  await expect(runOnce(file, "req-2", act)).rejects.toThrow("unreadable");
  expect(runs).toBe(1);                                                       // nothing ran again
  for (const bad of ["[]", "null", '"text"']) { writeFileSync(file, bad); await expect(runOnce(file, "req-3", act)).rejects.toThrow("unreadable"); }
  expect(runs).toBe(1);
  rmSync(file); expect((await runOnce(file, "req-9", act)).replayed).toBe(false); expect(runs).toBe(2);     // a missing journal is a fresh start
  rmSync(dir, { recursive: true, force: true });
});
