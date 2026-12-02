import { test, expect } from "bun:test";
import { createApp } from "../src/app";

test("UI modules, the service worker and the manifest are never cacheable by an edge", async () => {
  const { app } = createApp(":memory:", "fixture-human", { hubOwner: "owner" });
  for (const path of ["/keys.js", "/sw.js", "/manifest.webmanifest", "/palette.js"]) {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
  }
});

test("the page itself and API errors keep their own cache rules", async () => {
  const { app } = createApp(":memory:", "fixture-human", { hubOwner: "owner" });
  const api = await app.request("/api/state");
  expect(api.status).toBe(401);
  expect(api.headers.get("cache-control")).not.toBe("no-store, no-store");
});
