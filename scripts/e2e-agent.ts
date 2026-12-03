// The repeatable, seeded-randomized E2E quality agent (spec: docs/specs/2026-11-29-onboarding-and-e2e-agent.md).
//
//   node scripts/e2e-agent.ts --mode <live|mock> [--person <id|all>] [--seed <n>] [--base-url http://127.0.0.1:4320]
//                             [--data-dir <dir>] [--datasets-dir <dir>] [--reports-dir <dir>] [--keep-account] [--headed]
//
// --mode mock (default): an ephemeral Capsula in accounts mode (the real server and the built interface) with a
//   deterministic stub AI; the synthetic dataset unless --datasets-dir names persona folders. Nothing outside a
//   temporary folder is touched.
// --mode live: the running stage server at --base-url (default http://127.0.0.1:4320), whose data folder is
//   --data-dir (default .local/stage/data); personas from --datasets-dir (default .local/e2e-datasets); the real AI
//   pipeline and an AI vision judge. Each persona gets a fresh `free` test account, deleted afterwards unless
//   --keep-account.
//
// Reports (report.md, report.html, screenshots) go to --reports-dir (default .local/e2e-reports/), never into Git.
// Prints a JSON summary; exits 0 when every persona passes, 1 otherwise (2 for bad arguments).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSyntheticDataset, freshSeed, listDatasets, planPersonaRun, sha256File, type Dataset, type GarmentSpec } from './e2e/randomizer.ts';
import { ROOT, startMockStack, type MockStack } from './e2e/mock-stack.ts';
import { runPersona, type PersonaResult } from './e2e/flow.ts';

interface Args { mode: 'live' | 'mock'; person: string; seed: number; baseUrl?: string; dataDir?: string; datasetsDir?: string; reportsDir: string; keepAccount: boolean; headed: boolean; visionMax?: number; batch1Range?: [number, number]; batch2Range?: [number, number] }

const USAGE = 'Usage: node scripts/e2e-agent.ts --mode <live|mock> [--person <id|all>] [--seed <n>] [--base-url <url>] [--data-dir <dir>] [--datasets-dir <dir>] [--reports-dir <dir>] [--keep-account] [--headed] [--vision-max <n>] [--batch1-range <lo-hi>] [--batch2-range <lo-hi>]';

function parseRange(raw: string | undefined, flag: string): [number, number] | undefined {
  if (raw === undefined) return undefined;
  const m = /^(\d+)-(\d+)$/.exec(raw.trim());
  if (!m) throw new Error(`--${flag} must be <min>-<max>, got "${raw}"`);
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  if (lo < 1 || hi < lo) throw new Error(`--${flag} range invalid: "${raw}"`);
  return [lo, hi];
}

