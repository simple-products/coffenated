#!/usr/bin/env node
// Screenshots every dashboard tab (plus the newest run's conversation) at desktop and phone width,
// in light and dark mode, into hub/data/screenshots/. Uses Playwright from ../e2e/node_modules.
//
//   HUB_DASHBOARD_URL=http://127.0.0.1:4400 node scripts/dashboard-screenshot.mjs
//   HUB_SCREENSHOT_TABS=approvals ...   (only these tabs; the run conversation needs "ops")
//
// The dashboard needs no token; it answers only to localhost / 127.0.0.1 / [::1] with its own port.
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HUB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const E2E_DIR = path.resolve(HUB_DIR, '..', 'e2e');
const OUT_DIR = path.join(HUB_DIR, 'data', 'screenshots');
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
];
const SCHEMES = ['light', 'dark'];
const ALL_TABS = ['overview', 'modules', 'ops', 'approvals'];
const TABS = (process.env.HUB_SCREENSHOT_TABS ?? '').split(',').map((t) => t.trim()).filter((t) => ALL_TABS.includes(t));
if (TABS.length === 0) TABS.push(...ALL_TABS);

async function loadPlaywright() {
  const req = createRequire(path.join(E2E_DIR, 'package.json'));
  for (const name of ['@playwright/test', 'playwright']) {
    try {
      const mod = await import(pathToFileURL(req.resolve(name)).href);
      const chromium = mod.chromium ?? mod.default?.chromium;
      if (chromium) return { chromium };
    } catch {
      // try the next package name
    }
  }
  return null;
}

/** Let fetches finish, the refresh fade clear and ResizeObserver charts draw. */
async function settle(page) {
  await page.waitForLoadState('networkidle');
  await page.waitForFunction(() => !document.querySelector('.panel.is-refreshing'));
  await page.waitForTimeout(300);
}

async function shoot(page, name) {
  await settle(page);
  await page.screenshot({ path: path.join(OUT_DIR, `${name}.png`), fullPage: true });
  console.log(`  ${name}.png`);
}

async function shootRun(page, baseUrl, suffix) {
  await page.goto(`${baseUrl}/#ops`);
  await settle(page);
  const href = await page.locator('.run-link').first().getAttribute('href').catch(() => null);
  if (!href) return console.log(`  (no runs: skipped the conversation for ${suffix})`);
  await page.goto(`${baseUrl}/${href}`);
  await shoot(page, `ops-run-${suffix}`);
  if (!suffix.startsWith('desktop')) return;
  for (const d of await page.locator('details.fold').all()) await d.evaluate((n) => { n.open = true; });
  await shoot(page, `ops-run-expanded-${suffix}`);
}

async function shootVariant(browser, baseUrl, vp, scheme, errors) {
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, colorScheme: scheme });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${vp.name}/${scheme}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${vp.name}/${scheme}: ${m.text()}`); });
  const suffix = `${vp.name}-${scheme}`;
  for (const tab of TABS) {
    await page.goto(`${baseUrl}/#${tab}`);
    await shoot(page, `${tab}-${suffix}`);
  }
  if (TABS.includes('ops')) await shootRun(page, baseUrl, suffix);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  if (overflow) errors.push(`${suffix}: horizontal page scroll`);
  await context.close();
}

async function main() {
  const pw = await loadPlaywright();
  if (!pw) {
    console.error(`Playwright not found under ${path.join(E2E_DIR, 'node_modules')}.`);
    console.error('Install it with:  cd e2e && npm install && npx playwright install chromium');
    return 1;
  }
  const baseUrl = (process.env.HUB_DASHBOARD_URL ?? 'http://127.0.0.1:4400').replace(/\/+$/, '');
  mkdirSync(OUT_DIR, { recursive: true });
  const browser = await pw.chromium.launch();
  const errors = [];
  try {
    for (const vp of VIEWPORTS) {
      for (const scheme of SCHEMES) await shootVariant(browser, baseUrl, vp, scheme, errors);
    }
  } finally {
    await browser.close();
  }
  console.log(`Screenshots in ${OUT_DIR}`);
  for (const e of errors) console.error(`problem: ${e}`);
  return errors.length > 0 ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (err) => {
  console.error(String(err?.message ?? err));
  process.exitCode = 1;
});
