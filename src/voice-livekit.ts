import { speechText } from "./tts";
import type { Hono } from "hono";
import {
  AccessToken,
  AgentDispatchClient,
  RoomServiceClient,
} from "livekit-server-sdk";
import type { Store } from "./store";
import { tokenMatches } from "./auth";
import { VoiceAgent, VoiceError, redact } from "./voice-agent";
export interface LivekitOptions {
  serviceToken: string;
  url?: string;
  apiKey: string;
  apiSecret: string;
  workerHealthUrl?: string;
  agentName?: string;
  provision?: (room: string, metadata: any) => Promise<void>;
}
export class VoiceLivekit {
  private sessions = new Map<
    string,
    {
      workspaceId: string;
      save: boolean;
      interruption: "speakers" | "headphones";
      humanIdentity: string;
      expires: number;
      instructions: string;
      bargePrelude: boolean;
    }
  >();
  constructor(
    private voice: VoiceAgent,
    private store: Store,
    private opts: LivekitOptions,
  ) {
    if (!opts.apiKey || !opts.apiSecret)
      throw Error("LiveKit API key and secret are required");
    if (opts.serviceToken.length < 32)
      throw Error("LiveKit service token must contain at least 32 characters");
  }
  authorize = (request: Request, remoteAddress?: string) => {
    const u = new URL(request.url);
    return (
      request.method === "POST" &&
      ![
        "forwarded",
        "x-forwarded-for",
        "x-forwarded-host",
        "cf-connecting-ip",
        "origin",
      ].some((h) => request.headers.has(h)) &&
      [
        "/api/voice/tool",
        "/api/voice/log-turn",
        "/api/voice/prepare",
        "/api/voice/context",
        "/api/voice/lk-delta",
      ].includes(u.pathname) &&
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remoteAddress ?? "") &&
      ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) &&
      tokenMatches(
        request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "",
        this.opts.serviceToken,
      )
    );
  };
  mount(app: Hono) {
    app.get("/api/voice/lk-status", async (c) => {
      c.header("cache-control", "no-store");
      let available = false, registered=false, prewarmed=false;
      try {
        const url = new URL(this.opts.workerHealthUrl ?? "http://127.0.0.1:18117/ready");
        if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw Error();
        const response=await fetch(url,{signal:AbortSignal.timeout(1500)});
        const state:any=await response.json();registered=state.registered===true;prewarmed=state.prewarmed===true;
        available=response.ok&&state.ready===true&&registered&&prewarmed;
      } catch {}
      return c.json({available,registered,prewarmed,state:available?"ready":"warming",fallback:true,message:available?"LiveKit worker ready":"Warming up, one moment..."});
    });
    const handle = (fn: (body: any) => unknown) => async (c: any) => {
      c.header("cache-control", "no-store");
      try {
        return c.json(await fn(await c.req.json()));
      } catch (e) {
        const error =
          e instanceof VoiceError
            ? e
            : new VoiceError("Voice spike request failed", 400);
        return c.json({ error: error.message }, error.status);
      }
    };
    app.post(
      "/api/voice/context",
      handle((body) => {
        if(body?.prewarm===true){
          if(Object.keys(body).length!==1)throw new VoiceError("Invalid prewarm request",400);
          return {ready:true,vocabulary:["fleet","acme","han-test","claude-1","codex-1","opencode","ngrok"]};
        }
        const policy = this.sessions.get(body.sessionId);
        if (!policy || policy.expires < Date.now())
          throw new VoiceError("Session not found", 404);
        this.voice.externalTranscript(body.sessionId);
        const terms = [...new Set([
          "fleet", "acme", "han-test", "claude-1", "codex-1", "opencode", "ngrok",
          this.store.getWorkspace(policy.workspaceId)!.name,
          ...this.store.listProjects().filter(p=>p.workspaceId===policy.workspaceId).map(p=>p.name),
          ...this.store.listAgents().filter(a=>a.workspaceId===policy.workspaceId).map(a=>a.name),
        ].map(term=>redact(term).replace(/[\r\n\t]/g," ").slice(0,64)))].slice(0,40);
        let characters = 0;
        const vocabulary = terms.filter(term => { characters += term.length + 2; return characters <= 1024; });
        return { sessionId: body.sessionId, ...policy, tools: this.voice.toolDefinitions(), vocabulary, recentActions: this.voice.recentActions(body.sessionId, policy.save), instructions: this.voice.instructions(policy.workspaceId, policy.save, body.sessionId) };
      }),
    );
    app.get("/api/voice/lk-transcript/:id", (c) => {
      c.header("cache-control","no-store");
      try {
        const policy = this.sessions.get(c.req.param("id"));
        if (!policy || policy.expires < Date.now()) throw new VoiceError("Session not found", 404);
        return c.json({...this.voice.externalTranscript(c.req.param("id")), actionAvailability: policy.save ? {available: true} : {available: false, code: "saving_required", message: "I can't send things while this session isn't being saved; turn off Don't save and ask again"}});
      } catch {
        return c.json({ error: "Session not found" }, 404);
      }
    });
    app.post("/api/voice/lk-delta",handle((body)=>{
      const policy=this.sessions.get(body.sessionId);
      if(!policy||policy.expires<Date.now())throw new VoiceError("Session not found",404);
      return this.voice.updateExternalDraft(body.sessionId,body.turnId,body.text,body.done);
    }));
    app.post(
      "/api/voice/tool",
      handle((body) => {
        if (body.sessionId !== undefined) {
          const policy = this.sessions.get(body.sessionId);
          if (!policy || policy.expires < Date.now()) throw new VoiceError("Session not found", 404);
          return this.voice.executeExternalTool(body.name, body.arguments ?? {}, policy.workspaceId, body.sessionId, body.turnId, policy.save);
        }
        if (
          typeof body.name !== "string" ||
          typeof body.workspaceId !== "string"
        )
          throw new VoiceError("Expected tool name and workspaceId", 400);
        return this.voice.executeTool(
          body.name,
          body.arguments ?? {},
          body.workspaceId,
        );
      }),
    );
    app.post(
      "/api/voice/prepare",
      handle((body) => {
        const policy = this.sessions.get(body.sessionId);
        if (
          !policy ||
          policy.expires < Date.now() ||
          typeof body.text !== "string" ||
          body.text.length > 8000
        )
          throw new VoiceError("Invalid session/input", 400);
        if (body.kind !== "speech") return this.voice.prepareExternalInput(body.sessionId, body.text);
        this.voice.externalTranscript(body.sessionId);
        return {text: redact(speechText(body.text))};
      }),
    );
    app.post(
      "/api/voice/log-turn",
      handle((body) => {
        const policy = this.sessions.get(body.sessionId);
        if (!policy || policy.expires < Date.now())
          throw new VoiceError("Session not found", 404);
        return this.voice.recordExternalTurn(
          body,
          policy.workspaceId,
          policy.save,
        );
      }),
    );
    app.post(
      "/api/voice/lk-token",
      handle(async (body) => {
        const workspaceId = body.workspaceId ?? "default";
        if (
          typeof workspaceId !== "string" ||
          (body.save !== undefined && typeof body.save !== "boolean") ||
          (body.interruption !== undefined && !["speakers", "headphones"].includes(body.interruption))
        )
          throw new VoiceError("Invalid workspace/save policy", 400);
        const instructions = this.voice.instructions(workspaceId);
        for (const [id, s] of this.sessions)
          if (s.expires < Date.now()) this.sessions.delete(id);
        if (this.sessions.size >= 100)
          throw new VoiceError("Too many local voice sessions", 429);
        const sessionId = this.voice.startExternalSession(workspaceId),
          room = "fleet-spike-" + sessionId,
          save = body.save !== false;
        const interruption = body.interruption ?? "speakers";
        const humanIdentity = "human-" + crypto.randomUUID();
        const metadata = { sessionId };
        this.sessions.set(sessionId, {
          workspaceId,
          save,
          interruption,
          humanIdentity,
          instructions,
          bargePrelude: body.bargePrelude === true,
          expires: Date.now() + 1800000,
        });
        const url = this.opts.url ?? "ws://127.0.0.1:7880";
        const httpUrl = url.replace(/^ws/, "http");
        try {
          if (this.opts.provision) await this.opts.provision(room, metadata);
          else {
            await new RoomServiceClient(
              httpUrl,
              this.opts.apiKey,
              this.opts.apiSecret,
            ).createRoom({
              name: room,
              metadata: JSON.stringify(metadata),
              emptyTimeout: 30,
              maxParticipants: 2,
            });
            await new AgentDispatchClient(
              httpUrl,
              this.opts.apiKey,
              this.opts.apiSecret,
            ).createDispatch(room, this.opts.agentName ?? "fleet-voice-spike", {
              metadata: JSON.stringify(metadata),
            });
          }
        } catch {
          this.voice.delete(sessionId);
          this.sessions.delete(sessionId);
          throw new VoiceError("LiveKit is unavailable; use the fallback voice pipeline", 503);
        }
        const token = new AccessToken(this.opts.apiKey, this.opts.apiSecret, {
          identity: humanIdentity,
          ttl: 300,
        });
        token.addGrant({
          roomJoin: true,
          room,
          canPublish: true,
          canSubscribe: true,
          canPublishData: true,
          canUpdateOwnMetadata: false,
        });
        return { url, room, sessionId, save, interruption, token: await token.toJwt() };
      }),
    );
    app.get("/api/voice/lk-page", async (c) => {
      const signal = new URL(this.opts.url ?? "ws://127.0.0.1:7880");
      const cloudOrigins = signal.hostname.endsWith(".livekit.cloud")
        ? " wss://*.livekit.cloud https://*.livekit.cloud"
        : "";
      c.header(
        "content-security-policy",
        `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${new URL(this.opts.url ?? "ws://127.0.0.1:7880").origin} ${new URL((this.opts.url ?? "ws://127.0.0.1:7880").replace(/^ws/, "http")).origin}${cloudOrigins}; media-src 'self' blob:`,
      );
      return c.html(
        await Bun.file(new URL("../ui/voice-lk.html", import.meta.url)).text(),
      );
    });
    app.get("/api/voice/lk-client.js", async (c) => {
      const build = await Bun.build({
        entrypoints: [
          new URL("../ui/voice-lk-client.ts", import.meta.url).pathname,
        ],
        target: "browser",
        minify: true,
      });
      if (!build.success) return c.text("Spike bundle unavailable", 503);
      return c.body(await build.outputs[0]!.text(), 200, {
        "content-type": "text/javascript",
        "cache-control": "no-store",
      });
    });
  }
}
