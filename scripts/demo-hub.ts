// Shared throwaway demo hub and fixture builders for scripts/record-demo.ts and scripts/make-site-shots.ts.
// Uses only made-up names, hosts, and data; never real workspaces, hosts, or credentials.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createApp } from "../src/app";
import { gitRun } from "../src/git";
import { syncMirrorCheckout, type MirrorClient } from "../shared/mirror";

export const DEMO_HUMAN = "demo-human";
export const DEMO_OWNER = "alex";

const GB = 1024 ** 3;

export const demoHtml = (title: string, body: string, chart = false) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>html,body{margin:0;padding:22px;background:#fff;color:#111;font:15px/1.5 system-ui,sans-serif}h1{font-size:22px;margin:0 0 8px}.sub{color:#555;margin:0 0 18px}table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #e5e5e5;padding:7px 6px;text-align:left}th{font-size:11px;text-transform:uppercase;letter-spacing:.08em;color:#666}.ok{color:#0a7a2f;font-weight:600}canvas{border:1px solid #ddd;border-radius:6px;margin-top:12px}</style></head>
<body><h1>${title}</h1><p class="sub">${body}</p>
<table><thead><tr><th>Check</th><th>Result</th></tr></thead><tbody>
<tr><td>Availability search</td><td class="ok">pass</td></tr>
<tr><td>Booking + double-booking rejection</td><td class="ok">pass</td></tr>
<tr><td>Median round trip</td><td>88 ms</td></tr>
</tbody></table>
${chart ? `<canvas id="c" width="420" height="150"></canvas><script>
const x=document.getElementById('c').getContext('2d');
[60,95,72,110,88].forEach((v,i)=>{x.fillStyle='#1f6feb';x.fillRect(24+i*78,150-v,54,v);});
</script>` : ""}
</body></html>`;

export const REPORT_HTML = demoHtml("Booking demo — verification report", "Five checks against the demo booking service, run on a clean database.", true);
export const NOTES_HTML = demoHtml("Release notes — booking demo", "What changed, what to check, and what is still open.");

export interface DemoHubOptions {
  notifyTaskDone?: boolean;
  problemCause?: { errorLine: string; cause: string; failedTurns?: number };
  voiceUrl?: string;
}

export function createDemoHub(opts: DemoHubOptions = {}) {
  const work = mkdtempSync(join(tmpdir(), "fleet-demo-"));
  const dataDir = join(work, "data");
  mkdirSync(dataDir, { recursive: true });
  const f = createApp(join(dataDir, "hub.db"), DEMO_HUMAN, {
    dataDir,
    hubOwner: DEMO_OWNER,
    health: {
      services: [
        { id: "stt", label: "Speech-to-text (:18114)", kind: "http", url: "http://stt.test/health" },
        { id: "tts", label: "Text-to-speech (:18116)", kind: "http", url: "http://tts.test/health" },
      ],
      disk: async () => ({ total: 500 * GB, free: 330 * GB }),
      quickCheck: () => "ok",
      fetch: (async () => new Response("", { status: 200 })) as any,
      run: async () => true,
    },
    voice: { url: opts.voiceUrl ?? "http://voice.test/transcribe", kind: "mlx", fetch: async () => Response.json({ text: "ok" }) },
  });
  const { hub, store } = f;
  if (opts.notifyTaskDone !== undefined) store.setPushSettings({ notifyTaskDone: opts.notifyTaskDone });

  const defaultWs = store.defaultWorkspace();
  const sandbox = hub.createWorkspace("Sandbox");
  store.ensureProject("kapi", defaultWs.id);
  store.ensureProject("upstream-demo", defaultWs.id);
  store.ensureProject("old-site", sandbox.id);

  const device = store.addDevice("studio-mac");
  const claudeMade = store.addAgent({ name: "claude-laptop", owner: DEMO_OWNER, device: "studio-mac", skills: [], deviceId: device.id });
  const opencodeMade = store.addAgent({ name: "opencode-mac", owner: DEMO_OWNER, device: "studio-mac", skills: [], deviceId: device.id });
  const syncerMade = store.addAgent({ name: "sync-bot", owner: DEMO_OWNER, device: "laptop", skills: [] });
  const claudeAgent = store.agentById(claudeMade.id)!;
  const opencodeAgent = store.agentById(opencodeMade.id)!;

  const problem = opts.problemCause ?? {
    errorLine: "API Error 400: Credit balance is too low to access the API",
    cause: "out-of-credit",
    failedTurns: 4,
  };
  const reportDevice = () => {
    store.touchAgent(claudeMade.id);
    store.touchAgent(opencodeMade.id);
    store.touchDevice(device.id, {
      canManage: true,
      agentsAt: Date.now(),
      agents: [
        { name: "claude-laptop", running: true, lastActivity: Date.now(), errorLine: null, cause: null, failedTurns: 0 },
        { name: "opencode-mac", running: true, lastActivity: Date.now() - 90_000, errorLine: problem.errorLine, cause: problem.cause, failedTurns: problem.failedTurns ?? 4 },
      ],
    });
  };
  reportDevice();

  // A skill with a version history. Scope must be "all" or real workspace ids.
  const skill = store.proposeSkill(
    { name: "release-notes", description: "Write a reviewable release summary", body: "# Release notes\n\nGroup changes by user impact. Link each change to its task.", owner: "human", scope: "all" },
    "human",
  );
  store.changeSkill(skill.id, "publish", {}, "human");
  store.changeSkill(skill.id, "edit", { body: "# Release notes\n\nGroup changes by user impact. Link each change to its task.\n\n## Breaking changes\n\nCall them out first." }, "human");

  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: f.app.fetch });
  const base = `http://127.0.0.1:${server.port}`;

  async function uploadArtifact(name: string, body: string, token = claudeMade.token) {
    const r = await fetch(`${base}/agent/artifacts?name=${encodeURIComponent(name)}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`upload ${name}: ${r.status} ${text.slice(0, 200)}`);
    const parsed = JSON.parse(text);
    if (!parsed.id) throw new Error(`upload ${name}: no id`);
    return parsed.id as string;
  }

  async function seedMirror(mirrorOpts: { withMrAndDirty?: boolean; displayUpstream?: string } = {}) {
    const root = mkdtempSync(join(tmpdir(), "demo-mirror-"));
    const source = join(root, "upstream"), checkout = join(root, "checkout");
    try {
      await gitRun(root, "init", "-b", "main", source);
      const commit = async (file: string, contents: string) => {
        writeFileSync(join(source, file), contents);
        await gitRun(source, "add", file);
        await gitRun(source, "-c", "user.name=Demo", "-c", "user.email=demo@localhost", "commit", "-m", file);
        return gitRun(source, "rev-parse", "HEAD");
      };
      const baseSha = await commit("README.md", "# Demo booking service\n");
      await gitRun(root, "clone", pathToFileURL(source).href, checkout);
      const feat = await commit("search.ts", "export const search = true;\n");
      await gitRun(source, "branch", "payments-v2", feat);
      if (mirrorOpts.withMrAndDirty) {
        const mr = await commit("docs.md", "API changelog\n");
        await gitRun(source, "update-ref", "refs/merge-requests/7/head", mr);
        const dirty = await commit(".env.production", "API_KEY='supersecretvalue123456'\n");
        await gitRun(source, "branch", "legacy-env", dirty);
        const cur = await gitRun(source, "rev-parse", "refs/heads/main");
        await gitRun(source, "update-ref", "refs/heads/main", baseSha, cur);
      }
      await f.app.request("/api/projects/upstream-demo/mirror", {
        method: "PUT", headers: { Authorization: `Bearer ${DEMO_HUMAN}`, "content-type": "application/json" },
        body: JSON.stringify({ upstream: pathToFileURL(source).href, syncAgentId: syncerMade.id }),
      });
      const client: MirrorClient = { hubUrl: base, token: syncerMade.token, kind: "agent" };
      await syncMirrorCheckout(client, "upstream-demo", checkout);
      // Never leak a local /var/folders path in public media: replace upstream label with a made-up URL,
      // then re-record the sync timestamp (setProjectMirror clears lastSyncedAt when upstream changes).
      const displayUrl = mirrorOpts.displayUpstream ?? "https://git.example/acme/booking-service.git";
      store.setProjectMirror("upstream-demo", displayUrl, syncerMade.id);
      const syncedSha = await gitRun(checkout, "rev-parse", "HEAD");
      store.recordMirrorSync({ project: "upstream-demo", actor: "human", branch: "main", sha: syncedSha, result: "advanced", at: Date.now() });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  const cleanup = () => {
    server.stop(true);
    store.db.close();
    rmSync(work, { recursive: true, force: true });
  };

  return {
    f, hub, store, server, base,
    defaultWs, sandbox, device,
    claudeMade, opencodeMade, syncerMade,
    claudeAgent, opencodeAgent,
    skill,
    reportDevice, uploadArtifact, seedMirror, cleanup,
  };
}
