// AGEN-149: per-harness credentials reach their own runner, --pass-env persists 0600 locally,
// harness error lines are logged with secrets redacted, Health explains provider.no-route, and doctor flags opencode 1.x.
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runnerEnv, helperEnv, checkOpencodeVersion, readAgentLog, type AgentConfig } from "../cli/fleet";
import { harnessInfo } from "../shared/harnesses";
import { turnFailure, failureReason, processPending, type HelperConfig, type HelperIO } from "../helper/fleet-helper";
import { analyzeLog, factsFromLog } from "../shared/log-tools";
import { createApp } from "../src/app";

const ALL_KEYS: Record<string, string> = {
  ANTHROPIC_API_KEY: "sk-ant-secret-123456",
  ANTHROPIC_AUTH_TOKEN: "ant-auth-secret-123456",
  CLAUDE_CODE_OAUTH_TOKEN: "claude-oauth-secret-123456",
  OPENAI_API_KEY: "sk-openai-secret-123456",
  OPENCODE_API_KEY: "sk-opencode-secret-123456",
  GEMINI_API_KEY: "AIzaSyGeminiSecret1234567890",
  AWS_SECRET_ACCESS_KEY: "aws-unrelated-secret-123456",
  FLEET_TOKEN: "leaked-fleet-token",
  FLEET_MODEL: "leaked-fleet-model",
  FLEET_HARNESS: "leaked-fleet-harness",
  OPENCODE_SESSION_ID: "ses_leaked",
  CLAUDECODE: "1",
  CODEX_SANDBOX: "seatbelt",
  HOME: "/tmp/home",
  PATH: "/usr/bin:/bin",
};

const cfg = (o: Partial<AgentConfig> = {}): AgentConfig => ({
  name: "test-agent", hubUrl: "https://hub.example", token: "own-token",
  harness: "opencode", workdir: "/tmp/work", permissions: "safe", ...o,
});

