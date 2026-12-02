// AGEN-141: a runner is started with its own environment, never the caller's. `fleet update/restart` run inside an agent session
// (opencode, claude, codex ...) used to pass that session's FLEET_MODEL, FLEET_HARNESS, FLEET_TOKEN and OPENCODE_* to every runner it restarted.
import { test, expect } from "bun:test";
import { runnerEnv, hubRunnerEnv, helperEnv, agentSessionWarning, type AgentConfig } from "../cli/fleet";

// What an agent session leaks (values are fake; the point is that none of them may reach another runner).
const LEAKED: Record<string, string> = {
  FLEET_MODEL: "opencode-go/glm-5.3-flash", FLEET_HARNESS: "opencode", FLEET_TOKEN: "leaked-agent-token", FLEET_URL: "https://leaked.example",
  FLEET_WORKDIR: "/leaked/workdir", FLEET_SESSION_ID: "leaked-session", FLEET_PROVIDER: "leaked-provider", FLEET_PROJECT: "leaked-project", FLEET_BRANCH: "leaked/branch", FLEET_BASE: "leaked-base",
  FLEET_HELPER: "/leaked/helper.ts", FLEET_STATE_DIR: "/leaked/state", FLEET_EXTRA_ARGS: "--leaked", FLEET_RUN_CMD: "leaked run", FLEET_RESUME_CMD: "leaked resume", FLEET_RUN_TOKEN: "leaked-run-token",
  OPENCODE_SESSION_ID: "ses_leaked", OPENCODE_TERMINAL: "1", OPENCODE_CLIENT: "cli", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_CONFIG_DIR: "/leaked/claude", CODEX_HOME: "/leaked/codex", CODEX_SANDBOX: "seatbelt",
  GH_TOKEN: "leaked-gh", GITHUB_TOKEN: "leaked-gh2", SOME_SERVICE_TOKEN: "leaked-svc",
};
const NEEDED: Record<string, string> = { HOME: "/Users/someone", PATH: "/usr/bin:/bin", USER: "someone", LOGNAME: "someone", SHELL: "/bin/zsh", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", TZ: "Europe/Istanbul", TMPDIR: "/tmp", TERM: "xterm-256color",
  HTTPS_PROXY: "http://proxy:3128", https_proxy: "http://proxy:3128", NO_PROXY: "localhost", SSH_AUTH_SOCK: "/tmp/agent.sock", XDG_CONFIG_HOME: "/Users/someone/.config", NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
  ANTHROPIC_API_KEY: "provider-key", FLEET_HOME: "/Users/someone/.fleet", FLEET_CLAUDE_HOME: "/Users/someone", FLEET_CODEX_HOME: "/Users/someone", FLEET_USAGE: "off", FLEET_UNTRUSTED: "quarantine", FLEET_SKIP_CHECK: "1", FLEET_AUTO_SEED: "0" };
const polluted = { ...NEEDED, ...LEAKED, UNRELATED_NOISE: "x" };

const cfg = (o: Partial<AgentConfig> = {}): AgentConfig => ({ name: "m4-codex", hubUrl: "https://hub.example", token: "own-token", harness: "codex", workdir: "/work/codex", permissions: "safe", ...o } as AgentConfig);

test("runnerEnv drops everything an agent session leaks and keeps what a process needs", () => {
  const env = runnerEnv(polluted);
  for (const k of Object.keys(LEAKED)) expect(env[k]).toBeUndefined();
  for (const [k, v] of Object.entries(NEEDED)) expect(env[k]).toBe(v);       // HOME, PATH, locale, proxy, certs, provider keys and the operator's machine switches survive
  expect(env.UNRELATED_NOISE).toBeUndefined();                                // an explicit allow-list: unknown variables do not pass
});
test("runnerEnv of a clean environment is that environment, and never throws on missing values", () => {
  expect(runnerEnv({ HOME: "/h", PATH: "/p" })).toEqual({ HOME: "/h", PATH: "/p" });
  expect(runnerEnv({})).toEqual({});
  expect(runnerEnv({ HOME: undefined, PATH: "/p" })).toEqual({ PATH: "/p" });
});
test("a provider key is not an agent identity: *_API_KEY passes, but not when it carries an agent prefix", () => {
  const env = runnerEnv({ OPENAI_API_KEY: "k1", ANTHROPIC_API_KEY: "k2", OPENCODE_API_KEY: "k3", CODEX_API_KEY: "k4", FLEET_API_KEY: "k5" });
  expect(env).toEqual({ OPENAI_API_KEY: "k1", ANTHROPIC_API_KEY: "k2" });
});

