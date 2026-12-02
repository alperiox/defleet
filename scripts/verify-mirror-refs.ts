// AGEN-129: the Code view shows mirrored upstream refs (gl/*) with a count, last-synced time and skipped refs,
// and gl/* rows are visibly read-only. A real hub server is needed because mirror sync moves git objects
// over HTTP; the browser is pointed at that same server.
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApp } from '../src/app';
import { gitRun } from '../src/git';
import { syncMirrorCheckout, type MirrorClient } from '../shared/mirror';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? '/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules/playwright-core');
const output = resolve(process.argv[2] ?? 'artifacts/mirror-refs'); mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome' });
const check = (ok: unknown, why: string) => { if (!ok) throw Error(why); };
try {
  const root = mkdtempSync(join(tmpdir(), 'mirror-verify-'));
  const dataDir = join(root, 'hub'), source = join(root, 'upstream'), checkout = join(root, 'checkout');
  const app = createApp(':memory:', 'scratch-owner', { dataDir, hubOwner: 'owner' });
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.app.fetch, idleTimeout: 0 });
  try {
    await gitRun(root, 'init', '-b', 'main', source);
    const commit = async (file: string, contents?: string) => {
      writeFileSync(join(source, file), contents ?? file);
      await gitRun(source, 'add', file);
      await gitRun(source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit', '-m', file);
      return gitRun(source, 'rev-parse', 'HEAD');
    };
    const base = await commit('Initial project');
    const upstream = pathToFileURL(source).href;
    await gitRun(root, 'clone', upstream, checkout);
    // Upstream side branches and merge requests the mirror should carry.
    const feature = await commit('payments.ts', 'payments feature');
    await gitRun(source, 'branch', 'payments-v2', feature);
    const mr = await commit('docs.md', 'merge request draft');
    await gitRun(source, 'update-ref', 'refs/merge-requests/7/head', mr);
    // A branch the secret scan must refuse, so the Code view has a skipped ref to show.
    const dirty = await commit('.env.production', "API_KEY='supersecretvalue123456'");
    await gitRun(source, 'branch', 'legacy-env', dirty);
    // Keep upstream main at the initial commit: only side branches and MR tips are new.
    const tip = await gitRun(source, 'rev-parse', 'refs/heads/main');
    await gitRun(source, 'update-ref', 'refs/heads/main', base, tip);

    app.store.ensureProject('upstream-demo', 'default');
    const builder = app.store.addAgent({ name: 'sync-agent', owner: 'owner', device: 'fixture', skills: [] });
    const configure = await app.app.request('/api/projects/upstream-demo/mirror', {
      method: 'PUT', headers: { Authorization: 'Bearer scratch-owner', 'content-type': 'application/json' },
      body: JSON.stringify({ upstream, syncAgentId: builder.id }),
    });
    check(configure.status === 200, 'mirror configure failed');
    const client: MirrorClient = { hubUrl: server.url.origin, token: builder.token, kind: 'agent' };
    const result = await syncMirrorCheckout(client, 'upstream-demo', checkout) as { mirrored?: number; skipped?: unknown[] };
    check(result.mirrored === 2, 'expected 2 carried refs, got ' + result.mirrored);
    check((result.skipped ?? []).length === 1, 'expected the dirty tip to be skipped');

    const checks: unknown[] = []; const errors: string[] = [];
    for (const theme of ['light', 'dark']) for (const width of [1440, 400]) {
      const page = await browser.newPage({ viewport: { width, height: 1000 }, colorScheme: theme });
      await page.addInitScript(() => localStorage.setItem('fleet-tour-done', '1'));
      page.on('pageerror', (e: Error) => errors.push(e.message));
      await page.goto(server.url.origin + '/?token=scratch-owner#/code');
      await page.waitForFunction(() => document.getElementById('v-code')?.textContent?.includes('Mirror of'));
      const body = await page.locator('#v-code').innerText();
      check(body.includes('2 mirrored refs'), 'mirrored ref count missing');
      check(body.includes('last synced') || body.includes('never synced'), 'last-synced time missing');
      check(body.includes('Skipped in the last sync: (legacy-env:'), 'skipped ref line missing');
      const glRow = page.locator('#v-code .branch').filter({ hasText: 'payments-v2' });
      check((await glRow.innerText()).toUpperCase().includes('MIRRORED · READ-ONLY'), 'read-only pill missing on mirrored branch');
      check((await glRow.getByRole('button').count()) === 0, 'mirrored branch must have no action buttons');
      check(!await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), 'horizontal overflow');
      await page.screenshot({ path: `${output}/${theme}-${width}.png`, fullPage: true });
      checks.push({ theme, width, mirroredCount: 'pass', skippedLine: 'pass', readOnlyPill: 'pass', noActionButtons: 'pass', overflow: false, pageErrors: errors });
      await page.close();
    }
    await Bun.write(`${output}/checks.json`, JSON.stringify(checks, null, 2));
    console.log(JSON.stringify(checks));
  } finally { server.stop(true); app.store.db.close(); rmSync(root, { recursive: true, force: true }); }
} finally { await browser.close(); }
