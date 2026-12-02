import { test, expect, afterEach } from "bun:test";
import { createApp } from "../src/app";
import { rmSync } from "node:fs";
const fixtures: ReturnType<typeof createApp>[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const f of fixtures.splice(0)) {
    f.store.db.close();
    rmSync(f.hub.dataDir, { recursive: true, force: true });
  }
});
function wav() {
  const b = Buffer.alloc(4844);
  b.write("RIFF");
  b.writeUInt32LE(b.length - 8, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(24000, 24);
  b.writeUInt32LE(48000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(4800, 40);
  return b;
}
function setup(tts: any = {}) {
  const f = createApp(":memory:", "human", { tts });
  fixtures.push(f);
  return {
    ...f,
    call: (text: unknown, token = "human") =>
      f.app.request("/api/voice/speak", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text }),
      }),
  };
}
test("human-only TTS proxy forwards plain speech to real fake HTTP service and returns uncached WAV with timing", async () => {
  let payload: any;
  const audio = wav();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      expect(new URL(req.url).pathname).toBe("/speak");
      payload = await req.json();
      return new Response(audio, { headers: { "content-type": "audio/wav" } });
    },
  });
  servers.push(server);
  const f = setup({ url: `http://127.0.0.1:${server.port}` });
  const before = f.store.touchesFor().length;
  const response = await f.call(
    "# Update\n\n- **Review** [the task](https://example.com/task).\n- Run `check` and visit https://example.com/private.",
  );
  expect(response.status).toBe(200);
  expect(payload).toEqual({
    text: "Update Review the task. Run check and visit.",
  });
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(
    new Uint8Array(audio),
  );
  expect(response.headers.get("content-type")).toBe("audio/wav");
  expect(Number(response.headers.get("x-tts-ms"))).toBeGreaterThanOrEqual(0);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(f.store.touchesFor().length).toBe(before);
});
test("TTS route rejects missing and agent auth, invalid text, and markdown-only content without contacting service", async () => {
  let calls = 0;
  const f = setup({
    fetch: async () => {
      calls++;
      return new Response(wav());
    },
  });
  expect((await f.call("Hello", "bad")).status).toBe(401);
  const a = f.store.addAgent({
    name: "worker",
    owner: "owner",
    device: "Mac",
    skills: [],
  });
  expect((await f.call("Hello", a.token)).status).toBe(401);
  for (const value of [
    "",
    "  ",
    123,
    null,
    "x".repeat(1501),
    "https://example.com",
  ])
    expect((await f.call(value)).status).toBe(400);
  expect(calls).toBe(0);
});
test("unreachable or failed TTS gives a clear 503 browser fallback without leaking text", async () => {
  const f = setup({
    fetch: async () => {
      throw new Error("private assistant speech");
    },
  });
  const response = await f.call("private assistant speech");
  expect(response.status).toBe(503);
  const body: any = await response.json();
  expect(body.error).toContain("HUB_TTS_URL");
  expect(body.error).not.toContain("private assistant speech");
  const g = setup({
    fetch: async () => new Response("private speech", { status: 500 }),
  });
  expect((await g.call("Hello")).status).toBe(503);
});
test("TTS validates local URL, upstream audio and timeout", async () => {
  const invalid = setup({ url: "https://public.example/speak" });
  expect((await invalid.call("Hello")).status).toBe(503);
  const bad = setup({
    fetch: async () =>
      new Response("not a wav", { headers: { "content-type": "audio/wav" } }),
  });
  expect((await bad.call("Hello")).status).toBe(503);
  const slow = setup({
    timeoutMs: 5,
    fetch: async (_url: any, init: any) => {
      await new Promise((_, reject) =>
        init.signal.addEventListener("abort", () =>
          reject(new Error("timeout")),
        ),
      );
      return new Response(wav());
    },
  });
  expect((await slow.call("Hello")).status).toBe(503);
});

test("Python service serializes inference, caches text/voice pairs and validates its protocol", async () => {
  const p = Bun.spawn(["python3", "-B", "tests/tts_service_test.py"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  expect({ code, details: code ? stdout + stderr : "" }).toEqual({
    code: 0,
    details: "",
  });
}, 10000);

test("default speech proxy port is 18116, leaving 18115 for whisper.cpp STT", async () => {
  let endpoint = "";
  const f = setup({
    fetch: async (input: any) => {
      endpoint = String(input);
      return new Response(wav(), { headers: { "content-type": "audio/wav" } });
    },
  });
  expect((await f.call("Ready")).status).toBe(200);
  expect(endpoint).toBe("http://127.0.0.1:18116/speak");
});
