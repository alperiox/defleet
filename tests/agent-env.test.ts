import { expect, afterAll } from "bun:test";
import { test } from "./slow";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_SCOPED_ENV, helperEnv, type AgentConfig } from "../cli/fleet";

// AGEN-123: a fleet agent's own shell carries FLEET_MODEL and friends. Starting another agent from it must not hand
// those over, or an agent whose config has no model (antigravity, custom) gets the caller's --model and fails its check.

const homes: string[] = [];
afterAll(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

const cfg = (over: Partial<AgentConfig> = {}): AgentConfig => ({
  name: "agy-1", hubUrl: "http://hub:8787", token: "tok", harness: "antigravity", workdir: tmpdir(), permissions: "safe", ...over,
});

const CALLER_ENV = {
  FLEET_MODEL: "opencode-go/deepseek-v4.1-flash", FLEET_PROVIDER: "opencode-go", FLEET_SESSION_ID: "caller-session",
  FLEET_PROJECT: "caller-project", FLEET_BRANCH: "caller/branch", FLEET_BASE: "main",
  FLEET_RUN_CMD: "caller {prompt}", FLEET_RESUME_CMD: "caller {session} {prompt}",
} as const;

/** Sets the given variables for one call and restores every one of them afterwards, even on failure. */
function withEnv(vars: Record<string, string>, fn: () => void) {
  const before = new Map(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { fn(); } finally {
    for (const [k, v] of before) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test("an agent whose config has no model does not inherit the caller's model, provider or session", () => {
  withEnv(CALLER_ENV, () => {
    const env = helperEnv(cfg());                                   // antigravity saves no model, provider or session
    for (const k of AGENT_SCOPED_ENV) expect(env[k]).toBeUndefined();
    expect(env.FLEET_HARNESS).toBe("antigravity");                  // the variables this agent does have are still set
    expect(env.FLEET_URL).toBe("http://hub:8787");
    expect(env.PATH).toBeTruthy();                                  // everything else is passed through untouched
  });
});

test("an agent that does configure these gets its own values, not the caller's", () => {
  withEnv(CALLER_ENV, () => {
    const env = helperEnv(cfg({
      model: "openai/gpt-5.6", provider: "openai", session: "ses-own", project: "proj", branch: "proj/branch", base: "origin/main",
      runCmd: "own {prompt}", resumeCmd: "own {session} {prompt}",
    }));
    expect(env.FLEET_MODEL).toBe("openai/gpt-5.6");
    expect(env.FLEET_PROVIDER).toBe("openai");
    expect(env.FLEET_SESSION_ID).toBe("ses-own");
    expect(env.FLEET_PROJECT).toBe("proj");
    expect(env.FLEET_BRANCH).toBe("proj/branch");
    expect(env.FLEET_BASE).toBe("origin/main");
    expect(env.FLEET_RUN_CMD).toBe("own {prompt}");
    expect(env.FLEET_RESUME_CMD).toBe("own {session} {prompt}");
  });
});

test("fleet run reaches the helper without the caller's FLEET_MODEL, and with the agent's own when it has one", async () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-agent-env-"));
  homes.push(home);
  mkdirSync(join(home, "agents"), { recursive: true });
  const capture = join(home, "captured.json");
  // Stands in for $FLEET_HOME/helper.ts (the real helper path): records its env and exits. AGEN-141: the runner now hands its helper an allow-listed
  // environment, so an arbitrary test variable such as CAPTURE no longer reaches it; the capture path is written into the stub's source instead.
  const stub = join(home, "helper.ts");
  writeFileSync(stub, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(capture)}, JSON.stringify(process.env));\n`);

  const run = (agent: AgentConfig) => {
    writeFileSync(join(home, "agents", `${agent.name}.json`), JSON.stringify(agent));
    rmSync(capture, { force: true });
    const p = Bun.spawnSync([process.execPath, "run", "cli/fleet.ts", "run", agent.name], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, ...CALLER_ENV, FLEET_HOME: home },
    });
    expect(p.exitCode).toBe(0);
    return JSON.parse(readFileSync(capture, "utf8")) as Record<string, string>;
  };

  const noModel = run(cfg({ name: "agy-no-model" }));
  for (const k of Object.keys(CALLER_ENV)) expect(noModel[k]).toBeUndefined();
  expect(noModel.FLEET_HARNESS).toBe("antigravity");               // no FLEET_MODEL means the helper passes no --model

  const withModel = run(cfg({ name: "agy-with-model", model: "google/gemini-3-pro", provider: "google" }));
  expect(withModel.FLEET_MODEL).toBe("google/gemini-3-pro");
  expect(withModel.FLEET_PROVIDER).toBe("google");
});
