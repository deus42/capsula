// The E2E quality agent (scripts/e2e-agent.ts): its seeded randomizer, its invariant suite (which must fail loudly
// on every broken rule), the mock vision judge, and one full `--mode mock` run through a real Chromium.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import type { BootstrapCapsuleDraft, DB, Item, Look, LookVariant, Slots } from './schema.ts';
import { SCHEMA_VERSION, emptySlots, validateDb } from './schema.ts';
import { createSyntheticDataset, loadDataset, mulberry32, planPersonaRun, shuffle } from '../../scripts/e2e/randomizer.ts';
import { evaluateWardrobeInvariants, siblingTargetId } from '../../scripts/e2e/assertions.ts';
import { isQuotaError, mockVerdict, pickVisionTargets, rubric, summarizeVision } from '../../scripts/e2e/vision-judge.ts';
import { classifyGateOutcome, parseGateArgs, pickLivePersonas } from '../../scripts/release-gate.ts';
import { launchBrowser } from '../../scripts/e2e/browser.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const at = '2026-11-29T00:00:00.000Z';
const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
/** A saved bootstrap proposal: «Затвердити капсули» approves only what was proposed. */
const bootstrapDraft = (name: string, ownedItemIds: string[]): BootstrapCapsuleDraft => ({ id: `CB-${name.replace(/\W+/g, '')}`, name, season: 'all', periods: ['summer'], description: '', situations: [], ownedItemIds, baseItemIds: [], missing: [], selected: true });

/** A persona folder of empty placeholder photos (the planner never opens them). */
function fakeDataset(n: number, manifest: Record<string, unknown> = {}) {
  const dir = tmp('capsula-e2e-ds-');
  fs.mkdirSync(path.join(dir, 'identity'));
  fs.mkdirSync(path.join(dir, 'pool'));
  fs.writeFileSync(path.join(dir, 'identity', 'face.jpg'), 'x');
  fs.writeFileSync(path.join(dir, 'identity', 'body.png'), 'x');
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, 'pool', `photo-${String(i).padStart(2, '0')}.jpg`), 'x');
  fs.writeFileSync(path.join(dir, 'pool', 'notes.txt'), 'not a photo');
  if (Object.keys(manifest).length) fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

// ── Randomizer ────────────────────────────────────────────────────────────────

test('randomizer: mulberry32 and shuffle are deterministic per seed and differ between seeds', () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  const seqA = Array.from({ length: 8 }, () => a());
  assert.deepEqual(seqA, Array.from({ length: 8 }, () => b()));
  assert.ok(seqA.every((x) => x >= 0 && x < 1));
  assert.notDeepEqual(seqA, Array.from({ length: 8 }, mulberry32(43)));
  const items = Array.from({ length: 20 }, (_, i) => i);
  const s1 = shuffle(items, mulberry32(7));
  assert.deepEqual(s1, shuffle(items, mulberry32(7)));
  assert.notDeepEqual(s1, shuffle(items, mulberry32(8)));
  assert.deepEqual([...s1].sort((x, y) => x - y), items, 'a permutation, nothing lost');
  assert.deepEqual(items, Array.from({ length: 20 }, (_, i) => i), 'the input is not changed');
});

test('randomizer: the same seed replays the same split; another seed gives another; batches are disjoint with one tagged repeat', (t) => {
  const dir = fakeDataset(30);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ds = loadDataset(dir);
  assert.equal(ds.pool.length, 30, 'only image files are in the pool');
  assert.equal(ds.focus, 'men');
  const plan = planPersonaRun(ds, 1337);
  assert.deepEqual(planPersonaRun(ds, 1337), plan, 'deterministic replay');
  const other = [1, 2, 3, 4].map((s) => planPersonaRun(ds, s).batch1.map((p) => p.name).join());
  assert.ok(new Set(other).size > 1, 'different seeds give different Batch 1');
  assert.notDeepEqual(planPersonaRun(ds, 1338).batch1, plan.batch1);
  assert.ok(plan.batch1.length >= 10 && plan.batch1.length <= 15, `Batch 1 ${plan.batch1.length}`);
  const fresh2 = plan.batch2.filter((p) => !p.duplicateOf);
  assert.ok(fresh2.length >= 5 && fresh2.length <= 10, `Batch 2 ${fresh2.length}`);
  const first = new Set(plan.batch1.map((p) => p.name));
  assert.ok(fresh2.every((p) => !first.has(p.name)), 'Batch 2 is disjoint from Batch 1');
  const repeats = plan.batch2.filter((p) => p.duplicateOf);
  assert.equal(repeats.length, 1, 'exactly one intentional repeat');
  assert.equal(plan.intentionalDuplicate, repeats[0]);
  assert.ok(first.has(repeats[0].duplicateOf!) && repeats[0].name === repeats[0].duplicateOf, 'the repeat is a Batch 1 photo');
  if (plan.stagedExtra) assert.ok(!first.has(plan.stagedExtra.name) && !fresh2.some((p) => p.name === plan.stagedExtra!.name));
  assert.equal(planPersonaRun(ds, 5, { duplicate: false }).intentionalDuplicate, null);
});

