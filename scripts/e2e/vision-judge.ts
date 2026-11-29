// The E2E agent's picture quality gate. `--mode mock` checks every target deterministically (a real, decodable image
// of sane size whose pixels are not one flat colour). `--mode live` asks an independent multimodal judge — the
// OpenAI API through the repo's own engine when OPENAI_API_KEY is set, else the local Codex CLI — to score each
// catalogue picture and try-on against a fixed rubric with a strict JSON schema.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createOpenAIEngine, openAIConfigFromEnv } from '../../app/server/openai-engine.ts';
import { findCodex } from '../../app/server/runner.ts';
import { sharp } from './deps.ts';

export type VisionKind = 'identity' | 'packshot' | 'tryon' | 'suggestion';

export interface VisionVerdict {
  targetId: string;
  kind: VisionKind;
  pass: boolean;
  /** 0–10. */
  score: number;
  issues: string[];
  /** A failure that fails the run on its own (blank or corrupt image, wrong garment, changed face, deformed body). */
  critical?: boolean;
  /** Who judged: `mock`, the OpenAI model or `codex`. */
  judge?: string;
  /** External provider quota/rate limit blocked the judge (not a code or render defect). */
  quotaExceeded?: boolean;
}

export interface VisionTarget {
  targetId: string;
  kind: VisionKind;
  /** The generated picture under review. */
  image: string;
  /** Evidence: original photo(s) for identity/packshot; approved face + body + up to 3 garment references for tryon/suggestion. */
  references: string[];
  /** What it should show (role for identity, title and colour for packshot, or the look's pieces). */
  description: string;
}

export interface VisionKindStats { judged: number; passed: number; average: number | null; critical: number }
export interface VisionSummary {
  passed: boolean;
  average: number | null;
  critical: number;
  judged: number;
  threshold: number;
  note?: string;
  quotaExceeded?: boolean;
  byKind?: Partial<Record<VisionKind, VisionKindStats>>;
}

export const PASS_AVERAGE = 7;

/** Detects external OpenAI / ChatGPT Codex usage or rate-limit messages. */
export const isQuotaError = (text: string | undefined) =>
  Boolean(text && /usage limit|rate limit|insufficient_quota|quota exceeded|purchase more credits|\b429\b/i.test(text));

export const VISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['pass', 'score', 'critical', 'issues'],
  properties: {
    pass: { type: 'boolean' },
    score: { type: 'number' },
    critical: { type: 'boolean' },
    issues: { type: 'array', items: { type: 'string' } },
  },
} as const;

export function rubric(t: VisionTarget): string {
  const common = 'You are an independent visual quality judge for a fashion app. Judge only what you see. Return JSON only: pass, score (0-10), critical, issues (short English phrases, empty when none).';
  if (t.kind === 'identity') {
    const isBody = /headless|body/i.test(t.description);
    return [
      common,
      `The FIRST image is a generated identity reference (${t.description}). The other image is the person's original photo (evidence only).`,
      isBody
        ? 'Pass only if: it shows the person\'s body/build from the original photo with NO visible human face, eyes, nose, mouth, chin or ears; natural proportions (not slimmed, stretched or distorted); clean framing without artifacts.'
        : 'Pass only if: it is unmistakably the SAME person as the original photo (exact facial structure, eyes, nose, mouth, hairline, skin texture, apparent age — not beautified, de-aged or replaced); upright direct forward gaze; clean neutral studio framing; no extra hands, text or artifacts.',
      'critical = true for a different person, visible face in a headless body crop, empty/broken image, or severe facial distortion.',
    ].join('\n');
  }
  if (t.kind === 'packshot') {
    return [
      common,
      `The FIRST image is a generated catalogue packshot of one garment: ${t.description}. The other images are the owner's original photos of that garment (evidence only).`,
      'Pass only if: a clean neutral studio background; exactly one intact garment or accessory (a matched pair of two shoes is normal and expected for footwear); it matches the original item (type, silhouette, colour, visible details — do not fail over tiny details like watch-dial markings or micro-logos that were already too small or blurry in a distant source photo); no limbs, faces, hangers, mannequins, text, watermarks or artifacts; accurate colour.',
      'critical = true for a wrong garment, a visible person or face, an empty or broken image.',
    ].join('\n');
  }
  const hasGarmentRefs = t.references.length > 2;
  return [
    common,
    `The FIRST image is a generated ${t.kind === 'suggestion' ? 'proposal cover ' : ''}try-on of the person wearing: ${t.description}. Images 2–3 are the person's approved face portrait and headless body reference (identity evidence only).${hasGarmentRefs ? ' Any remaining images are the actual garment references for the outfit (colour/cut evidence).' : ''}`,
    'Pass only if: the face and build match the identity references (same person, not beautified, slimmed or aged); every garment matches the outfit description and garment references in type, colour and silhouette; natural 3D drape and fit; no deformed anatomy (hands, limbs, neck), no duplicated limbs, no garbled chest text or artifacts.',
    'critical = true for a different person, a missing or clearly wrong garment, or deformed anatomy.',
  ].join('\n');
}

