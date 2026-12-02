// bun scripts/verify-mobile.ts [output-directory]
// Verification for Mobile PWA, Web Push notifications, Bottom Nav, and mobile UX polish.
import { createRequire } from "node:module";
import { mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import crypto from "node:crypto";
import { createApp } from "../src/app";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core");
const output = resolve(process.argv[2] ?? "artifacts/mobile");
mkdirSync(output, { recursive: true });

// Mock FCM push server
const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const urlStr = typeof input === "string" ? input : input?.url ?? "";
  if (urlStr.startsWith("https://fcm.googleapis.com/")) {
    return new Response(null, { status: 201 });
  }
  return origFetch(input, init);
}) as any;

const subEcdh = crypto.createECDH("prime256v1");
subEcdh.generateKeys();
const mockPubKeyB64Url = subEcdh.getPublicKey().toString("base64url");
const mockAuthB64Url = crypto.randomBytes(16).toString("base64url");

const browser = await chromium.launch({
  headless: true,
  channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome"
});

const checks: Record<string, any> = {};

try {
  // --- Test 1: PWA Manifest, Service Worker, and App Head Tags ---
  console.log("Checking PWA Manifest, SW, and App Head Tags...");
  {
    const { app, hub, store } = createApp(":memory:", "preview-token");
    const resManifest = await app.request("/manifest.webmanifest");
    if (resManifest.status !== 200) throw new Error("Manifest HTTP status not 200");
    const manifest = await resManifest.json();
    if (manifest.name !== "Fleet" || manifest.display !== "standalone") {
      throw new Error("Invalid manifest configuration");
    }

    const resSw = await app.request("/sw.js");
    if (resSw.status !== 200) throw new Error("sw.js HTTP status not 200");
    const swText = await resSw.text();
    if (!swText.includes("addEventListener(\"push\"") || !swText.includes("addEventListener(\"notificationclick\"")) {
      throw new Error("sw.js missing push/notificationclick listeners");
    }
    if (!swText.includes("You are offline; the hub is unreachable.")) {
      throw new Error("sw.js missing offline fallback message");
    }

    checks.pwaAssets = {
      manifest: "pass",
      serviceWorker: "pass",
      iconsCount: manifest.icons.length
    };
    store.db.close();
    rmSync(hub.dataDir, { recursive: true, force: true });
  }

  // --- Test 2: iOS Guidance State (In-browser Safari on iPhone) ---
  console.log("Checking iOS in-browser guidance state...");
  for (const theme of ["light", "dark"]) {
    const { app, hub, store } = createApp(":memory:", "preview-token");
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      colorScheme: theme as any,
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
    });

    await page.route("**/*", async (route: any) => {
      const req = route.request(), url = new URL(req.url());
      if (url.pathname === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": preview\n\n" });
      const response = await app.fetch(new Request(req.url(), {
        method: req.method(),
        headers: req.headers(),
        body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer()
      }));
      const body = await response.text();
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body });
    });

    await page.goto("http://localhost:3000/?token=preview-token#/settings");
    await page.locator(".phone-card").waitFor();

    // Verify iOS guidance box is present
    const guidance = page.locator(".phone-guidance");
    await guidance.waitFor();
    const text = await guidance.innerText();
    if (!text.includes("Add to Home Screen") || !text.includes("iPhone / iPad")) {
      throw new Error("iOS guidance missing required Add to Home Screen instructions");
    }

    // Verify enable button is disabled with guidance
    const enableBtn = page.locator("#enable-push-btn");
    if (!(await enableBtn.isDisabled())) {
      throw new Error("Enable button should be disabled when running in iOS browser before standalone installation");
    }

    const guidanceScreenshot = `${output}/mobile-settings-ios-guidance-${theme}-390.png`;
    await page.screenshot({ path: guidanceScreenshot, fullPage: false });

    checks[`iosGuidance-${theme}`] = { status: "pass", screenshot: guidanceScreenshot };
    await page.close();
    store.db.close();
    rmSync(hub.dataDir, { recursive: true, force: true });
  }

  // --- Test 2.5: Safe Area Inset Check (iPhone XR / iOS 18.5: 390px with 47px top inset) ---
  console.log("Checking safe-area insets at 390px with 47px top inset...");
  for (const theme of ["light", "dark"]) {
    const { app, hub, store } = createApp(":memory:", "preview-token");
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 },
      colorScheme: theme as any
    });

    await page.route("**/*", async (route: any) => {
      const r = route.request(), url = new URL(r.url());
      if (url.pathname === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": preview\n\n" });
      const response = await app.fetch(new Request(r.url(), {
        method: r.method(),
        headers: r.headers(),
        body: ["GET", "HEAD"].includes(r.method()) ? undefined : r.postDataBuffer()
      }));
      const body = await response.text();
      await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body });
    });

    await page.goto("http://localhost:3000/?token=preview-token#/inbox");
    await page.locator("#app:not([hidden])").waitFor();

    // Emulate iOS 18.5 iPhone XR safe area top inset: 47px
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--safe-top", "47px");
    });

    // Check tappable controls (#burger) start below the inset (y >= 47px)
    const burger = page.locator("#burger");
    const burgerBox = await burger.boundingBox();
    if (!burgerBox) throw new Error("Burger button not found");
    if (burgerBox.y < 47) {
      throw new Error(`Burger button overlaps status bar: y=${burgerBox.y}px, expected >= 47px`);
    }

    // Check title is visible and not covered by status bar
    const title = page.locator(".mobilebar .name");
    const titleBox = await title.boundingBox();
    if (!titleBox) throw new Error("Header title not found");
    if (titleBox.y < 47) {
      throw new Error(`Header title covered by status bar: y=${titleBox.y}px, expected >= 47px`);
    }

    // Check theme-color matches header
    const expectedThemeColor = theme === "dark" ? "#161615" : "#ffffff";
    const allThemeColors = await page.locator('meta[name="theme-color"]').evaluateAll((els: any[]) => els.map(e => e.content));
    if (!allThemeColors.includes(expectedThemeColor)) {
      throw new Error(`Theme color meta missing ${expectedThemeColor}; found: ${allThemeColors.join(", ")}`);
    }

    const safeScreenshot = `${output}/mobile-safe-area-header-${theme}-390.png`;
    await page.screenshot({ path: safeScreenshot, fullPage: false });

    checks[`safeArea-${theme}`] = {
      status: "pass",
      burgerY: burgerBox.y,
      titleY: titleBox.y,
      screenshot: safeScreenshot
    };

    await page.close();
    store.db.close();
    rmSync(hub.dataDir, { recursive: true, force: true });
  }

  // --- Test 3: Full Mobile UI, Bottom Nav, Push Registration, Screenshots ---
  console.log("Running visual checks across themes and viewports (390px phone and 1440px desktop)...");
  for (const theme of ["light", "dark"]) {
    for (const width of [390, 1440]) {
      const height = width === 390 ? 844 : 900;
      const { app, hub, store } = createApp(":memory:", "preview-token");

      // Seed mock state: an agent and a pending request
      const createdAgent = store.addAgent({ name: "codex-1", owner: "owner", device: "MacBook Pro", skills: [] });
      const agent = store.agentById(createdAgent.id)!;
      const req = hub.askHuman(agent, { kind: "permission", text: "Run database migration script on staging?" });
      const task = hub.humanCreateTask({ title: "Implement Mobile PWA", project: "demo" });

      const page = await browser.newPage({
        viewport: { width, height },
        colorScheme: theme as any,
        reducedMotion: "reduce"
      });

      const pageErrors: string[] = [];
      page.on("pageerror", (e: Error) => pageErrors.push(e.message));

      // Inject Push / SW mocks
      await page.addInitScript(({ pubKey, authSecret }) => {
        let sub: any = null;
        const mockSub = {
          endpoint: "https://fcm.googleapis.com/fcm/send/mock-client-12345",
          expirationTime: null,
          options: { userVisibleOnly: true },
          getKey(name: string) {
            if (name === "p256dh") return new Uint8Array([4, 1, 2, 3]).buffer;
            if (name === "auth") return new Uint8Array([5, 6, 7, 8]).buffer;
            return null;
          },
          toJSON() {
            return {
              endpoint: this.endpoint,
              keys: {
                p256dh: pubKey,
                auth: authSecret
              }
            };
          },
          unsubscribe() {
            sub = null;
            return Promise.resolve(true);
          }
        };

        (window as any).Notification = class {
          static permission = "default";
          static requestPermission() {
            (window as any).Notification.permission = "granted";
            return Promise.resolve("granted");
          }
          constructor(public title: string, public opts: any) {}
          close() {}
        };

        if ("serviceWorker" in navigator) {
          const mockReg = {
            pushManager: {
              getSubscription: () => Promise.resolve(sub),
              subscribe: () => {
                sub = mockSub;
                return Promise.resolve(mockSub);
              }
            },
            showNotification: () => Promise.resolve()
          };
          (navigator.serviceWorker as any).register = () => Promise.resolve(mockReg);
          Object.defineProperty(navigator.serviceWorker, "ready", {
            get: () => Promise.resolve(mockReg)
          });
        }

        (window as any).lastAppBadge = null;
        (navigator as any).setAppBadge = (count: number) => {
          (window as any).lastAppBadge = count;
          return Promise.resolve();
        };
        (navigator as any).clearAppBadge = () => {
          (window as any).lastAppBadge = 0;
          return Promise.resolve();
        };
      }, { pubKey: mockPubKeyB64Url, authSecret: mockAuthB64Url });

      await page.route("**/*", async (route: any) => {
        const r = route.request(), url = new URL(r.url());
        if (url.pathname === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": preview\n\n" });
        const response = await app.fetch(new Request(r.url(), {
          method: r.method(),
          headers: r.headers(),
          body: ["GET", "HEAD"].includes(r.method()) ? undefined : r.postDataBuffer()
        }));
        const body = await response.text();
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body });
      });

      try {
        // Go to Needs you (inbox)
        await page.goto("http://localhost:3000/?token=preview-token#/inbox");
        await page.locator("#v-inbox:not([hidden])").waitFor();

        // Check horizontal overflow
        const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        if (hasOverflow) throw new Error(`Sideways overflow at ${width}px (${theme})`);

        // Check App Badge was set
        const badgeCount = await page.evaluate(() => (window as any).lastAppBadge);
        if (badgeCount !== 1) throw new Error(`App badge expected 1, got ${badgeCount}`);

        if (width === 390) {
          // Verify bottom nav visibility and targets
          const bottomNav = page.locator("#bottomNav");
          if (!(await bottomNav.isVisible())) throw new Error("Bottom nav not visible at 390px");

          const bnavInbox = page.locator("#bnav-inbox");
          const bnavBox = await bnavInbox.boundingBox();
          if (!bnavBox || bnavBox.height < 44 || bnavBox.width < 44) {
            throw new Error(`Bottom nav touch target too small: ${JSON.stringify(bnavBox)}`);
          }

          // Badge on bottom nav
          const bnavBadge = page.locator("#bnav-badge");
          if (!(await bnavBadge.isVisible()) || (await bnavBadge.innerText()) !== "1") {
            throw new Error("Bottom nav badge did not show pending request count");
          }

          // Active indicator on inbox
          if (!(await bnavInbox.evaluate((el: HTMLElement) => el.classList.contains("active")))) {
            throw new Error("bnav-inbox not marked active on inbox route");
          }

          // Assertion (1): No emoji glyph characters in the bottom nav text
          const bnavItems = await page.locator("#bottomNav .bnav-item").all();
          for (const item of bnavItems) {
            const text = await item.innerText();
            const emojiMatch = text.match(/\p{Extended_Pictographic}|\p{Emoji_Presentation}/u);
            if (emojiMatch) {
              throw new Error(`Found emoji glyph "${emojiMatch[0]}" in bottom nav item: "${text}"`);
            }
          }

          // Capture screenshots light/dark at 390 of the bottom nav (each tab selected)
          const navInboxPath = `${output}/mobile-bottom-nav-inbox-${theme}-390.png`;
          await page.screenshot({ path: navInboxPath, fullPage: false });

          await page.locator("#bnav-room").click();
          await page.locator("#bnav-room.active").waitFor();
          const navRoomPath = `${output}/mobile-bottom-nav-room-${theme}-390.png`;
          await page.screenshot({ path: navRoomPath, fullPage: false });

          await page.locator("#bnav-tasks").click();
          await page.locator("#bnav-tasks.active").waitFor();
          const navTasksPath = `${output}/mobile-bottom-nav-tasks-${theme}-390.png`;
          await page.screenshot({ path: navTasksPath, fullPage: false });

          await page.locator("#bnav-agents").click();
          await page.locator("#bnav-agents.active").waitFor();
          const navAgentsPath = `${output}/mobile-bottom-nav-agents-${theme}-390.png`;
          await page.screenshot({ path: navAgentsPath, fullPage: false });

          // Test "More" toggling drawer
          await page.locator("#bnav-more").click();
          const drawerOpen = await page.evaluate(() => document.body.classList.contains("drawer"));
          if (!drawerOpen) throw new Error("Tapping More did not open mobile drawer");
          const navMorePath = `${output}/mobile-bottom-nav-more-${theme}-390.png`;
          await page.screenshot({ path: navMorePath, fullPage: false });

          await page.locator("#bnav-more").click();
          const drawerClosed = await page.evaluate(() => !document.body.classList.contains("drawer"));
          if (!drawerClosed) throw new Error("Tapping More again did not close mobile drawer");

          // Test (4): Task form layout and checkboxes on mobile (390px)
          await page.goto("http://localhost:3000/?token=preview-token#/tasks");
          await page.locator("#v-tasks:not([hidden])").waitFor();
          await page.locator(".newtask").waitFor();
          await page.locator(".newtask .dictation-field").first().waitFor();

          // Assertion (4): field width >= column width minus padding
          const colWidth = await page.evaluate(() => {
            const col = document.querySelector("#v-tasks .col") || document.querySelector(".col");
            return col ? col.clientWidth : 0;
          });
          for (const fieldId of ["nt-title", "nt-desc", "nt-acc"]) {
            const fieldBox = await page.locator(`#${fieldId}`).boundingBox();
            if (!fieldBox) throw new Error(`Field #${fieldId} not found`);
            if (fieldBox.width < colWidth - 2) {
              throw new Error(`Field #${fieldId} narrowed on mobile: width ${fieldBox.width}px < column width ${colWidth}px`);
            }
          }

          // Check task form checkboxes brutalist computed styles
          for (const chkId of ["nt-backlog", "nt-preview"]) {
            const styles = await page.locator(`#${chkId}`).evaluate((el: HTMLInputElement) => {
              const cs = window.getComputedStyle(el);
              return { borderRadius: cs.borderRadius, borderTopWidth: cs.borderTopWidth };
            });
            if (styles.borderRadius !== "0px") {
              throw new Error(`Task form checkbox #${chkId} borderRadius not 0px: ${styles.borderRadius}`);
            }
            if (styles.borderTopWidth !== "2px") {
              throw new Error(`Task form checkbox #${chkId} borderTopWidth not 2px: ${styles.borderTopWidth}`);
            }
          }

          // Capture task form screenshot
          const taskFormPath = `${output}/mobile-task-form-${theme}-390.png`;
          await page.locator(".newtask").screenshot({ path: taskFormPath });
        } else {
          // On desktop (1440px), bottom nav should be hidden
          const bottomNav = page.locator("#bottomNav");
          if (await bottomNav.isVisible()) throw new Error("Bottom nav should be hidden on desktop (1440px)");
        }

        // Capture Inbox Screenshot
        await page.goto("http://localhost:3000/?token=preview-token#/inbox");
        await page.locator("#v-inbox:not([hidden])").waitFor();
        const inboxPath = `${output}/${width === 390 ? "mobile" : "desktop"}-inbox-${theme}-${width}.png`;
        await page.screenshot({ path: inboxPath, fullPage: false });

        // Go to Settings page
        await page.goto("http://localhost:3000/?token=preview-token#/settings");
        await page.locator(".phone-card").waitFor();

        // Assertion (2): Settings checkboxes brutalist computed style
        const settingsCheckboxes = await page.locator('.phone-toggles input[type="checkbox"]').all();
        for (const chk of settingsCheckboxes) {
          const styles = await chk.evaluate((el: HTMLInputElement) => {
            const cs = window.getComputedStyle(el);
            return {
              borderRadius: cs.borderRadius,
              borderTopWidth: cs.borderTopWidth
            };
          });
          if (styles.borderRadius !== "0px") {
            throw new Error(`Settings checkbox borderRadius not 0px: ${styles.borderRadius}`);
          }
          if (styles.borderTopWidth !== "2px") {
            throw new Error(`Settings checkbox borderTopWidth not 2px: ${styles.borderTopWidth}`);
          }
        }

        // Check 44px touch targets on checkbox labels
        const toggleLabels = await page.locator('.phone-toggles label').all();
        for (const label of toggleLabels) {
          const box = await label.boundingBox();
          if (box && box.height < 44) {
            throw new Error(`Checkbox label touch target height too small: ${box.height}px < 44px`);
          }
        }

        // Test Push registration flow
        const enableBtn = page.locator("#enable-push-btn");
        if (await enableBtn.isVisible()) {
          await enableBtn.click();
          await page.locator(".phone-status-badge.on").waitFor();
        }

        // Verify checked inverted background (not browser blue)
        const firstChk = page.locator('.phone-toggles input[type="checkbox"]').first();
        const checkedBg = await firstChk.evaluate((el: HTMLInputElement) => window.getComputedStyle(el).backgroundColor);
        if (checkedBg.includes("117") || checkedBg.includes("blue")) {
          throw new Error(`Checkbox renders browser default blue: ${checkedBg}`);
        }

        // Test Send Test Push with 5-second delay and guidance text
        const testPushBtn = page.locator("#test-push-btn");
        await testPushBtn.waitFor();
        const initialText = (await testPushBtn.textContent())?.trim() ?? "";
        if (!initialText.includes("Send test in 5 seconds")) {
          throw new Error(`Test push button text expected "Send test in 5 seconds", got "${initialText}"`);
        }
        await testPushBtn.click();

        // Verify on-screen guidance during wait
        const statusEl = page.locator("#test-push-status");
        await statusEl.waitFor();
        const waitingText = await statusEl.innerText();
        if (!waitingText.includes("Switch to the Home Screen or lock your phone now")) {
          throw new Error(`On-screen text missing switch/lock advice: "${waitingText}"`);
        }

        // Wait for completion (after 5s delay) and verify delivery status
        await page.waitForFunction(() => {
          const el = document.querySelector("#test-push-status");
          return el && el.textContent && el.textContent.includes("Push service accepted");
        }, { timeout: 15000 });
        const finalStatus = await statusEl.innerText();
        if (!finalStatus.includes("Push service accepted")) {
          throw new Error(`Push delivery status not reported: "${finalStatus}"`);
        }

        // Capture Settings phone-notifications card Screenshot
        const phoneCardPath = `${output}/${width === 390 ? "mobile" : "desktop"}-settings-phone-card-${theme}-${width}.png`;
        await page.locator(".phone-card").screenshot({ path: phoneCardPath });

        // Capture Settings Screenshot
        const settingsPath = `${output}/${width === 390 ? "mobile" : "desktop"}-settings-${theme}-${width}.png`;
        await page.screenshot({ path: settingsPath, fullPage: false });

        // Capture Device List Card Screenshot
        const deviceListPath = `${output}/${width === 390 ? "mobile" : "desktop"}-device-list-${theme}-${width}.png`;
        await page.locator(".phone-devices").screenshot({ path: deviceListPath });

        if (pageErrors.length > 0) {
          throw new Error("Page errors logged:\n" + pageErrors.join("\n"));
        }

        checks[`${theme}-${width}`] = {
          sidewaysOverflow: false,
          bottomNav: width === 390 ? "pass" : "hidden-on-desktop",
          touchTargets44px: width === 390 ? "pass" : "n/a",
          pushFlow: "pass",
          appBadge: "pass",
          screenshots: [inboxPath, settingsPath]
        };
      } finally {
        await page.close();
        store.db.close();
        rmSync(hub.dataDir, { recursive: true, force: true });
      }
    }
  }

  // --- Test 4: Offline Screen Fallback ---
  console.log("Checking Service Worker offline fallback screen...");
  {
    const swFile = Bun.file(new URL("../ui/sw.js", import.meta.url));
    const swCode = await swFile.text();
    if (!swCode.includes("You are offline; the hub is unreachable.")) {
      throw new Error("Missing offline fallback screen text");
    }
    const match = swCode.match(/const OFFLINE_HTML = `([\s\S]*?)`;/);
    if (!match) throw new Error("Could not extract OFFLINE_HTML from sw.js");
    const offlineHtml = match[1];

    const offlineScreenshots: string[] = [];
    for (const theme of ["light", "dark"]) {
      for (const width of [390, 1440]) {
        const height = width === 390 ? 844 : 900;
        const page = await browser.newPage({
          viewport: { width, height },
          colorScheme: theme as any
        });
        await page.setContent(offlineHtml);
        const offlinePath = `${output}/offline-screen-${theme}-${width === 390 ? "mobile-390" : "desktop-1440"}.png`;
        await page.screenshot({ path: offlinePath, fullPage: false });
        offlineScreenshots.push(offlinePath);
        await page.close();
      }
    }
    checks.offlineFallback = {
      status: "pass",
      screenshots: offlineScreenshots
    };
  }

  // --- Test 5: Cross-Workspace Push Deep-Linking (Cold Start & Open Page) ---
  console.log("Checking cross-workspace push navigation (cold start and open page)...");
  {
    const { app, hub, store } = createApp(":memory:", "preview-token");

    // Create workspace B
    const wsB = hub.createWorkspace("acme");
    // Create Agent A in default workspace, Agent B in workspace B
    const agentA = store.agentById(store.addAgent({ name: "agent-a", owner: "owner", device: "MacBook", skills: [], workspaceId: "default" }).id)!;
    const agentB = store.agentById(store.addAgent({ name: "agent-b", owner: "owner", device: "MacBook", skills: [], workspaceId: wsB.id }).id)!;

    const setupRouting = async (page: any) => {
      await page.route("**/*", async (route: any) => {
        const req = route.request(), url = new URL(req.url());
        if (url.pathname === "/api/events") return route.fulfill({ status: 200, contentType: "text/event-stream", body: ": preview\n\n" });
        const response = await app.fetch(new Request(req.url(), {
          method: req.method(),
          headers: req.headers(),
          body: ["GET", "HEAD"].includes(req.method()) ? undefined : req.postDataBuffer()
        }));
        const body = await response.text();
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body });
      });
    };

    // Subtest 5A: Cold Start with ?ws= on a fresh page
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await setupRouting(page);

      await page.goto(`http://localhost:3000/?token=preview-token&ws=${wsB.id}#/dm/agent-b`);
      await page.locator("#v-thread:not([hidden])").waitFor();

      const selectedWs = await page.locator("#wsSelect").inputValue();
      if (selectedWs !== wsB.id) {
        throw new Error(`Cold start: expected workspace ${wsB.id}, got ${selectedWs}`);
      }

      const titleText = await page.locator("#title").innerText();
      if (!titleText.toLowerCase().includes("agent-b")) {
        throw new Error(`Cold start: expected DM title agent-b, got ${titleText}`);
      }
      await page.close();
    }

    // Subtest 5B: A push for workspace B while viewing A, click it, assert workspace B is active and DM is open
    {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await setupRouting(page);

      // Open page viewing default workspace at /#/inbox
      await page.goto("http://localhost:3000/?token=preview-token#/inbox");
      await page.locator("#v-inbox:not([hidden])").waitFor();

      const initialWs = await page.locator("#wsSelect").inputValue();
      if (initialWs !== "default") {
        throw new Error(`Open page: expected default workspace, got ${initialWs}`);
      }

      // Simulate push notification click targeting agent-b in workspace B via serviceWorker message event
      await page.evaluate(({ wsTarget, dmUrl }) => {
        navigator.serviceWorker.dispatchEvent(
          new MessageEvent("message", {
            data: {
              type: "navigate-push",
              url: dmUrl,
              workspaceId: wsTarget
            }
          })
        );
      }, { wsTarget: wsB.id, dmUrl: "/#/dm/agent-b" });

      await page.locator("#v-thread:not([hidden])").waitFor();

      const activeWs = await page.locator("#wsSelect").inputValue();
      if (activeWs !== wsB.id) {
        throw new Error(`Open page push click: expected workspace ${wsB.id}, got ${activeWs}`);
      }

      const titleText = await page.locator("#title").innerText();
      if (!titleText.toLowerCase().includes("agent-b")) {
        throw new Error(`Open page push click: expected DM title agent-b, got ${titleText}`);
      }
      await page.close();
    }

    checks.crossWorkspacePush = "pass";
    store.db.close();
    rmSync(hub.dataDir, { recursive: true, force: true });
  }

  console.log("\nAll mobile verification checks passed successfully!");
} finally {
  await browser.close();
}

await Bun.write(`${output}/checks.json`, JSON.stringify(checks, null, 2));
console.log(JSON.stringify(checks, null, 2));