test('randomizer: manifest counts and tags keep Batch 1 diverse; tiny pools still leave Batch 2 a photo; missing identity fails', async (t) => {
  const dir = tmp('capsula-e2e-syn-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ds = await createSyntheticDataset(dir);
  assert.equal(ds.pool.length, 12);
  for (const file of [...ds.pool, ds.facePath, ds.bodyPath]) {
    const meta = await sharp(file).metadata();
    assert.ok((meta.width ?? 0) >= 600 && fs.statSync(file).size > 10_000, `${path.basename(file)} is a real picture`);
  }
  const groups = new Set(Object.values(ds.manifest.tags!));
  for (const seed of [1, 42, 1337, 99999]) {
    const plan = planPersonaRun(ds, seed);
    assert.equal(plan.batch1.length, 8);
    assert.equal(plan.batch2.filter((p) => !p.duplicateOf).length, 3);
    assert.deepEqual(new Set(plan.batch1.map((p) => p.tag)), groups, `seed ${seed}: every garment group in Batch 1`);
  }
  const tiny = fakeDataset(3);
  t.after(() => fs.rmSync(tiny, { recursive: true, force: true }));
  const small = planPersonaRun(loadDataset(tiny), 9);
  assert.equal(small.batch1.length, 2);
  assert.equal(small.batch2.filter((p) => !p.duplicateOf).length, 1);
  const broken = fakeDataset(4);
  t.after(() => fs.rmSync(broken, { recursive: true, force: true }));
  fs.rmSync(path.join(broken, 'identity', 'face.jpg'));
  assert.throws(() => loadDataset(broken), /no face photo/);
});

// ── Invariants ───────────────────────────────────────────────────────────────

const ref = (id: string) => ({ kind: 'item' as const, id });
const slotsOf = (s: Partial<Slots>): Slots => ({ ...emptySlots(), ...s });
const noisy = (w = 96, h = 96, seed = 1) => {
  const rng = mulberry32(seed);
  const raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(rng() * 256);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
};

/** A valid wardrobe: two looks ≥2 core pieces apart, one variant, every piece rated and pictured, on disk. */
async function wardrobe() {
  const dir = tmp('capsula-e2e-inv-');
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  const specs: [string, Item['category'], string][] = [['T1', 'tees', 'сірий'], ['T2', 'shirts', 'блакитний'], ['B1', 'trousers', 'пісочний'], ['B2', 'trousers', 'індиго'], ['S1', 'shoes', 'білий'], ['S2', 'shoes', 'коричневий'], ['A1', 'accessories', 'кемел']];
  const photos: DB['photos'] = [];
  const items: Item[] = [];
  for (const [i, [id, category, color]] of specs.entries()) {
    fs.writeFileSync(path.join(dir, 'media', `${id}.png`), await noisy(96, 96, i + 1));
    fs.writeFileSync(path.join(dir, 'media', `${id}-pack.png`), await noisy(128, 128, i + 50));
    photos.push({ id: `P-${id}`, kind: 'item', path: `media/${id}.png`, originalName: `${id}.png`, source: 'upload', createdAt: at });
    photos.push({ id: `P-${id}-pack`, kind: 'packshot', path: `media/${id}-pack.png`, originalName: `${id}-pack.png`, source: 'generated', createdAt: at });
    items.push({ id, rev: 1, category, title: `${id} ${color}`, color, status: 'confirmed', photoIds: [`P-${id}`], packshotId: `P-${id}-pack`, origin: 'candidate', history: [], rating: { score: 8, note: '', rev: 1, at, scale: 10 }, createdAt: at, updatedAt: at } as Item);
  }
  const look = (id: string, slots: Slots): Look => ({ id, rev: 1, capsuleId: 'C-1', name: `Look ${id}`, slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'agent', advice: { score: 8, why: '', version: 1, scale: 10 }, createdAt: at, updatedAt: at } as Look);
  const variant = (id: string, lookId: string, slots: Slots): LookVariant => ({ id, rev: 1, lookId, name: `Variant ${id}`, slots, version: 1, versions: [{ version: 1, slots, at }], origin: 'agent', createdAt: at, updatedAt: at });
  const db: DB = {
    schemaVersion: SCHEMA_VERSION,
    revision: 1,
    updatedAt: at,
    photos,
    items,
    needs: [],
    products: [],
    looks: [look('L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] })), look('L-2', slotsOf({ top: [ref('T2')], bottom: [ref('B2')], shoes: [ref('S2')] }))],
    variants: [variant('V-1', 'L-1', slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] }))],
    capsules: [{ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L-1', 'L-2'], origin: 'agent', createdAt: at, updatedAt: at }],
    jobs: [],
    results: [],
    comparisons: [],
    profile: {
      rev: 1,
      basePhotoIds: [],
      measurements: { height: { value: null }, chest: { value: null }, waist: { value: null }, hips: { value: null }, shoulders: { value: null }, sleeve: { value: null }, inseam: { value: null }, foot: { value: null } },
      knownSizes: [],
      preferences: { comfort: '', materials: '', fit: '', branding: '' },
    },
    settings: { codexModel: 'test-model', reasoningEffort: 'medium', tailscaleLogin: '' },
  };
  return { dir, db, look, variant };
}

const failed = (r: Awaited<ReturnType<typeof evaluateWardrobeInvariants>>) => r.checks.filter((c) => !c.passed).map((c) => c.id).sort();

test('invariants: a valid wardrobe passes every check', async (t) => {
  const { dir, db } = await wardrobe();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(validateDb(db), null);
  const out = await evaluateWardrobeInvariants(db, dir, { phase: 1, expectedMinItems: 7, expectedCapsulesRange: [1, 3] });
  assert.deepEqual(failed(out), [], JSON.stringify(out.checks.filter((c) => !c.passed)));
  assert.equal(out.passed, true);
  assert.ok(out.checks.length >= 14);
});

test('invariants: two visible looks one core piece apart (accessories ignored) fail loudly with their ids', async (t) => {
  const { dir, db, look } = await wardrobe();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Only the shoes differ from L-1; the extra accessory does not make it a new look.
  db.looks.push(look('L-3', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')], accessories: [ref('A1')] })));
  db.capsules[0].lookIds.push('L-3');
  const out = await evaluateWardrobeInvariants(db, dir, { phase: 1 });
  assert.deepEqual(failed(out), ['look-vs-variant']);
  const detail = out.checks.find((c) => c.id === 'look-vs-variant')!.details.join('\n');
  assert.match(detail, /L-1 «Look L-1» and L-3 «Look L-3»/);
  assert.equal(out.passed, false);
});

test('invariants: an exact duplicate composition and an orphan variant fail', async (t) => {
  const { dir, db, variant } = await wardrobe();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  db.variants!.push(variant('V-2', 'L-2', structuredClone(db.looks[0].slots)));
  const out = await evaluateWardrobeInvariants(db, dir, { phase: 1 });
  assert.ok(failed(out).includes('dup-compositions'));
  assert.match(out.checks.find((c) => c.id === 'dup-compositions')!.details.join(), /L-1 «Look L-1» = V-2/);
  const orphan = await wardrobe();
  t.after(() => fs.rmSync(orphan.dir, { recursive: true, force: true }));
  orphan.db.variants!.push(orphan.variant('V-9', 'L-1', slotsOf({ top: [ref('T2')], bottom: [ref('B2')], shoes: [ref('S2')], accessories: [ref('A1')] })));
  assert.ok(failed(await evaluateWardrobeInvariants(orphan.db, orphan.dir, { phase: 1 })).includes('variants-family'), 'a variant three pieces from its look is not in its family');
});

test('invariants: missing item rating, look score and capsule rating each fail', async (t) => {
  const { dir, db } = await wardrobe();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  delete db.items[0].rating;
  assert.deepEqual(failed(await evaluateWardrobeInvariants(db, dir, { phase: 1 })), ['rating-items']);
  db.items[0].rating = { score: 7, note: '', rev: 1, at, scale: 10 } as Item['rating'];
  db.looks[1].advice = { ...db.looks[1].advice!, version: 0 };
  assert.deepEqual(failed(await evaluateWardrobeInvariants(db, dir, { phase: 1 })), ['rating-looks'], 'a score for an older version is not current');
  for (const l of db.looks) delete l.advice;
  assert.deepEqual(failed(await evaluateWardrobeInvariants(db, dir, { phase: 1 })), ['rating-capsules', 'rating-looks']);
});

test('invariants: a missing packshot file, a failed job, a stuck job, a duplicate flag and a repeated upload fail', async (t) => {
  const { dir, db } = await wardrobe();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.rmSync(path.join(dir, 'media', 'S1-pack.png'));
  assert.deepEqual(failed(await evaluateWardrobeInvariants(db, dir, { phase: 1 })), ['media-files', 'packshots']);
  fs.writeFileSync(path.join(dir, 'media', 'S1-pack.png'), Buffer.from('tiny'));
  assert.deepEqual(failed(await evaluateWardrobeInvariants(db, dir, { phase: 1 })), ['packshots'], 'a file of a few bytes is not a picture');
  fs.writeFileSync(path.join(dir, 'media', 'S1-pack.png'), await noisy(128, 128, 77));
  const job = { id: 'J-1', kind: 'packshot' as const, itemId: 'T1', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', origin: 'site' as const, createdAt: at };
  db.jobs.push({ ...job, state: 'error', stateNote: 'boom' }, { ...job, id: 'J-2', state: 'queued' });
  assert.deepEqual(failed(await evaluateWardrobeInvariants(db, dir, { phase: 1 })), ['jobs-error', 'jobs-stuck']);
  db.jobs = [];
  db.items[1].possibleDuplicateOf = 'T1';
  assert.deepEqual(failed(await evaluateWardrobeInvariants(db, dir, { phase: 1 })), ['dup-items']);
  delete db.items[1].possibleDuplicateOf;
  db.photos[0].sha256 = 'abc';
  db.photos[2].sha256 = 'abc';
  const out = await evaluateWardrobeInvariants(db, dir, { phase: 2, duplicateCheck: { beforeItems: 5, maxNewItems: 1, repeatedSha256: 'abc' } });
  assert.deepEqual(failed(out), ['dup-upload']);
  assert.match(out.checks.find((c) => c.id === 'dup-upload')!.details.join('\n'), /2 new items for at most 1[\s\S]*2 photos \(want 1\)[\s\S]*2 item cards/);
  // A HEIC re-encoded by the browser has another sha256 but keeps its name: still one photo.
  db.photos[0].sha256 = 'one';
  db.photos[2].sha256 = 'two';
  db.photos[2].originalName = 'T1.heic';
  const byName = await evaluateWardrobeInvariants(db, dir, { phase: 2, duplicateCheck: { beforeItems: 7, maxNewItems: 0, repeatedName: 'T1.png' } });
  assert.match(byName.checks.find((c) => c.id === 'dup-upload')!.details.join(), /2 photos \(want 1\)/);
  db.photos[2].originalName = 'T2.png';
  assert.deepEqual(failed(await evaluateWardrobeInvariants(db, dir, { phase: 2, duplicateCheck: { beforeItems: 7, maxNewItems: 0, repeatedName: 'T1.png' } })), []);
  // Real multi-garment outfit photo from Phase 1 referenced by 2 items: repeating it in Phase 2 passes when 0 new items are created.
  db.items[1].photoIds = [db.photos[0].id];
  const multiOk = await evaluateWardrobeInvariants(db, dir, { phase: 2, duplicateCheck: { beforeItems: 7, maxNewItems: 0, repeatedName: 'T1.png', beforeRepeatedCards: 2, phase2Start: '2026-11-29T01:00:00.000Z' } });
  assert.deepEqual(failed(multiOk), []);
  db.items[1].createdAt = '2026-11-29T02:00:00.000Z';
  const multiBad = await evaluateWardrobeInvariants(db, dir, { phase: 2, duplicateCheck: { beforeItems: 7, maxNewItems: 0, repeatedName: 'T1.png', beforeRepeatedCards: 2, phase2Start: '2026-11-29T01:00:00.000Z' } });
  assert.ok(failed(multiBad).includes('dup-upload'), 'new item created from repeated photo in Phase 2 fails');
});

test('vision judge (mock): real pictures pass, blank and corrupt ones are critical failures', async (t) => {
  const dir = tmp('capsula-e2e-vis-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'ok.png'), await noisy(512, 512, 3));
  await sharp({ create: { width: 512, height: 512, channels: 3, background: '#ffffff' } }).png().toFile(path.join(dir, 'blank.png'));
  fs.writeFileSync(path.join(dir, 'broken.png'), Buffer.alloc(4096, 7));
  const target = (file: string) => ({ targetId: file, kind: 'packshot' as const, image: path.join(dir, file), references: [], description: 'x' });
  const [ok, blank, broken] = await Promise.all(['ok.png', 'blank.png', 'broken.png'].map((f) => mockVerdict(target(f))));
  assert.equal(ok.pass, true);
  assert.equal(ok.score, 9);
  assert.equal(blank.pass, false);
  assert.match(blank.issues.join(), /blank image/);
  assert.equal(broken.pass, false);
  assert.equal(broken.critical, true);
  assert.equal(summarizeVision([ok]).passed, true);
  assert.equal(summarizeVision([ok, blank]).passed, false);
});

// ── Review fixes (29.11): the E2E gates themselves ───────────────────────────

test('review 6: the vision gate fails on an empty list and on any rejected image, even with a high average', async () => {
  const empty = summarizeVision([]);
  assert.equal(empty.passed, false);
  assert.equal(empty.judged, 0);
  assert.equal(empty.note, 'no images judged');
  const good = { targetId: 'a', kind: 'tryon' as const, score: 10, pass: true, critical: false, issues: [], judge: 'x' };
  const rejected = { ...good, targetId: 'b', score: 9, pass: false, issues: ['wrong colour'] };
  const out = summarizeVision([good, good, good, rejected] as never);
  assert.ok(out.average! >= 7, 'the average alone would pass');
  assert.equal(out.passed, false, 'one rejected image fails the gate');
  assert.equal(summarizeVision([good, good] as never).passed, true);
  // Pass 2 fix: compare the unrounded average (6.96 rounds to 7.0 for display but must NOT pass >= 7).
  const border = [
    ...Array.from({ length: 24 }, (_, i) => ({ ...good, targetId: `g${i}`, score: 7 })),
    { ...good, targetId: 'low', score: 6 },
  ];
  const rounded = summarizeVision(border as never);
  assert.equal(rounded.average, 7, 'display average rounds to 7.0');
  assert.equal(rounded.passed, false, 'unrounded 6.96 fails the >= 7 threshold');
});

test('review p2-7: siblingTargetId accepts only exact same-origin /looks/<id> links without query or hash', () => {
  const origin = 'http://127.0.0.1:4320';
  assert.equal(siblingTargetId('http://127.0.0.1:4320/looks/L-1', origin), 'L-1');
  assert.equal(siblingTargetId('http://127.0.0.1:4320/looks/L-1?v=V-1', origin), null, 'query params rejected');
  assert.equal(siblingTargetId('http://127.0.0.1:4320/looks/L-1#top', origin), null, 'hash rejected');
  assert.equal(siblingTargetId('https://evil.example/looks/L-1', origin), null, 'cross-origin rejected');
  assert.equal(siblingTargetId('http://127.0.0.1:4320/looks/L-1/extra', origin), null, 'nested path rejected');
  const flowSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'e2e', 'flow.ts'), 'utf8');
  assert.match(flowSrc, /\(recalcItem\.rating\.at \?\? ''\) < phase2Start/, 'Phase 2 rejects stale Phase 1 item ratings');
  assert.match(flowSrc, /recalcLook\.advice\?\.version === recalcLook\.version && recalcLook\.version > \(recalc\.prevVersion \?\? 0\)/, 'Phase 2 requires a new look version scored freshly by the advisor');
});

test('review 6: a try-on of an older composition version does not count as try-on coverage', async (t) => {
  const { dir, db } = await wardrobe();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  db.profile.identity = { approvedPortrait: true } as never;
  fs.writeFileSync(path.join(dir, 'media', 'r1.png'), await noisy(128, 192, 91));
  fs.writeFileSync(path.join(dir, 'media', 'r2.png'), await noisy(128, 192, 92));
  const tryon = (id: string, lookId: string) => ({ id, lookId, lookVersion: 1, snapshot: { lookName: lookId, slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'done' as const, origin: 'site' as const, createdAt: at });
  db.jobs.push(tryon('J-r1', 'L-1'), tryon('J-r2', 'L-2'));
  const result = (id: string, jobId: string, lookId: string, file: string) => ({ id, jobId, lookId, lookVersion: 1, imagePath: `media/${file}`, tool: 't', model: 'm', prompt: '', sources: [], usedItemPhotos: false, review: 'accepted' as const, favorite: false, createdAt: at });
  db.results.push(result('R-1', 'J-r1', 'L-1', 'r1.png') as never, result('R-2', 'J-r2', 'L-2', 'r2.png') as never);
  const current = await evaluateWardrobeInvariants(db, dir, { phase: 1, requireTryons: true });
  assert.ok(!failed(current).includes('tryons'), JSON.stringify(current.checks.find((c) => c.id === 'tryons')));
  // L-2 changed its pieces since: its only picture shows version 1.
  const next = slotsOf({ top: [ref('T2')], bottom: [ref('B2')], shoes: [ref('S1')] });
  db.looks[1].slots = next;
  db.looks[1].version = 2;
  db.looks[1].versions.push({ version: 2, slots: next, at });
  db.looks[1].advice = { ...db.looks[1].advice!, version: 2 };
  const stale = await evaluateWardrobeInvariants(db, dir, { phase: 1, requireTryons: true });
  assert.ok(failed(stale).includes('tryons'), 'a stale render is not coverage');
  assert.match(stale.checks.find((c) => c.id === 'tryons')!.details.join('\n'), /only 1 of 2 visible looks have a try-on/);
});

test('review 7: a dress look with the shoes and the bag swapped is one core piece apart (a variant), never a new look', async (t) => {
  const { dir, db, look } = await wardrobe();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { tooClose } = await import('../src/look-memory.ts');
  db.items.push({ ...db.items[0], id: 'D1', category: 'dresses', title: 'D1 чорна', color: 'чорна' } as Item, { ...db.items[6], id: 'A2', title: 'A2 срібна', color: 'срібна' } as Item);
  const a = slotsOf({ top: [ref('D1')], shoes: [ref('S1')], accessories: [ref('A1')] });
  const b = slotsOf({ top: [ref('D1')], shoes: [ref('S2')], accessories: [ref('A2')] });
  assert.equal(tooClose(db, a, b), true, 'dress + shoe swap + bag swap');
  assert.equal(tooClose(db, a, slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')], accessories: [ref('A2')] })), false, 'a dress against a top-and-bottom look with other shoes is a new look');
  // As visible looks of one capsule they fail the separation invariant.
  db.looks.push(look('L-D1', a), look('L-D2', b));
  db.capsules[0].lookIds.push('L-D1', 'L-D2');
  const out = await evaluateWardrobeInvariants(db, dir, { phase: 1 });
  assert.ok(failed(out).includes('look-vs-variant'));
  assert.match(out.checks.find((c) => c.id === 'look-vs-variant')!.details.join('\n'), /L-D1 «Look L-D1» and L-D2 «Look L-D2»/);
});

test('review 7: the same composition in two capsules fails, and a variant whose look left its capsule is flagged', async (t) => {
  const { dir, db, look } = await wardrobe();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  db.capsules.push({ ...db.capsules[0], id: 'C-2', name: 'Mediterranean Casual', lookIds: ['L-9'] });
  db.looks.push({ ...look('L-9', structuredClone(db.looks[0].slots)), capsuleId: 'C-2' });
  const out = await evaluateWardrobeInvariants(db, dir, { phase: 1 });
  assert.ok(failed(out).includes('dup-cross-capsule'));
  assert.match(out.checks.find((c) => c.id === 'dup-cross-capsule')!.details.join(), /L-1 «Look L-1» in «Smart Casual» = L-9 «Look L-9» in «Mediterranean Casual»/);
  const other = await wardrobe();
  t.after(() => fs.rmSync(other.dir, { recursive: true, force: true }));
  other.db.capsules[0].lookIds = ['L-2'];
  assert.match((await evaluateWardrobeInvariants(other.db, other.dir, { phase: 1 })).checks.find((c) => c.id === 'variants-family')!.details.join(), /V-1 .* is not in its capsule C-1/);
});

test('review 9: Step 2 waits for the queue, not a 1:1 intake count; variants are required only from the mock stylist; the prompt asks for one', async () => {
  const { recognitionSettled, starterVariantCheck, signedInMismatch } = await import('../../scripts/e2e/flow.ts');
  const job = (kind: 'intake' | 'packshot', state: 'queued' | 'running' | 'done') => ({ kind, state });
  // Three distinct files, two merged into one photo by the server: one intake job, settled.
  assert.equal(recognitionSettled({ items: [{}] as never, jobs: [job('intake', 'done'), job('packshot', 'done')] as never }), true);
  assert.equal(recognitionSettled({ items: [{}] as never, jobs: [job('intake', 'done'), job('packshot', 'running')] as never }), false, 'a packshot still drawing');
  assert.equal(recognitionSettled({ items: [], jobs: [job('intake', 'done')] as never }), false, 'nothing recognised yet');
  assert.equal(starterVariantCheck('mock', 0).passed, false);
  assert.equal(starterVariantCheck('mock', 1).passed, true);
  assert.equal(starterVariantCheck('live', 0).passed, true, 'live relies on the look-vs-variant invariant');
  const { starterLooksPrompt } = await import('./onboarding.ts');
  const { emptyDb } = await import('./tenants.ts');
  assert.match(starterLooksPrompt(emptyDb(), { targetCapsuleIds: [] } as never), /variation per capsule that swaps exactly one core piece/);
  // review 5: the run binds to the test account it created.
  assert.equal(signedInMismatch({ user: { id: 'T-1', test: true } }, 'T-1'), null);
  assert.match(signedInMismatch({ user: { id: 'OWNER', test: false } }, 'T-1')!, /signed in as "OWNER", not T-1/);
  assert.match(signedInMismatch({ user: { id: 'T-1', test: false } }, 'T-1')!, /not a test account/);
  assert.match(signedInMismatch({ user: null }, 'T-1')!, /not T-1/);
});

test('review 5: `test-account.ts delete` removes only a verified test account; any other id or a name is refused', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { spawnSync } = await import('node:child_process');
  const { testAccounts } = await import('./test-accounts.ts');
  const { createUsage } = await import('./quota.ts');
  const dir = tmp('capsula-e2e-cli-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const auth = new DatabaseSync(path.join(dir, 'app.sqlite'));
  auth.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, email TEXT, emailVerified INTEGER, image TEXT, createdAt TEXT, updatedAt TEXT);
    CREATE TABLE session (id TEXT, userId TEXT); CREATE TABLE account (id TEXT, userId TEXT);`);
  const tests = testAccounts(auth);
  auth.prepare('INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt) VALUES (?, ?, ?, 1, NULL, ?, ?)').run('real-owner-0001', 'Owner', 'owner@example.test', at, at);
  auth.prepare('INSERT INTO session (id, userId) VALUES (?, ?)').run('s-1', 'real-owner-0001');
  const tester = tests.create('E2E tester');
  for (const id of ['real-owner-0001', tester.id]) {
    fs.mkdirSync(path.join(dir, 'users', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'users', id, 'db.json'), '{}');
  }
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  usage.ensurePlan('real-owner-0001', 'pro');
  usage.ensurePlan(tester.id, 'free');
  usage.close();
  auth.close();
  const cli = (...args: string[]) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'test-account.ts'), ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, CAPSULA_DATA_DIR: dir, BETTER_AUTH_URL: 'http://127.0.0.1:1' } });
  const read = () => {
    const db = new DatabaseSync(path.join(dir, 'app.sqlite'));
    const users = (db.prepare('SELECT id FROM user ORDER BY id').all() as { id: string }[]).map((r) => r.id);
    const sessions = (db.prepare('SELECT userId FROM session').all() as { userId: string }[]).map((r) => r.userId);
    db.close();
    const u = createUsage(path.join(dir, 'usage.sqlite'));
    const plans = { owner: u.getPlan('real-owner-0001')?.plan ?? null, tester: u.getPlan(tester.id)?.plan ?? null };
    u.close();
    return { users, sessions, plans, ownerDir: fs.existsSync(path.join(dir, 'users', 'real-owner-0001')), testerDir: fs.existsSync(path.join(dir, 'users', tester.id)) };
  };

  for (const args of [['delete', 'real-owner-0001'], ['delete', 'E2E tester'], ['delete', '../users'], ['delete']]) {
    const out = cli(...args);
    assert.notEqual(out.status, 0, `${args.join(' ')} must be refused`);
  }
  assert.match(cli('delete', 'real-owner-0001').stderr, /not a test account/);
  let state = read();
  assert.deepEqual(state.users.sort(), ['real-owner-0001', tester.id].sort());
  assert.deepEqual(state.sessions, ['real-owner-0001']);
  assert.equal(state.ownerDir, true);
  assert.equal(state.testerDir, true);
  assert.deepEqual(state.plans, { owner: 'pro', tester: 'free' });

  const ok = cli('delete', tester.id);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), `${tester.id}\tdeleted`);
  state = read();
  assert.deepEqual(state.users, ['real-owner-0001'], 'only the test account went');
  assert.equal(state.testerDir, false);
  assert.equal(state.ownerDir, true, 'the real account is untouched');
  assert.deepEqual(state.plans, { owner: 'pro', tester: null });
  assert.notEqual(cli('delete', tester.id).status, 0, 'a deleted account is no longer a test account');

  // review 1: `create` records the new account as `free` at once.
  const made = cli('create', 'Fresh');
  assert.equal(made.status, 0, made.stderr);
  const freshId = made.stdout.split('\n')[0].split('\t')[1];
  const u = createUsage(path.join(dir, 'usage.sqlite'));
  assert.equal(u.getPlan(freshId)?.plan, 'free');
  assert.equal(u.getPlan(freshId)?.onboardingCompletedAt, null);
  u.close();
});

// ── Found by the agent: starter try-ons of looks with a purchase ─────────────

test('runner: the starter looks wait for the purchases\' concept pictures, so their try-ons are queued, never parked at needs_data', async (t) => {
  const { createStore } = await import('./store.ts');
  const { dispatch, upload } = await import('./routes.ts');
  const { createRunner } = await import('./runner.ts');
  const { emptyDb } = await import('./tenants.ts');
  const { STARTER_LOOKS_SCHEMA } = await import('./onboarding.ts');
  const dir = tmp('capsula-e2e-starter-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  const ctx = { store, projectRoot: dir, drain: () => undefined };
  const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx, method, p, body) as Promise<any>;
  await upload(ctx, new URLSearchParams({ kind: 'base' }), await noisy(120, 200, 5), 'me.png');
  const ids: Record<string, string> = {};
  for (const [title, category] of [['Navy knit', 'knitwear'], ['Sand chinos', 'trousers'], ['Indigo jeans', 'trousers'], ['Loafers', 'shoes'], ['Boots', 'shoes']] as const) {
    const item: Item = await call('POST', '/api/items', { title, category });
    await upload(ctx, new URLSearchParams({ kind: 'item', item: item.id }), await noisy(96, 96, title.length), `${title}.png`);
    ids[title] = item.id;
  }
  const order: string[] = [];
  const engine = {
    label: 'gpt-text',
    imageLabel: 'gpt-image',
    json: async (req: { schema: object }) => {
      if (req.schema !== STARTER_LOOKS_SCHEMA) return { reply: { faces: [false], hasPerson: false } };
      order.push('starter_looks');
      const db = store.read();
      const capsule = db.capsules[0];
      const need = db.needs.find((n) => n.title === 'Cream linen shirt')!;
      return { reply: { status: 'done', reason: '', looks: [
        { capsuleId: capsule.id, name: 'Knit day', why: '', pieceIds: [ids['Navy knit'], ids['Sand chinos'], ids.Loafers] },
        { capsuleId: capsule.id, name: 'Linen evening', why: '', pieceIds: [need.id, ids['Indigo jeans'], ids.Boots] },
      ] } };
    },
    image: async (req: { resultFile: string; packshot: boolean; images: string[] }) => {
      if (req.packshot && !req.images.length) order.push('concept');
      fs.writeFileSync(req.resultFile, await noisy(128, 128, order.length + 9));
      return { ok: true };
    },
  } as never;
  // Try-ons stay queued here: what matters is that they are queued at all.
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, canStart: (j) => (j.kind ?? 'tryon') !== 'tryon', starter: { tryonsLeft: () => 6 } });
  await runner.drain();
  await call('POST', '/api/items/batch-status', { ids: Object.values(ids), status: 'confirmed' });
  await store.mutate((db) => { db.onboarding = { ...db.onboarding, bootstrapDrafts: [bootstrapDraft('Smart Casual', Object.values(ids))] }; });
  await call('POST', '/api/onboarding/approve-bootstrap', { capsules: [{ name: 'Smart Casual', ownedItemIds: Object.values(ids), missing: [{ title: 'Cream linen shirt', category: 'shirts', priority: 'core', why: '' }] }] });
  await runner.drain();
  assert.deepEqual(order.filter((k) => k === 'concept' || k === 'starter_looks'), ['concept', 'starter_looks'], 'the concept picture is made before the starter looks');
  const tryons = store.read().jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon');
  assert.equal(tryons.length, 2);
  assert.deepEqual(tryons.map((j) => j.state), ['queued', 'queued'], tryons.map((j) => j.stateNote).join('; '));
  assert.equal(validateDb(store.read()), null);
});

test('upload: a burst whose last photo repeats a recognised one still starts the runner for the photos before it', async (t) => {
  const { createStore } = await import('./store.ts');
  const { upload } = await import('./routes.ts');
  const { emptyDb } = await import('./tenants.ts');
  const dir = tmp('capsula-e2e-burst-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  let drained = 0;
  const ctx = { store, projectRoot: dir, drain: () => void drained++ };
  const first = await noisy(96, 96, 101);
  await upload(ctx, new URLSearchParams({ kind: 'intake', intent: 'garments' }), first, 'first.png');
  assert.equal(drained, 1);
  // The first photo is recognised meanwhile.
  await store.mutate((db) => { for (const j of db.jobs) { j.state = 'done'; j.finishedAt = at; } });
  // A new burst: two new photos with run=0, then the first photo again as its last.
  await upload(ctx, new URLSearchParams({ kind: 'intake', intent: 'garments', batch: '1', run: '0' }), await noisy(96, 96, 102), 'second.png');
  await upload(ctx, new URLSearchParams({ kind: 'intake', intent: 'garments', batch: '1', run: '0' }), await noisy(96, 96, 103), 'third.png');
  assert.equal(drained, 1, 'run=0 waits for the end of the burst');
  const repeat = await upload(ctx, new URLSearchParams({ kind: 'intake', intent: 'garments', batch: '1' }), first, 'first.png');
  assert.equal(store.read().photos.length, 3, 'the repeat is the photo already saved');
  assert.equal(store.read().jobs.filter((j) => j.inputPhotoIds?.includes(repeat.id)).length, 1, 'and is not recognised again');
  assert.equal(store.read().jobs.filter((j) => j.state === 'queued').length, 2);
  assert.equal(drained, 2, 'the burst end starts the two waiting recognitions');
  // Nothing waiting: a lone repeat starts nothing.
  await store.mutate((db) => { for (const j of db.jobs) j.state = 'done'; });
  await upload(ctx, new URLSearchParams({ kind: 'intake', intent: 'garments' }), first, 'first.png');
  assert.equal(drained, 2);
});

// ── The whole agent, mock mode, real browser ─────────────────────────────────

test('e2e-agent --mode mock --seed 42: Phase 1, the 402 paywall and Phase 2 pass in a real Chromium and both reports are written', { timeout: 600_000 }, async (t) => {
  try {
    const { browser } = await launchBrowser();
    await browser.close();
  } catch (e) {
    t.skip(`no Chromium available: ${(e as Error).message.split('\n')[0]}`);
    return;
  }
  const reports = tmp('capsula-e2e-reports-');
  t.after(() => fs.rmSync(reports, { recursive: true, force: true }));
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'e2e-agent.ts'), '--mode', 'mock', '--seed', '42', '--reports-dir', reports], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => { stdout += c; });
  child.stderr.on('data', (c: Buffer) => { stderr += c; });
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  const summary = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as { ok: boolean; seed: number; personas: { passed: boolean; phases: Record<string, boolean>; report: string; failures: string[] }[] };
  assert.equal(code, 0, `exit ${code}\n${stderr.slice(-4000)}\n${JSON.stringify(summary.personas?.[0]?.failures, null, 2)}`);
  assert.equal(summary.ok, true);
  assert.equal(summary.seed, 42);
  const [persona] = summary.personas;
  assert.deepEqual(persona.phases, {
    'Phase 1 — zero to value': true,
    'Paywall gate': true,
    'Phase 2 — pro, Batch 2 and recalculation': true,
    'Phase 3 — «Нові» suggestion renders': true,
    'Phase 4 — photo review': true,
  });
  const dir = path.dirname(persona.report);
  assert.ok(dir.startsWith(reports) && /seed42$/.test(dir), dir);
  const md = fs.readFileSync(path.join(dir, 'report.md'), 'utf8');
  const html = fs.readFileSync(path.join(dir, 'report.html'), 'utf8');
  assert.match(md, /--seed 42/);
  assert.match(md, /Paywall gate — pass/);
  assert.doesNotMatch(md, /\*\*FAIL\*\*/);
  // review 6: Phase 2 proves the recalculation and judges its try-on; review 9/11: desktop and phone layout checks.
  assert.match(md, /\| Batch 2 added confirmed pieces \(more active items than after Phase 1\) \| pass \|/);
  assert.match(md, /\| A look was recalculated with a Batch 2 piece: current-version try-on, «Це я\?» and a fresh rating \| pass \|/);
  assert.match(md, /### Phase 1 — pass[\s\S]*?\| identity \|/, 'Phase 1 judges identity references');
  assert.match(md, /### Phase 2 — pass[^\n]*judged [1-9][\s\S]*?\| tryon \|/, 'Phase 2 judges a try-on');
  assert.match(md, /### Phase 3 — New looks — pass[\s\S]*?\| suggestion \|/, 'Phase 3 judges the rendered «Нові» cover');
  assert.match(md, /«Додати» carried the rendered proposal cover into the new look without re-rendering \| pass/);
  assert.match(md, /Zero horizontal overflow across all swept routes at 1440px, 390px and 320px \| pass/);
  assert.match(md, /Every control on every swept route has a clipped, unobstructed ≥44 px hit box it owns \(elementFromPoint\) at 390px and 320px \| pass/);
  assert.match(md, /All primary routes, the setup and a look and item page load every visible image cleanly/);
  // MEDIUM 5 / LOW 1: the real early exit with the starter rating held open, and no worker note on Step 1.
  assert.match(md, /Early exit: «Відкрити гардероб» with the starter rating held open → Home background line → 402 on a new upload → release → completedAt stamped, ledger closed, 0px shift \| pass/);
  assert.match(md, /The Step 1 «Це я\?» review shows no raw English worker note \| pass/);
  assert.match(md, /The Step 1 «Це я\?» review shows no raw English worker note \| pass/);
  assert.match(md, /0 px layout shift between the main slide and its variants at 1440×900 and 390×844 \| pass/);
  assert.match(md, /test account \S+ \(deleted\)/, 'cleanup removed exactly the run\'s test account');
  assert.match(html, /<img src="data:image\/png;base64,/, 'screenshots are inlined');
  assert.ok(fs.readdirSync(path.join(dir, 'screens')).length >= 12, 'every step has its screenshot');
});

test('vision-judge: supports identity and suggestion kinds, garment references, round-robin picking and quota classification', () => {
  assert.match(rubric({ targetId: 'id-face', kind: 'identity', image: '/a.png', references: ['/orig.jpg'], description: 'studio face portrait' }), /SAME person/);
  assert.match(rubric({ targetId: 'id-body', kind: 'identity', image: '/b.png', references: ['/orig.jpg'], description: 'headless body build reference crop' }), /NO visible human face/);
  assert.match(rubric({ targetId: 's-1', kind: 'suggestion', image: '/s.png', references: ['/f.png', '/b.png', '/g1.png'], description: 'grey tee, navy trousers' }), /garment references/);
  assert.equal(isQuotaError("You've hit your usage limit. Purchase more credits"), true);
  assert.equal(isQuotaError('HTTP 429 Too Many Requests'), true);
  assert.equal(isQuotaError('connection refused'), false);
  const picked = pickVisionTargets([
    { targetId: 'p1', kind: 'packshot', image: 'p1', references: [], description: '' },
    { targetId: 'p2', kind: 'packshot', image: 'p2', references: [], description: '' },
    { targetId: 't1', kind: 'tryon', image: 't1', references: [], description: '' },
    { targetId: 's1', kind: 'suggestion', image: 's1', references: [], description: '' },
    { targetId: 'i1', kind: 'identity', image: 'i1', references: [], description: '' },
  ], 4);
  assert.deepEqual(picked.map((x) => x.kind), ['identity', 'tryon', 'suggestion', 'packshot']);
  const sum = summarizeVision([
    { targetId: 'i1', kind: 'identity', pass: true, score: 9, issues: [] },
    { targetId: 's1', kind: 'suggestion', pass: false, score: 0, critical: true, quotaExceeded: true, issues: ['judge unavailable: usage limit'] },
  ]);
  assert.equal(sum.passed, false);
  assert.equal(sum.quotaExceeded, true);
  assert.equal(sum.byKind?.identity?.passed, 1);
  assert.equal(sum.byKind?.suggestion?.critical, 1);
});

test('release-gate: parses options, picks diverse men/women/mixed personas and classifies PASS/FAIL/BLOCKED_PROVIDER_LIMIT', () => {
  const args = parseGateArgs(['--live', '--live-personas', '3', '--seed', '77', '--skip-unit']);
  assert.equal(args.live, true);
  assert.equal(args.livePersonas, 3);
  assert.equal(args.seed, 77);
  assert.equal(args.skipUnit, true);
  const ds = (id: string, focus: 'men' | 'women' | 'mixed') => ({ id, dir: `/${id}`, focus, facePath: '', bodyPath: '', pool: [], manifest: { id, focus } });
  const picked = pickLivePersonas([ds('m1', 'men'), ds('m2', 'men'), ds('w1', 'women'), ds('x1', 'mixed')], { livePersonas: 3 });
  assert.deepEqual(picked.map((d) => d.id), ['m1', 'w1', 'x1'], 'balanced across men, women and mixed');
  assert.deepEqual(classifyGateOutcome([{ id: 'a', label: 'a', status: 'pass', ms: 1, details: [] }]), { status: 'PASS', exitCode: 0 });
  assert.deepEqual(classifyGateOutcome([
    { id: 'a', label: 'a', status: 'pass', ms: 1, details: [] },
    { id: 'b', label: 'b', status: 'blocked_quota', ms: 1, details: [] },
  ]), { status: 'BLOCKED_PROVIDER_LIMIT', exitCode: 3 });
  assert.deepEqual(classifyGateOutcome([
    { id: 'a', label: 'a', status: 'fail', ms: 1, details: [] },
    { id: 'b', label: 'b', status: 'blocked_quota', ms: 1, details: [] },
  ]), { status: 'FAIL', exitCode: 1 });
});

test('2.12 E2E: the Step 1 check catches raw English worker notes, not the Ukrainian hint; the sweep covers every route, the setup and detail pages at 320px', async () => {
  const { DEBUG_NOTE_PATTERNS } = await import('../../scripts/e2e/flow.ts');
  const { sweepRoutes, SWEEP_ROUTES } = await import('../../scripts/e2e/assertions.ts');
  const { MOCK_PORTRAIT_NOTE } = await import('../../scripts/e2e/mock-openai.ts');
  const leaks = (text: string) => DEBUG_NOTE_PATTERNS.some((re) => re.test(text));
  for (const note of ['Exact facial fidelity preserved; minor lighting change.', 'Hair appears slightly darker than the original.', 'No visible deviations.', MOCK_PORTRAIT_NOTE]) assert.ok(leaks(note), note);
  for (const shown of ['Твоє фото Базовий портрет Статура (без обличчя) Це я? Так, зберегти опору', 'На фото не видно ніг у повний зріст — для точніших пропорцій краще фото від голови до взуття.']) assert.ok(!leaks(shown), shown);
  const flow = fs.readFileSync(path.join(ROOT, 'scripts', 'e2e', 'flow.ts'), 'utf8');
  assert.match(flow, /pass\('step1-no-debug-note'/);
  assert.match(flow, /fetch\('\/api\/state'\)/, 'the Step 1 check reads the browser\'s own state too');
  assert.match(flow, /the mock portrait note never reached the saved draft/, 'a vacuous check (no injected note) fails');
  // MEDIUM 5: the real early exit with the starter rating held open.
  assert.match(flow, /const held = cfg\.hold\?\.\('advise'\);/);
  assert.match(flow, /pass\('early-exit'/);
  assert.match(flow, /held\.release\(\);/);
  // Every swept route: the primary ones, the setup, and one look and one item page.
  assert.deepEqual(sweepRoutes({ lookId: 'L-1', itemId: 'W-1' }), [...SWEEP_ROUTES, '/setup', '/looks/L-1', '/wardrobe/W-1']);
  assert.deepEqual(sweepRoutes(), [...SWEEP_ROUTES, '/setup']);
  const sweep = fs.readFileSync(path.join(ROOT, 'scripts', 'e2e', 'assertions.ts'), 'utf8');
  assert.match(sweep, /\{ name: 'narrow', width: 320, height: 568, routes \}/);
  assert.match(sweep, /check\('routes-touch'/);
  assert.match(flow, /verifyAllRoutesUi\(page, cfg\.baseUrl, \{ lookId: sweepLook, itemId: sweepItem \}\)/);
  const css = fs.readFileSync(path.join(ROOT, 'app', 'src', 'styles.css'), 'utf8');
  assert.match(css, /\.composer-send::after \{ content: ''; position: absolute; inset: -6px;/, 'the small round send button keeps its look and gets a 44 px hit area');
  assert.match(css, /\.filters button \{ min-height: 44px; \}/);
});

test('2.12 E2E mock: a held request waits until released (the early-exit scenario holds the starter rating open)', async () => {
  const { createMockEngine } = await import('../../scripts/e2e/mock-openai.ts');
  const engine = createMockEngine({ readDb: () => null });
  await engine.gate('advise');
  const held = engine.hold('advise');
  assert.equal(held.arrived(), false);
  let passed = false;
  const waiting = engine.gate('advise').then(() => { passed = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(held.arrived(), true, 'the held request reached the mock');
  assert.equal(passed, false, 'and waits');
  await engine.gate('intake');
  held.release();
  await waiting;
  assert.equal(passed, true);
  await engine.gate('advise');
});

test('2.12 E2E touch probe in Chromium: clipped hit boxes, stolen centres and overlapping controls fail; real 44 px boxes pass', async (t) => {
  const { touchTargetProblems } = await import('../../scripts/e2e/assertions.ts');
  let launched: Awaited<ReturnType<typeof launchBrowser>>;
  try {
    launched = await launchBrowser();
  } catch (e) {
    t.skip(`no Chromium: ${(e as Error).message.split('\n')[0]}`);
    return;
  }
  const { browser } = launched;
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const probe = async (html: string) => {
    await page.setContent(`<!doctype html><style>body{margin:16px;font:14px sans-serif} button{font:inherit}</style>${html}`);
    return page.evaluate(touchTargetProblems);
  };
  // The old upload-stage remove: a 26 px button whose ::after reaches outside a tile that clips it.
  const oldRemove = await probe(`<figure style="position:relative;margin:0;width:120px;height:160px;overflow:hidden"><button aria-label="Прибрати" style="position:absolute;top:6px;right:6px;width:26px;height:26px;border:0;padding:0"></button></figure><style>figure button::after{content:'';position:absolute;inset:-9px}</style>`);
  assert.equal(oldRemove.length, 1, oldRemove.join('; '));
  assert.match(oldRemove[0], /«Прибрати» \d+×41 \(clipped by figure\)/, 'the old 44 px area is cut to 41 px by the tile');
  // The new one: a 44 px box inside the corner.
  assert.deepEqual(await probe(`<figure style="position:relative;margin:0;width:120px;height:160px;overflow:hidden"><button aria-label="Прибрати" style="position:absolute;top:0;right:0;width:44px;height:44px;border:0"></button></figure>`), []);
  // The old «База» star: its widened area lies over the piece toggle under it.
  const oldAnchor = await probe(`<div style="position:relative;width:110px"><button style="display:block;width:110px;height:110px">piece</button><button class="a" aria-label="База" style="position:absolute;top:4px;right:4px;width:24px;height:24px;border:0;padding:0"></button></div><style>.a::after{content:'';position:absolute;inset:-10px}</style>`);
  assert.ok(oldAnchor.some((p) => /overlaps .*«База»|«База».* overlaps/.test(p)), oldAnchor.join('; '));
  // An overlay that takes the centre of a control.
  const covered = await probe(`<button style="width:200px;height:48px">Далі</button><div style="position:absolute;left:0;top:0;width:300px;height:100px"></div>`);
  assert.ok(covered.some((p) => /«Далі».*its centre is taken by div/.test(p)), covered.join('; '));
  // The new «База» beside the name and a plain 44 px row pass.
  assert.deepEqual(await probe(`<div style="display:grid;grid-template-columns:66px 44px;width:110px"><button style="grid-column:1/-1;height:110px">piece</button><span>Tee</span><button aria-label="База" style="width:44px;height:44px;border:0"></button></div>`), []);
  // Pass 2 (M5): a 32 px button whose 44 px ::after takes no taps (pointer-events: none) has a 32 px hit box: it fails.
  const inert = await probe(`<button class="i" aria-label="Зірка" style="position:relative;width:32px;height:32px;border:0;padding:0"></button><style>.i::after{content:'';position:absolute;inset:-6px;pointer-events:none}</style>`);
  assert.equal(inert.length, 1, inert.join('; '));
  assert.match(inert[0], /«Зірка» 32×32/);
  // The same widening that does take taps passes (the claimed 44 px region is owned at its centre and edges).
  assert.deepEqual(await probe(`<button class="i" aria-label="Зірка" style="position:relative;width:32px;height:32px;border:0;padding:0;margin:8px"></button><style>.i::after{content:'';position:absolute;inset:-6px}</style>`), []);
  // A claimed 44 px region whose edge a neighbour's overlay covers fails at that edge, though its centre is free.
  const edge = await probe(`<div style="position:relative;margin-top:30px"><button aria-label="Ок" style="width:44px;height:44px;border:0"></button><div style="position:absolute;left:0;top:0;width:44px;height:6px"></div></div>`);
  assert.ok(edge.some((p) => /«Ок».*its top edge is taken by div/.test(p)), edge.join('; '));
  // A control that takes no taps at all is named.
  const off = await probe(`<button aria-label="Ні" style="width:44px;height:44px;pointer-events:none"></button>`);
  assert.ok(off.some((p) => /«Ні».*pointer-events: none/.test(p)), off.join('; '));
});
