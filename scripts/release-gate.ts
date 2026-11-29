// Autonomous Pre-Release QA Gate for Capsula.
//
// Runs after major features and before any stage/production release:
//   1. Static + Unit + Build + Secret Hygiene (`cd app && npm run check`, `git diff --check`, optional `gitleaks git`)
//   2. Full Playwright E2E + Vision Structural Gate (`--mode mock`: onboarding, triage, paywall 402, pro Batch 2,
//      «Нові» suggestion renders + carry-over + reject, all-routes UI sweep at 1440/390/320px, 0px layout shift)
//   3. Optional Live AI + Multimodal Vision Render Quality Gate (`--live`: real personas from `.local/e2e-datasets/`,
//      judging identity, packshot, tryon and suggestion renders against visual references)
//
// Exit codes:
//   0 = PASS (release-ready)
//   1 = FAIL (real test, build, Playwright, invariant or visual quality failure — blocks release)
//   2 = Bad arguments
//   3 = BLOCKED_PROVIDER_LIMIT (external Codex/OpenAI usage limit hit during `--live`)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freshSeed, listDatasets, type Dataset } from './e2e/randomizer.ts';
import { isQuotaError } from './e2e/vision-judge.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface GateArgs {
  live: boolean;
  livePersonas: number;
  person?: string;
  seed: number;
  baseUrl: string;
  dataDir: string;
  datasetsDir: string;
  reportsDir: string;
  skipUnit: boolean;
  skipMock: boolean;
  visionMax?: number;
}

export interface GateStage {
  id: string;
  label: string;
  status: 'pass' | 'fail' | 'blocked_quota' | 'skipped';
  ms: number;
  details: string[];
  report?: string;
}

export interface GateOutcome {
  status: 'PASS' | 'FAIL' | 'BLOCKED_PROVIDER_LIMIT';
  exitCode: 0 | 1 | 3;
}

const USAGE = 'Usage: node scripts/release-gate.ts [--live] [--live-personas <n>] [--person <id>] [--seed <n>] [--base-url <url>] [--data-dir <dir>] [--datasets-dir <dir>] [--reports-dir <dir>] [--vision-max <n>] [--skip-unit] [--skip-mock]';

