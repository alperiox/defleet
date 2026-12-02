#!/usr/bin/env bun
// AGEN-144: generates docs/media screenshots for all 9 new features (light/dark x 1440/390)
// plus browser screenshots of the updated/new SVG diagrams using the shared demo hub (scripts/demo-hub.ts).
// Usage: bun scripts/make-site-shots.ts [media-dir] [diagrams-out-dir]
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { present } from "../src/present";
import { createDemoHub, DEMO_HUMAN, DEMO_OWNER, NOTES_HTML, REPORT_HTML } from "./demo-hub";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");

const mediaDir = resolve(process.argv[2] ?? "docs/media");
const diagramDir = resolve(process.argv[3] ?? "artifacts/agen-144");
mkdirSync(mediaDir, { recursive: true });
mkdirSync(diagramDir, { recursive: true });

const WIDTHS = [1440, 390] as const;
const THEMES = ["light", "dark"] as const;

const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" });
const captured: { file: string; bytes: number }[] = [];

async function snap(page: any, dir: string, name: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  if (overflow) throw new Error(`Horizontal overflow detected on ${name}`);
  const file = join(dir, name);
  await page.screenshot({ path: file });
  captured.push({ file, bytes: statSync(file).size });
}

async function openContext(width: number, theme: "light" | "dark") {
  const mobile = width <= 420;
  const ctx = await browser.newContext({
    viewport: { width, height: mobile ? 844 : 900 },
    colorScheme: theme,
    hasTouch: mobile,
    isMobile: mobile,
    reducedMotion: "reduce",
    timezoneId: "UTC",
  });
  await ctx.addInitScript((tok: string) => {
    localStorage.setItem("fleet-tour-done", "1");
    localStorage.setItem("fleet-human-token", tok);
  }, DEMO_HUMAN);
  return ctx;
}

