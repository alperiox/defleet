import { presentationDetails } from "./present";
import { linkCheck, classifyLink as classifySafe } from "./linkcheck";
import { viewableHtml } from "./artifacts";
import { deleteWorkspace, purgeWorkspace, restoreWorkspace, workspaceDeletePreview } from "./workspace-lifecycle";
import { configureMirror, syncMirror } from "./mirrors";
import { exportSkill } from "./skills";
import type {VoiceActions} from "./voice-actions";
import {VoiceError,type VoiceAgent} from "./voice-agent";
import type { Hono } from "hono";
import { diskState, diskPolicy, type DiskState } from "./disk";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tokenMatches } from "./auth";
import { streamTickets, uiCsp, type SecurityOptions } from "./security";
import { streamSSE } from "hono/streaming";
import { installInstructions, validName } from "../cli/fleet";
import { hubOrigin } from "./public-url";
import { effectivePolicy, parseOverride, DEFAULT_POLICY } from "../shared/session-policy";
import { listRepos, integrate, gitRun, ensureRepo, seedPreview, seedFromBranch } from "./git";
import { RESERVED_NAMES, workspaceOfRoom, type Hub } from "./hub";
import { deviceRequestsView, devicesView } from "./devices";
import { sanitizePushSubscription, type Store } from "./store";
import {
  loadOrCreateVapidKeys,
  DEFAULT_PUSH_SETTINGS,
  sendWebPush,
  validatePushEndpoint,
  validateAndApplyPushSettingsPatch,
  getVapidContact
} from "./push";

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;


// A chat window keeps the latest messages of EVERY thread. A global slice(-N) drops whole threads whose last message is older
// than the newest N overall, which left those chats blank (AGEN-89). `truncated` lists the threads with older history.
// A chat window (AGEN-89, AGEN-99). For the human's chats (room and DMs) it is everything since the human's last message plus at least
// CONTEXT messages before it, never fewer than `floor` messages, and within a message and character budget. A chatty agent's replies are
// 1-2 k characters each, so a window sized only by characters hid the human's own last message behind "Load older"; one anchored on the
// human's message cannot. Threads with no activity for QUIET_MS get the small window: the payload budget is paid by the active chats.
// The window is always a contiguous suffix: once a thread drops one message it drops everything older, so the /api/thread cursor never skips one.
export interface WindowRule { messages: number; chars: number; floor: number; context: number; quietMessages: number; quietChars: number; quietFloor: number }
const QUIET_MS = 3 * 86_400_000;
const lastPerThread = <T extends { thread: string; text: string; from: string; createdAt: number }>(msgs: T[], rule: WindowRule, now = Date.now()) => {
  // pass 1, newest first: per thread, how many messages are newer than the human's last one, and when the thread last moved
  const humanPos = new Map<string, number>(), newestAt = new Map<string, number>(), counted = new Map<string, number>();
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i], n = counted.get(m.thread) ?? 0;
    if (n === 0) newestAt.set(m.thread, m.createdAt);
    if (!humanPos.has(m.thread) && m.from === "human") humanPos.set(m.thread, n);
    counted.set(m.thread, n + 1);
  }
  const limit = (t: string) => {
    const quiet = now - (newestAt.get(t) ?? 0) > QUIET_MS, pos = humanPos.get(t);
    // since the human's last message plus the messages before it; never less than the small window every thread has had since AGEN-89
    const wanted = Math.max(rule.context > 0 && pos !== undefined ? pos + 1 + rule.context : 0, rule.quietMessages);
    return quiet
      ? { floor: rule.quietFloor, messages: rule.quietMessages, chars: rule.quietChars, wanted: rule.quietMessages }
      : { floor: rule.floor, messages: rule.messages, chars: rule.chars, wanted };
  };
  // pass 2, newest first: keep while inside the window
  const seen = new Map<string, number>(), chars = new Map<string, number>(), closed = new Set<string>(), kept: T[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i], n = seen.get(m.thread) ?? 0, used = chars.get(m.thread) ?? 0, l = limit(m.thread);
    const inFloor = n < l.floor;
    const inWindow = n < l.messages && used + m.text.length <= l.chars && n < Math.max(l.wanted, l.floor);
    if (!closed.has(m.thread) && (inFloor || inWindow)) { kept.push(m); chars.set(m.thread, used + m.text.length); }
    else closed.add(m.thread);
    seen.set(m.thread, n + 1);
  }
  const keptCount = new Map<string, number>();
  for (const m of kept) keptCount.set(m.thread, (keptCount.get(m.thread) ?? 0) + 1);
  return { kept: kept.reverse(), truncated: [...seen].filter(([t, n]) => n > (keptCount.get(t) ?? 0)).map(([t]) => t) };
};
// Message bodies longer than this are cut in the state copy and in thread pages; GET /api/message/:id serves the full text.
// lastPerThread always keeps the newest MIN_PER_THREAD messages of a thread, so without this three huge messages in one chat
// would put their full text into every /api/state (AGEN-90).
const BODY_MAX = 10_000;
const cutBody = <T extends { text: string }>(m: T): T & { textTruncated?: true; textLength?: number } =>
  m.text.length > BODY_MAX ? { ...m, text: m.text.slice(0, BODY_MAX), textTruncated: true, textLength: m.text.length } : m;
// Active human chats: since the human's last message plus 10 before it, at least 12, at most 80 (room) / 60 (DMs) messages and 40 k / 30 k characters.
// Quiet threads (3 days without a message) and agent-to-agent DMs (read-only) keep the small AGEN-89 window.
// The character budget is a SOFT cap: the floor of 12 messages is always kept, so a chat of 5,000-character replies holds 12 x 5,000 = 60,000 characters (each
// body is cut at BODY_MAX, 10,000, so 12 x 10,000 at worst). With every chat active and chatty the state can therefore exceed the budget (see docs/operations.md).
const THREAD_CAP: Record<"room" | "dms" | "agentDms", WindowRule> = {
  room: { messages: 80, chars: 40_000, floor: 12, context: 10, quietMessages: 40, quietChars: 12_000, quietFloor: 3 },
  dms: { messages: 60, chars: 30_000, floor: 12, context: 10, quietMessages: 25, quietChars: 6_000, quietFloor: 3 },
  agentDms: { messages: 12, chars: 2_000, floor: 3, context: 0, quietMessages: 12, quietChars: 2_000, quietFloor: 3 },
};