export function parseGateArgs(argv: string[]): GateArgs {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument "${a}"`);
    const [key, inline] = a.slice(2).split('=', 2);
    if (inline !== undefined) flags.set(key, inline);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags.set(key, argv[++i]);
    else flags.set(key, true);
  }
  const known = new Set(['live', 'live-personas', 'person', 'seed', 'base-url', 'data-dir', 'datasets-dir', 'reports-dir', 'vision-max', 'skip-unit', 'skip-mock', 'help']);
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
  const livePersonasRaw = str('live-personas');
  const livePersonas = livePersonasRaw === undefined ? 2 : Number(livePersonasRaw);
  if (!Number.isInteger(livePersonas) || livePersonas < 1 || livePersonas > 20) throw new Error('--live-personas must be an integer from 1 to 20');
  const seedRaw = str('seed');
  const seed = seedRaw === undefined ? freshSeed() : Number(seedRaw);
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('--seed must be a whole number from 0 to 4294967295');
  const visionMaxRaw = str('vision-max');
  const visionMax = visionMaxRaw === undefined ? undefined : Number(visionMaxRaw);
  if (visionMax !== undefined && (!Number.isInteger(visionMax) || visionMax < 1)) throw new Error('--vision-max must be a positive integer');
  return {
    live: flags.has('live'),
    livePersonas,
    person: str('person'),
    seed: seed >>> 0,
    baseUrl: (str('base-url') ?? 'http://127.0.0.1:4320').replace(/\/$/, ''),
    dataDir: path.resolve(str('data-dir') ?? path.join(ROOT, '.local', 'stage', 'data')),
    datasetsDir: path.resolve(str('datasets-dir') ?? path.join(ROOT, '.local', 'e2e-datasets')),
    reportsDir: path.resolve(str('reports-dir') ?? path.join(ROOT, '.local', 'e2e-reports')),
    skipUnit: flags.has('skip-unit'),
    skipMock: flags.has('skip-mock'),
    visionMax,
  };
}

/** Selects diverse personas for live pre-release QA: balanced across men, women, and mixed focuses. */
export function pickLivePersonas(datasets: Dataset[], opts: { person?: string; livePersonas: number }): Dataset[] {
  if (opts.person && opts.person !== 'all') {
    const found = datasets.filter((d) => d.id === opts.person);
    if (!found.length) throw new Error(`Persona "${opts.person}" not found`);
    return found;
  }
  if (opts.person === 'all') return [...datasets];
  const groups = (['men', 'women', 'mixed'] as const).map((focus) => datasets.filter((d) => d.focus === focus));
  const picked: Dataset[] = [];
  while (picked.length < opts.livePersonas && groups.some((g) => g.length)) {
    for (const g of groups) if (g.length && picked.length < opts.livePersonas) picked.push(g.shift()!);
  }
  return picked;
}

/** Hard failures win over provider limits; a quota block without hard failures exits with code 3. */
export function classifyGateOutcome(stages: GateStage[]): GateOutcome {
  if (stages.some((s) => s.status === 'fail')) return { status: 'FAIL', exitCode: 1 };
  if (stages.some((s) => s.status === 'blocked_quota')) return { status: 'BLOCKED_PROVIDER_LIMIT', exitCode: 3 };
  return { status: 'PASS', exitCode: 0 };
}

const log = (line: string) => process.stderr.write(`[release-gate] ${line}\n`);

function runCmd(cmd: string, args: string[], cwd = ROOT): { status: number | null; stdout: string; stderr: string; ms: number } {
  const t0 = Date.now();
  const out = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 25 * 1024 * 1024 });
  return { status: out.status, stdout: out.stdout ?? '', stderr: out.stderr ?? '', ms: Date.now() - t0 };
}

function parseLastJson(text: string): Record<string, unknown> | null {
  const lines = text.trim().split('\n').reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try { return JSON.parse(trimmed) as Record<string, unknown>; } catch { /* continue */ }
  }
  return null;
}

function writeGateReport(dir: string, args: GateArgs, stages: GateStage[], outcome: GateOutcome) {
  fs.mkdirSync(dir, { recursive: true });
  const md = [
    `# Capsula Pre-Release QA Gate — ${outcome.status}`,
    '',
    `- Timestamp: ${new Date().toISOString()}`,
    `- Mode: ${args.live ? `full (unit + mock Playwright + live AI × ${args.person ?? args.livePersonas})` : 'fast (unit + mock Playwright)'}`,
    `- Seed: \`${args.seed}\``,
    '',
    '| Stage | Status | Time | Details |',
    '| --- | --- | --- | --- |',
    ...stages.map((s) => `| ${s.label} | **${s.status.toUpperCase()}** | ${(s.ms / 1000).toFixed(1)} s | ${s.details.join('; ').replace(/\|/g, '\\|').slice(0, 240)} |`),
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'release-gate.md'), md);
  fs.writeFileSync(path.join(dir, 'release-gate.json'), `${JSON.stringify({ outcome, seed: args.seed, live: args.live, stages }, null, 2)}\n`);
}