try {
  // 1. HTML pane (present multi-file switcher + Show button) & web-link fallback
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const demo = createDemoHub();
      try {
        const { hub, base, claudeMade, claudeAgent, uploadArtifact } = demo;
        const r1 = await uploadArtifact("latency-report.html", REPORT_HTML, claudeMade.token);
        const r2 = await uploadArtifact("release-notes.html", NOTES_HTML, claudeMade.token);
        const r3 = await uploadArtifact("trace-summary.html", NOTES_HTML, claudeMade.token);
        hub.humanDm("claude-laptop", "Share the latency report and release notes.");
        hub.say(claudeAgent, "dm:human", "Attached the trace summary and opened the presentation.", [r3]);
        await present(hub, claudeAgent, { artifact_ids: [r1, r2], title: "Latency & Release" });
        hub.say(claudeAgent, "dm:human", "Reference docs: https://example.com/blocked-frame-demo");

        const ctx = await openContext(width, theme);
        const page = await ctx.newPage();
        await page.route("**/api/link-check*", (route: any) =>
          route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ frameable: false, reason: "the site refuses framing (X-Frame-Options: DENY)" }) })
        );
        try {
          await page.goto(`${base}/#/dm/claude-laptop`);
          await page.locator("iframe.hpane-frame").waitFor({ timeout: 10000 });
          await page.waitForTimeout(500);
          await snap(page, mediaDir, `html-pane-${width}-${theme}.png`);

          if (width <= 420) await page.locator(".hpane-bar button.hpane-back").click();
          await page.locator("#thread-msgs .msg", { hasText: "example.com" }).getByRole("button", { name: "Show" }).click();
          await page.locator(".web-fallback", { hasText: "This site does not allow being shown here." }).waitFor({ timeout: 8000 });
          await page.waitForTimeout(300);
          await snap(page, mediaDir, `html-fallback-${width}-${theme}.png`);
        } finally {
          await ctx.close();
        }
      } finally {
        demo.cleanup();
      }
    }
  }

  // 2. Skills, 3. Checklist + Status panel, 4. Health bar, 5. Workspace delete, 6. Code mirror, 7. Voice, 8. Notifications, 9. Code block cap
  for (const theme of THEMES) {
    for (const width of WIDTHS) {
      const demo = createDemoHub({
        problemCause: {
          errorLine: "The 'gpt-99-preview' model is not supported when using Codex with a ChatGPT account",
          cause: "model-unsupported",
          failedTurns: 4,
        },
      });
      try {
        const { f, hub, store, base, sandbox, claudeAgent, opencodeAgent } = demo;
        const archivedLab = hub.createWorkspace("Archived lab");
        store.addAgent({ name: "lab-bot", owner: DEMO_OWNER, device: "studio-mac", skills: [], workspaceId: archivedLab.id });
        store.addAgent({ name: "sandbox-bot", owner: DEMO_OWNER, device: "studio-mac", skills: [], workspaceId: sandbox.id });

        // Task with checklist
        const task = hub.humanCreateTask({ title: "Add workspace lifecycle controls", project: "kapi", description: "Preview, soft-delete, restore and purge.", acceptance: "All lifecycle states verified." });
        hub.claim(claudeAgent, task.key);
        hub.postStatus(claudeAgent, task.key, "in_progress", "Implementing preview and restore UI");
        hub.setChecklist(claudeAgent, task.key, [
          { text: "Add delete preview endpoint", status: "done" },
          { text: "Write DB backup before deletion", status: "done" },
          { text: "Render Restore & Purge controls", status: "doing" },
          { text: "Verify phone and desktop layouts", status: "pending" },
        ]);

        // Notifications (done task + message)
        const doneTask = hub.humanCreateTask({ title: "Optimize connection pool", project: "kapi", description: "Reduce p50.", acceptance: "Tests pass." });
        hub.claim(opencodeAgent, doneTask.key);
        hub.attachEvidence(opencodeAgent, doneTask.key, { kind: "test", ref: "bun test: 42 pass" });
        hub.complete(opencodeAgent, doneTask.key);

        // Soft-delete Archived lab so Settings > Deleted workspaces shows Restore & Purge
        await f.app.request("/api/workspaces/" + archivedLab.id, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${DEMO_HUMAN}`, "content-type": "application/json" },
          body: JSON.stringify({ name: "Archived lab" }),
        });

        // Schedule a real status update so the panel shows an active schedule
        await f.app.request("/api/schedules", {
          method: "POST",
          headers: { Authorization: `Bearer ${DEMO_HUMAN}`, "content-type": "application/json" },
          body: JSON.stringify({ agentId: claudeAgent.id, kind: "checkin", everyMinutes: 120, prompt: "Summarize open checklist progress" }),
        });

        // DM with long fenced code block
        hub.humanDm("claude-laptop", "Show the sample payload.");
        const longLines = Array.from({ length: 45 }, (_, i) => `  { "step": ${i + 1}, "status": "ok", "latencyMs": ${40 + (i % 15)}, "note": "pool-worker-${i % 4}" },`).join("\n");
        hub.say(claudeAgent, "dm:human", "Here is the captured trace:\n\n```json\n[\n" + longLines + "\n]\n```");

        // Mirror with MR tip + skipped secret + clean made-up upstream URL
        await demo.seedMirror({ withMrAndDirty: true, displayUpstream: "https://git.example/acme/upstream-demo.git" });
        await f.app.request("/api/health", { headers: { Authorization: `Bearer ${DEMO_HUMAN}` } });

        const ctx = await openContext(width, theme);
        const page = await ctx.newPage();
        try {
          // (2) Skills tab (edited skill with version history + scope/publish visible)
          await page.goto(`${base}/#/skills`);
          await page.locator("#v-skills").waitFor();
          await page.locator("#v-skills").getByText("release-notes").first().click();
          if (width <= 420) await page.locator("#v-skills").getByRole("checkbox", { name: "All workspaces" }).scrollIntoViewIfNeeded().catch(() => {});
          await page.waitForTimeout(300);
          await snap(page, mediaDir, `skills-${width}-${theme}.png`);

          // (3a) Task checklist
          await page.goto(`${base}/#/task/${task.key}`);
          await page.locator("#v-task").waitFor();
          await page.locator("#v-task .sec", { hasText: /Checklist/i }).scrollIntoViewIfNeeded();
          await page.waitForTimeout(300);
          await snap(page, mediaDir, `checklist-${width}-${theme}.png`);

          // (3b) Status updates panel & (9) Fenced code block cap
          await page.goto(`${base}/#/dm/claude-laptop`);
          await page.locator("#thread-msgs .msg").first().waitFor();
          await page.waitForTimeout(400);
          await snap(page, mediaDir, `code-block-cap-${width}-${theme}.png`);

          await page.locator("#schedule-header").click();
          await page.waitForTimeout(400);
          await snap(page, mediaDir, `status-panel-${width}-${theme}.png`);
          await page.locator("#schedule-header").click();

          // (4) Health bar (healthy claude-laptop + model-unsupported opencode-mac)
          await page.goto(`${base}/#/health`);
          await page.locator("#v-health").waitFor();
          await page.waitForTimeout(300);
          await snap(page, mediaDir, `health-${width}-${theme}.png`);

          // (6) Code tab with mirrored gl/ refs
          await page.goto(`${base}/#/code`);
          await page.waitForFunction(() => document.getElementById("v-code")?.textContent?.includes("Mirror of"));
          await page.waitForTimeout(300);
          await snap(page, mediaDir, `code-mirror-${width}-${theme}.png`);

          // (8) Notification strip + Done-task mute in Settings
          await page.goto(`${base}/#/settings`);
          await page.locator("#v-settings").waitFor();
          await page.locator("#notification-feed summary").click().catch(() => {});
          await page.locator("[data-notify-done]").scrollIntoViewIfNeeded().catch(() => {});
          await page.waitForTimeout(300);
          await snap(page, mediaDir, `notifications-${width}-${theme}.png`);

          // (5) Workspace delete dialog over Settings
          await page.locator("#wsSelect").selectOption(sandbox.id);
          await page.waitForTimeout(200);
          await page.locator("#v-settings").getByRole("button", { name: /Delete/i }).first().click();
          await page.getByRole("dialog").waitFor();
          await page.waitForTimeout(300);
          await snap(page, mediaDir, `workspace-delete-${width}-${theme}.png`);
          await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();

          // (7) Voice tab
          await page.goto(`${base}/#/voice`);
          await page.locator("#v-voice").waitFor();
          await page.waitForTimeout(400);
          await snap(page, mediaDir, `voice-${width}-${theme}.png`);
        } finally {
          await ctx.close();
        }
      } finally {
        demo.cleanup();
      }
    }
  }

  // Diagrams browser verification in light & dark
  const styleBlock = /<style>([\s\S]*?)<\/style>/.exec(readFileSync("docs/workflows.template.html", "utf8"))?.[1] ?? "";
  const diagramNames = ["overview", "code", "devices", "htmlViewer", "workspaceDelete"];
  const svgs = diagramNames.map((n) => `<h3>${n}</h3>` + readFileSync(`docs/diagrams/${n}.svg`, "utf8")).join("\n");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${styleBlock}</style></head><body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
