// `--mode mock`: an ephemeral Capsula in accounts mode on loopback — the real server (app/server/index.ts with its
// routes, quotas, tenants, onboarding, variants, auth and the Vite-built app/dist) as a child process, its OpenAI
// calls answered by the mock engine. Google credentials are placeholders: sign-in happens only through a test
// account's one-time link, exactly as on stage.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createMockEngine, readTenantDb, startMockOpenAI, type MockEngine } from './mock-openai.ts';
import type { GarmentSpec } from './randomizer.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const APP_DIR = path.join(ROOT, 'app');

const newest = (dir: string): number => {
  let at = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    at = Math.max(at, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return at;
};

/** Builds app/dist with Vite when it is missing or older than the interface sources. */
export function ensureBuilt(log: (s: string) => void = () => undefined): void {
  const index = path.join(APP_DIR, 'dist', 'index.html');
  const sources = Math.max(newest(path.join(APP_DIR, 'src')), fs.statSync(path.join(APP_DIR, 'index.html')).mtimeMs, fs.statSync(path.join(APP_DIR, 'vite.config.ts')).mtimeMs);
  if (fs.existsSync(index) && fs.statSync(index).mtimeMs >= sources) return;
  log('Building the interface (vite build)…');
  const out = spawnSync(process.execPath, [path.join(APP_DIR, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--logLevel', 'error'], { cwd: APP_DIR, encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`vite build failed:\n${out.stderr || out.stdout}`);
}

export const freePort = () => new Promise<number>((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address() as net.AddressInfo;
    s.close(() => resolve(port));
  });
});

export interface MockStack {
  baseUrl: string;
  dataDir: string;
  engine: MockEngine;
  /** The account whose wardrobe the mock engine reads for answers that name ids. */
  setUser(userId: string): void;
  /** The server's own output, for the report when something fails. */
  logFile: string;
  stop(): Promise<void>;
}

export async function startMockStack(opts: { dataDir: string; logFile: string; garments: Map<string, GarmentSpec>; log?: (s: string) => void }): Promise<MockStack> {
  ensureBuilt(opts.log);
  fs.mkdirSync(opts.dataDir, { recursive: true });
  let userId = '';
  const engine = createMockEngine({ readDb: () => (userId ? readTenantDb(opts.dataDir, userId) : null), garments: opts.garments });
  const openai = await startMockOpenAI(engine);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  // A clean environment: nothing of the owner's real configuration (keys, owner email, data folder) leaks in.
  const keep = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'TZ', 'SystemRoot'];
  const env: NodeJS.ProcessEnv = Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  Object.assign(env, {
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(port),
    CAPSULA_DATA_DIR: opts.dataDir,
    BETTER_AUTH_URL: baseUrl,
    BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
    GOOGLE_CLIENT_ID: 'e2e-mock.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'e2e-mock-not-a-secret',
    OPENAI_API_KEY: 'e2e-mock-key',
    OPENAI_TEXT_MODEL: 'mock-text',
    OPENAI_IMAGE_MODEL: 'mock-image',
    OPENAI_BASE_URL: openai.url,
    CAPSULA_NO_SWIFT: '1',
    MAX_JOBS: '3',
  });
  fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
  const logStream = fs.createWriteStream(opts.logFile, { flags: 'a' });
  const child: ChildProcess = spawn(process.execPath, [path.join(APP_DIR, 'server', 'index.ts')], { cwd: APP_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.pipe(logStream, { end: false });
  child.stderr?.pipe(logStream, { end: false });
  let exited: number | null = null;
  child.on('exit', (code) => { exited = code ?? -1; });
  // However the agent ends, its server goes with it.
  const reap = () => { if (exited === null) child.kill('SIGKILL'); };
  process.once('exit', reap);
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (exited !== null) throw new Error(`The Capsula server exited (${exited}); see ${opts.logFile}`);
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) break;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`The Capsula server did not start in 30 s; see ${opts.logFile}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    baseUrl,
    dataDir: opts.dataDir,
    engine,
    logFile: opts.logFile,
    setUser: (id) => { userId = id; },
    async stop() {
      if (exited === null) {
        const done = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 6000);
        await done;
        clearTimeout(timer);
      }
      process.off('exit', reap);
      logStream.end();
      await openai.close();
    },
  };
}