test("each harness passes only its own documented credential variables and drops other harnesses, leaked FLEET_*, and AWS_SECRET_ACCESS_KEY", () => {
  expect(harnessInfo("claude").credentials).toContain("ANTHROPIC_API_KEY");
  expect(harnessInfo("claude").credentials).toContain("ANTHROPIC_AUTH_TOKEN");
  expect(harnessInfo("claude").credentials).toContain("CLAUDE_CODE_OAUTH_TOKEN");
  expect(harnessInfo("codex").credentials).toContain("OPENAI_API_KEY");
  expect(harnessInfo("opencode").credentials).toContain("OPENCODE_API_KEY");

  const oc = runnerEnv(ALL_KEYS, "opencode");
  expect(oc.OPENCODE_API_KEY).toBe(ALL_KEYS.OPENCODE_API_KEY);
  expect(oc.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  expect(oc.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  expect(oc.FLEET_TOKEN).toBeUndefined();

  const claude = runnerEnv(ALL_KEYS, "claude");
  expect(claude.ANTHROPIC_API_KEY).toBe(ALL_KEYS.ANTHROPIC_API_KEY);
  expect(claude.ANTHROPIC_AUTH_TOKEN).toBe(ALL_KEYS.ANTHROPIC_AUTH_TOKEN);
  expect(claude.CLAUDE_CODE_OAUTH_TOKEN).toBe(ALL_KEYS.CLAUDE_CODE_OAUTH_TOKEN);
  expect(claude.OPENAI_API_KEY).toBeUndefined();
  expect(claude.OPENCODE_API_KEY).toBeUndefined();
  expect(claude.AWS_SECRET_ACCESS_KEY).toBeUndefined();

  const codex = runnerEnv(ALL_KEYS, "codex");
  expect(codex.OPENAI_API_KEY).toBe(ALL_KEYS.OPENAI_API_KEY);
  expect(codex.ANTHROPIC_API_KEY).toBeUndefined();
  expect(codex.OPENCODE_API_KEY).toBeUndefined();

  const custom = runnerEnv(ALL_KEYS, "custom");
  expect(custom.OPENCODE_API_KEY).toBeUndefined();
  expect(custom.ANTHROPIC_API_KEY).toBeUndefined();
  expect(custom.OPENAI_API_KEY).toBeUndefined();
  expect(custom.AWS_SECRET_ACCESS_KEY).toBeUndefined();
});

test("helperEnv applies per-harness credentials and cfg.env (--pass-env) while preserving own FLEET_* identity", () => {
  const env = helperEnv(cfg({ harness: "custom", permissions: "open", env: { CUSTOM_API_TOKEN: "custom-secret-value" } }), ALL_KEYS);
  expect(env.CUSTOM_API_TOKEN).toBe("custom-secret-value");
  expect(env.FLEET_TOKEN).toBe("own-token");
  expect(env.FLEET_HARNESS).toBe("custom");
  expect(env.FLEET_MODEL).toBeUndefined();
  expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
});

test("--pass-env stores 0600 locally, survives start/restart, reaches the runner child, and refuses FLEET_* overrides", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-pass-env-")), home = join(dir, "home");
  mkdirSync(join(home, "agents"), { recursive: true });
  const fleet = join(import.meta.dir, "..", "cli", "fleet.ts");
  const base = { PATH: process.env.PATH!, HOME: dir, FLEET_HOME: home };
  const run = (args: string[], env: Record<string, string>) =>
    Bun.spawnSync([process.execPath, fleet, ...args], { env, stdout: "pipe", stderr: "pipe" });
  try {
    writeFileSync(join(home, "agents", "e2e.json"), JSON.stringify({
      name: "e2e", hubUrl: "http://127.0.0.1:9", token: "own-token-e2e", harness: "custom", workdir: dir, permissions: "open",
    }), { mode: 0o600 });
    const dump = join(dir, "env.json"), stub = join(home, "helper.ts");
    writeFileSync(stub, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env)); setInterval(() => {}, 1000);`);

    // Refuses FLEET_* in --pass-env
    const bad = run(["agent", "env", "e2e", "--pass-env", "FLEET_TOKEN"], { ...base, FLEET_TOKEN: "bad" });
    expect(bad.exitCode).not.toBe(0);

    // Stores CUSTOM_KEY in 0600 config without printing its value
    const setRes = run(["agent", "env", "e2e", "--pass-env", "CUSTOM_KEY"], { ...base, CUSTOM_KEY: "super-secret-xyz-999" });
    expect(setRes.exitCode).toBe(0);
    expect(setRes.stdout.toString() + setRes.stderr.toString()).not.toContain("super-secret-xyz-999");
    const cfgPath = join(home, "agents", "e2e.json");
    expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).env).toEqual({ CUSTOM_KEY: "super-secret-xyz-999" });

    // Start from a clean shell (without CUSTOM_KEY in caller env) -> child still receives CUSTOM_KEY
    const started = run(["start", "e2e"], { ...base, OPENCODE_API_KEY: "should-not-reach-custom" });
    expect(started.exitCode).toBe(0);
    for (let i = 0; i < 100 && !existsSync(dump); i++) await Bun.sleep(100);
    expect(existsSync(dump)).toBe(true);
    const childEnv = JSON.parse(readFileSync(dump, "utf8"));
    expect(childEnv.CUSTOM_KEY).toBe("super-secret-xyz-999");
    expect(childEnv.OPENCODE_API_KEY).toBeUndefined();
  } finally {
    run(["stop", "e2e"], base);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("turnFailure and processPending log harness error lines (opencode provider.no-route, claude auth error) with secrets redacted", async () => {
  const ocOut = JSON.stringify({ type: "error", error: { type: "provider.no-route", message: "Model unavailable: opencode-go/glm-5.3-flash" } });
  expect(turnFailure("opencode", ocOut)).toContain("provider.no-route");
  expect(turnFailure("opencode", ocOut)).toContain("Model unavailable: opencode-go/glm-5.3-flash");

  const logs: string[] = [];
  const hCfg: HelperConfig = {
    hubUrl: "https://hub.example", token: "tok", harness: "opencode", workdir: "/tmp",
    sessionId: "ses_1", model: "opencode-go/glm-5.3-flash", extraArgs: [],
    quarantineSessionId: "ses_q", sandboxDir: "/tmp/q", untrusted: "refuse",
    provider: "", stateDir: "/tmp/state", runCmd: "", resumeCmd: "",
  };
  let pulled = 0;
  const io: HelperIO = {
    pull: async () => (++pulled === 1
      ? { items: [{ type: "message", message: { id: 1, thread: "dm:human:a", from: "human", text: "hi" } }], ack: { msg: 1, task: 0, answers: [] } }
      : { items: [], ack: { msg: 1, task: 0, answers: [] } }),
    skills: async () => "",
    run: async () => ({ code: 1, stdout: ocOut, stderr: "Authorization: Bearer sk-secret-leak-123456", stopped: false, launched: true }),
    state: { started: () => true, markStarted: () => {} },
    log: (line) => logs.push(line),
  };
  const savedKey = process.env.OPENCODE_API_KEY;
  process.env.OPENCODE_API_KEY = "sk-opencode-live-secret-987654";
  try {
    expect(await processPending(hCfg, io)).toBe("failed");
  } finally {
    if (savedKey === undefined) delete process.env.OPENCODE_API_KEY;
    else process.env.OPENCODE_API_KEY = savedKey;
  }
  const joined = logs.join("\n");
  expect(joined).toContain("provider.no-route");
  expect(joined).toContain("Model unavailable: opencode-go/glm-5.3-flash");
  expect(joined).not.toContain("sk-secret-leak-123456");
  expect(joined).not.toContain("sk-opencode-live-secret-987654");

  const claudeErr = "API Error: authentication_error with key sk-ant-api03-secretvalue123456";
  expect(failureReason("claude", 1, "", claudeErr)).toContain("authentication_error");
});

test("exit-0 turns with stderr warnings succeed and never retry across claude, opencode, codex, antigravity, and custom", async () => {
  for (const harness of ["claude", "opencode", "codex", "antigravity", "custom"] as const) {
    const stdout = harness === "antigravity"
      ? JSON.stringify({ status: "SUCCESS", response: "ok", conversation_id: "00000000-0000-4000-8000-000000000001" })
      : "ok";
    expect(turnFailure(harness, stdout)).toBeNull();
    expect(failureReason(harness, 0, stdout, "ERROR: harmless stderr deprecation warning")).toBeNull();
    const logs: string[] = [];
    let pulled = 0;
    const hCfg: HelperConfig = {
      hubUrl: "https://hub.example", token: "tok", harness, workdir: "/tmp",
      sessionId: "00000000-0000-4000-8000-000000000001", model: "m", extraArgs: [],
      quarantineSessionId: "ses_q", sandboxDir: "/tmp/q", untrusted: "refuse",
      provider: "", stateDir: "/tmp/state", runCmd: "echo ok", resumeCmd: "",
    };
    const io: HelperIO = {
      pull: async () => (++pulled === 1
        ? { items: [{ type: "message", message: { id: 1, thread: "dm:human:a", from: "human", text: "hi" } }], ack: { msg: 1, task: 0, answers: [] } }
        : { items: [], ack: { msg: 1, task: 0, answers: [] } }),
      skills: async () => "",
      run: async () => ({ code: 0, stdout, stderr: "ERROR: harmless stderr warning", stopped: false, launched: true }),
      state: { started: () => true, markStarted: () => {} },
      log: (line) => logs.push(line),
    };
    expect(await processPending(hCfg, io)).toBe("ok");
    expect(logs.some((l) => l.includes("trusted turn ok"))).toBe(true);
    expect(logs.some((l) => l.includes("turn failed"))).toBe(false);
  }
});

test("--pass-env values with ordinary names (e.g. MY_VENDOR_CRED) are redacted in helper logs, readAgentLog, and factsFromLog", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-redact-pass-"));
  try {
    const val = "vendor-plain-value-987654";
    const hCfg: HelperConfig = {
      hubUrl: "https://hub.example", token: "tok", harness: "custom", workdir: dir,
      sessionId: "ses_1", model: "", extraArgs: [],
      quarantineSessionId: "ses_q", sandboxDir: "/tmp/q", untrusted: "refuse",
      provider: "", stateDir: "/tmp/state", runCmd: "echo fail", resumeCmd: "",
    };
    const logs: string[] = [];
    let pulled = 0;
    const io: HelperIO = {
      pull: async () => (++pulled === 1
        ? { items: [{ type: "message", message: { id: 1, thread: "dm:human:a", from: "human", text: "hi" } }], ack: { msg: 1, task: 0, answers: [] } }
        : { items: [], ack: { msg: 1, task: 0, answers: [] } }),
      skills: async () => "",
      run: async () => ({ code: 1, stdout: "", stderr: `ERROR: rejected MY_VENDOR_CRED ${val}`, stopped: false, launched: true }),
      state: { started: () => true, markStarted: () => {} },
      log: (line) => logs.push(line),
    };
    const savedPass = process.env.FLEET_PASS_ENV, savedVal = process.env.MY_VENDOR_CRED;
    process.env.FLEET_PASS_ENV = "MY_VENDOR_CRED";
    process.env.MY_VENDOR_CRED = val;
    try {
      expect(await processPending(hCfg, io)).toBe("failed");
    } finally {
      if (savedPass === undefined) delete process.env.FLEET_PASS_ENV; else process.env.FLEET_PASS_ENV = savedPass;
      if (savedVal === undefined) delete process.env.MY_VENDOR_CRED; else process.env.MY_VENDOR_CRED = savedVal;
    }
    expect(logs.join("\n")).not.toContain(val);
    expect(logs.join("\n")).toContain("[redacted]");

    // Even if a raw line with MY_VENDOR_CRED's value reached the log file, readAgentLog + factsFromLog redact it via cfg.env
    const logPath = join(dir, "e2e.log");
    writeFileSync(logPath, `ERROR: auth failed with ${val}\ntrusted turn failed (exit 1); will retry\n`);
    const localCfg = cfg({ name: "e2e", harness: "custom", env: { MY_VENDOR_CRED: val } });
    const tailed = readAgentLog("e2e", localCfg, "dev-tok", logPath);
    expect(tailed.text).not.toContain(val);
    expect(tailed.text).toContain("[redacted]");
    const facts = factsFromLog("e2e", tailed.text, true, Date.now());
    expect(facts.errorLine).not.toContain(val);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Health shows 'model unavailable: check the key or the model name' for provider.no-route", async () => {
  const errLine = `ERROR: provider.no-route: Model unavailable: opencode-go/glm-5.3-flash`;
  const log = ["trusted turn ok", errLine, "trusted turn failed (provider.no-route); will retry", errLine, "trusted turn failed (provider.no-route); will retry", errLine, "trusted turn failed (provider.no-route); will retry"].join("\n");
  const facts = factsFromLog("fresh-agent", log, true, Date.now());
  expect(facts.cause).toBe("failing-turns");
  expect(facts.errorLine).toContain("provider.no-route");

  const app = createApp(":memory:", "human", { hubOwner: "owner" });
  try {
    const a = app.store.addAgent({ name: "fresh-agent", owner: "owner", device: "dev", skills: [] });
    const d = app.store.addDevice("dev");
    app.store.setAgentDevice(a.id, "dev", d.id);
    app.store.touchAgent(a.id);
    app.store.touchDevice(d.id, {
      agentsAt: Date.now(),
      agents: [{ name: "fresh-agent", running: true, lastActivity: Date.now(), errorLine: facts.errorLine, cause: "failing-turns", failedTurns: 3 }],
    });
    const view = await app.hub.health!.view();
    const card = view.agents.find((i) => i.agent === "fresh-agent")!;
    expect(card.severity).toBe("bad");
    expect(card.detail).toContain("model unavailable: check the key or the model name");
  } finally {
    app.store.db.close();
    rmSync(app.hub.dataDir, { recursive: true, force: true });
  }
});

test("fleet doctor flags opencode 1.x and prints the v2 installer URL", () => {
  const v1 = checkOpencodeVersion("1.19.6");
  expect(v1.ok).toBe(false);
  expect(v1.message).toContain("https://opencode.ai/v2/install");

  const v2 = checkOpencodeVersion("2.4.3");
  expect(v2.ok).toBe(true);

  const bad = checkOpencodeVersion("unknown output");
  expect(bad.ok).toBe(false);
});

test("verify-fresh-install-model.sh exits non-zero when docker fails and masks the key", () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-model-gate-"));
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const keyFile = join(dir, "key.env");
  writeFileSync(keyFile, "OPENCODE_API_KEY=sk-opencode-stub-secret-999999\n");
  const stubDocker = join(bin, "docker");
  writeFileSync(stubDocker, "#!/bin/sh\necho 'FAIL with sk-opencode-stub-secret-999999'\nexit 1\n", { mode: 0o755 });
  const script = join(import.meta.dir, "..", "scripts", "verify-fresh-install-model.sh");
  const repo = join(import.meta.dir, "..");
  try {
    const res = Bun.spawnSync(["bash", script, repo, keyFile], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(res.exitCode).not.toBe(0);
    const out = res.stdout.toString() + res.stderr.toString();
    expect(out).toContain("<key>");
    expect(out).not.toContain("sk-opencode-stub-secret-999999");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
