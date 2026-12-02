import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// AGEN-82: view() runs on every /api/state refresh. A synchronous git spawn per task froze the whole hub
// (80 blocking spawns, about 1.1 s per request), so requests queued for tens of seconds.
const source = readFileSync(new URL("../src/auto-integration.ts", import.meta.url), "utf8");
const body = (name: string) => {
  const start = source.indexOf(name);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n return {pending,alerts,projects", start);
  return source.slice(start, end > start ? end : start + 4000);
};

test("integration view() never spawns git synchronously", () => {
  const view = source.slice(source.indexOf(" async view("), source.indexOf(" async view(") + 400) + body("private async buildView");
  expect(view).not.toContain("spawnSync");
  expect(view).not.toContain("this.head(");
});

test("heads() reads all branch tips with one asynchronous git call", () => {
  const heads = source.slice(source.indexOf("private async heads("), source.indexOf("private async heads(") + 600);
  expect(heads).toContain("for-each-ref");
  expect(heads).not.toContain("spawnSync");
});

test("concurrent view() calls share one computation", () => {
  expect(source).toContain("this.views.get(key)");
});