// ---- AGEN-102: mermaid and KaTeX, served by the hub itself ----
// The Content-Security-Policy stays as it is (script-src 'self', font-src 'self', no external host): the libraries come from node_modules through a small
// whitelist, at versioned paths that never change content, so they can be cached forever. They are imported by the page only when a message needs them.
const VENDOR_FILES: Record<string, { dir: string; allow: RegExp }> = {
  mermaid: { dir: "mermaid/dist", allow: /^(mermaid\.esm\.min\.mjs|chunks\/mermaid\.esm\.min\/[\w.-]+(?:\/[\w.-]+)*\.mjs)$/ },
  katex: { dir: "katex/dist", allow: /^(katex\.mjs|katex\.min\.css|fonts\/[\w.-]+\.(?:woff2|woff|ttf))$/ },
};
const VENDOR_TYPES: Record<string, string> = { mjs: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf" };
const vendorVersions = (): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const pkg of Object.keys(VENDOR_FILES)) { try { out[pkg] = JSON.parse(readFileSync(new URL(`../node_modules/${pkg}/package.json`, import.meta.url), "utf8")).version; } catch { /* not installed */ } }
  return out;
};
function mountVendor(app: Hono) {
  const versions = vendorVersions();
  app.get("/vendor/versions.json", (c) => { c.header("Cache-Control", "no-store"); return c.json(versions); });
  app.get("/vendor/:pkg/:version/*", async (c) => {
    const pkg = c.req.param("pkg"), rule = VENDOR_FILES[pkg];
    const rel = c.req.path.split("/").slice(4).join("/");
    if (!rule || !versions[pkg] || c.req.param("version") !== versions[pkg] || rel.includes("..") || !rule.allow.test(rel)) return c.json({ error: "not found" }, 404);
    const file = Bun.file(new URL(`../node_modules/${rule.dir}/${rel}`, import.meta.url));
    if (!(await file.exists())) return c.json({ error: "not found" }, 404);
    return new Response(file, { headers: { "content-type": VENDOR_TYPES[rel.split(".").pop()!] ?? "application/octet-stream", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" } });
  });
}

export function mountApi(app: Hono, hub: Hub, store: Store, humanToken: string, signedUrl: (id: string) => string = () => "", dataDir = "", security: SecurityOptions = {}, publicUrl = "", storage:()=>DiskState=()=>diskState(dataDir,store.dbPath),voiceAgent?:VoiceAgent,voiceServiceAuthorize?:(request:Request,remoteAddress?:string)=>boolean,voiceActions?:VoiceActions,voiceUrl?:string): void {
  const tickets = streamTickets(security.now);
  app.use("/api/*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const given = header.startsWith("Bearer ") ? header.slice(7) : security.allowQueryToken ? (c.req.query("token") ?? "") : "";
    const human = tokenMatches(given, humanToken);
    if (!human && (c.req.path === "/api/skills" || c.req.path.startsWith("/api/skills/"))) {
      return c.json({ error: "Skills management requires a human token." }, store.agentByToken(given) ? 403 : 401);
    }
    if (!human && /^\/api\/workspaces\/(?:deleted$|[^/]+(?:\/(?:delete-preview|restore|purge))?$)/.test(c.req.path)) {
      return c.json({ error: "Workspace lifecycle requires a human token." }, store.agentByToken(given) ? 403 : 401);
    }
    const ticket = c.req.path === "/api/events" && c.req.method === "GET" ? c.req.query("ticket") : undefined;
    if (!human && !voiceServiceAuthorize?.(c.req.raw,(c.env as any)?.remoteAddress) && !(ticket && tickets.consume(ticket))) return c.json({ error: "unauthorized" }, 401);
    await next();
  });

  app.get('/voice-lk-audio-gate.js',()=>new Response(Bun.file(new URL('../ui/voice-lk-audio-gate.js',import.meta.url)),{headers:{'content-type':'application/javascript'}}));
  app.get('/voice-live-state.js',()=>new Response(Bun.file(new URL('../ui/voice-live-state.js',import.meta.url)),{headers:{'content-type':'application/javascript'}}));
  app.get('/voice-playback.js',()=>new Response(Bun.file(new URL('../ui/voice-playback.js',import.meta.url)),{headers:{'content-type':'application/javascript'}}));
  app.get('/voice-live.js',async c=>{
    const build=await Bun.build({entrypoints:[new URL('../ui/voice-live.ts',import.meta.url).pathname],target:'browser',minify:true});
    if(!build.success)return c.text('Live voice bundle unavailable',503);
    return c.body(await build.outputs[0]!.text(),200,{'content-type':'application/javascript','cache-control':'no-store'});
  });
  app.get('/voice-actions.js',()=>new Response(Bun.file(new URL('../ui/voice-actions.js',import.meta.url)),{headers:{'content-type':'application/javascript'}}));
  if(voiceActions)for(const decision of ['approve','cancel'] as const)app.post('/api/voice/actions/:id/'+decision,async c=>{if(!tokenMatches(c.req.header('authorization')?.replace(/^Bearer /,'')??'',humanToken))return c.json({error:'unauthorized'},401);try{return c.json(voiceActions.decide(c.req.param('id')!,decision,await c.req.json()));}catch(e){const v=e instanceof VoiceError?e:new VoiceError('Invalid action request',400);return c.json({error:v.message},v.status as any);}});
  if(voiceAgent){
    app.post('/api/voice/turn',async c=>{try{return c.json(await voiceAgent.turn(await c.req.json(),c.req.raw.signal));}catch(e){const v=e instanceof VoiceError?e:new VoiceError('Invalid voice request',400);return c.json({error:v.message},v.status as any);}});
    app.get('/api/voice/sessions',c=>c.json({sessions:voiceAgent.list()}));
    app.get('/api/voice/sessions/:id',c=>{try{return c.json(voiceAgent.get(c.req.param('id')));}catch{return c.json({error:'Session not found'},404);}});
    app.delete('/api/voice/sessions/:id',c=>{voiceAgent.delete(c.req.param('id'));return c.json({ok:true});});
    app.delete('/api/voice/sessions',c=>{voiceAgent.delete();return c.json({ok:true});});
  }

  // The harness table is shared with the browser, so the Devices page offers exactly what the CLI and hub accept.
  app.get("/harnesses.js", async (c) =>
    c.body(new Bun.Transpiler({ loader: "ts" }).transformSync(await Bun.file(new URL("../shared/harnesses.ts", import.meta.url)).text()), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  app.get("/mention.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/mention.js", import.meta.url)).text(), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  app.get("/markdown.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/markdown.js", import.meta.url)).text(), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  // The keyboard table and parser are shared with tests, so the page loads them as a module rather than inlining them.
  app.get("/keys.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/keys.js", import.meta.url)).text(), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  // The palette ranking, command parser and keymap storage are shared with tests the same way.
  app.get("/thread-run.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/thread-run.js", import.meta.url)).text(), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  app.get("/rich.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/rich.js", import.meta.url)).text(), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  mountVendor(app);
  app.get("/workspaces.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/workspaces.js", import.meta.url)).text(), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  app.get("/palette.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/palette.js", import.meta.url)).text(), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  for(const name of ['voice-core','voice','voice-vad','voice-tab','voice-endpoint'])app.get('/'+name+'.js',async c=>c.body(await Bun.file(new URL('../ui/'+name+'.js',import.meta.url)).text(),200,{'content-type':'text/javascript; charset=utf-8'}));
  // Onboarding tour steps and checklist state shared with tests.
  app.get("/onboarding.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/onboarding.js", import.meta.url)).text(), 200, { "content-type": "text/javascript; charset=utf-8" }),
  );
  // PWA manifest, service worker, and icons
  app.get("/manifest.webmanifest", async (c) =>
    c.body(await Bun.file(new URL("../ui/manifest.webmanifest", import.meta.url)).text(), 200, { "content-type": "application/manifest+json; charset=utf-8" }),
  );
  app.get("/sw.js", async (c) =>
    c.body(await Bun.file(new URL("../ui/sw.js", import.meta.url)).text(), 200, {
      "content-type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-cache"
    }),
  );
  app.get("/icon-192.png", async (c) =>
    c.body(await Bun.file(new URL("../ui/icon-192.png", import.meta.url)).bytes(), 200, { "content-type": "image/png" }),
  );
  app.get("/icon-512.png", async (c) =>
    c.body(await Bun.file(new URL("../ui/icon-512.png", import.meta.url)).bytes(), 200, { "content-type": "image/png" }),
  );
  app.get("/icon-maskable.png", async (c) =>
    c.body(await Bun.file(new URL("../ui/icon-maskable.png", import.meta.url)).bytes(), 200, { "content-type": "image/png" }),
  );
  app.get("/apple-touch-icon.png", async (c) =>
    c.body(await Bun.file(new URL("../ui/apple-touch-icon.png", import.meta.url)).bytes(), 200, { "content-type": "image/png" }),
  );

  const knowledgeResponse = async (c: any, action: string) => {
    try {
      const body = ["GET", "HEAD"].includes(c.req.method) ? c.req.query() : await c.req.json().catch(() => ({}));
      if (!body) return c.json({ error: "knowledge payload required" }, 400);
      const workspace = c.req.query("workspace") ?? body.workspace ?? "default";
      if (typeof workspace !== "string" || !store.getWorkspace(workspace)) return c.json({ error: "no such workspace" }, 404);
      return c.json(hub.humanKnowledge(workspace, action, c.req.param("id"), body));
    } catch (e) { const error = (e as Error).message; return c.json({ error }, error.includes("no such") ? 404 : error.includes("changed; reload") ? 409 : 400); }
  };
  app.get("/api/knowledge", (c) => knowledgeResponse(c, "list"));
  app.post("/api/knowledge", (c) => knowledgeResponse(c, "create"));
  app.get("/api/knowledge/:id", (c) => knowledgeResponse(c, "get"));
  app.patch("/api/knowledge/:id", (c) => knowledgeResponse(c, "edit"));
  for (const action of ["approve", "archive", "promote", "keep", "accept-correction"]) app.post(`/api/knowledge/:id/${action}`, (c) => knowledgeResponse(c, action));

  app.get("/api/schedules",c=>c.json(hub.schedulesView()));
  app.post("/api/schedules",async c=>{try{return c.json(hub.createSchedule(await c.req.json()));}catch(e){return c.json({error:(e as Error).message},400);}});
  app.use("/api/schedules/:id", async (c, next) => {
    const schedule = store.scheduleById(c.req.param("id") ?? "");
    const task = schedule?.taskId ? store.getTask(schedule.taskId) : null;
    if (schedule && (store.archivedAgent(schedule.agentId) || task && store.archivedProject(task.project)))
      return c.json({ error: "no such schedule" }, 404);
    await next();
  });
  app.patch("/api/schedules/:id",async c=>{try{return c.json(hub.updateSchedule(c.req.param("id"),await c.req.json()));}catch(e){return c.json({error:(e as Error).message},400);}});
  app.delete("/api/schedules/:id",c=>{try{return c.json(hub.deleteSchedule(c.req.param("id")));}catch(e){return c.json({error:(e as Error).message},404);}});

  app.get('/api/integration',async c=>c.json(await hub.integrations!.view(c.req.query('workspace'))));
  app.post('/api/integration/reviewers',async c=>{try{const b=await c.req.json();return c.json({agents:hub.integrations!.setReviewers(b.workspace??'default',b.agents)});}catch(e){return c.json({error:(e as Error).message},400);}});
  app.patch('/api/integration/projects/:project',async c=>{try{return c.json(await hub.integrations!.setProject(c.req.param('project'),await c.req.json()));}catch(e){return c.json({error:(e as Error).message},400);}});
  for(const route of ['verify','sync'])app.post('/api/integration/'+route,async c=>{try{const b=await c.req.json();return c.json(await hub.integrations!.verify(null,b.task,b.branch,b.sha,b.note));}catch(e){return c.json({error:(e as Error).message},400);}});
  app.post('/api/integration/dismiss',async c=>{try{return c.json(await hub.integrations!.setDismissed(await c.req.json()));}catch(e){return c.json({error:(e as Error).message},400);}});
  app.post('/api/integration/retry',async c=>{try{const b=await c.req.json();await hub.integrations!.retry(b.project);return c.json({ok:true});}catch(e){return c.json({error:(e as Error).message},409);}});

  for (const pattern of ["/api/projects/:project/*", "/api/repos/:project/*"]) app.use(pattern, async (c, next) => {
    if (store.archivedProject(c.req.param("project") ?? "")) return c.json({ error: "No such project." }, 404);
    await next();
  });
  app.get("/api/projects/:project/mirror", c => c.json({ mirror: store.projectMirror(c.req.param("project")) }));
  app.put("/api/projects/:project/mirror", async c => {
    try { const body = await c.req.json(); return c.json({ mirror: await configureMirror(hub, c.req.param("project"), body.upstream, body.syncAgentId) }); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.post("/api/projects/:project/mirror/sync", async c => {
    try { return c.json(await syncMirror(hub, c.req.param("project"), null, await c.req.json(), () => diskPolicy("push", storage()))); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.get("/api/projects/:project/seed",async c=>{try{const project=c.req.param("project");if(!store.projectWorkspace(project))return c.json({error:"Project not found"},404);return c.json(await seedPreview(dataDir,project,c.req.query("branch")));}catch(e){return c.json({error:(e as Error).message},400);}});
  app.post("/api/projects/:project/seed",async c=>{try{
    const project=c.req.param("project");if(!store.projectWorkspace(project))return c.json({error:"Project not found"},404);
    const body=await c.req.json();if(!body||Object.keys(body).some(k=>!["branch","sha"].includes(k))||typeof body.branch!=="string")throw Error("branch and optional sha required");
    const result=await seedFromBranch(dataDir,project,body.branch,body.sha,{guard:()=>store.projectMirror(project)?"Mirror main requires fleet mirror sync":diskPolicy("push",storage()),audit:r=>{store.db.transaction(()=>{store.addIntegration({project:r.project,branch:r.branch,fromSha:"0".repeat(40),toSha:r.main,actor:"human",createdAt:Date.now()});store.addMessage({thread:store.projectWorkspace(project)==="default"?"room":`room:${store.projectWorkspace(project)}`,from:"human",text:`Seeded ${project} canonical main from ${r.branch} at ${r.main}`});})();}});
    await hub.integrations?.onPush(project);hub.notify();return c.json(result);
  }catch(e){return c.json({error:(e as Error).message},409);}});
  app.get("/api/repos", async (c) => c.json((await listRepos(dataDir,store)).map(r=>({...r,mirror:store.projectMirror(r.project)}))));
  app.get("/api/storage", (c)=>c.json(storage()));
  app.post("/api/repos/:project/integrate",async c=>{try{const b=await c.req.json();const r=await integrate(dataDir,store,c.req.param("project"),b.branch,b.expectedMain,"human",{guard:()=>{const refused=diskPolicy("push",storage());if(refused)hub.integrations?.recordPushRefusal(c.req.param("project"),refused);return refused;}});store.addMessage({thread:"room",from:"human",text:`Integrated ${r.project} ${r.branch}: ${r.fromSha.slice(0,8)} → ${r.toSha.slice(0,8)}`});hub.notify();return c.json(r);}catch(e){return c.json({error:(e as Error).message},409);}});
  app.delete("/api/repos/:project/branches",async c=>{try{const b=await c.req.json();if(!/^[a-z0-9][a-z0-9._-]{0,60}$/.test(c.req.param("project")))throw Error("bad project name");if(typeof b.branch!=="string"||!/^[-a-z0-9]+\/[-a-zA-Z0-9._/]+$/.test(b.branch)||b.branch.includes("..")||!b.expectedSha)throw Error("task branch and expectedSha required");await gitRun(`${dataDir}/repos/${c.req.param("project")}.git`,"update-ref","-d",`refs/heads/${b.branch}`,b.expectedSha);hub.notify();return c.json({ok:true});}catch(e){return c.json({error:(e as Error).message},409);}});

  app.get("/", async (c) => {
    const nonce = randomBytes(18).toString("base64");
    c.header("Content-Security-Policy", uiCsp(nonce,voiceUrl));
    c.header("Cache-Control", "no-store");
    const html = await Bun.file(new URL("../ui/index.html", import.meta.url)).text();
    return c.html(html.replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`));
  });

  // Who each message is for and how far it has got, so the human can see which agent has actually picked it up.
  const withDelivery = (m: any) => ({ ...m, delivery: hub.deliveryFor(m) });

  // AGEN-96: one lightweight, cached endpoint. Human token only (the /api/* guard); never any log text beyond one redacted error line per agent.
  app.get("/api/skills", c => c.json({ skills: store.skillList().map(({ body: _body, ...skill }) => skill) }));
  app.get("/api/skills/:ref", c => {
    const skill = store.skillByRef(c.req.param("ref"));
    return skill ? c.json(skill) : c.json({ error: "No such skill." }, 404);
  });
  app.post("/api/skills", async c => {
    try {
      const input = await c.req.json();
      return c.json(input?.draft === true ? store.createSkillDraft(input) : store.proposeSkill(input, "human"), 201);
    }
    catch { return c.json({ error: "Invalid or oversized skill submission." }, 400); }
  });
  app.get("/api/skills/:ref/versions", c => {
    const versions = store.skillVersions(c.req.param("ref"));
    return versions ? c.json({ versions }) : c.json({ error: "No such skill." }, 404);
  });
  app.post("/api/skills/:ref/:action", async c => {
    const ref = c.req.param("ref"), action = c.req.param("action");
    if (action !== "publish" && action !== "edit" && action !== "archive" && action !== "restore") return c.json({ error: "Unknown skill action." }, 404);
    const raw = await c.req.text();
    let input;
    try { input = raw.trim() ? JSON.parse(raw) : {}; }
    catch { return c.json({ error: "Invalid skill update." }, 400); }
    if (!input || typeof input !== "object" || Array.isArray(input)) return c.json({ error: "Invalid skill update." }, 400);
    if (!store.skillByRef(ref)) return c.json({ error: "No such skill." }, 404);
    const previousName = store.skillExportName(ref);
    if (action === "restore" && (!Number.isSafeInteger(input?.version) || input.version < 1)) return c.json({ error: "A version is required." }, 400);
    try {
      const skill = store.changeSkill(ref, action, action === "edit" || action === "publish" ? input ?? {} : {}, "human", input?.version, input.requireVerified === true);
      return c.json({ ...skill, exported: exportSkill(dataDir, skill, previousName) });
    } catch (error) { return c.json({ error: (error as Error).message }, 400); }
  });

  app.get("/api/health", async (c) => c.json(await hub.health!.view()));

  // AGEN-106: when sessions rotate (hub setting, per-agent override) and what each agent's wakes cost. Human token only (the /api/* guard).
  const policyView = () => {
    const hubOverride = store.sessionPolicy("hub");
    return { defaults: DEFAULT_POLICY, hub: effectivePolicy(hubOverride), hubOverride,
      agents: Object.fromEntries(store.listAgents().filter(a => !hub.isExternal(a)).map(a => [a.name, { override: store.sessionPolicy(a.id), effective: effectivePolicy(hubOverride, store.sessionPolicy(a.id), store.sessionContext(a.id)?.contextWindow) }])) };
  };
  app.get("/api/session-policy", (c) => c.json(policyView()));
  app.put("/api/session-policy", async (c) => {
    try { store.setSessionPolicy("hub", parseOverride(await c.req.json().catch(() => null))); return c.json(policyView()); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.put("/api/agents/:name/session-policy", async (c) => {
    const a = store.listAgents().find((x) => x.name === c.req.param("name"));
    if (!a || hub.isExternal(a)) return c.json({ error: "no active agent with that name" }, 404);
    try { store.setSessionPolicy(a.id, parseOverride(await c.req.json().catch(() => null))); return c.json(policyView()); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });
  app.get("/api/usage/agents", (c) => {
    const days = Math.min(30, Math.max(1, Number(c.req.query("days")) || 7)), tz = Math.max(-840, Math.min(840, Math.trunc(Number(c.req.query("tzMin")) || 0)));
    const since = Date.now() - days * 86_400_000, names = new Map(store.listAgents().map(a => [a.id, a.name]));
    const rows = store.agentUsage(since, tz).filter(r => names.has(r.agentId)).map(({ agentId, ...r }) => ({ agent: names.get(agentId)!, ...r }));
    const events = store.recentSessionEvents(since, 50).filter(e => names.has(e.agentId)).map(({ agentId, ...e }) => ({ agent: names.get(agentId)!, ...e }));
    return c.json({ days, tzMin: tz, rows, events, policy: policyView() });
  });

  app.get("/api/state", async (c) => {
    const stateStarted = performance.now();
    const hubSessionPolicy = store.sessionPolicy("hub");
    const deleted = store.deletedWorkspaces(), archived = deleted.length > 0;
    const tasks = store.listTasks().filter(task => !archived || !store.archivedProject(task.project));
    const activeTaskIds = new Set(tasks.filter((t) => t.status !== "done").map((t) => t.id));

    // Files that came with a message, listed on it. The signed link works without the token, like the task artifacts.
    const taskIds = new Set(tasks.map(task => task.id));
    const allArts = store.artifactsFor().filter(a => !archived || (
      !store.archivedAgent(a.uploadedBy ?? "") && (!a.taskId || taskIds.has(a.taskId)) && (a.messageId == null || !store.archivedThread(store.messageById(a.messageId)?.thread ?? ""))));
    const onMsg = new Map<number, any[]>();
    for (const a of allArts) {
      if (a.messageId != null) {
        (onMsg.get(a.messageId) ?? onMsg.set(a.messageId, []).get(a.messageId)!).push({
          id: a.id, kind: a.kind, name: a.name, size: a.size, mime: a.mime, url: signedUrl(a.id), ...(viewableHtml(a) ? { viewable: true } : {})
        });
      }
    }

    // Bound artifacts: all active tasks artifacts + recent 100 artifacts with signed link (strictly by createdAt)
    const activeArts = allArts.filter((a) => a.taskId != null && activeTaskIds.has(a.taskId));
    const recentArts = allArts.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0)).slice(-100);
    const artsMap = new Map<string, any>();
    for (const a of activeArts) artsMap.set(a.id, { ...a, url: signedUrl(a.id), ...(viewableHtml(a) ? { viewable: true } : {}) });
    for (const a of recentArts) artsMap.set(a.id, { ...a, url: signedUrl(a.id), ...(viewableHtml(a) ? { viewable: true } : {}) });
    const arts = Array.from(artsMap.values());

    // Bound evidence: all active tasks evidence + recent 50 evidence (strictly by id)
    const allEv = store.allEvidence().filter(e => !archived || taskIds.has(e.taskId));
    const activeEv = allEv.filter((e) => activeTaskIds.has(e.taskId));
    const recentEv = allEv.slice().sort((a, b) => a.id - b.id).slice(-50);
    const evMap = new Map<number, any>();
    for (const e of activeEv) evMap.set(e.id, e);
    for (const e of recentEv) evMap.set(e.id, e);
    const boundedEvidence = Array.from(evMap.values());

    // Bound taskEvents: all active tasks events + recent 100 events (strictly by id)
    const allEvents = store.taskEvents().filter(e => !archived || taskIds.has(e.taskId));
    const activeEvents = allEvents.filter((e) => activeTaskIds.has(e.taskId));
    const recentEvents = allEvents.slice().sort((a, b) => a.id - b.id).slice(-100);
    const eventsMap = new Map<number, any>();
    for (const e of activeEvents) eventsMap.set(e.id, e);
    for (const e of recentEvents) eventsMap.set(e.id, e);
    const boundedTaskEvents = Array.from(eventsMap.values()).sort((a, b) => a.id - b.id);

    // Done tasks drop long description/acceptance from state (loaded on demand via /api/tasks/:id)
    const checklistsByTask = new Map<string, ReturnType<typeof store.taskChecklists>>();
    for (const cl of store.taskChecklists()) {
      (checklistsByTask.get(cl.taskId) ?? checklistsByTask.set(cl.taskId, []).get(cl.taskId)!).push(cl);
    }
    const visibleMessages = <T extends { thread: string }>(messages: T[]) => {
      if (!archived) return messages;
      const cache = new Map<string, boolean>();
      return messages.filter(m => {
        if (!cache.has(m.thread)) cache.set(m.thread, !store.archivedThread(m.thread));
        return cache.get(m.thread);
      });
    };
    const room = lastPerThread(visibleMessages(store.roomMessages()), THREAD_CAP.room);
    const dms = lastPerThread(visibleMessages(store.dmsWithHuman()), THREAD_CAP.dms);
    const agentDms = lastPerThread(visibleMessages(store.dmsBetweenAgents()), THREAD_CAP.agentDms);
    const presentations = new Map(store.presentationSummaries(dms.kept.map(m => m.id)).map(p => [p.id, p]));
    const withFiles = (m: any) => {
      const presentation = presentations.get(m.id);
      return { ...m, attachments: onMsg.get(m.id) ?? [], ...(presentation ? { presentation } : {}) };
    };
    const formattedTasks = tasks.map((t) => {
      const lists = checklistsByTask.get(t.id) ?? [];
      const ownerId = t.claimedBy ?? t.assignee;
      const checklist = (ownerId ? lists.find((l) => l.agentId === ownerId) : null) ?? lists[0] ?? null;
      const formatted: any = {
        ...t,
        checklist,
        checklists: lists,
        knowledgeSuggestion: t.status === "done" ? hub.knowledgeSuggestion(t.id) : null,
        lease: hub.leaseOf(t),
        workspaceId: store.projectWorkspace(t.project) ?? "default",
      };
      if (t.status === "done") {
        formatted.description = "";
        formatted.acceptance = "";
      }
      return formatted;
    });

    const integration = await hub.integrations?.view();
    hub.health?.recordStateTime(performance.now() - stateStarted);
    return c.json({
      integration,
      schedules: hub.schedulesView(),
      knowledgeMeta: store.knowledgeMeta(),
      attachmentLimits: { maxBytes: hub.humanAttachmentMaxBytes, maxCount: hub.humanAttachmentMaxCount },
      roomReplies: store.listWorkspaces().flatMap((w) => { const reply = hub.roomReplyWindow(w.id); return reply ? [reply] : []; }),
      health: hub.health?.summary() ?? null,
      agents: store.listAgents().map((a) => ({ ...a, external: hub.isExternal(a), grants: store.projectsOf(a.id), activity: hub.activityOf(a.id), sessionContext: store.sessionContext(a.id), sessionPolicy: effectivePolicy(hubSessionPolicy, store.sessionPolicy(a.id), store.sessionContext(a.id)?.contextWindow), sessionRequest: store.sessionRequest(a.id), autoStartState: hub.autoStartState(a), restartState: hub.restartState(a) })),
      deletedTasks: store.deletedTasks().filter(r => !archived || !store.workspaceIsDeleted(r.workspaceId)),
      tasks: formattedTasks,
      requests: store.openRequests().filter(r => !archived || (!store.archivedAgent(r.fromAgent) && (!r.taskId || taskIds.has(r.taskId)))),
      retired: store.listRetiredAgents(),
      workspaces: store.listWorkspaces(),
      deletedWorkspaces: deleted,
      devices: devicesView(store),
      deviceRequests: deviceRequestsView(store).filter(r => !archived || !r.agentId || !store.archivedAgent(r.agentId)),
      projects: store.listProjects(),
      room: room.kept.map((m) => cutBody({ ...withFiles(withDelivery(m)), workspace: workspaceOfRoom(m.thread) })),
      touches: store.touchesFor().slice(-150).filter(t => !archived || !store.archivedAgent(t.agentId ?? "")),
      dms: dms.kept.map((m) => cutBody(withFiles(withDelivery(m)))),
      taskPresentations: store.recentTaskPresentations().filter(p => !archived || taskIds.has(p.taskId!)),
      agentDms: agentDms.kept.map((m) => cutBody(withFiles(m))),
      truncatedThreads: [...room.truncated, ...dms.truncated, ...agentDms.truncated],
      taskEvents: boundedTaskEvents,
      evidence: boundedEvidence,
      artifacts: arts,
      notifications: store.unopenedNotifications().filter(r => !archived || !store.workspaceIsDeleted(r.workspaceId)),
      pushSettings: { ...DEFAULT_PUSH_SETTINGS, ...store.getPushSettings() },
      pushSubscriptionsCount: store.listPushSubscriptions().length,
    });
  });

  app.post("/api/notifications/open", async c => {
    const body = await c.req.json().catch(() => null);
    if (!Array.isArray(body?.ids) || body.ids.length > 100 || body.ids.some((id: unknown) => typeof id !== "number" || !Number.isSafeInteger(id) || id < 1))
      return c.json({ error: "notification ids required" }, 400);
    if (store.openNotifications(body.ids)) hub.notify();
    return c.json({ ok: true });
  });

  app.post("/api/notifications/clear", async c => {
    const body = await c.req.json().catch(() => null);
    const throughId = body?.throughId;
    if (!Number.isSafeInteger(throughId) || throughId < 1) return c.json({ error: "notification cutoff required" }, 400);
    if (store.clearNotificationsThrough(throughId)) hub.notify();
    return c.json({ ok: true });
  });

  const activeTask = (ref: string) => {
    const task = store.resolveTask(ref);
    return !task || !store.archivedProject(task.project);
  };
  for (const pattern of ["/api/tasks/:id", "/api/tasks/:id/*"]) app.use(pattern, async (c, next) => {
    if (!activeTask(c.req.param("id") ?? "")) return c.json({ error: "no such task" }, 404);
    await next();
  });
  for (const pattern of ["/api/requests/:id", "/api/requests/:id/*"]) app.use(pattern, async (c, next) => {
    const r = store.getRequest(c.req.param("id") ?? "");
    if (r && (store.archivedAgent(r.fromAgent) || r.taskId && !activeTask(r.taskId))) return c.json({ error: "no such request" }, 404);
    await next();
  });
  app.get("/api/requests/:id", (c) => {
    const r = store.getRequest(c.req.param("id"));
    if (!r) return c.json({ error: "no such request" }, 404);
    return c.json(r);
  });

  app.post("/api/requests/:id/answer", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    if (!str(body.answer)) return c.json({ error: "answer required" }, 400);
    try {
      hub.humanAnswer(c.req.param("id"), body.answer);
    } catch {
      return c.json({ error: "no open request" }, 409);
    }
    return c.json({ ok: true });
  });

  app.post("/api/room", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    if (body.text != null && typeof body.text !== "string") return c.json({ error: "text must be a string" }, 400);
    if (body.attachments != null && (!Array.isArray(body.attachments) || body.attachments.some((id: unknown) => typeof id !== "string"))) return c.json({ error: "attachments must be an array of upload ids" }, 400);
    try { return c.json(hub.humanSay(body.text ?? "", str(body.workspace) ? body.workspace : undefined, body.attachments ?? [])); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post("/api/dm/:agent", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    if (body.text != null && typeof body.text !== "string") return c.json({ error: "text must be a string" }, 400);
    if (body.attachments != null && (!Array.isArray(body.attachments) || body.attachments.some((id: unknown) => typeof id !== "string"))) return c.json({ error: "attachments must be an array of upload ids" }, 400);
    try {
      return c.json(hub.humanDm(c.req.param("agent"), body.text ?? "", body.attachments ?? [], typeof body.requestId === "string" ? body.requestId : undefined));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // Create an agent. The token is returned once; only its hash is stored.
  // Creates an agent. The token is returned once; only its hash is stored.
  const makeAgent = (body: any): { status: 200 | 400 | 409; json: Record<string, unknown> } => {
    const name = typeof body?.name === "string" ? body.name : "";
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) return { status: 400, json: { error: "name must be 1-40 lowercase letters, digits or dashes" } };
    if (RESERVED_NAMES.includes(name)) return { status: 400, json: { error: `"${name}" is reserved (@${name} addresses everyone)` } };
    if (store.listAgents().some((a) => a.name === name)) return { status: 409, json: { error: `an agent named ${name} already exists` } };
    const owner = typeof body.owner === "string" && body.owner ? body.owner : hub.hubOwner || "owner";
    const device = typeof body.device === "string" && body.device ? body.device : "unknown";
    const skills = Array.isArray(body.skills) ? body.skills.filter((x: unknown) => typeof x === "string") : [];
    let ws;
    try { ws = str(body.workspace) ? hub.resolveWorkspace(body.workspace) : store.defaultWorkspace(); } catch (e) { return { status: 400, json: { error: (e as Error).message } }; }
    const { token } = store.addAgent({ name, owner, device, skills, workspaceId: ws.id });
    hub.notify();
    return { status: 200, json: { name, owner, device, token, workspace: ws.name } };
  };

  app.post("/api/agents", async (c) => {
    const r = makeAgent(await c.req.json().catch(() => ({})));
    return c.json(r.json, r.status);
  });

  // For a tool the fleet has no adapter for: create its agent and hand back the instructions the tool follows to connect itself.
  app.post("/api/agents/prompt", async (c) => {
    const r = makeAgent({ ...(await c.req.json().catch(() => ({}))), device: "your own tool" });
    if (r.status !== 200) return c.json(r.json, r.status);
    const origin = hubOrigin(c.req.url, publicUrl);
    return c.json({ name: r.json.name, workspace: r.json.workspace, prompt: installInstructions({ hubUrl: origin, token: r.json.token as string, name: r.json.name as string }) });
  });

  // Tokens are shown once and only their hash is kept, so a lost one cannot be read back: issue a new one instead.
  app.post("/api/agents/:name/stop", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || (body.text !== undefined && typeof body.text !== "string") || (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.length > hub.humanAttachmentMaxCount || body.attachments.some((id: unknown) => typeof id !== "string")))) return c.json({ error: "optional text and attachment ids required" }, 400);
    try { return c.json(hub.stopAgent(c.req.param("name"), body.text ?? "", body.attachments ?? [])); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post("/api/agents/:name/token", (c) => {
    const name = c.req.param("name");
    const done = store.rotateAgentToken(name);
    if (!done) return c.json({ error: "no active agent with that name" }, 404);
    const agent = store.agentById(done.id)!;
    hub.notify();
    // The join prompt is for an outside agent being handed a new token; rotating keeps its expiry, so an invitation
    // that has already lapsed stays lapsed instead of becoming permanent by accident.
    const prompt = installInstructions({ hubUrl: hubOrigin(c.req.url, publicUrl), token: done.token, name });
    return c.json({ name, owner: agent.owner, device: agent.device, expiresAt: agent.expiresAt, token: done.token, prompt });
  });

  // ---- outside agents: invited and managed from the Access page, never shown the main room ----
  app.post("/api/external-agents", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!validName(name)) return c.json({ error: "the agent name must be 1-40 lowercase letters, digits or dashes" }, 400);
    if (RESERVED_NAMES.includes(name)) return c.json({ error: `"${name}" is reserved (@${name} addresses everyone)` }, 400);
    if (store.listAgents().some((a) => a.name === name)) return c.json({ error: `an agent named ${name} already exists` }, 409);
    const owner = typeof body.owner === "string" ? body.owner.trim().slice(0, 80) : "";
    if (!owner) return c.json({ error: "say whose agent it is: the owner label is required" }, 400);
    // An agent owned by the hub owner is a team agent and would get the whole workspace; invites are only for other people.
    if (!hub.hubOwner) return c.json({ error: "this hub has no owner set, so it cannot tell team agents from outside ones" }, 400);
    if (owner === hub.hubOwner) return c.json({ error: `${owner} runs this hub: their agents are team agents, added on the Devices page` }, 400);
    const days = body.expiresInDays == null ? null : Number(body.expiresInDays);
    if (days !== null && !(Number.isFinite(days) && days > 0 && days <= 365)) return c.json({ error: "expiry must be a number of days between 1 and 365, or left empty for never" }, 400);
    const wanted: unknown[] = Array.isArray(body.projects) ? body.projects : [];
    const projects: string[] = [...new Set(wanted.filter((p): p is string => typeof p === "string" && !!p.trim()))];
    const known = new Set(store.listProjects().map((p) => p.name));
    const missing = projects.find((p) => !known.has(p));
    if (missing) return c.json({ error: `no project named ${missing}: create it first, or invite without it and grant it later` }, 400);
    const expiresAt = days === null ? null : Date.now() + Math.round(days * 86400_000);
    const { id, token } = store.addAgent({ name, owner, device: "outside", skills: [], expiresAt });
    for (const p of projects) store.grantProject(id, p);
    hub.notify();
    return c.json({ name, owner, projects, expiresAt, token, prompt: installInstructions({ hubUrl: hubOrigin(c.req.url, publicUrl), token, name }) });
  });

  app.delete("/api/external-agents/:name", (c) => {
    const agent = store.listAgents().find((a) => a.name === c.req.param("name"));
    if (!agent) return c.json({ error: "no active agent with that name" }, 404);
    if (!hub.isExternal(agent)) return c.json({ error: `${agent.name} is a team agent: remove it on the Team page` }, 400);
    return c.json({ ok: true, ...hub.removeAgent(agent.name) });
  });

  app.get("/api/workspaces/deleted", c => c.json({ workspaces: store.deletedWorkspaces() }));
  app.get("/api/workspaces/:id/delete-preview", c => {
    const preview = workspaceDeletePreview(hub, c.req.param("id"));
    return preview ? c.json(preview) : c.json({ error: "No workspace with that id." }, 404);
  });
  app.delete("/api/workspaces/:id", async c => {
    const body = await c.req.json().catch(() => null);
    try {
      const result = await deleteWorkspace(hub, c.req.param("id"), body?.name);
      return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result);
    } catch (error) { return c.json({ error: (error as Error).message }, 500); }
  });
  app.post("/api/workspaces/:id/restore", async c => {
    try {
      const result = await restoreWorkspace(hub, c.req.param("id"));
      return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result);
    } catch (error) { return c.json({ error: (error as Error).message }, 500); }
  });
  app.post("/api/workspaces/:id/purge", async c => {
    const body = await c.req.json().catch(() => null);
    try {
      const result = await purgeWorkspace(hub, c.req.param("id"), body?.confirmation);
      return "error" in result ? c.json({ error: result.error }, result.status) : c.json(result);
    } catch (error) { return c.json({ error: (error as Error).message }, 500); }
  });

  app.post("/api/workspaces", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    try { return c.json(hub.createWorkspace(String(body?.name ?? ""))); }
    catch (e) { const m = (e as Error).message; return c.json({ error: m }, /already exists/.test(m) ? 409 : 400); }
  });

  // AGEN-117: whether a new project in this workspace may seed its own main from an agent's default branch. Human token only (/api/*).
  app.post("/api/workspaces/:id/auto-seed", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    if (typeof body.enabled !== "boolean") return c.json({ error: "enabled must be a boolean" }, 400);
    if (!store.getWorkspace(c.req.param("id")) || !store.setWorkspaceAutoSeed(c.req.param("id"), body.enabled)) return c.json({ error: "no workspace with that id" }, 404);
    hub.notify(); return c.json(store.getWorkspace(c.req.param("id")));
  });

  app.post("/api/workspaces/:id/rename", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    try { return c.json(hub.renameWorkspace(c.req.param("id"), String(body?.name ?? ""))); }
    catch (e) { const m = (e as Error).message; return c.json({ error: m }, /already exists/.test(m) ? 409 : 400); }
  });

  app.post("/api/agents/:name/workspace", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    try { return c.json(hub.moveAgent(c.req.param("name"), String(body?.workspace ?? ""))); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post("/api/agents/:name/role", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    const a = store.listAgents().find((x) => x.name === c.req.param("name"));
    if (!a) return c.json({ error: "no active agent with that name" }, 404);
    try { hub.setRole(a, String(body?.role ?? "")); return c.json({ ok: true }); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post("/api/agents/:name/auto-start", async (c) => {
    const a = store.listAgents().find(a => a.name === c.req.param("name"));
    if (!a) return c.json({ error: "no active agent with that name" }, 404);
    const body = await c.req.json().catch(() => ({}));
    if (hub.isExternal(a) || !a.deviceId) return c.json({ error: "auto-start needs a team agent linked to an enrolled device" }, 400);
    if (typeof body?.enabled !== "boolean") return c.json({ error: "enabled must be a boolean" }, 400);
    store.setAutoStart(a.id, body.enabled); hub.notify();
    return c.json({ ok: true });
  });

  // AGEN-95: the tail of an agent's runner log, read by its own device on request. Human token only (the /api/* guard); nothing is stored.
  app.post("/api/agents/:name/logs", async (c) => {
    const a = store.listAgents().find(a => a.name === c.req.param("name"));
    if (!a) return c.json({ error: "no active agent with that name" }, 404);
    const r = await hub.requestLogs(a);
    return r.ok ? c.json(r.logs) : c.json({ error: r.error }, r.status as any);
  });

  app.post("/api/agents/:name/restart", (c) => {
    const a = store.listAgents().find(a => a.name === c.req.param("name"));
    if (!a) return c.json({ error: "no active agent with that name" }, 404);
    const r = hub.requestRestart(a);
    return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, r.status as any);
  });

  app.post("/api/agents/:name/session", async c => {
    const agent = store.listAgents().find(a => a.name === c.req.param("name"));
    if (!agent || hub.isExternal(agent)) return c.json({ error: "No active team agent with that name." }, 404);
    const body = await c.req.json().catch(() => null);
    if (body?.action !== "compact" && body?.action !== "new") return c.json({ error: "Choose Compact or New session." }, 400);
    store.sessionRequest(agent.id);
    if (!store.queueSessionRequest(agent.id, body.action)) return c.json({ error: "A session request is already pending." }, 409);
    hub.notify();
    return c.json({ ok: true });
  });

  app.post("/api/agents/:name/instructions", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    const a = store.listAgents().find((x) => x.name === c.req.param("name"));
    if (!a) return c.json({ error: "no active agent with that name" }, 404);
    try { hub.setInstructions(a, String(body?.instructions ?? "")); return c.json({ ok: true }); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.delete("/api/agents/:name", (c) => {
    const done = hub.removeAgent(c.req.param("name"));
    if (!done) return c.json({ error: "no active agent with that name" }, 404);
    return c.json({ ok: true, ...done });
  });

  app.post("/api/agents/:name/grants", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    if (!str(body?.project)) return c.json({ error: "project is required" }, 400);
    try { hub.grant(c.req.param("name"), body.project); hub.notify(); return c.json({ ok: true }); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.delete("/api/agents/:name/grants/:project", (c) => {
    try { hub.revokeGrant(c.req.param("name"), decodeURIComponent(c.req.param("project"))); hub.notify(); return c.json({ ok: true }); }
    catch (e) { return c.json({ error: (e as Error).message }, 400); }
  });

  app.post("/api/requests/:id/decide", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    if (typeof body?.approve !== "boolean") return c.json({ error: "approve (true or false) is required" }, 400);
    try {
      hub.decideHandoff(c.req.param("id"), body.approve);
      return c.json({ ok: true });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  app.get("/api/presentations/:id", c => {
    const id = Number(c.req.param("id"));
    const result = Number.isSafeInteger(id) && id > 0 ? presentationDetails(hub, id, signedUrl) : null;
    const message = result ? store.messageById(id) : null;
    const task = result?.taskId ? store.getTask(result.taskId) : null;
    if (result && !(message && !store.archivedThread(message.thread)) && !(task && !store.archivedProject(task.project)))
      return c.json({ error: "The presented files are no longer available." }, 404);
    return result ? c.json(result) : c.json({ error: "The presented files are no longer available." }, 404);
  });

  // AGEN-140: the human viewer asks once before loading a web page into the pane. Refused schemes are a bad request.
  app.get("/api/link-check", async (c) => {
    const url = c.req.query("url") ?? "";
    const step = classifySafe(url);
    if (step.kind === "refused") return c.json({ kind: "refused", reason: step.reason }, 400);
    try { return c.json(await linkCheck(url)); }
    catch (e) { return c.json({ kind: "refused", reason: (e as Error).message }, 400); }
  });

  // Older history of one chat, on demand: GET /api/thread?thread=dm:<a>:human&before=<message id>&limit=<n>
  app.get("/api/thread", (c) => {
    const thread = c.req.query("thread") ?? "";
    if (!/^(room(:[\w.-]+)?|dm:[\w.-]+:[\w.-]+)$/.test(thread)) return c.json({ error: "bad thread" }, 400);
    if (store.archivedThread(thread)) return c.json({ error: "no such thread" }, 404);
    const beforeRaw = c.req.query("before"), before = beforeRaw == null || beforeRaw === "" ? null : Number(beforeRaw);
    if (before != null && !Number.isInteger(before)) return c.json({ error: "bad before" }, 400);
    const asked = Number(c.req.query("limit") ?? 50), limit = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1), 200) : 50; // SQLite rejects a fractional LIMIT
    const page = store.threadPage(thread, before, limit);
    const ids = new Set(page.messages.map((m) => m.id)), onMsg = new Map<number, any[]>();
    for (const a of store.artifactsFor()) if (a.messageId != null && ids.has(a.messageId)) (onMsg.get(a.messageId) ?? onMsg.set(a.messageId, []).get(a.messageId)!).push({ id: a.id, kind: a.kind, name: a.name, size: a.size, mime: a.mime, url: signedUrl(a.id), ...(viewableHtml(a) ? { viewable: true } : {}) });
    const isRoom = thread === "room" || thread.startsWith("room:");
    const presentations = new Map(store.presentationSummaries([...ids]).map(p => [p.id, p]));
    return c.json({ thread, hasMore: page.hasMore, messages: page.messages.map(m => {
      const presentation = presentations.get(m.id);
      return cutBody({ ...withDelivery(m), attachments: onMsg.get(m.id) ?? [],
        ...(isRoom ? { workspace: workspaceOfRoom(m.thread) } : {}), ...(presentation ? { presentation } : {}) });
    }) });
  });

  // The full text of one message, for bodies cut in /api/state and /api/thread (the human token guard above applies).
  app.get("/api/message/:id", (c) => {
    const raw = c.req.param("id");
    if (!/^\d{1,12}$/.test(raw)) return c.json({ error: "bad id" }, 400);
    const m = store.messageById(Number(raw));
    if (!m || store.archivedThread(m.thread)) return c.json({ error: "no such message" }, 404);
    return c.json(m);
  });

  app.get("/api/tasks/:id", async (c) => {
    try {
      const detail = hub.taskDetail(c.req.param("id"));
      if (store.archivedProject(detail.task.project)) return c.json({ error: "no such task" }, 404);
      const ownerId = detail.task.claimedBy ?? detail.task.assignee;
      const checklist = (ownerId ? detail.checklists.find((l) => l.agentId === ownerId) : null) ?? detail.checklists[0] ?? null;
      return c.json({
        task: {
          ...detail.task,
          checklist,
          checklists: detail.checklists,
          knowledgeSuggestion: detail.task.status === "done" ? hub.knowledgeSuggestion(detail.task.id) : null,
          lease: hub.leaseOf(detail.task),
          workspaceId: store.projectWorkspace(detail.task.project) ?? "default",
        },
        events: detail.events,
        evidence: detail.evidence,
        children: detail.children,
        artifacts: detail.artifacts.map((a) => ({ ...a, url: signedUrl(a.id), ...(viewableHtml(a) ? { viewable: true } : {}) })),
        checklists: detail.checklists,
      });
    } catch {
      return c.json({ error: "no such task" }, 404);
    }
  });

  app.post("/api/tasks/:id/suggest-knowledge",c=>{try{return c.json(hub.suggestKnowledge(c.req.param("id")));}catch(e){return c.json({error:(e as Error).message},409);}});

  app.post("/api/tasks/:id/status", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || !["open", "claimed", "in_progress", "blocked", "done", "backlog"].includes(body.status) || (body.note !== undefined && typeof body.note !== "string")) return c.json({ error: "valid status and optional text note required" }, 400);
    try { return c.json(hub.humanStatus(c.req.param("id"), body.status, body.note)); }
    catch (e) { return c.json({ error: (e as Error).message }, 404); }
  });

  app.delete("/api/tasks/:id", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.confirm !== "string") return c.json({ error: "confirm the exact task key" }, 400);
    try { return c.json(hub.humanDeleteTask(c.req.param("id"), body.confirm)); }
    catch (e) {
      const message = (e as Error).message;
      return c.json({ error: message }, message.includes("subtasks") ? 409 : message.includes("no such") ? 404 : 400);
    }
  });

  app.post("/api/tasks/:id/preview", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    if (typeof body?.required !== "boolean") return c.json({ error: "required must be true or false" }, 400);
    try {
      return c.json(hub.setPreviewRequired(c.req.param("id"), body.required));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  app.post("/api/tasks/:id/request-outcome", (c) => {
    try {
      return c.json(hub.requestOutcome(c.req.param("id")));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  app.post("/api/tasks/:id/release", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) ?? {};
      if (body?.to !== undefined && typeof body.to !== "string") return c.json({ error: "to must be an agent name" }, 400);
      return c.json(hub.humanRelease(c.req.param("id"), body?.to || undefined));
    } catch (e) {
      const msg = (e as Error).message;
      return c.json({ error: msg }, /no agent|unknown agent/i.test(msg) ? 400 : 404);
    }
  });

  app.post("/api/tasks", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) ?? {};
    if (!str(body.title) || !str(body.project)) return c.json({ error: "title and project required" }, 400);
    if (body.needsPreview !== undefined && typeof body.needsPreview !== "boolean") return c.json({ error: "needsPreview must be true or false" }, 400);
    if (body.backlog !== undefined && typeof body.backlog !== "boolean") return c.json({ error: "backlog must be true or false" }, 400);
    for (const k of ["description", "acceptance"]) if (body[k] !== undefined && typeof body[k] !== "string") return c.json({ error: `${k} must be text` }, 400);
    try {
      return c.json(hub.humanCreateTask({ title: body.title, project: body.project, assignee: str(body.assignee) ? body.assignee : undefined, description: body.description, acceptance: body.acceptance, needsPreview: body.needsPreview, backlog: body.backlog, workspaceId: str(body.workspace) ? hub.resolveWorkspace(body.workspace).id : undefined }));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  });

  // --- Push notification management endpoints ---
  app.get("/api/push/vapid-public-key", (c) => {
    const keys = loadOrCreateVapidKeys(hub.dataDir);
    return c.json({ publicKey: keys.publicKey });
  });

  app.get("/api/push/subscriptions", (c) => {
    return c.json({ subscriptions: store.listPushSubscriptions().map(sanitizePushSubscription) });
  });

  app.get("/api/push", (c) => {
    return c.json({ subscriptions: store.listPushSubscriptions().map(sanitizePushSubscription) });
  });

  app.post("/api/push/subscribe", async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || !str(body.endpoint) || !body.keys || !str(body.keys.p256dh) || !str(body.keys.auth)) {
      return c.json({ error: "endpoint, keys.p256dh, and keys.auth required" }, 400);
    }
    const val = validatePushEndpoint(body.endpoint);
    if (!val.valid) {
      return c.json({ error: `invalid push endpoint: ${val.error}` }, 400);
    }
    const existing = store.listPushSubscriptions().find((s) => s.endpoint === body.endpoint);
    if (!existing && store.listPushSubscriptions().length >= 10) {
      return c.json({ error: "device limit reached (maximum 10 devices allowed; remove an existing device first)" }, 400);
    }
    try {
      const record = store.savePushSubscription({
        endpoint: body.endpoint,
        p256dh: body.keys.p256dh,
        auth: body.keys.auth,
        userAgent: typeof body.userAgent === "string" ? body.userAgent : (c.req.header("user-agent") ?? undefined),
        label: typeof body.label === "string" ? body.label : undefined
      });
      return c.json({ ok: true, subscription: sanitizePushSubscription(record) });
    } catch (e: any) {
      return c.json({ error: e.message }, 400);
    }
  });

  app.delete("/api/push/subscribe", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const target = body.id || body.endpoint || c.req.query("id") || c.req.query("endpoint");
    if (!str(target)) return c.json({ error: "id or endpoint required" }, 400);
    const removed = store.removePushSubscription(target);
    return c.json({ ok: true, removed });
  });

  app.post("/api/push/heartbeat", (c) => {
    hub.recordHeartbeat();
    return c.json({ ok: true, lastHeartbeatAt: hub.lastHeartbeatAt });
  });

  app.get("/api/push/settings", (c) => {
    const settings = { ...DEFAULT_PUSH_SETTINGS, ...store.getPushSettings() };
    return c.json({ settings });
  });

  app.patch("/api/push/settings", async (c) => {
    const patch = await c.req.json().catch(() => null);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      return c.json({ error: "push settings object required" }, 400);
    }
    const current = { ...DEFAULT_PUSH_SETTINGS, ...store.getPushSettings() };
    const res = validateAndApplyPushSettingsPatch(current, patch);
    if (!res.ok) {
      return c.json({ error: res.error }, 400);
    }
    store.db.transaction(() => {
      store.setPushSettings(res.settings);
      if (!res.settings.notifyTaskDone) store.clearDoneNotifications();
    })();
    hub.notify();
    return c.json({ ok: true, settings: res.settings });
  });

  app.post("/api/push/test", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const vapidKeys = loadOrCreateVapidKeys(hub.dataDir);
    const targetEndpoint = typeof body?.endpoint === "string" ? body.endpoint : undefined;
    const subs = store.listPushSubscriptions().filter((s) => !targetEndpoint || s.endpoint === targetEndpoint);
    if (!subs.length) return c.json({ error: "no registered push subscriptions" }, 400);

    const delaySec = Math.max(0, Math.min(60, Number(body?.delaySeconds ?? body?.delay ?? 0)));
    if (delaySec > 0) {
      await new Promise((resolve) => setTimeout(resolve, delaySec * 1000));
    }

    const testPayload = {
      title: "Fleet Test Notification",
      body: "Real push notifications are working on this device!",
      tag: `test:${Date.now()}`,
      data: {
        url: "/#/settings",
        workspaceId: "default",
        kind: "test",
        timestamp: Date.now()
      }
    };

    const contact = getVapidContact();
    const results = await Promise.all(
      subs.map(async (sub) => {
        const res = await sendWebPush(sub, testPayload, vapidKeys, contact);
        if (res.gone) {
          store.removePushSubscription(sub.endpoint);
        } else {
          store.updatePushSubscriptionStatus(sub.endpoint, res.ok);
        }
        return { endpoint: sub.endpoint, ok: res.ok, status: res.status, error: res.error };
      })
    );

    return c.json({ ok: true, sent: results.filter((r) => r.ok).length, delaySeconds: delaySec, results });
  });

  app.post("/api/events/ticket", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ ticket: tickets.mint(), expiresIn: 60 });
  });

  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      let open = true;
      const off = hub.onChange(() => {
        if (open) void stream.writeSSE({ event: "change", data: "1" });
      });
      stream.onAbort(() => {
        open = false;
        off();
      });
      await stream.writeSSE({ event: "hello", data: "1" });
      while (open) {
        await stream.sleep(15000);
        if (open) await stream.writeSSE({ event: "ping", data: "1" });
      }
    }),
  );
}