/** Mock judge: a decodable image of sane size whose pixels vary; deterministic. */
export async function mockVerdict(t: VisionTarget): Promise<VisionVerdict> {
  const issues: string[] = [];
  try {
    if (!fs.existsSync(t.image)) issues.push('file missing');
    else if (fs.statSync(t.image).size <= 1024) issues.push('file too small');
    else {
      const img = sharp(t.image);
      const meta = await img.metadata();
      const min = t.kind === 'packshot' || t.kind === 'identity' ? 256 : 384;
      if (!meta.width || !meta.height || meta.width < min || meta.height < min) issues.push(`dimensions ${meta.width}x${meta.height} below ${min}px`);
      const stats = await img.stats();
      const spread = stats.channels.slice(0, 3).reduce((n, c) => n + c.stdev, 0) / Math.min(3, stats.channels.length);
      if (spread < 3) issues.push(`blank image (pixel stdev ${spread.toFixed(2)})`);
    }
  } catch (e) {
    issues.push(`not decodable: ${(e as Error).message}`);
  }
  const pass = issues.length === 0;
  return { targetId: t.targetId, kind: t.kind, pass, score: pass ? 9 : 0, issues, critical: !pass, judge: 'mock' };
}

function normalise(t: VisionTarget, reply: Record<string, unknown> | null, judge: string, err?: string): VisionVerdict {
  if (!reply) {
    const quotaExceeded = isQuotaError(err);
    return { targetId: t.targetId, kind: t.kind, pass: false, score: 0, issues: [`judge unavailable: ${err ?? 'no answer'}`], critical: true, judge, ...(quotaExceeded ? { quotaExceeded: true } : {}) };
  }
  const score = Math.max(0, Math.min(10, Number(reply.score) || 0));
  const issues = Array.isArray(reply.issues) ? reply.issues.map(String).slice(0, 8) : [];
  return { targetId: t.targetId, kind: t.kind, pass: reply.pass === true, score, issues, critical: reply.critical === true, judge };
}

const JUDGE_ISOLATION = [
  '-c', 'project_doc_max_bytes=0',
  '-c', 'features.shell_tool=false',
  '-c', 'features.unified_exec=false',
  '-c', 'approval_policy="never"',
  '-c', 'developer_instructions="You are an independent read-only visual quality judge. Judge only the attached images against the user rubric and return the requested JSON."',
];

const codexBin = () => process.env.CODEX_BIN || findCodex();

