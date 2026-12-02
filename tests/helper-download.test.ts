import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("../helper/fleet-helper.ts", import.meta.url));
const cases = [
  { status: 200, message: "artifact contents" },
  { status: 401, message: "agent token rejected" },
  { status: 404, message: "not found" },
  { status: 500, message: "hub download error" },
  { status: 206, message: "incomplete download" },
  { status: null, message: "" },
];

for (const { status, message } of cases) {
  for (const explicitOutput of [false, true]) {
    test(`helper download ${status ?? "network error"} with ${explicitOutput ? "--out" : "default output"}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "fleet-download-"));
      const filename = explicitOutput ? "requested.txt" : "artifact.txt";
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
          if (status === 200) {
            return new Response(message, { headers: { "content-disposition": 'attachment; filename="artifact.txt"' } });
          }
          return Response.json({ error: message }, { status: status ?? 500 });
        },
      });
      const hubUrl = server.url.origin;
      try {
        if (status === null) await server.stop(true);
        const child = Bun.spawn(
          [process.execPath, helper, "download", "artifact-id", ...(explicitOutput ? ["--out", filename] : [])],
          { cwd, env: { FLEET_URL: hubUrl, FLEET_TOKEN: "test-token" }, stdout: "pipe", stderr: "pipe" },
        );
        const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        if (status === 200) {
          expect(exit).toBe(0);
          expect(await Bun.file(join(cwd, filename)).text()).toBe(message);
          return;
        }
        expect(readdirSync(cwd)).toEqual([]);
        expect(exit).toBe(1);
        if (status === 404) {
          expect(stderr).toContain("404");
          expect(stderr).toContain("not found, or this agent cannot see it (an artifact must be attached to a task or message you can read)");
        } else if (status !== null) {
          expect(stderr.trim()).toBe(message);
        } else {
          expect(stderr.trim()).not.toBe("");
        }
      } finally {
        if (status !== null) await server.stop(true);
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  }
}