<pattern id="hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><rect width="8" height="8" class="hatch-bg"/><rect width="3" height="8" class="hatch-fg"/></pattern>
</defs></svg>
<div class="wrap">${svgs}</div></body></html>`;
  for (const theme of THEMES) {
    const ctx = await browser.newContext({ viewport: { width: 960, height: 900 }, colorScheme: theme });
    const page = await ctx.newPage();
    await page.setContent(html);
    await page.waitForTimeout(200);
    const file = join(diagramDir, `diagrams-${theme}.png`);
    await page.screenshot({ path: file, fullPage: true });
    captured.push({ file, bytes: statSync(file).size });
    await ctx.close();
  }
} finally {
  await browser.close();
}

const mediaBytes = captured.filter((c) => c.file.startsWith(mediaDir)).reduce((s, c) => s + c.bytes, 0);
console.log(`Captured ${captured.length} screenshots; docs/media new total: ${(mediaBytes / (1024 * 1024)).toFixed(2)} MB`);
for (const c of captured) console.log(`  ${c.file} (${(c.bytes / 1024).toFixed(1)} KB)`);
if (mediaBytes > 8 * 1024 * 1024) throw new Error(`Total new media ${(mediaBytes / (1024 * 1024)).toFixed(2)} MB exceeds 8 MB limit`);
