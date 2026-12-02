import type { Hono } from "hono";
export interface TtsOptions {
  url?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}
const DEFAULT_URL = "http://127.0.0.1:18116";
const MAX_AUDIO = 32 * 1024 * 1024;
// Speech follows the assistant's words; this strips presentation syntax, not personal data.
export function speechText(text: string) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, "")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
    .replace(/<[^>]*>/g, "")
    .replace(
      /(?:https?:\/\/|www\.)[^\s<>()]+/gi,
      (url) => url.match(/[.,;!?]+$/)?.[0] ?? "",
    )
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\*\*|__|~~|`/g, "")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/&amp;/g, "and")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,!?;:])/g, "$1")
    .trim();
}
function endpoint(value: string) {
  const u = new URL(value),
    host = u.hostname.replace(/^\[|\]$/g, "");
  const tail = host.match(/^100\.(\d+)\.(\d+)\.(\d+)$/);
  if (
    !["http:", "https:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (!["localhost", "127.0.0.1", "::1"].includes(host) &&
      !(
        tail &&
        Number(tail[1]) >= 64 &&
        Number(tail[1]) <= 127 &&
        Number(tail[2]) <= 255 &&
        Number(tail[3]) <= 255
      ))
  )
    throw Error("Invalid TTS URL");
  const path = u.pathname.replace(/\/$/, "");
  u.pathname = path.endsWith("/speak") ? path : path + "/speak";
  return u;
}
export function mountTts(app: Hono, options: TtsOptions = {}) {
  app.post("/api/voice/speak", async (c) => {
    c.header("cache-control", "no-store");
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: "Expected JSON with text (1–1500 characters)." },
        400,
      );
    }
    if (
      typeof body?.text !== "string" ||
      !body.text.trim() ||
      body.text.length > 1500
    )
      return c.json({ error: "Text must contain 1–1500 characters." }, 400);
    const text = speechText(body.text);
    if (!text) return c.json({ error: "Text contains no spoken words." }, 400);
    const started = performance.now();
    try {
      const url = endpoint(options.url ?? DEFAULT_URL),
        signal = AbortSignal.any([
          c.req.raw.signal,
          AbortSignal.timeout(options.timeoutMs ?? 20000),
        ]);
      const response = await (options.fetch ?? fetch)(url, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (
        !response.ok ||
        !["audio/wav", "audio/x-wav"].includes(
          (response.headers.get("content-type") ?? "").split(";")[0]!.trim(),
        )
      )
        throw Error("TTS response unavailable");
      const reader = response.body?.getReader();
      if (!reader) throw Error("Empty audio");
      let bytes = 0;
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > MAX_AUDIO) throw Error("Audio limit");
          chunks.push(value);
        }
      } finally {
        await reader.cancel();
      }
      const audio = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) {
        audio.set(chunk, offset);
        offset += chunk.length;
      }
      if (
        signal.aborted ||
        bytes <= 44 ||
        new TextDecoder().decode(audio.subarray(0, 4)) !== "RIFF" ||
        new TextDecoder().decode(audio.subarray(8, 12)) !== "WAVE"
      )
        throw Error("Invalid audio");
      c.header("content-type", "audio/wav");
      c.header("x-tts-ms", String(Math.round(performance.now() - started)));
      return c.body(audio);
    } catch {
      return c.json(
        {
          error:
            "Local speech is unavailable. Check HUB_TTS_URL and start the Woof TTS service; the browser voice can be used instead.",
        },
        503,
      );
    }
  });
}
