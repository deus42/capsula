// One Chromium for the E2E agent, never a download: Playwright's own build when it is installed (the pinned
// playwright-core matches the cached chromium-headless-shell), else any Chromium already in the Playwright cache,
// else the installed Google Chrome. Every attempt that fails is reported if none works.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPlaywright, type Browser } from './deps.ts';

const CACHE = process.env.PLAYWRIGHT_BROWSERS_PATH || (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
  : process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright') : path.join(os.homedir(), '.cache', 'ms-playwright'));

/** Chromium executables already in the Playwright cache, newest revision first. */
export function cachedChromiums(): string[] {
  if (!fs.existsSync(CACHE)) return [];
  const rel: Record<string, string[]> = {
    darwin: [
      'chrome-headless-shell-mac-arm64/chrome-headless-shell', 'chrome-headless-shell-mac-x64/chrome-headless-shell',
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    ],
    linux: ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux64/chrome', 'chrome-linux/chrome'],
    win32: ['chrome-headless-shell-win64/chrome-headless-shell.exe', 'chrome-win64/chrome.exe', 'chrome-win/chrome.exe'],
  };
  const revision = (d: string) => Number(d.split('-').pop()) || 0;
  return fs.readdirSync(CACHE)
    .filter((d) => /^chromium(_headless_shell)?-\d+$/.test(d))
    .sort((a, b) => revision(b) - revision(a))
    .flatMap((d) => (rel[process.platform] ?? []).map((r) => path.join(CACHE, d, r)))
    .filter((f) => fs.existsSync(f));
}

const CHROME_APP = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export async function launchBrowser(opts: { headed?: boolean } = {}): Promise<{ browser: Browser; how: string }> {
  const { chromium } = loadPlaywright();
  const headless = !opts.headed;
  const tries: { how: string; launch: () => Promise<Browser> }[] = [
    { how: 'playwright chromium', launch: () => chromium.launch({ headless }) },
    ...cachedChromiums().map((executablePath) => ({ how: `cached ${path.basename(path.dirname(path.dirname(executablePath)))}`, launch: () => chromium.launch({ headless, executablePath }) })),
    { how: 'chrome channel', launch: () => chromium.launch({ headless, channel: 'chrome' }) },
    ...(fs.existsSync(CHROME_APP) ? [{ how: 'Google Chrome app', launch: () => chromium.launch({ headless, executablePath: CHROME_APP }) }] : []),
  ];
  const failures: string[] = [];
  for (const t of tries) {
    try {
      return { browser: await t.launch(), how: t.how };
    } catch (e) {
      failures.push(`${t.how}: ${String((e as Error).message).split('\n')[0]}`);
    }
  }
  throw new Error(`No Chromium could be started (nothing is downloaded automatically):\n  ${failures.join('\n  ')}`);
}
