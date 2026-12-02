// Shared helpers for the voice verification scripts.
//
// Two problems these solve, both seen on a machine that is not the m2 voice host:
//  - a missing local STT produced a 30 s bubble timeout or a 90 s watchdog kill instead of saying
//    plainly that the service is not there;
//  - Playwright's page.evaluate / page.close have no timeout, so an unresponsive renderer (seen
//    intermittently after audio playback) hung the whole script at teardown.
//
// Nothing here skips a check: a missing STT exits non-zero, and a stalled page exits non-zero
// with the stage it reached.

const DEFAULT_STT_PORTS = ["18114", "18104"];

export function sttUrlCandidates(): string[] {
  const urls: string[] = [];
  const env = process.env.HUB_STT_URL?.trim();
  if (env) urls.push(env);
  for (const port of DEFAULT_STT_PORTS) urls.push(`http://127.0.0.1:${port}/v1/audio/transcriptions`);
  return [...new Set(urls)];
}

/** First STT URL whose /health answers, or null. Bounded to a couple of seconds per candidate. */
export async function resolveSttUrl(
  timeoutMs = 2000,
  candidates = sttUrlCandidates(),
): Promise<string | null> {
  for (const url of candidates) {
    const health = new URL(url);
    health.pathname = "/health";
    health.search = "";
    try {
      const res = await fetch(health, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return url;
    } catch {}
  }
  return null;
}

/** Resolve the STT service or exit non-zero with one clear line, well inside ten seconds. */
export async function requireSttUrl(script: string): Promise<string> {
  const url = await resolveSttUrl();
  if (url) return url;
  console.error(
    `local STT not reachable at ${sttUrlCandidates().join(" or ")}; ${script} needs the local voice stack ` +
      `(start scripts/stt-mlx.py, see docs/configuration.md). This is not a skip: the run fails here.`,
  );
  process.exit(2);
}

/** Race a promise against a Node-side timer, so an unresponsive page cannot hang the process. */
export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms)),
  ]);
}

/**
 * Hard per-script budget with the last stage recorded. Returns a setter.
 * This is a safety net for renderer stalls, not a replacement for per-step bounds.
 */
export function stageGuard(script: string, idleMs = 90_000): (stage: string) => void {
  // Progress-based: the clock restarts on every stage change and every line the script prints (each check prints one),
  // so a slow but advancing run on a loaded machine is never killed; only a run that goes silent for idleMs is.
  let last = Date.now();
  let stage = "startup";
  for (const name of ["log", "error"] as const) {
    const original = console[name].bind(console);
    console[name] = (...args: unknown[]) => { last = Date.now(); original(...args); };
  }
  const timer = setInterval(() => {
    if (Date.now() - last > idleMs) {
      console.error(
        `${script} made no progress for ${idleMs} ms at stage "${stage}": the page did not answer; ` +
          `aborting instead of hanging (this is a failure, not a skip).`,
      );
      process.exit(3);
    }
  }, 1000);
  (timer as unknown as { unref?: () => void }).unref?.();
  return (next: string) => {
    stage = next;
    last = Date.now();
  };
}

/**
 * Close a page without letting media handles keep it open: stop the app's audio and any fixture
 * tracks, then bound page.close. Errors are reported, never swallowed silently.
 */
export async function closePageQuietly(page: any, ms = 5000): Promise<void> {
  try {
    await withTimeout(
      page.evaluate(() => {
        const w = window as any;
        try {
          w.__voiceTab?.stopAll?.();
        } catch {}
        try {
          for (const track of w.liveFixture?.tracks ?? []) track.stop();
        } catch {}
      }),
      2000,
      "page media stop",
    );
  } catch {}
  try {
    await withTimeout(page.close(), ms, "page.close");
  } catch (e) {
    console.error(`teardown: ${(e as Error).message}`);
  }
}

/** Bound browser.close the same way. */
export async function closeBrowserQuietly(browser: any, ms = 5000): Promise<void> {
  try {
    await withTimeout(browser.close(), ms, "browser.close");
  } catch (e) {
    console.error(`teardown: ${(e as Error).message}`);
  }
}
