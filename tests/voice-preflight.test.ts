import { describe, expect, it, test } from "bun:test";
import { resolveSttUrl, sttUrlCandidates, withTimeout } from "../scripts/voice-preflight";

describe("voice preflight", () => {
  it("offers the env URL first, then the two known local ports", () => {
    const previous = process.env.HUB_STT_URL;
    try {
      process.env.HUB_STT_URL = "http://127.0.0.1:19999/v1/audio/transcriptions";
      const urls = sttUrlCandidates();
      expect(urls[0]).toBe("http://127.0.0.1:19999/v1/audio/transcriptions");
      expect(urls).toContain("http://127.0.0.1:18114/v1/audio/transcriptions");
      expect(urls).toContain("http://127.0.0.1:18104/v1/audio/transcriptions");
    } finally {
      if (previous === undefined) delete process.env.HUB_STT_URL;
      else process.env.HUB_STT_URL = previous;
    }
  });

  it("returns null quickly when no candidate answers", async () => {
    const started = Date.now();
    const found = await resolveSttUrl(150, [
      "http://127.0.0.1:9/v1/audio/transcriptions",
      "http://127.0.0.1:8/v1/audio/transcriptions",
    ]);
    expect(found).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("bounds an operation that never settles", async () => {
    const started = Date.now();
    await expect(withTimeout(new Promise(() => {}), 80, "never")).rejects.toThrow(
      "never did not finish within 80 ms",
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

test("stageGuard is progress-based: output keeps a slow run alive, silence kills it with exit 3", async () => {
  const run = async (body: string) => {
    const p = Bun.spawn(["bun", "-e", `import {stageGuard} from "${import.meta.dir}/../scripts/voice-preflight"; const stage=stageGuard("t",1500); ${body}`], { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  };
  // Total runtime 3 s is twice the idle limit, but a line every 500 ms counts as progress.
  const alive = await run(`for(let i=0;i<6;i++){console.log("tick"+i);await Bun.sleep(500);} process.exit(0)`);
  expect(alive.code).toBe(0);
  // Silence for longer than the limit is killed and names the stage.
  const stuck = await run(`stage("teardown"); setInterval(()=>{},1000);`);
  expect(stuck.code).toBe(3);
  expect(stuck.err).toContain('stage "teardown"');
}, 20000);