/** Codex CLI with the images attached and the strict schema; isolated, read-only, prompt on stdin. */
async function codexJudge(t: VisionTarget): Promise<{ reply: Record<string, unknown> | null; err?: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-judge-'));
  try {
    const schema = path.join(dir, 'schema.json');
    const answer = path.join(dir, 'answer.json');
    fs.writeFileSync(schema, JSON.stringify(VISION_SCHEMA));
    const args = [
      'exec', '--ignore-user-config', '--skip-git-repo-check', '--ephemeral', '--color', 'never',
      '-s', 'read-only', '-C', dir, '-m', process.env.CAPSULA_JUDGE_MODEL || 'gpt-6.1-sol',
      '-c', 'model_reasoning_effort="low"', ...JUDGE_ISOLATION,
      '--output-schema', schema, '-o', answer, ...[t.image, ...t.references].flatMap((p) => ['-i', p]),
    ];
    let stderr = '';
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(codexBin(), args, { cwd: dir, stdio: ['pipe', 'ignore', 'pipe'] });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
      });
      const timer = setTimeout(() => { child.kill('SIGKILL'); stderr += '\ntimed out'; resolve(false); }, 180_000);
      child.on('error', (e) => { clearTimeout(timer); stderr += `\n${e.message}`; resolve(false); });
      child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
      child.stdin.on('error', () => {});
      child.stdin.end(rubric(t));
    });
    const note = stderr.trim().split('\n').slice(-4).join(' | ').slice(0, 300) || undefined;
    if (!ok || !fs.existsSync(answer)) return { reply: null, err: note };
    return { reply: JSON.parse(fs.readFileSync(answer, 'utf8')) as Record<string, unknown> };
  } catch (e) {
    return { reply: null, err: (e as Error).message };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

const codexAvailable = () => spawnSync(codexBin(), ['--version'], { encoding: 'utf8' }).status === 0;

const KIND_ORDER: VisionKind[] = ['identity', 'tryon', 'suggestion', 'packshot'];

/** Round-robin selection across render kinds so identity, try-ons, proposal covers and packshots all get judged. */
export function pickVisionTargets(targets: VisionTarget[], max = 36): VisionTarget[] {
  const queues = KIND_ORDER.map((k) => targets.filter((t) => t.kind === k));
  const picked: VisionTarget[] = [];
  while (picked.length < max && queues.some((q) => q.length)) {
    for (const q of queues) if (q.length && picked.length < max) picked.push(q.shift()!);
  }
  return picked;
}

/** Judges every target (live mode: at most `max`, round-robin across identity, tryon, suggestion and packshot). */
export async function judgeImages(targets: VisionTarget[], opts: { mode: 'mock' | 'live'; max?: number }): Promise<VisionVerdict[]> {
  if (opts.mode === 'mock') return Promise.all(targets.map(mockVerdict));
  const picked = pickVisionTargets(targets, opts.max ?? 36);
  const cfg = openAIConfigFromEnv(process.env);
  if (cfg) {
    const engine = createOpenAIEngine(cfg);
    return mapLimit(picked, 4, async (t) => {
      const res = await engine.json({ prompt: rubric(t), schema: VISION_SCHEMA, images: [t.image, ...t.references] });
      return normalise(t, res.reply, cfg.textModel, res.err);
    });
  }
  if (codexAvailable()) {
    return mapLimit(picked, 4, async (t) => {
      const res = await codexJudge(t);
      return normalise(t, res.reply, 'codex', res.err);
    });
  }
  return picked.map((t) => normalise(t, null, 'none', 'set OPENAI_API_KEY (with OPENAI_TEXT_MODEL/OPENAI_IMAGE_MODEL) or install the Codex CLI'));
}

/**
 * Passes only when something was judged, every image passed on its own, none is critical and the average is at
 * least 7/10: an empty list or a single rejected image fails the gate.
 */
export function summarizeVision(verdicts: VisionVerdict[]): VisionSummary {
  if (!verdicts.length) return { passed: false, average: null, critical: 0, judged: 0, threshold: PASS_AVERAGE, note: 'no images judged' };
  const rawAverage = verdicts.reduce((n, v) => n + v.score, 0) / verdicts.length;
  const average = Math.round(rawAverage * 10) / 10;
  const critical = verdicts.filter((v) => v.critical).length;
  const rejected = verdicts.filter((v) => !v.pass).length;
  const quotaExceeded = verdicts.some((v) => v.quotaExceeded);
  const byKind: Partial<Record<VisionKind, VisionKindStats>> = {};
  for (const kind of KIND_ORDER) {
    const group = verdicts.filter((v) => v.kind === kind);
    if (!group.length) continue;
    const avg = Math.round((group.reduce((n, v) => n + v.score, 0) / group.length) * 10) / 10;
    byKind[kind] = { judged: group.length, passed: group.filter((v) => v.pass).length, average: avg, critical: group.filter((v) => v.critical).length };
  }
  return {
    passed: critical === 0 && rejected === 0 && rawAverage >= PASS_AVERAGE,
    average,
    critical,
    judged: verdicts.length,
    threshold: PASS_AVERAGE,
    byKind,
    ...(quotaExceeded ? { quotaExceeded: true } : {}),
    ...(rejected ? { note: quotaExceeded ? `provider quota limit (${rejected} image(s) unjudged)` : `${rejected} image(s) rejected` } : {}),
  };
}