test("helperEnv for a runner with a model: its own config wins over a polluted environment", () => {
  const saved = { ...process.env }; Object.assign(process.env, polluted);
  try {
    const env = helperEnv(cfg({ model: "gpt-5.2-codex", harness: "codex" }));
    expect(env.FLEET_MODEL).toBe("gpt-5.2-codex"); expect(env.FLEET_HARNESS).toBe("codex"); expect(env.FLEET_TOKEN).toBe("own-token");
    expect(env.FLEET_URL).toBe("https://hub.example"); expect(env.FLEET_WORKDIR).toBe("/work/codex");
    for (const k of ["OPENCODE_SESSION_ID", "OPENCODE_TERMINAL", "OPENCODE_CLIENT", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_SANDBOX", "GH_TOKEN", "GITHUB_TOKEN", "SOME_SERVICE_TOKEN", "FLEET_PROVIDER", "FLEET_SESSION_ID", "FLEET_RUN_CMD", "FLEET_RESUME_CMD", "FLEET_PROJECT"]) expect(env[k]).toBeUndefined();
    expect(env.HOME).toBe("/Users/someone"); expect(env.PATH).toContain("/usr/bin");
  } finally { for (const k of Object.keys(polluted)) delete process.env[k]; Object.assign(process.env, saved); }
});
test("helperEnv for a runner with NO model configured starts without any FLEET_MODEL, whatever the caller had", () => {
  const saved = { ...process.env }; Object.assign(process.env, polluted);
  try {
    const env = helperEnv(cfg({ harness: "claude" }));
    expect(env.FLEET_MODEL).toBeUndefined(); expect(env.FLEET_PROVIDER).toBeUndefined(); expect(env.FLEET_HARNESS).toBe("claude"); expect(env.FLEET_TOKEN).toBe("own-token");
  } finally { for (const k of Object.keys(polluted)) delete process.env[k]; Object.assign(process.env, saved); }
});
test("helperEnv keeps the runner's own run token (orphan detection needs it) but not a caller's", () => {
  const saved = { ...process.env };
  try {
    process.env.FLEET_RUN_TOKEN = "this-runners-own";
    expect(helperEnv(cfg()).FLEET_RUN_TOKEN).toBe("this-runners-own");
    delete process.env.FLEET_RUN_TOKEN;
    expect(helperEnv(cfg()).FLEET_RUN_TOKEN).toBeUndefined();
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
});
for (const harness of ["claude", "codex", "opencode", "antigravity"] as const) test(`helperEnv under a polluted environment sets the ${harness} runner's own harness and token`, () => {
  const saved = { ...process.env }; Object.assign(process.env, polluted);
  try {
    const env = helperEnv(cfg({ harness }));
    expect(env.FLEET_HARNESS).toBe(harness); expect(env.FLEET_TOKEN).toBe("own-token"); expect(env.FLEET_MODEL).toBeUndefined();
  } finally { for (const k of Object.keys(polluted)) delete process.env[k]; Object.assign(process.env, saved); }
});

test("the hub's runner only loses what an agent session leaks: its own HUB_* settings, tokens and keys still pass", () => {
  const env = hubRunnerEnv({ ...polluted, HUB_HUMAN_TOKEN: "hub-human", HUB_HOST: "0.0.0.0", HUB_PORT: "8787", LIVEKIT_API_SECRET: "lk", OPENAI_API_KEY: "k", SOME_SERVICE_TOKEN: "svc", CUSTOM_OPERATOR_VAR: "keep" });
  for (const k of ["FLEET_MODEL", "FLEET_HARNESS", "FLEET_TOKEN", "FLEET_URL", "OPENCODE_SESSION_ID", "OPENCODE_TERMINAL", "CLAUDECODE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEX_SANDBOX"]) expect(env[k]).toBeUndefined();
  for (const k of ["HUB_HUMAN_TOKEN", "HUB_HOST", "HUB_PORT", "LIVEKIT_API_SECRET", "OPENAI_API_KEY", "SOME_SERVICE_TOKEN", "CUSTOM_OPERATOR_VAR", "HOME", "PATH", "FLEET_HOME"]) expect(env[k]).toBeDefined();
});

test("a warning line appears only when the command runs inside an agent session", () => {
  expect(agentSessionWarning({ HOME: "/h", PATH: "/p" })).toBeNull();
  expect(agentSessionWarning({ FLEET_HOME: "/h" })).toBeNull();                      // an operator's machine switch is not a session
  for (const env of [{ FLEET_TOKEN: "tok-SECRET-9f3" }, { FLEET_HARNESS: "opencode-SECRET-9f3" }, { FLEET_MODEL: "model-SECRET-9f3" }, { OPENCODE_SESSION_ID: "ses-SECRET-9f3" }, { CLAUDECODE: "val-SECRET-9f3" }, { CODEX_SANDBOX: "box-SECRET-9f3" }]) {
    const w = agentSessionWarning(env);
    expect(w).toContain("agent session"); expect(w).toContain("ignored"); expect(w!.split("\n")).toHaveLength(1);
    expect(w).not.toContain(Object.values(env)[0] as string);                        // never prints a value
  }
});

// End to end: a real `fleet start` from a polluted shell starts a real runner, which starts a stand-in helper that records its environment.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("a runner started by `fleet start` from inside an agent session gets only its own settings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-env-")), home = join(dir, "home");
  mkdirSync(join(home, "agents"), { recursive: true });
  writeFileSync(join(home, "agents", "e2e.json"), JSON.stringify({ name: "e2e", hubUrl: "http://127.0.0.1:9", token: "own-token-e2e", harness: "codex", workdir: dir, permissions: "safe" }));
  const dump = join(dir, "env.json"), stub = join(home, "helper.ts");        // the real helper path: no FLEET_HELPER override is passed or needed
  writeFileSync(stub, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env)); setInterval(() => {}, 1000);`);
  const fleet = join(import.meta.dir, "..", "cli", "fleet.ts");
  const base = { PATH: process.env.PATH!, HOME: dir, FLEET_HOME: home };
  const run = (args: string[], env: Record<string, string>) => Bun.spawnSync([process.execPath, fleet, ...args], { env, stdout: "pipe", stderr: "pipe" });
  try {
    const started = run(["start", "e2e"], { ...base, ...LEAKED, UNRELATED_NOISE: "x", FLEET_HOME: home });
    expect(started.exitCode).toBe(0);
    expect(started.stderr.toString()).toContain("agent session");                       // the one warning line
    expect(started.stderr.toString()).not.toContain("leaked-agent-token");
    for (let i = 0; i < 100 && !existsSync(dump); i++) await Bun.sleep(100);
    expect(existsSync(dump)).toBe(true);
    const env = JSON.parse(readFileSync(dump, "utf8"));
    for (const k of Object.keys(LEAKED)) if (!["FLEET_TOKEN", "FLEET_URL", "FLEET_HARNESS", "FLEET_WORKDIR", "FLEET_RUN_TOKEN", "FLEET_STATE_DIR", "FLEET_EXTRA_ARGS"].includes(k)) expect(env[k]).toBeUndefined();
    expect(env.FLEET_TOKEN).toBe("own-token-e2e"); expect(env.FLEET_URL).toBe("http://127.0.0.1:9"); expect(env.FLEET_HARNESS).toBe("codex"); expect(env.FLEET_WORKDIR).toBe(dir);
    expect(env.FLEET_MODEL).toBeUndefined(); expect(env.OPENCODE_SESSION_ID).toBeUndefined(); expect(env.UNRELATED_NOISE).toBeUndefined();
    expect(env.FLEET_RUN_TOKEN).toBeDefined(); expect(env.FLEET_RUN_TOKEN).not.toBe("leaked-run-token");
    expect(env.HOME).toBe(dir); expect(env.PATH).toContain(process.env.PATH!.split(":")[0]);
    // The runner process itself, as `ps` sees it, carries no leak either (macOS lists a process's environment with -E).
    const pid = readFileSync(join(home, "run", "e2e.pid"), "utf8").trim();
    const ps = Bun.spawnSync(["ps", "-Eww", "-o", "command=", "-p", pid]).stdout.toString();
    if (ps.includes("FLEET_HOME=")) for (const leaked of ["opencode-go/glm-5.3-flash", "leaked-agent-token", "OPENCODE_SESSION_ID=", "CLAUDECODE="]) expect(ps).not.toContain(leaked);
  } finally {
    run(["stop", "e2e"], base);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