function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument "${a}"`);
    const [key, inline] = a.slice(2).split('=', 2);
    if (inline !== undefined) flags.set(key, inline);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags.set(key, argv[++i]);
    else flags.set(key, true);
  }
  const known = new Set(['mode', 'person', 'seed', 'base-url', 'data-dir', 'datasets-dir', 'reports-dir', 'keep-account', 'headed', 'vision-max', 'batch1-range', 'batch2-range', 'help']);
  for (const k of flags.keys()) if (!known.has(k)) throw new Error(`Unknown option --${k}`);
  if (flags.has('help')) {
    console.log(USAGE);
    process.exit(0);
  }
  const str = (k: string) => {
    const v = flags.get(k);
    if (v === true) throw new Error(`--${k} needs a value`);
    return v;
  };
  const mode = str('mode') ?? 'mock';
  if (mode !== 'live' && mode !== 'mock') throw new Error('--mode must be live or mock');
  const seedText = str('seed');
  const seed = seedText === undefined ? freshSeed() : Number(seedText);
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('--seed must be a whole number from 0 to 4294967295');
  const visionMax = str('vision-max') === undefined ? undefined : Number(str('vision-max'));
  return {
    mode,
    person: str('person') ?? 'all',
    seed: seed >>> 0,
    baseUrl: str('base-url'),
    dataDir: str('data-dir') && path.resolve(str('data-dir')!),
    datasetsDir: str('datasets-dir') && path.resolve(str('datasets-dir')!),
    reportsDir: path.resolve(str('reports-dir') ?? path.join(ROOT, '.local', 'e2e-reports')),
    keepAccount: flags.has('keep-account'),
    headed: flags.has('headed'),
    visionMax,
    batch1Range: parseRange(str('batch1-range'), 'batch1-range'),
    batch2Range: parseRange(str('batch2-range'), 'batch2-range'),
  };
}

const log = (line: string) => process.stderr.write(`${line}\n`);

async function main(): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const command = `node scripts/e2e-agent.ts ${process.argv.slice(2).join(' ')}`.trim();
  const temps: string[] = [];
  let stack: MockStack | null = null;
  const results: PersonaResult[] = [];
  // Ctrl-C or a kill: stop the ephemeral server and remove the temporary folders before leaving.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      log(`e2e-agent: ${signal}, cleaning up`);
      void (stack?.stop() ?? Promise.resolve()).catch(() => undefined).finally(() => {
        for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
        process.exit(130);
      });
    });
  }
  try {
    // Personas.
    let datasets: Dataset[];
    if (args.datasetsDir || args.mode === 'live') {
      const root = args.datasetsDir ?? path.join(ROOT, '.local', 'e2e-datasets');
      datasets = listDatasets(root);
      if (!datasets.length) throw new Error(`No persona datasets in ${root} (each needs identity/face.*, identity/body.* and pool/*).`);
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-e2e-dataset-'));
      temps.push(dir);
      datasets = [await createSyntheticDataset(dir)];
    }
    if (args.person !== 'all') {
      datasets = datasets.filter((d) => d.id === args.person);
      if (!datasets.length) throw new Error(`No persona "${args.person}"`);
    }

    // The server.
    let baseUrl: string;
    let dataDir: string;
    if (args.mode === 'mock') {
      dataDir = args.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-e2e-data-'));
      if (!args.dataDir && !args.keepAccount) temps.push(dataDir);
      const garments = new Map<string, GarmentSpec>();
      for (const d of datasets) for (const [file, spec] of Object.entries(d.manifest.garments ?? {})) {
        const abs = path.join(d.dir, 'pool', file);
        if (fs.existsSync(abs)) garments.set(sha256File(abs), spec);
      }
      log(`Starting an ephemeral Capsula (accounts mode, mock AI) on loopback, data in ${dataDir}`);
      stack = await startMockStack({ dataDir, logFile: path.join(dataDir, 'server.log'), garments, log });
      baseUrl = stack.baseUrl;
    } else {
      baseUrl = (args.baseUrl ?? 'http://127.0.0.1:4320').replace(/\/$/, '');
      dataDir = args.dataDir ?? path.join(ROOT, '.local', 'stage', 'data');
      if (!fs.existsSync(path.join(dataDir, 'app.sqlite'))) throw new Error(`${dataDir} has no app.sqlite: point --data-dir at the running server's data folder.`);
      const health = await fetch(`${baseUrl}/health`).then((r) => r.ok, () => false);
      if (!health) throw new Error(`${baseUrl}/health does not answer: start the server first.`);
    }
    const replay = (personId: string) => [
      'node scripts/e2e-agent.ts', `--mode ${args.mode}`, `--person ${personId}`, `--seed ${args.seed}`,
      ...(args.mode === 'live' ? [`--base-url ${baseUrl}`, `--data-dir ${path.relative(ROOT, dataDir) || dataDir}`] : []),
      ...(args.datasetsDir ? [`--datasets-dir ${args.datasetsDir}`] : []),
    ].join(' ');

    for (const dataset of datasets) {
      const plan = planPersonaRun(dataset, args.seed, { batch1Range: args.batch1Range, batch2Range: args.batch2Range });
      log(`Persona ${plan.personId}, seed ${plan.seed}: Batch 1 ${plan.batch1.length}, Batch 2 ${plan.batch2.length} (incl. 1 repeat)`);
      results.push(await runPersona(plan, {
        mode: args.mode,
        baseUrl,
        dataDir,
        reportsDir: args.reportsDir,
        keepAccount: args.keepAccount,
        headed: args.headed,
        timeScale: args.mode === 'live' ? 20 : 1,
        command,
        replay,
        setUser: stack ? (id) => stack!.setUser(id) : undefined,
        engineStats: stack ? () => stack!.engine.stats : undefined,
        hold: stack ? (kind) => stack!.engine.hold(kind) : undefined,
        serverLog: stack?.logFile,
        visionMax: args.visionMax,
        log,
      }));
    }
  } catch (e) {
    console.error(`e2e-agent: ${(e as Error).message}`);
    console.log(JSON.stringify({ ok: false, mode: args.mode, seed: args.seed, error: (e as Error).message, personas: results }));
    return 1;
  } finally {
    await stack?.stop().catch(() => undefined);
    for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
  }
  const ok = results.length > 0 && results.every((r) => r.passed);
  const quotaExceeded = results.some((r) => r.quotaExceeded);
  console.log(JSON.stringify({ ok, ...(quotaExceeded ? { quotaExceeded: true } : {}), mode: args.mode, seed: args.seed, personas: results.map((r) => ({ personId: r.personId, passed: r.passed, ...(r.quotaExceeded ? { quotaExceeded: true } : {}), phases: r.phases, report: path.join(r.reportDir, 'report.html'), failures: r.failures.slice(0, 20) })) }));
  return ok ? 0 : quotaExceeded ? 3 : 1;
}

const code = await main();
process.exitCode = code;
// Everything is closed by now; a stray handle never keeps the agent alive.
setTimeout(() => process.exit(code), 3000).unref();
