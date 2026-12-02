// AGEN-148: backups need rsync and python3; without them the script says so in one plain line instead of a shell's "not found".
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("backup.sh names the missing tool and how to install it, before it touches anything", () => {
  const dir = mkdtempSync(join(tmpdir(), "backup-tools-")), empty = join(dir, "empty-bin");
  mkdirSync(empty); mkdirSync(join(dir, "data")); writeFileSync(join(dir, "fleet.db"), "x");
  try {
    const r = Bun.spawnSync(["/bin/sh", join(import.meta.dir, "..", "scripts", "backup.sh"), join(dir, "fleet.db"), join(dir, "data"), join(dir, "dest")], { env: { PATH: empty }, stderr: "pipe", stdout: "pipe" });
    const err = r.stderr.toString();
    expect(r.exitCode).toBe(1);
    expect(err).toContain("backups need rsync");
    expect(err).toMatch(/install it/);
    expect(err.trim().split("\n")).toHaveLength(1);              // one line, no shell noise
    expect(Bun.spawnSync(["ls", join(dir, "dest")], { stderr: "pipe" }).exitCode).not.toBe(0);   // nothing was created
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
