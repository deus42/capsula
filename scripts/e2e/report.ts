// The E2E run report: report.md (screenshots by relative path) and a self-contained report.html (screenshots
// inlined), written into `.local/e2e-reports/<timestamp>-<personId>-seed<seed>/` — a gitignored folder, since a
// live run's screenshots show real people.
import fs from 'node:fs';
import path from 'node:path';
import type { AssertionResult } from './assertions.ts';
import type { VisionSummary, VisionVerdict } from './vision-judge.ts';

export interface ReportData {
  command: string;
  replay: string;
  mode: 'live' | 'mock';
  seed: number;
  personId: string;
  focus: string;
  baseUrl: string;
  browser?: string;
  startedAt: string;
  finishedAt: string;
  batch1: string[];
  batch2: string[];
  intentionalDuplicate: string | null;
  stagedExtra: string | null;
  timings: { name: string; ms: number }[];
  phases: { name: string; checks: AssertionResult[] }[];
  vision: { phase: string; verdicts: VisionVerdict[]; summary: VisionSummary }[];
  screenshots: { name: string; file: string }[];
  errors: string[];
  passed: boolean;
  /** Mock mode: what the stub engine answered. */
  engineStats?: unknown;
  account?: { id: string; kept: boolean };
}

/** `<timestamp>-<personId>-seed<seed>`, safe as a folder name. */
export const reportDirName = (personId: string, seed: number, at = new Date()) =>
  `${at.toISOString().replace(/[:.]/g, '-').replace('Z', '')}-${personId.replace(/[^\w.-]+/g, '_')}-seed${seed}`;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function markdown(d: ReportData, dir: string): string {
  const lines: string[] = [
    `# Capsula E2E — ${d.personId} · seed ${d.seed} · ${d.passed ? 'PASS' : 'FAIL'}`,
    '',
    `- Mode: \`${d.mode}\` · base URL: ${d.baseUrl}${d.browser ? ` · browser: ${d.browser}` : ''}`,
    `- Started ${d.startedAt}, finished ${d.finishedAt}`,
    `- Persona: ${d.personId} (focus ${d.focus})${d.account ? ` · test account ${d.account.id}${d.account.kept ? ' (kept)' : ' (deleted)'}` : ''}`,
    `- Command: \`${d.command}\``,
    `- Replay: \`${d.replay}\``,
    '',
    '## Photos',
    '',
    `- Batch 1 (${d.batch1.length}): ${d.batch1.join(', ')}`,
    `- Batch 2 (${d.batch2.length}): ${d.batch2.join(', ')}`,
    `- Intentional repeat in Batch 2: ${d.intentionalDuplicate ?? '—'}`,
    `- Staged then removed in Step 2: ${d.stagedExtra ?? '—'}`,
    '',
    '## Timings',
    '',
    '| Phase | Time |',
    '| --- | --- |',
    ...d.timings.map((t) => `| ${mdCell(t.name)} | ${secs(t.ms)} |`),
    '',
    '## Scorecard',
    '',
  ];
  for (const p of d.phases) {
    lines.push(`### ${p.name} — ${p.checks.every((c) => c.passed) ? 'pass' : 'FAIL'}`, '', '| Check | Result | Details |', '| --- | --- | --- |');
    for (const c of p.checks) lines.push(`| ${mdCell(c.label)} | ${c.passed ? 'pass' : '**FAIL**'} | ${mdCell(c.details.slice(0, 6).join('; '))}${c.details.length > 6 ? ` (+${c.details.length - 6})` : ''} |`);
    lines.push('');
  }
  lines.push('## Vision judge', '');
  for (const v of d.vision) {
    const breakdown = v.summary.byKind
      ? Object.entries(v.summary.byKind).map(([k, s]) => `${k}: ${s.passed}/${s.judged} (avg ${s.average ?? '—'})`).join(' · ')
      : '';
    lines.push(`### ${v.phase} — ${v.summary.passed ? 'pass' : 'FAIL'} (average ${v.summary.average ?? '—'}/10, critical ${v.summary.critical}, judged ${v.summary.judged}, threshold ${v.summary.threshold}${v.summary.quotaExceeded ? ', QUOTA LIMITED' : ''})`, '');
    if (breakdown) lines.push(`- By kind: ${breakdown}`, '');
    if (v.verdicts.length) {
      lines.push('| Target | Kind | Score | Pass | Issues |', '| --- | --- | --- | --- | --- |');
      for (const x of v.verdicts) lines.push(`| ${mdCell(x.targetId)} | ${x.kind} | ${x.score} | ${x.pass ? 'yes' : '**no**'} | ${mdCell(x.issues.join('; '))} |`);
    }
    lines.push('');
  }
  if (d.errors.length) lines.push('## Errors', '', ...d.errors.map((e) => `- ${mdCell(e)}`), '');
  lines.push('## Screenshots', '');
  for (const s of d.screenshots) lines.push(`### ${s.name}`, '', `![${s.name}](${path.relative(dir, s.file)})`, '');
  if (d.engineStats) lines.push('## Mock engine', '', '```json', JSON.stringify(d.engineStats, null, 2), '```', '');
  return lines.join('\n');
}