async function main(): Promise<number> {
  let args: GateArgs;
  try {
    args = parseGateArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }

  const stages: GateStage[] = [];
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('Z', '');
  const gateDir = path.join(args.reportsDir, `release-gate-${stamp}`);

  // Stage 1: Static + Unit + Build + Hygiene
  if (!args.skipUnit) {
    log('Stage 1/3: Running npm run check (typecheck + server tests + Vite build)...');
    const check = runCmd('npm', ['run', 'check'], path.join(ROOT, 'app'));
    const diff = runCmd('git', ['diff', '--check'], ROOT);
    const details: string[] = [];
    if (check.status !== 0) details.push(`npm run check failed (exit ${check.status}): ${(check.stderr || check.stdout).trim().split('\n').slice(-6).join(' | ')}`);
    if (diff.status !== 0) details.push(`git diff --check failed: ${(diff.stdout || diff.stderr).trim().slice(0, 200)}`);
    const hasGitleaks = spawnSync('which', ['gitleaks'], { encoding: 'utf8' }).status === 0;
    if (hasGitleaks) {
      const gl = runCmd('gitleaks', ['git', '--no-banner'], ROOT);
      if (gl.status !== 0) details.push(`gitleaks found potential secret leak (exit ${gl.status})`);
      else details.push('gitleaks: 0 leaks');
    }
    const ok = check.status === 0 && diff.status === 0 && (!hasGitleaks || !details.some((d) => d.includes('gitleaks found')));
    stages.push({ id: 'unit-build', label: 'Typecheck, server tests, Vite build & hygiene', status: ok ? 'pass' : 'fail', ms: check.ms + diff.ms, details: ok ? ['check + git diff clean', ...details] : details });
    if (!ok) {
      const outcome = classifyGateOutcome(stages);
      writeGateReport(gateDir, args, stages, outcome);
      console.log(JSON.stringify({ ...outcome, reportDir: gateDir, stages }));
      return outcome.exitCode;
    }
  } else {
    stages.push({ id: 'unit-build', label: 'Typecheck, server tests, Vite build & hygiene', status: 'skipped', ms: 0, details: ['--skip-unit'] });
  }

  // Stage 2: Full Playwright E2E (Mock mode — deterministic, includes «Нові» renders + all-routes UI sweep)
  if (!args.skipMock) {
    log(`Stage 2/3: Running Playwright E2E (--mode mock --seed ${args.seed})...`);
    const mock = runCmd(process.execPath, [path.join(ROOT, 'scripts', 'e2e-agent.ts'), '--mode', 'mock', '--seed', String(args.seed), '--reports-dir', args.reportsDir], ROOT);
    const json = parseLastJson(mock.stdout) as { ok?: boolean; personas?: { personId: string; passed: boolean; report?: string; failures?: string[] }[] } | null;
    const p0 = json?.personas?.[0];
    const ok = mock.status === 0 && json?.ok === true;
    stages.push({
      id: 'playwright-mock',
      label: 'Playwright E2E (4-step onboarding, paywall, Batch 2, «Нові» renders, UI sweep)',
      status: ok ? 'pass' : 'fail',
      ms: mock.ms,
      report: p0?.report,
      details: ok ? [`seed ${args.seed} passed`, ...(p0?.report ? [p0.report] : [])] : (p0?.failures?.length ? p0.failures.slice(0, 5) : [(mock.stderr || mock.stdout).trim().split('\n').slice(-4).join(' | ')]),
    });
    if (!ok) {
      const outcome = classifyGateOutcome(stages);
      writeGateReport(gateDir, args, stages, outcome);
      console.log(JSON.stringify({ ...outcome, reportDir: gateDir, stages }));
      return outcome.exitCode;
    }
  } else {
    stages.push({ id: 'playwright-mock', label: 'Playwright E2E (mock)', status: 'skipped', ms: 0, details: ['--skip-mock'] });
  }

  // Stage 3: Live AI + Multimodal Vision Render Quality Gate (when --live)
  if (args.live) {
    const health = await fetch(`${args.baseUrl}/health`).then((r) => r.ok, () => false);
    if (!health) {
      stages.push({ id: 'playwright-live', label: 'Live AI + Vision Render Quality Gate', status: 'fail', ms: 0, details: [`stage server not reachable at ${args.baseUrl}/health`] });
    } else {
      const datasets = listDatasets(args.datasetsDir);
      const selected = pickLivePersonas(datasets, { person: args.person, livePersonas: args.livePersonas });
      for (const [i, ds] of selected.entries()) {
        const pSeed = (args.seed + i) >>> 0;
        log(`Stage 3/3: Running LIVE AI + Vision Judge for ${ds.id} (seed ${pSeed})...`);
        const liveArgs = [
          path.join(ROOT, 'scripts', 'e2e-agent.ts'),
          '--mode', 'live',
          '--person', ds.id,
          '--seed', String(pSeed),
          '--base-url', args.baseUrl,
          '--data-dir', args.dataDir,
          '--datasets-dir', args.datasetsDir,
          '--reports-dir', args.reportsDir,
          ...(args.visionMax ? ['--vision-max', String(args.visionMax)] : []),
        ];
        const run = runCmd(process.execPath, liveArgs, ROOT);
        const json = parseLastJson(run.stdout) as { ok?: boolean; quotaExceeded?: boolean; error?: string; personas?: { personId: string; passed: boolean; quotaExceeded?: boolean; report?: string; failures?: string[] }[] } | null;
        const p = json?.personas?.[0];
        const quota = run.status === 3 || json?.quotaExceeded === true || p?.quotaExceeded === true || isQuotaError(run.stderr) || isQuotaError(json?.error);
        const ok = run.status === 0 && json?.ok === true;
        stages.push({
          id: `live-${ds.id}`,
          label: `Live AI + Vision Judge (${ds.id}, ${ds.focus})`,
          status: ok ? 'pass' : quota ? 'blocked_quota' : 'fail',
          ms: run.ms,
          report: p?.report,
          details: ok
            ? [`seed ${pSeed} passed`, ...(p?.report ? [p.report] : [])]
            : quota
              ? ['External Codex/OpenAI usage limit hit — resume after quota reset or configure OPENAI_API_KEY', ...(p?.report ? [p.report] : [])]
              : (p?.failures?.length ? p.failures.slice(0, 5) : [json?.error ?? (run.stderr || run.stdout).trim().split('\n').slice(-4).join(' | ')]),
        });
        if (quota) break;
      }
    }
  }

  const outcome = classifyGateOutcome(stages);
  writeGateReport(gateDir, args, stages, outcome);
  console.log(JSON.stringify({ ...outcome, reportDir: gateDir, stages }));
  return outcome.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await main();
  process.exit(code);
}