function html(d: ReportData): string {
  const badge = (ok: boolean) => `<span class="${ok ? 'ok' : 'bad'}">${ok ? 'pass' : 'FAIL'}</span>`;
  const img = (file: string) => {
    try {
      return `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
    } catch {
      return '';
    }
  };
  const phases = d.phases.map((p) => `
    <h3>${esc(p.name)} ${badge(p.checks.every((c) => c.passed))}</h3>
    <table><thead><tr><th>Check</th><th>Result</th><th>Details</th></tr></thead><tbody>
    ${p.checks.map((c) => `<tr><td>${esc(c.label)}</td><td>${badge(c.passed)}</td><td>${c.details.map((x) => `<div>${esc(x)}</div>`).join('')}</td></tr>`).join('')}
    </tbody></table>`).join('');
  const vision = d.vision.map((v) => {
    const breakdown = v.summary.byKind
      ? Object.entries(v.summary.byKind).map(([k, s]) => `${k}: ${s.passed}/${s.judged} (avg ${s.average ?? '—'})`).join(' · ')
      : '';
    return `
    <h3>${esc(v.phase)} ${badge(v.summary.passed)} <small>average ${v.summary.average ?? '—'}/10 · critical ${v.summary.critical} · judged ${v.summary.judged}${v.summary.quotaExceeded ? ' · QUOTA LIMITED' : ''}</small></h3>
    ${breakdown ? `<p class="muted">${esc(breakdown)}</p>` : ''}
    ${v.verdicts.length ? `<table><thead><tr><th>Target</th><th>Kind</th><th>Score</th><th>Pass</th><th>Issues</th></tr></thead><tbody>
    ${v.verdicts.map((x) => `<tr><td>${esc(x.targetId)}</td><td>${x.kind}</td><td>${x.score}</td><td>${badge(x.pass)}</td><td>${esc(x.issues.join('; '))}</td></tr>`).join('')}
    </tbody></table>` : ''}`;
  }).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Capsula E2E report</title>
<style>
:root{--ink:#16161a;--muted:#6b6b72;--line:#e4e2dd;--bg:#fbfaf8;--ok:#1f7a4a;--bad:#b3261e}
@media (prefers-color-scheme:dark){:root{--ink:#f2f1ee;--muted:#a3a29d;--line:#34332f;--bg:#151513;--ok:#5fc08a;--bad:#ff7a70}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:1080px;margin:0 auto;padding:32px 16px 64px}h1{font-weight:500;font-size:26px;margin:0 0 4px}h2{font-weight:500;margin:40px 0 8px;border-top:1px solid var(--line);padding-top:24px}
h3{font-weight:500;font-size:16px;margin:24px 0 8px}small,.muted{color:var(--muted);font-weight:400}code{font-size:13px;word-break:break-all}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;vertical-align:top;padding:6px 8px;border-bottom:1px solid var(--line)}th{font-weight:500;color:var(--muted)}
.ok{color:var(--ok)}.bad{color:var(--bad);font-weight:600}.shots{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:16px}
figure{margin:0}figure img{width:100%;border:1px solid var(--line)}figcaption{font-size:13px;color:var(--muted);margin-top:4px}ul{padding-left:18px}
</style></head><body><main>
<h1>Capsula E2E · ${esc(d.personId)} · seed ${d.seed} ${badge(d.passed)}</h1>
<p class="muted">${esc(d.mode)} · ${esc(d.baseUrl)}${d.browser ? ` · ${esc(d.browser)}` : ''} · ${esc(d.startedAt)} → ${esc(d.finishedAt)}</p>
<p>Replay: <code>${esc(d.replay)}</code></p>
<p class="muted">Command: <code>${esc(d.command)}</code></p>
<h2>Photos</h2>
<ul><li>Batch 1 (${d.batch1.length}): ${esc(d.batch1.join(', '))}</li><li>Batch 2 (${d.batch2.length}): ${esc(d.batch2.join(', '))}</li>
<li>Intentional repeat: ${esc(d.intentionalDuplicate ?? '—')}</li><li>Staged then removed: ${esc(d.stagedExtra ?? '—')}</li></ul>
<h2>Timings</h2><table><tbody>${d.timings.map((t) => `<tr><td>${esc(t.name)}</td><td>${secs(t.ms)}</td></tr>`).join('')}</tbody></table>
<h2>Scorecard</h2>${phases}
<h2>Vision judge</h2>${vision}
${d.errors.length ? `<h2>Errors</h2><ul>${d.errors.map((e) => `<li class="bad">${esc(e)}</li>`).join('')}</ul>` : ''}
<h2>Screenshots</h2><div class="shots">${d.screenshots.map((s) => `<figure><img src="${img(s.file)}" alt="${esc(s.name)}"><figcaption>${esc(s.name)}</figcaption></figure>`).join('')}</div>
</main></body></html>
`;
}

/** Writes report.md and report.html into `dir`; returns their paths. */
export function writeReport(dir: string, data: ReportData): { md: string; html: string } {
  fs.mkdirSync(dir, { recursive: true });
  const md = path.join(dir, 'report.md');
  const page = path.join(dir, 'report.html');
  fs.writeFileSync(md, markdown(data, dir));
  fs.writeFileSync(page, html(data));
  fs.writeFileSync(path.join(dir, 'report.json'), `${JSON.stringify({ ...data, screenshots: data.screenshots.map((s) => ({ ...s, file: path.relative(dir, s.file) })) }, null, 2)}\n`);
  return { md, html: page };
}
