// Try-ons of open proposals («Нові» and setup cards): one cover per card, queued by themselves for the owner,
// started by hand elsewhere, kept on «Додати» and cleaned up when a proposal goes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DB, IdentityReference, Job, Slots, Suggestion } from './schema.ts';
import { SCHEMA_VERSION, emptySlots, validateDb } from './schema.ts';
import { HttpError, createStore, type Store } from './store.ts';
import sharp from 'sharp';
import { stateView } from './state-view.ts';
import { dispatch, dropOrphanSuggestionJobs, queueNewLookRenders, queueSuggestionRenders, snapshotSlots, suggestionSlots, upload, wakeSuggestionRenders } from './routes.ts';
import { applyDiscover } from './discover.ts';
import { accountQuota, createUsage, meteredStore } from './quota.ts';
import { createTenants } from './tenants.ts';
import { createRunner, fullerSnapshot } from './runner.ts';
import { cleanupUnreferencedSuggestionRenders } from './suggestion-lifecycle.ts';
import { thumbnail } from './media.ts';
import { canRenderSuggestion, coverForLook, openSuggestions, suggestionCover, suggestionJob, suggestionRender } from '../src/lib.ts';
import { targetsNeedingRender } from '../src/render-need.ts';

const openSuggestionsIds = (db: DB) => openSuggestions(db).map((s) => s.id);

const at = '2026-11-17T00:00:00.000Z';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6FuoAAAAASUVORK5CYII=', 'base64');
const SHA = createHash('sha256').update(PNG).digest('hex');
const SOURCE = 'assets/photos/garments.jpeg';

const item = (id: string, category: DB['items'][number]['category'], title: string): DB['items'][number] => ({
  id, rev: 1, category, title, status: 'confirmed', photoIds: ['P-G'], origin: 'manual', history: [], createdAt: at, updatedAt: at,
  tryonReference: { path: `media/crops/${id}.png`, sha256: SHA, source: { path: SOURCE, sha256: SHA } },
});
const slotsOf = (refs: Partial<Record<keyof Slots, string[]>>): Slots => {
  const slots = emptySlots();
  for (const [k, ids] of Object.entries(refs)) slots[k as keyof Slots] = ids!.map((id) => ({ kind: 'item' as const, id }));
  return slots;
};
const outfit = slotsOf({ top: ['W-T'], bottom: ['W-B'], shoes: ['W-S'] });
const proposal = (id: string, extra: Partial<Suggestion> = {}): Suggestion => ({
  id, kind: 'look', status: 'open', name: `Look ${id}`, why: 'Clean lines', capsuleId: 'C-1', jobId: 'J-src', createdAt: at,
  looks: [{ name: `Look ${id}`, why: 'Clean lines', slots: outfit }], ...extra,
});

/** Made-up wardrobe: three photographed pieces, a purchase with a picture and one without. */
function fixture(): DB {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 1,
    updatedAt: at,
    photos: [
      { id: 'P-BASE', kind: 'base', path: 'assets/photos/base.jpeg', originalName: 'base.jpeg', source: 'upload', createdAt: at },
      { id: 'P-G', kind: 'item', path: SOURCE, originalName: 'garments.jpeg', source: 'upload', createdAt: at },
      { id: 'P-C', kind: 'packshot', path: 'media/packshots/overshirt.png', originalName: 'Overshirt — packshot', source: 'generated', createdAt: at },
    ],
    items: [item('W-T', 'shirts', 'White oxford shirt'), item('W-B', 'trousers', 'Navy chinos'), item('W-S', 'shoes', 'Brown derbies'), item('W-K', 'knitwear', 'Grey crewneck')],
    needs: [
      { id: 'N-1', rev: 1, title: 'Linen overshirt', category: 'outerwear', priority: 'optional', description: '', why: '', fitCheck: '', status: 'open', origin: 'agent', conceptPhotoId: 'P-C', createdAt: at, updatedAt: at },
      { id: 'N-2', rev: 1, title: 'Suede loafers', category: 'shoes', priority: 'optional', description: '', why: '', fitCheck: '', status: 'open', origin: 'agent', createdAt: at, updatedAt: at },
    ],
    products: [],
    looks: [],
    variants: [],
    capsules: [{ id: 'C-1', rev: 1, name: 'Smart', season: 'all', description: '', situations: [], favorite: false, lookIds: [], origin: 'owner', createdAt: at, updatedAt: at }],
    jobs: [],
    results: [],
    comparisons: [],
    suggestions: [
      proposal('A-1'),
      proposal('A-2', { looks: [{ name: 'Look A-2', why: '', slots: slotsOf({ top: ['W-K'], bottom: ['W-B'], shoes: ['W-S'] }), buy: [{ slot: 'layer', title: 'Linen overshirt', category: 'outerwear' }] }] }),
      proposal('A-3', { looks: [{ name: 'Look A-3', why: '', slots: slotsOf({ top: ['W-K'], bottom: ['W-B'] }), buy: [{ slot: 'shoes', title: 'Suede loafers', category: 'shoes' }] }] }),
      proposal('A-4', { looks: [{ name: 'Look A-4', why: '', slots: slotsOf({ top: ['W-T'], layer: ['W-K'], shoes: ['W-S'] }), buy: [{ slot: 'bottom', title: 'Pleated wool trousers', category: 'trousers' }] }] }),
    ],
    profile: {
      rev: 1,
      basePhotoIds: ['P-BASE'],
      measurements: { height: { value: null }, chest: { value: null }, waist: { value: null }, hips: { value: null }, shoulders: { value: null }, sleeve: { value: null }, inseam: { value: null }, foot: { value: null } },
      knownSizes: [],
      preferences: { comfort: '', materials: '', fit: '', branding: '' },
    },
    settings: { codexModel: 'test-model', reasoningEffort: 'medium', tailscaleLogin: '' },
  };
}

/** A capsule proposal of two looks: only the first is tried on before «Додати». */
const capsuleProposal = (): Suggestion => ({
  id: 'A-5', kind: 'capsule', status: 'open', name: 'Weekend', why: '', season: 'all', jobId: 'J-src', createdAt: at,
  looks: [
    { name: 'Weekend one', why: '', slots: slotsOf({ top: ['W-T'], layer: ['W-K'], bottom: ['W-B'], shoes: ['W-S'] }) },
    { name: 'Weekend two', why: '', slots: slotsOf({ top: ['W-K'], bottom: ['W-B'], shoes: ['W-S'] }) },
  ],
});

/** A made-up project folder with the garment, base and packshot pictures the fixture names. */
function mediaDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-proposal-'));
  for (const rel of [SOURCE, 'assets/photos/base.jpeg', 'assets/photos/base2.jpeg', 'media/packshots/overshirt.png', ...['W-T', 'W-B', 'W-S', 'W-K', 'W-B2', 'W-S2'].map((id) => `media/crops/${id}.png`)]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), PNG);
  }
  return dir;
}

/** The cover file a finished proposal try-on wrote, with a cached thumbnail. */
function writeCover(dir: string, jobId = 'J-r') {
  const rel = `media/renders/${jobId}.png`;
  fs.mkdirSync(path.join(dir, 'media', 'renders'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'media', 'thumbs'), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), PNG);
  const thumbFile = path.join(dir, 'media', 'thumbs', `${rel.replace(/[^\w.-]/g, '_')}-160.jpg`);
  fs.writeFileSync(thumbFile, PNG);
  return { file: path.join(dir, rel), thumbFile };
}

function setup(opts: { autoTryOn?: boolean; seed?: (db: DB) => void; admit?: () => void } = {}) {
  const dir = mediaDir();
  const store = createStore(dir, () => {
    const db = fixture();
    opts.seed?.(db);
    return db;
  });
  let drained = 0;
  const ctx = { store, projectRoot: dir, drain: () => void drained++, autoTryOn: opts.autoTryOn, admit: opts.admit };
  const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx, method, p, body) as Promise<any>;
  return { dir, store, call, drained: () => drained };
}

const tryonsOf = (db: DB, id: string) => db.jobs.filter((j) => j.suggestionId === id);
const engineRendering = (during?: () => Promise<unknown>) => ({
  label: 'test', imageLabel: 'image-test',
  json: async () => ({ reply: { faces: [false, false, false, false] } }),
  image: async (req: { resultFile: string }) => {
    await during?.();
    fs.writeFileSync(req.resultFile, PNG);
    return { ok: true };
  },
}) as never;
const identity = (sha: string): IdentityReference => {
  const file = (p: string) => ({ path: p, sha256: sha });
  return { sourcePhotoId: 'P-BASE', original: file('assets/photos/base.jpeg'), face: file('media/face.png'), body: file('media/body.png'), preserveHeadAngle: false, noGlasses: true, confirmedAt: at } as IdentityReference;
};
/** A finished cover, frozen like a real one: the proposal's current pieces and the profile's base photo. */
const doneRender = (db: DB, s: Suggestion, jobId = 'J-r', frozen?: IdentityReference) => {
  const slots = snapshotSlots(db, suggestionCover(db, s).slots);
  db.jobs.push({ id: jobId, suggestionId: s.id, lookVersion: 0, snapshot: { lookName: s.name, slots, basePhotoIds: ['P-BASE'], basePhotoPaths: ['assets/photos/base.jpeg'], ...(frozen ? { identity: frozen } : {}) }, instructions: '', state: 'done', origin: 'site', createdAt: at });
  s.render = { jobId, imagePath: `media/renders/${jobId}.png`, tool: 'test', model: 'image-test', prompt: 'private prompt', sources: ['assets/photos/base.jpeg'], usedItemPhotos: true, createdAt: at };
};

test('validateDb: a proposal try-on names only an existing proposal, and a proposal picture is its own finished try-on', () => {
  const db = fixture();
  const job: Job = { id: 'J-s', suggestionId: 'A-1', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at };
  db.jobs.push(job);
  assert.equal(validateDb(db), null);
  db.looks.push({ id: 'L-1', rev: 1, capsuleId: 'C-1', name: 'L', slots: outfit, version: 1, versions: [{ version: 1, slots: outfit, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at });
  db.capsules[0].lookIds = ['L-1'];
  assert.equal(validateDb({ ...structuredClone(db), jobs: [{ ...job, lookId: 'L-1' }] }), 'Завдання J-s: немає пропозиції', 'never both a look and a proposal');
  assert.equal(validateDb({ ...structuredClone(db), jobs: [{ ...job, variantId: 'V-1' }] }), 'Завдання J-s: немає пропозиції');
  assert.equal(validateDb({ ...structuredClone(db), jobs: [{ ...job, suggestionId: 'A-missing' }] }), 'Завдання J-s: немає пропозиції');
  assert.equal(validateDb({ ...structuredClone(db), jobs: [{ ...job, kind: 'packshot', itemId: 'W-T' }] }), 'Завдання J-s: пропозицію можна лише приміряти');
  assert.equal(validateDb({ ...structuredClone(db), jobs: [{ ...job, suggestionId: undefined }] }), 'Завдання J-s: немає образу', 'a plain try-on still needs its look');

  const withRender = (patch: (d: DB) => void) => {
    const d = structuredClone(db);
    doneRender(d, d.suggestions![0]);
    patch(d);
    return validateDb(d);
  };
  assert.equal(withRender(() => {}), null);
  assert.equal(withRender((d) => { d.suggestions![0].render!.jobId = 'J-gone'; }), 'Пропозиція A-1: немає завдання примірки');
  assert.equal(withRender((d) => { d.jobs.find((j) => j.id === 'J-r')!.suggestionId = 'A-2'; }), 'Пропозиція A-1: примірка іншого образу');
  assert.equal(withRender((d) => { d.suggestions![0].render!.imagePath = '../outside.png'; }), 'Пропозиція A-1: недозволений шлях');
});

test('stateView shows a proposal picture without its prompt', () => {
  const db = fixture();
  doneRender(db, db.suggestions![0]);
  const view = stateView(db);
  const shown = view.suggestions!.find((s) => s.id === 'A-1')!;
  assert.equal(shown.render!.imagePath, 'media/renders/J-r.png');
  assert.equal('prompt' in shown.render!, false);
  assert.equal(db.suggestions![0].render!.prompt, 'private prompt', 'the stored record keeps it');
});

test('automatic covers: one per open proposal that can be tried on, never by hand-started accounts or while paused', () => {
  const db = fixture();
  db.suggestions!.push(capsuleProposal());
  assert.deepEqual(queueSuggestionRenders(structuredClone(db), false), [], 'try-ons start by hand');
  const paused = structuredClone(db);
  paused.profile.basePhotoIds = [];
  assert.deepEqual(queueSuggestionRenders(paused, true), [], 'no base photo: generation cannot run');

  const jobs = queueSuggestionRenders(db, true);
  assert.deepEqual(jobs.map((j) => j.suggestionId).sort(), ['A-1', 'A-2', 'A-5'], 'a purchase without a picture or not yet planned waits quietly');
  assert.ok(jobs.every((j) => j.state === 'queued' && j.lookVersion === 0 && !j.lookId && !j.variantId && (j.kind ?? 'tryon') === 'tryon'));
  assert.equal(db.jobs.filter((j) => j.state === 'needs_data').length, 0, 'no waiting jobs are left for proposals that cannot run');
  const capsuleJob = jobs.find((j) => j.suggestionId === 'A-5')!;
  assert.equal(capsuleJob.snapshot.lookName, 'Weekend one', 'only the first look of a new capsule');
  assert.deepEqual(capsuleJob.snapshot.slots.map((s) => s.id), ['W-T', 'W-K', 'W-B', 'W-S']);
  const withPurchase = jobs.find((j) => j.suggestionId === 'A-2')!;
  assert.deepEqual(withPurchase.snapshot.slots.map((s) => `${s.kind}:${s.id}`), ['item:W-K', 'need:N-1', 'item:W-B', 'item:W-S'], 'a piece to buy is the open purchase with a picture');
  assert.deepEqual(withPurchase.snapshot.slots.find((s) => s.kind === 'need')!.originalPhotoPaths, ['media/packshots/overshirt.png']);
  assert.equal(validateDb(db), null);
  assert.deepEqual(queueSuggestionRenders(db, true), [], 'never twice');

  // The client sees the same: a try-on on the way, and which cards could get one.
  assert.equal(suggestionJob(db, 'A-1')?.id, jobs.find((j) => j.suggestionId === 'A-1')!.id);
  const fresh = fixture();
  assert.deepEqual(fresh.suggestions!.map((s) => canRenderSuggestion(fresh, s)), [true, true, false, false]);
  assert.deepEqual(suggestionCover(fresh, fresh.suggestions![2]).missing, ['Suede loafers']);
  assert.deepEqual(suggestionCover(fresh, fresh.suggestions![3]).missing, ['Pleated wool trousers']);
});

test('a failed or waiting proposal try-on is not retried by itself, only when asked', () => {
  const db = fixture();
  const [first] = queueSuggestionRenders(db, true, ['A-1']);
  first.state = 'error';
  assert.deepEqual(queueSuggestionRenders(db, true, ['A-1']), []);
  first.state = 'needs_data';
  assert.deepEqual(queueSuggestionRenders(db, true, ['A-1']), []);
  const again = queueSuggestionRenders(db, true, ['A-1'], { retryErrors: true });
  assert.equal(again.length, 1);
  assert.equal(validateDb(db), null);
});

test('a picture that shows a superseded face is not shown and the proposal gets a fresh cover', () => {
  const db = fixture();
  doneRender(db, db.suggestions![0], 'J-old', identity('c'.repeat(64)));
  assert.equal(suggestionRender(db, db.suggestions![0]), undefined, 'no identity pinned now, the old one was');
  const jobs = queueSuggestionRenders(db, true, ['A-1']);
  assert.equal(jobs.length, 1);
  doneRender(db, db.suggestions![1], 'J-ok');
  assert.equal(suggestionRender(db, db.suggestions![1])?.jobId, 'J-ok');
});

test('⟳ on a card: one try-on per proposal, a clear refusal when pieces lack pictures, allowances respected', async () => {
  const { store, call, drained } = setup({ autoTryOn: false });
  const { job } = await call('POST', '/api/suggestions/A-1/render');
  assert.equal(job.state, 'queued');
  assert.equal(job.suggestionId, 'A-1');
  assert.equal(drained(), 1);
  const again = await call('POST', '/api/suggestions/A-1/render');
  assert.equal(again.job.id, job.id, 'the one on the way is returned, not a second one');
  await assert.rejects(call('POST', '/api/suggestions/A-3/render'), (e: HttpError) => e.status === 409 && /Suede loafers/.test(e.message));
  await assert.rejects(call('POST', '/api/suggestions/A-4/render'), (e: HttpError) => e.status === 409 && /Pleated wool trousers/.test(e.message));
  await call('POST', '/api/suggestions/A-2/reject');
  await assert.rejects(call('POST', '/api/suggestions/A-2/render'), { status: 409 });
  await assert.rejects(call('POST', '/api/suggestions/A-missing/render'), { status: 404 });
  assert.deepEqual(store.read().jobs.map((j) => j.suggestionId), ['A-1']);

  const paused = setup({ seed: (db) => { db.profile.basePhotoIds = []; } });
  await assert.rejects(paused.call('POST', '/api/suggestions/A-1/render'), { status: 409 });

  const limited = setup({ admit: () => { throw new HttpError(429, 'Ліміт примірок на цей місяць вичерпано'); } });
  await assert.rejects(limited.call('POST', '/api/suggestions/A-1/render'), { status: 429 });
  assert.equal(limited.store.read().jobs.length, 0);
});

test('«Оновити примірки» also covers open proposals, retrying a failed one — only where try-ons start by themselves', async () => {
  const seed = (db: DB) => {
    db.jobs.push({ id: 'J-failed', suggestionId: 'A-1', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'error', origin: 'site', createdAt: at });
  };
  const { store, call } = setup({ seed });
  const out = await call('POST', '/api/renders/missing');
  assert.equal(out.queued, 2);
  assert.deepEqual(store.read().jobs.filter((j) => j.state === 'queued').map((j) => j.suggestionId).sort(), ['A-1', 'A-2']);

  // Invited and test accounts start each try-on by hand: «Оновити примірки» does not spend their allowance on cards.
  const manual = setup({ autoTryOn: false, seed });
  assert.equal((await manual.call('POST', '/api/renders/missing')).queued, 0);
  assert.equal(manual.store.read().jobs.filter((j) => j.suggestionId && j.state === 'queued').length, 0);
});

test('«Ні» drops the proposal try-on that has not started; a running one finishes without leaving a picture', async () => {
  const { store, call, dir } = setup();
  await store.mutate((db) => void queueSuggestionRenders(db, true, ['A-1', 'A-2']));
  await call('POST', '/api/suggestions/A-2/reject');
  assert.deepEqual(tryonsOf(store.read(), 'A-2'), []);

  // A ready cover goes with the refusal (file and thumbnail), and the answer never carries the private prompt.
  const ready = setup({ seed: (db) => doneRender(db, db.suggestions![0]) });
  const cover = writeCover(ready.dir);
  const out = await ready.call('POST', '/api/suggestions/A-1/reject');
  assert.deepEqual(out, { id: 'A-1', status: 'rejected' });
  assert.equal(ready.store.read().suggestions!.find((x) => x.id === 'A-1')!.render, undefined);
  assert.equal(fs.existsSync(cover.file), false);
  assert.equal(fs.existsSync(cover.thumbFile), false);
  assert.equal(validateDb(ready.store.read()), null);

  const running = tryonsOf(store.read(), 'A-1')[0];
  const engine = engineRendering(() => call('POST', '/api/suggestions/A-1/reject'));
  await createRunner(store, dir, '/usr/bin/false', { engine, autoTryOn: false }).drain();
  const db = store.read();
  const job = db.jobs.find((j) => j.id === running.id)!;
  assert.equal(job.state, 'done', job.stateNote ?? '');
  assert.equal(job.stateNote, 'Пропозицію вже закрито');
  assert.equal(db.suggestions!.find((s) => s.id === 'A-1')!.render, undefined);
  assert.equal(fs.existsSync(path.join(dir, 'media', 'renders', `${job.id}.png`)), false);
  assert.equal(db.results.length, 0);
  assert.equal(validateDb(db), null);
});

test('the runner saves a proposal try-on as the card picture, not as a look result', async () => {
  const { store, dir } = setup();
  await store.mutate((db) => void queueSuggestionRenders(db, true, ['A-1']));
  const job = tryonsOf(store.read(), 'A-1')[0];
  await createRunner(store, dir, '/usr/bin/false', { engine: engineRendering(), autoTryOn: false }).drain();
  const db = store.read();
  const done = db.jobs.find((j) => j.id === job.id)!;
  assert.equal(done.state, 'done', done.stateNote ?? '');
  assert.equal(done.stateNote, 'Готово');
  const s = db.suggestions!.find((x) => x.id === 'A-1')!;
  assert.equal(s.render!.jobId, job.id);
  assert.equal(s.render!.imagePath, `media/renders/${job.id}.png`);
  assert.equal(s.render!.tool, 'OpenAI Images API');
  assert.ok(fs.existsSync(path.join(dir, s.render!.imagePath)));
  assert.equal(db.results.length, 0);
  assert.equal(validateDb(db), null);
  assert.equal(suggestionRender(db, s)?.jobId, job.id);
});

test('«Додати» turns a ready proposal picture into the new look\'s first try-on, waiting for «Це я?»', async () => {
  const { store, call, dir } = setup({ seed: (db) => doneRender(db, db.suggestions![0]) });
  const cover = writeCover(dir);
  const { href } = await call('POST', '/api/suggestions/A-1/accept');
  assert.ok(fs.existsSync(cover.file), 'the picture a result now shows is kept');
  const db = store.read();
  const look = db.looks.find((l) => href === `/looks/${l.id}`)!;
  const result = db.results.find((r) => r.jobId === 'J-r')!;
  assert.equal(result.lookId, look.id);
  assert.equal(result.lookVersion, look.version);
  assert.equal(result.review, 'pending');
  assert.equal(result.imagePath, 'media/renders/J-r.png');
  const job = db.jobs.find((j) => j.id === 'J-r')!;
  assert.equal(job.lookId, look.id);
  assert.equal(job.suggestionId, undefined);
  assert.equal(job.resultId, result.id);
  assert.equal(db.suggestions!.find((s) => s.id === 'A-1')!.render, undefined);
  assert.equal(db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && j.lookId === look.id).length, 1, 'the same picture is not made again');
  assert.equal(validateDb(db), null);
});

test('«Додати» moves a queued proposal try-on to the new look instead of queuing a second one', async () => {
  const { store, call } = setup();
  await store.mutate((db) => void queueSuggestionRenders(db, true, ['A-2']));
  const queued = tryonsOf(store.read(), 'A-2')[0];
  const { href } = await call('POST', '/api/suggestions/A-2/accept');
  const db = store.read();
  const look = db.looks.find((l) => href === `/looks/${l.id}`)!;
  const job = db.jobs.find((j) => j.id === queued.id)!;
  assert.equal(job.lookId, look.id);
  assert.equal(job.lookVersion, look.version);
  assert.equal(job.suggestionId, undefined);
  assert.equal(job.state, 'queued');
  assert.equal(db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && j.lookId === look.id).length, 1);
  assert.ok(look.slots.layer.some((r) => r.kind === 'need' && r.id === 'N-1'), 'the purchase the try-on showed is the one the look uses');
  assert.equal(validateDb(db), null);
});

test('«Додати» while the proposal try-on runs: the picture lands as the new look\'s result', async () => {
  const { store, call, dir } = setup();
  await store.mutate((db) => void queueSuggestionRenders(db, true, ['A-1']));
  const running = tryonsOf(store.read(), 'A-1')[0];
  let href = '';
  const engine = engineRendering(async () => {
    href = (await call('POST', '/api/suggestions/A-1/accept')).href;
  });
  await createRunner(store, dir, '/usr/bin/false', { engine, autoTryOn: false, canStart: (j) => (j.kind ?? 'tryon') === 'tryon' }).drain();
  const db = store.read();
  const look = db.looks.find((l) => href === `/looks/${l.id}`)!;
  const job = db.jobs.find((j) => j.id === running.id)!;
  assert.equal(job.state, 'done', job.stateNote ?? '');
  assert.equal(job.suggestionId, undefined);
  const result = db.results.find((r) => r.jobId === job.id)!;
  assert.equal(result.lookId, look.id);
  assert.equal(result.review, 'pending');
  assert.equal(db.suggestions!.find((s) => s.id === 'A-1')!.render, undefined);
  assert.equal(db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && j.lookId === look.id).length, 1);
  assert.equal(validateDb(db), null);
});

test('«Додати» with a picture of a superseded face keeps it out and queues a fresh try-on', async () => {
  const { store, call } = setup({ seed: (db) => doneRender(db, db.suggestions![0], 'J-old', identity('c'.repeat(64))) });
  const { href } = await call('POST', '/api/suggestions/A-1/accept');
  const db = store.read();
  const look = db.looks.find((l) => href === `/looks/${l.id}`)!;
  assert.equal(db.results.length, 0);
  assert.equal(db.jobs.find((j) => j.id === 'J-old')!.suggestionId, 'A-1', 'the old attempt stays as history of the proposal');
  assert.equal(db.jobs.filter((j) => j.lookId === look.id && j.state === 'queued').length, 1);
  assert.equal(validateDb(db), null);
});

test('«Додати» on a new capsule keeps the cover of its first look and queues the rest', async () => {
  const { store, call } = setup({
    seed: (db) => {
      db.suggestions = [capsuleProposal()];
      doneRender(db, db.suggestions[0]);
    },
  });
  await call('POST', '/api/suggestions/A-5/accept');
  const db = store.read();
  const capsule = db.capsules.find((c) => c.name === 'Weekend')!;
  const one = db.looks.find((l) => l.id === capsule.lookIds[0])!;
  const result = db.results.find((r) => r.jobId === 'J-r')!;
  assert.equal(result.lookId, one.id);
  assert.equal(result.variantId, undefined);
  const tryons = db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && j.lookId);
  assert.equal(tryons.filter((j) => j.lookId === one.id && !j.variantId).length, 1, 'the first look already has its picture');
  // The second look is a look of its own or a variant of the first (one piece apart): either way it gets its try-on now.
  assert.equal(tryons.filter((j) => j.id !== 'J-r' && j.state === 'queued').length, 1, 'the second look gets its try-on now');
  assert.equal(validateDb(db), null);
});

test('a new search or advisor answer takes the try-ons of the cards it replaced and covers the new ones', async () => {
  const { store, dir } = setup({
    seed: (db) => {
      db.items.push(item('W-B2', 'trousers', 'Grey flannels'), item('W-S2', 'shoes', 'White sneakers'));
      db.suggestions = [proposal('A-old', { source: 'search' }), proposal('A-keep', { looks: [{ name: 'Keep', why: '', slots: slotsOf({ top: ['W-K'], bottom: ['W-B'], shoes: ['W-S'] }) }] })];
      db.jobs.push({ id: 'J-disc', kind: 'discover', lookVersion: 0, snapshot: { lookName: '', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at });
    },
  });
  await store.mutate((db) => void queueSuggestionRenders(db, true, ['A-old']));
  await store.mutate((db) => { doneRender(db, db.suggestions!.find((s) => s.id === 'A-old')!, 'J-old-done'); });
  const oldCover = writeCover(dir, 'J-old-done');
  const engine = {
    label: 'test', imageLabel: 'image-test',
    json: async () => ({ reply: { status: 'done', reason: '', looks: [{ capsuleId: 'C-1', name: 'Fresh', why: 'Sharp', top: ['W-T'], bottom: ['W-B2'], shoes: ['W-S2'] }] } }),
    image: async () => ({ ok: false, err: 'no images in this test' }),
  } as never;
  await createRunner(store, dir, '/usr/bin/false', { engine, canStart: (j) => j.kind === 'discover' }).drain();
  const db = store.read();
  assert.equal(db.jobs.find((j) => j.id === 'J-disc')!.state, 'done');
  assert.equal(db.suggestions!.some((s) => s.id === 'A-old'), false);
  assert.deepEqual(db.jobs.filter((j) => j.suggestionId === 'A-old'), [], 'no job names a proposal that is gone');
  assert.equal(fs.existsSync(oldCover.file), false, 'the replaced card\'s cover file goes');
  assert.equal(fs.existsSync(oldCover.thumbFile), false);
  const fresh = db.suggestions!.find((s) => s.source === 'search')!;
  assert.equal(tryonsOf(db, fresh.id).filter((j) => j.state === 'queued').length, 1, 'the new card gets its cover');
  assert.equal(tryonsOf(db, 'A-keep').filter((j) => j.state === 'queued').length, 1, 'a card without a cover gets one too');
  assert.equal(validateDb(db), null);

  // The advisor drops proposals whose pieces are gone, with their try-ons.
  const adv = setup({
    seed: (d) => {
      d.items.find((i) => i.id === 'W-K')!.status = 'inactive';
      d.jobs.push({ id: 'J-adv', kind: 'advise', lookVersion: 0, snapshot: { lookName: 'Порадник', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at });
      d.jobs.push({ id: 'J-a2', suggestionId: 'A-2', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at });
    },
  });
  const advice = { label: 'test', imageLabel: 'image-test', json: async () => ({ reply: { status: 'done', reason: '', items: [], looks: [], newLooks: [], newCapsules: [], newNeeds: [] } }), image: async () => ({ ok: false }) } as never;
  await createRunner(adv.store, adv.dir, '/usr/bin/false', { engine: advice, canStart: (j) => j.kind === 'advise' }).drain();
  const after = adv.store.read();
  assert.equal(after.jobs.find((j) => j.id === 'J-adv')!.state, 'done');
  assert.equal(after.suggestions!.some((s) => s.id === 'A-2'), false);
  assert.equal(after.jobs.some((j) => j.id === 'J-a2'), false);
  assert.equal(validateDb(after), null);
});

test('dropping orphaned proposal try-ons also clears a picture that pointed at them', () => {
  const db = fixture();
  doneRender(db, db.suggestions![0]);
  db.suggestions = db.suggestions!.filter((s) => s.id !== 'A-1');
  assert.notEqual(validateDb(db), null);
  dropOrphanSuggestionJobs(db);
  assert.equal(validateDb(db), null);
});

test('restart backfills covers once for open proposals, skipping failed ones and hand-started accounts', async () => {
  const { store, dir } = setup({
    seed: (db) => {
      db.jobs.push({ id: 'J-failed', suggestionId: 'A-2', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'error', origin: 'site', createdAt: at });
    },
  });
  const runner = createRunner(store, dir, '/usr/bin/false');
  assert.equal(await runner.recover(), 1, 'the backfilled cover counts, so the queue is drained');
  const first = store.read();
  assert.deepEqual(first.jobs.filter((j) => j.state === 'queued').map((j) => j.suggestionId), ['A-1']);
  const revision = first.revision;
  assert.equal(await runner.recover(), 0);
  assert.equal(store.read().revision, revision, 'nothing to do writes nothing');
  assert.equal(store.read().jobs.length, 2);

  const manual = setup();
  await createRunner(manual.store, manual.dir, '/usr/bin/false', { autoTryOn: false }).recover();
  assert.equal(manual.store.read().jobs.length, 0);
});

test('a proposal try-on restarts with a purchase picture that arrived meanwhile', () => {
  const db = fixture();
  db.needs.find((n) => n.id === 'N-2')!.conceptPhotoId = undefined;
  const s = db.suggestions!.find((x) => x.id === 'A-3')!;
  assert.equal(typeof suggestionSlots(db, s), 'string');
  const job: Job = { id: 'J-x', suggestionId: 'A-3', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'running', origin: 'site', createdAt: at };
  const startedWith = snapshotSlots(db, suggestionCover(db, s).slots);
  assert.equal(fullerSnapshot(db, job, startedWith), null, 'still nothing for the loafers: an incomplete outfit never restarts');
  db.needs.find((n) => n.id === 'N-2')!.conceptPhotoId = 'P-C';
  const fresh = fullerSnapshot(db, job, startedWith);
  assert.ok(fresh?.some((slot) => slot.kind === 'need' && slot.id === 'N-2'));
  assert.equal(fullerSnapshot(db, job, fresh!), null, 'and only once');
  // A picture swapped one for one (same count) still counts as new.
  db.photos.push({ id: 'P-C2', kind: 'packshot', path: 'media/packshots/loafers.png', originalName: 'Loafers — packshot', source: 'generated', createdAt: at });
  db.needs.find((n) => n.id === 'N-2')!.conceptPhotoId = 'P-C2';
  const swapped = fullerSnapshot(db, job, fresh!);
  assert.deepEqual(swapped?.find((slot) => slot.id === 'N-2')?.originalPhotoPaths, ['media/packshots/loafers.png']);
  assert.equal(fullerSnapshot(db, { ...job, suggestionId: undefined }, []), null, 'a job without a look or proposal is left alone');
  db.suggestions = [];
  assert.equal(fullerSnapshot(db, job, startedWith), null, 'a proposal that is gone is left alone');
});

// ── Regression tests for the adversarial review (29.11) ──────────────────

/** A capsule with a closed set: a purchase that replaces a piece of the set swaps it in the capsule's looks too. */
function closedSet(db: DB, pieces: string[], look: Slots) {
  db.items.push(item('W-S2', 'shoes', 'White sneakers'));
  db.needs.push({ id: 'N-3', rev: 1, title: 'Pleated wool trousers', category: 'trousers', priority: 'optional', description: '', why: '', fitCheck: '', status: 'open', origin: 'agent', conceptPhotoId: 'P-C', createdAt: at, updatedAt: at });
  db.needs.find((n) => n.id === 'N-2')!.conceptPhotoId = 'P-C';
  const capsule = db.capsules[0];
  capsule.pieces = pieces.map((id) => ({ kind: 'item' as const, id }));
  db.looks.push({ id: 'L-1', rev: 1, capsuleId: 'C-1', name: 'Existing', slots: look, version: 1, versions: [{ version: 1, slots: look, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at });
  capsule.lookIds = ['L-1'];
}

test('«Додати» never carries a cover of a purchase that was covered meanwhile: the new look gets a fresh try-on', async () => {
  const cover = (db: DB) => doneRender(db, db.suggestions!.find((s) => s.id === 'A-2')!);
  const { store, call, dir } = setup({ seed: cover });
  const file = writeCover(dir).file;
  assert.ok(store.read().jobs.find((j) => j.id === 'J-r')!.snapshot.slots.some((x) => x.kind === 'need' && x.id === 'N-1'), 'the cover shows the open purchase N-1');
  // The overshirt was covered by an owned piece: «Додати» now plans a new purchase, so the picture shows another look.
  await store.mutate((db) => {
    const n = db.needs.find((x) => x.id === 'N-1')!;
    n.status = 'covered';
    n.coveredByItem = 'W-T';
  });
  const { href } = await call('POST', '/api/suggestions/A-2/accept');
  const db = store.read();
  const look = db.looks.find((l) => href === `/looks/${l.id}`)!;
  const fresh = look.slots.layer.find((r) => r.kind === 'need')!;
  assert.notEqual(fresh.id, 'N-1');
  assert.equal(db.results.length, 0, 'no result of the old purchase');
  assert.equal(db.jobs.find((j) => j.id === 'J-r')!.lookId, undefined, 'the old picture is not moved to the new look');
  const tryons = db.jobs.filter((j) => j.lookId === look.id);
  assert.equal(tryons.length, 1, 'a fresh try-on (waiting for the new purchase\'s picture)');
  assert.ok(tryons[0].snapshot.slots.some((x) => x.kind === 'need' && x.id === fresh.id));
  assert.equal(fs.existsSync(file), false, 'the discarded cover file goes');
  assert.equal(validateDb(db), null);

  // The same for a try-on still in the queue: it is dropped, not moved.
  const queued = setup();
  await queued.store.mutate((d) => void queueSuggestionRenders(d, true, ['A-2']));
  const waiting = tryonsOf(queued.store.read(), 'A-2')[0];
  await queued.store.mutate((d) => {
    const n = d.needs.find((x) => x.id === 'N-1')!;
    n.status = 'covered';
    n.coveredByItem = 'W-T';
  });
  const out = await queued.call('POST', '/api/suggestions/A-2/accept');
  const after = queued.store.read();
  const made = after.looks.find((l) => out.href === `/looks/${l.id}`)!;
  assert.equal(after.jobs.some((j) => j.id === waiting.id), false);
  assert.equal(after.jobs.filter((j) => j.lookId === made.id).length, 1);
  assert.equal(validateDb(after), null);
});

test('«Додати» that becomes a variant of a capsule look carries the cover to that variant', async () => {
  const { store, call, dir } = setup({
    seed: (db) => {
      closedSet(db, ['W-T', 'W-K', 'W-B', 'W-S2'], slotsOf({ top: ['W-T'], bottom: ['W-B'], shoes: ['W-S2'] }));
      db.suggestions = [proposal('A-V', { looks: [{ name: 'Loafer look', why: '', slots: slotsOf({ top: ['W-K'], bottom: ['W-B'] }), buy: [{ slot: 'shoes', title: 'Suede loafers', category: 'shoes', replaces: 'item:W-S2' }] }] })];
      doneRender(db, db.suggestions[0]);
    },
  });
  const file = writeCover(dir).file;
  const { href } = await call('POST', '/api/suggestions/A-V/accept');
  const db = store.read();
  const variant = db.variants!.find((v) => v.lookId === 'L-1')!;
  assert.ok(variant, 'the swapped purchase made it one piece from the capsule look');
  assert.equal(href, `/looks/L-1?v=${variant.id}`);
  const result = db.results.find((r) => r.jobId === 'J-r')!;
  assert.equal(result.lookId, 'L-1');
  assert.equal(result.variantId, variant.id);
  assert.equal(result.lookVersion, variant.version);
  assert.equal(result.review, 'pending');
  const job = db.jobs.find((j) => j.id === 'J-r')!;
  assert.equal(job.variantId, variant.id);
  assert.equal(job.suggestionId, undefined);
  assert.equal(db.jobs.filter((j) => j.lookId === 'L-1' && j.variantId === variant.id).length, 1, 'the variant is not tried on twice');
  assert.ok(fs.existsSync(file));
  assert.equal(validateDb(db), null);
});

test('«Додати» of a composition the capsule already has discards the proposal\'s cover cleanly', async () => {
  const { store, call, dir } = setup({
    seed: (db) => {
      closedSet(db, ['W-T', 'W-K', 'W-B', 'W-S2'], slotsOf({ top: ['W-T'], bottom: ['W-B'], shoes: ['W-S2'] }));
      db.suggestions = [proposal('A-X', { looks: [{ name: 'Same', why: '', slots: slotsOf({ top: ['W-T'] }), buy: [
        { slot: 'bottom', title: 'Pleated wool trousers', category: 'trousers', replaces: 'item:W-B' },
        { slot: 'shoes', title: 'Suede loafers', category: 'shoes', replaces: 'item:W-S2' },
      ] }] })];
      doneRender(db, db.suggestions[0]);
    },
  });
  const file = writeCover(dir).file;
  const { href } = await call('POST', '/api/suggestions/A-X/accept');
  const db = store.read();
  assert.equal(href, '/looks/L-1', 'both purchases swapped into the capsule look made it this very composition');
  assert.equal(db.results.length, 0);
  assert.equal(db.suggestions![0].render, undefined);
  assert.equal(db.jobs.find((j) => j.id === 'J-r')!.suggestionId, 'A-X', 'the attempt stays as history of the proposal');
  assert.equal(fs.existsSync(file), false);
  assert.equal(validateDb(db), null);
});

/** An account with allowances: finished jobs counted in a ledger. */
function metered(raw: Store, dir: string) {
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  const quota = accountQuota({ limits: { tryon: 10, packshot: 10, intake: 10, styling: 10, advice: 10 }, tryonQueue: 3, budgetUsd: null }, usage, 'user-test', false);
  return { store: meteredStore(raw, quota), tryons: () => usage.done('user-test').tryon, close: () => usage.close() };
}
const discoverJob: Job = { id: 'J-disc2', kind: 'discover', lookVersion: 0, snapshot: { lookName: '', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'running', origin: 'site', createdAt: at };

test('a new search while a card\'s try-on runs: the picture made is counted, no cover is kept, and the card waits hidden', async () => {
  const { store: raw, dir } = setup({ seed: (db) => { db.suggestions![0].source = 'search'; } });
  const account = metered(raw, dir);
  const { store } = account;
  await store.mutate((db) => void queueSuggestionRenders(db, true, ['A-1']));
  const job = tryonsOf(store.read(), 'A-1')[0];
  let images = 0;
  const engine = engineRendering(async () => {
    images += 1;
    await store.mutate((db) => void applyDiscover(db, discoverJob, { looks: [] } as never));
    const s = store.read().suggestions!.find((x) => x.id === 'A-1')!;
    assert.equal(s.status, 'superseded', 'the running card is hidden, not deleted');
    assert.equal(validateDb(store.read()), null);
  });
  await createRunner(store, dir, '/usr/bin/false', { engine, autoTryOn: false, canStart: (j) => j.id === job.id }).drain();
  let db = store.read();
  const done = db.jobs.find((j) => j.id === job.id)!;
  assert.equal(images, 1);
  assert.equal(done.state, 'done', done.stateNote ?? '');
  assert.equal(done.stateNote, 'Пропозицію вже закрито');
  assert.equal(account.tryons(), 1, 'the try-on allowance counts the picture that was made');
  assert.equal(db.suggestions!.find((x) => x.id === 'A-1')!.render, undefined);
  assert.equal(fs.existsSync(path.join(dir, 'media', 'renders', `${job.id}.png`)), false);
  assert.equal(openSuggestionsIds(db).includes('A-1'), false);
  assert.equal(validateDb(db), null);
  // The next search sweeps the settled card and its job; the count stays.
  await store.mutate((d) => void applyDiscover(d, discoverJob, { looks: [] } as never));
  db = store.read();
  assert.equal(db.suggestions!.some((x) => x.id === 'A-1'), false);
  assert.equal(db.jobs.some((j) => j.id === job.id), false);
  assert.equal(account.tryons(), 1);
  assert.equal(validateDb(db), null);
  account.close();
});

test('a card closed just before its picture is ordered: no image call and no allowance spent', async () => {
  const { store: raw, dir } = setup({ seed: (db) => { db.suggestions![0].source = 'search'; } });
  const account = metered(raw, dir);
  await account.store.mutate((db) => void queueSuggestionRenders(db, true, ['A-1']));
  const job = tryonsOf(account.store.read(), 'A-1')[0];
  // The runner writes three times before it orders the picture: started, garments ready, ordering. A search lands before the third.
  let writes = 0;
  const hooked: Store = {
    ...account.store,
    mutate: async (fn) => {
      writes += 1;
      if (writes === 3) await account.store.mutate((db) => void applyDiscover(db, discoverJob, { looks: [] } as never));
      return account.store.mutate(fn);
    },
  };
  let images = 0;
  const engine = engineRendering(async () => { images += 1; });
  await createRunner(hooked, dir, '/usr/bin/false', { engine, autoTryOn: false, canStart: (j) => j.id === job.id }).drain();
  const db = account.store.read();
  const stopped = db.jobs.find((j) => j.id === job.id)!;
  assert.equal(images, 0, 'no picture was ordered');
  assert.equal(stopped.state, 'needs_data');
  assert.equal(stopped.stateNote, 'Пропозицію вже закрито');
  assert.equal(account.tryons(), 0, 'nothing is counted');
  assert.equal(validateDb(db), null);
  account.close();
});

test('restart: a try-on of a card closed while it was interrupted is not started again', async () => {
  const { store, dir } = setup({
    seed: (db) => {
      db.suggestions![0].status = 'superseded';
      db.jobs.push({ id: 'J-int', suggestionId: 'A-1', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: ['P-BASE'], basePhotoPaths: [] }, instructions: '', state: 'running', logPath: 'jobs/J-int/codex.jsonl', origin: 'site', createdAt: at });
    },
  });
  await createRunner(store, dir, '/usr/bin/false', { autoTryOn: false }).recover();
  const job = store.read().jobs.find((j) => j.id === 'J-int')!;
  assert.equal(job.state, 'needs_data');
  assert.equal(job.stateNote, 'Пропозицію вже закрито');
});

test('a changed face or base photo: the card cover is hidden, «Додати» does not carry it, the runner keeps no stale picture', async () => {
  // Pinned identity: a paused one (now or frozen) never shows.
  const pinned = fixture();
  pinned.profile.identity = identity(SHA);
  doneRender(pinned, pinned.suggestions![0], 'J-p', identity(SHA));
  assert.equal(suggestionRender(pinned, pinned.suggestions![0])?.jobId, 'J-p');
  pinned.profile.identity!.disabledReason = 'Paused';
  assert.equal(suggestionRender(pinned, pinned.suggestions![0]), undefined);
  pinned.profile.identity!.disabledReason = undefined;
  pinned.jobs.find((j) => j.id === 'J-p')!.snapshot.identity!.disabledReason = 'Paused';
  assert.equal(suggestionRender(pinned, pinned.suggestions![0]), undefined);
  // No identity pinned: the base photos must be the profile's active ones.
  const plain = fixture();
  plain.photos.push({ id: 'P-BASE2', kind: 'base', path: 'assets/photos/base2.jpeg', originalName: 'base2.jpeg', source: 'upload', createdAt: at });
  doneRender(plain, plain.suggestions![0]);
  assert.equal(suggestionRender(plain, plain.suggestions![0])?.jobId, 'J-r');
  plain.profile.basePhotoIds = ['P-BASE2'];
  assert.equal(suggestionRender(plain, plain.suggestions![0]), undefined, 'another base photo');
  plain.profile.basePhotoIds = ['P-BASE'];
  plain.photos.find((p) => p.id === 'P-BASE')!.archivedAt = at;
  assert.equal(suggestionRender(plain, plain.suggestions![0]), undefined, 'the base photo was archived');

  // «Додати»: neither the ready picture nor a queued try-on of the old base photo is carried over.
  const base2 = (db: DB) => db.photos.push({ id: 'P-BASE2', kind: 'base', path: 'assets/photos/base2.jpeg', originalName: 'base2.jpeg', source: 'upload', createdAt: at });
  const ready = setup({ seed: (db) => { base2(db); doneRender(db, db.suggestions![0]); } });
  const file = writeCover(ready.dir).file;
  await ready.store.mutate((db) => void queueSuggestionRenders(db, true, ['A-2']));
  const queuedId = tryonsOf(ready.store.read(), 'A-2')[0].id;
  await ready.store.mutate((db) => { db.profile.basePhotoIds = ['P-BASE2']; });
  const one = await ready.call('POST', '/api/suggestions/A-1/accept');
  const two = await ready.call('POST', '/api/suggestions/A-2/accept');
  let db = ready.store.read();
  assert.equal(db.results.length, 0);
  assert.equal(fs.existsSync(file), false);
  assert.equal(db.jobs.some((j) => j.id === queuedId), false, 'the queued try-on of the old base photo is dropped');
  for (const href of [one.href, two.href]) {
    const look = db.looks.find((l) => href === `/looks/${l.id}`)!;
    const fresh = db.jobs.filter((j) => j.lookId === look.id);
    assert.equal(fresh.length, 1);
    assert.deepEqual(fresh[0].snapshot.basePhotoIds, ['P-BASE2']);
  }
  assert.equal(validateDb(db), null);

  // The runner: the base photo changes while the picture is made — no cover and no pending result is kept,
  // and the spent try-on allowance IS counted because the image call already ran.
  const runDir = mediaDir();
  const usage = createUsage(path.join(runDir, 'usage.sqlite'));
  const quota = accountQuota({ limits: { tryon: 10, packshot: 10, intake: 10, styling: 10, advice: 10 }, tryonQueue: 3, budgetUsd: null }, usage, 'u-id', false);
  const runStore = meteredStore(createStore(runDir, () => {
    const d = fixture();
    base2(d);
    const saved = slotsOf({ top: ['W-K'], bottom: ['W-B'] });
    d.looks.push({ id: 'L-1', rev: 1, capsuleId: 'C-1', name: 'Saved', slots: saved, version: 1, versions: [{ version: 1, slots: saved, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at });
    d.capsules[0].lookIds = ['L-1'];
    return d;
  }), quota);
  try {
    await runStore.mutate((d) => {
      queueSuggestionRenders(d, true, ['A-1']);
      queueNewLookRenders(d, ['L-1']);
    });
    const engine = engineRendering(() => runStore.mutate((d) => { d.profile.basePhotoIds = ['P-BASE2']; }));
    await createRunner(runStore, runDir, '/usr/bin/false', { engine, autoTryOn: false, canStart: (j) => (j.kind ?? 'tryon') === 'tryon' }).drain();
    db = runStore.read();
    for (const j of db.jobs.filter((x) => (x.kind ?? 'tryon') === 'tryon')) {
      assert.equal(j.state, 'done', j.stateNote ?? '');
      assert.equal(j.stateNote, 'Змінилися референси зовнішності. Створи нову примірку.');
      assert.equal(fs.existsSync(path.join(runDir, 'media', 'renders', `${j.id}.png`)), false);
    }
    assert.equal(usage.done('u-id').tryon, 2, 'both completed image calls are counted against the try-on allowance');
    assert.equal(db.results.length, 0, 'no stale pending result');
    assert.equal(db.suggestions!.find((x) => x.id === 'A-1')!.render, undefined);
    assert.equal(validateDb(db), null);
  } finally {
    usage.close();
  }
});

test('⟳ refuses a card that is no longer shown and returns a finished cover without spending a try-on', async () => {
  const stale = setup({ seed: (db) => { db.items.find((i) => i.id === 'W-T')!.status = 'inactive'; } });
  await assert.rejects(stale.call('POST', '/api/suggestions/A-1/render'), (e: HttpError) => e.status === 409 && e.message === 'Пропозиція вже неактуальна');
  const duplicate = setup({
    seed: (db) => {
      db.looks.push({ id: 'L-1', rev: 1, capsuleId: 'C-1', name: 'Made meanwhile', slots: outfit, version: 1, versions: [{ version: 1, slots: outfit, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at });
      db.capsules[0].lookIds = ['L-1'];
    },
  });
  await assert.rejects(duplicate.call('POST', '/api/suggestions/A-1/render'), { status: 409 });
  assert.equal(duplicate.store.read().jobs.length, 0);

  let admitted = 0;
  const ready = setup({ admit: () => { admitted += 1; throw new HttpError(429, 'Ліміт примірок на цей місяць вичерпано'); }, seed: (db) => doneRender(db, db.suggestions![0]) });
  const { job } = await ready.call('POST', '/api/suggestions/A-1/render');
  assert.equal(job.id, 'J-r');
  assert.equal(admitted, 0, 'the allowance is not checked or spent');
  assert.equal(ready.store.read().jobs.length, 1);
});

test('restart of the local site: backfilled card covers are made without waiting for a visit', async () => {
  const dir = mediaDir();
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: fixture, engine: engineRendering(), codexBin: '/usr/bin/false' });
  const local = tenants.local();
  const settled = () => {
    const jobs = local.store.read().jobs.filter((j) => j.suggestionId);
    return jobs.length === 2 && jobs.every((j) => j.state !== 'queued' && j.state !== 'running');
  };
  try {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !settled()) await new Promise((r) => setTimeout(r, 50));
    const db = local.store.read();
    assert.ok(settled(), 'both backfilled covers were run');
    // A-2's purchase picture needs a crop this test's engine cannot locate; A-1's owned pieces have theirs.
    assert.deepEqual(db.suggestions!.filter((s) => s.render).map((s) => s.id), ['A-1']);
    assert.equal(validateDb(db), null);
  } finally {
    tenants.stopAll();
  }
});

test('a purchase picture arriving wakes the cards that waited for it (unless try-ons start by hand)', async () => {
  // A concept packshot finished by the runner.
  const packshot = (db: DB) => db.jobs.push({ id: 'J-pk', kind: 'packshot', needId: 'N-2', lookVersion: 0, snapshot: { lookName: 'Suede loafers', slots: [{ slot: 'shoes', kind: 'need', id: 'N-2', title: 'Suede loafers', description: '', owned: false, photoPaths: [] }], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at });
  for (const autoTryOn of [undefined, false]) {
    const { store, dir } = setup({ seed: packshot });
    await createRunner(store, dir, '/usr/bin/false', { engine: engineRendering(), autoTryOn, canStart: (j) => j.kind === 'packshot' }).drain();
    const db = store.read();
    assert.ok(db.needs.find((n) => n.id === 'N-2')!.conceptPhotoId, 'the packshot is the purchase picture');
    assert.equal(tryonsOf(db, 'A-3').filter((j) => j.state === 'queued').length, autoTryOn === false ? 0 : 1);
    assert.equal(validateDb(db), null);
  }
  // A shop photo uploaded for the purchase.
  for (const autoTryOn of [undefined, false]) {
    const { store, dir } = setup({
      autoTryOn,
      seed: (db) => { db.products.push({ id: 'S-1', rev: 1, needId: 'N-2', store: 'Shop', brand: 'Brand', model: 'Loafer', onlineAvailability: 'unknown', towerAvailability: 'unknown', status: 'option', createdAt: at, updatedAt: at }); },
    });
    let drained = 0;
    const png = await sharp({ create: { width: 120, height: 160, channels: 3, background: '#6b4f3a' } }).png().toBuffer();
    await upload({ store, projectRoot: dir, drain: () => void drained++, autoTryOn }, new URLSearchParams({ kind: 'product', product: 'S-1' }), png, 'loafer.png');
    const db = store.read();
    assert.equal(tryonsOf(db, 'A-3').filter((j) => j.state === 'queued').length, autoTryOn === false ? 0 : 1);
    if (autoTryOn !== false) assert.ok(drained > 0);
    assert.equal(validateDb(db), null);
  }
});

test('«Повторити» a failed card try-on queues a fresh one; a closed card says so', async () => {
  const failed = (id: string, suggestionId: string): Job => ({ id, suggestionId, lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: ['P-BASE'], basePhotoPaths: [] }, instructions: '', state: 'error', stateNote: 'boom', origin: 'site', createdAt: at });
  const { store, call, drained } = setup({ autoTryOn: false, seed: (db) => { db.jobs.push(failed('J-f1', 'A-1'), failed('J-f2', 'A-2')); } });
  const job = await call('POST', '/api/jobs/J-f1/retry', { run: true });
  assert.equal(job.suggestionId, 'A-1');
  assert.equal(job.retryOf, 'J-f1');
  assert.equal(job.state, 'queued');
  assert.ok(job.snapshot.slots.length > 0, 'from the card\'s current pieces');
  assert.equal(drained(), 1);
  await call('POST', '/api/suggestions/A-2/reject');
  await assert.rejects(call('POST', '/api/jobs/J-f2/retry'), (e: HttpError) => e.status === 409 && e.message === 'Пропозицію вже закрито');
  assert.equal(validateDb(store.read()), null);
});

test('eyewear the profile keeps out never blocks or enters a card\'s try-on, as an owned piece or a piece to buy', () => {
  const db = fixture();
  db.items.push(item('W-G', 'accessories', 'Tortoiseshell sunglasses'));
  const s = db.suggestions![0];
  s.looks[0].buy = [{ slot: 'accessories', title: 'Aviator glasses', category: 'accessories' }];
  s.looks[0].slots = { ...s.looks[0].slots, accessories: [{ kind: 'item', id: 'W-G' }] };
  const cover = suggestionCover(db, s);
  assert.deepEqual(cover.missing, [], 'eyewear is not allowed here: nothing to wait for');
  assert.deepEqual(cover.slots.accessories, []);
  db.profile.allowEyewear = true;
  assert.deepEqual(suggestionCover(db, s).missing, ['Aviator glasses'], 'allowed eyewear to buy needs its picture like any piece');
});

test('«Додати» discards a cover rendered with eyewear once eyewear is turned off', async () => {
  const { store, dir, call } = setup({
    seed: (db) => {
      db.profile.allowEyewear = true;
      db.items.push(item('W-G', 'accessories', 'Tortoiseshell sunglasses'));
      db.suggestions![0].looks[0].slots = { ...outfit, accessories: [{ kind: 'item', id: 'W-G' }] };
      doneRender(db, db.suggestions![0]);
      // Freeze the snapshot WITH eyewear, as rendered when allowEyewear was true.
      db.jobs.find((x) => x.id === 'J-r')!.snapshot.slots = snapshotSlots(db, db.suggestions![0].looks[0].slots);
      fs.mkdirSync(path.join(dir, 'media', 'renders'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'media', 'renders', 'J-r.png'), PNG);
      // Now turn eyewear off before accepting.
      db.profile.allowEyewear = false;
    },
  });
  const { href } = await call('POST', '/api/suggestions/A-1/accept');
  const db = store.read();
  const look = db.looks.find((l) => href === `/looks/${l.id}`)!;
  assert.equal(db.results.length, 0, 'stale eyewear cover must not be promoted');
  assert.equal(fs.existsSync(path.join(dir, 'media', 'renders', 'J-r.png')), false, 'discarded cover deleted');
  const fresh = db.jobs.filter((j) => j.lookId === look.id && j.state === 'queued');
  assert.equal(fresh.length, 1, 'a fresh no-eyewear try-on is queued');
  assert.equal(validateDb(db), null);
});

test('recover() charges a superseded running proposal only when its completed PNG already exists on disk', async () => {
  const dir = mediaDir();
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  const quota = accountQuota({ limits: { tryon: 10, packshot: 10, intake: 10, styling: 10, advice: 10 }, tryonQueue: 3, budgetUsd: null }, usage, 'u-rec', false);
  const store = meteredStore(createStore(dir, () => {
    const db = fixture();
    db.suggestions![0].status = 'superseded';
    db.suggestions![1].status = 'superseded';
    db.jobs.push(
      { id: 'J-made', suggestionId: 'A-1', lookVersion: 0, snapshot: { lookName: 'A1', slots: [], basePhotoIds: ['P-BASE'], basePhotoPaths: [] }, instructions: '', state: 'running', logPath: 'jobs/J-made/codex.jsonl', origin: 'site', createdAt: at },
      { id: 'J-pre', suggestionId: 'A-2', lookVersion: 0, snapshot: { lookName: 'A2', slots: [], basePhotoIds: ['P-BASE'], basePhotoPaths: [] }, instructions: '', state: 'running', logPath: 'jobs/J-pre/codex.jsonl', origin: 'site', createdAt: at },
    );
    return db;
  }), quota);
  try {
    fs.mkdirSync(path.join(dir, 'jobs', 'J-made'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jobs', 'J-made', 'result.png'), PNG);
    const n = await createRunner(store, dir, '/usr/bin/false', { autoTryOn: false }).recover();
    assert.equal(n, 0);
    const db = store.read();
    assert.equal(db.jobs.find((j) => j.id === 'J-made')!.state, 'done', 'completed PNG before crash counts against allowance');
    assert.equal(db.jobs.find((j) => j.id === 'J-pre')!.state, 'needs_data', 'pre-dispatch interruption is not charged');
    assert.equal(usage.done('u-rec').tryon, 1);
    assert.equal(validateDb(db), null);
  } finally {
    usage.close();
  }
});

test('saved-look pending cover matches targetsNeedingRender when a second base photo is added', () => {
  const db = fixture();
  db.photos.push({ id: 'P-BASE2', kind: 'base', path: 'assets/photos/base2.jpeg', originalName: 'base2.jpeg', source: 'upload', createdAt: at });
  db.looks.push({ id: 'L-1', rev: 1, capsuleId: 'C-1', name: 'Saved', slots: outfit, version: 1, versions: [{ version: 1, slots: outfit, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at });
  db.capsules[0].lookIds = ['L-1'];
  db.jobs.push({ id: 'J-1', lookId: 'L-1', lookVersion: 1, snapshot: { lookName: 'Saved', slots: [], basePhotoIds: ['P-BASE'], basePhotoPaths: [] }, instructions: '', state: 'done', resultId: 'R-1', origin: 'site', createdAt: at });
  db.results.push({ id: 'R-1', jobId: 'J-1', lookId: 'L-1', lookVersion: 1, imagePath: 'media/renders/J-1.png', tool: 'test', model: 'test', prompt: '', sources: [], usedItemPhotos: true, review: 'pending', favorite: false, createdAt: at });
  assert.ok(coverForLook(db, db.looks[0]));
  assert.equal(targetsNeedingRender(db).length, 0);
  // Adding a second base photo invalidates the unaccepted cover in BOTH coverForLook and targetsNeedingRender.
  db.profile.basePhotoIds = ['P-BASE', 'P-BASE2'];
  assert.equal(coverForLook(db, db.looks[0]), undefined, 'pending cover hidden when base photos changed');
  assert.equal(targetsNeedingRender(db).length, 1, 'scheduler agrees the look needs a fresh try-on');
  // An accepted cover stays theirs.
  db.results[0].review = 'accepted';
  assert.ok(coverForLook(db, db.looks[0]));
  assert.equal(targetsNeedingRender(db).length, 0);
});

test('an older error does not block photo-triggered wake when the latest attempt was needs_data', () => {
  const db = fixture();
  db.needs.find((n) => n.id === 'N-2')!.conceptPhotoId = 'P-G';
  db.jobs.push(
    { id: 'J-old-err', suggestionId: 'A-3', lookVersion: 0, snapshot: { lookName: 'A3', slots: [], basePhotoIds: ['P-BASE'], basePhotoPaths: [] }, instructions: '', state: 'error', stateNote: 'timeout', origin: 'site', createdAt: at },
    { id: 'J-wait', suggestionId: 'A-3', lookVersion: 0, snapshot: { lookName: 'A3', slots: [], basePhotoIds: ['P-BASE'], basePhotoPaths: [] }, instructions: '', state: 'needs_data', stateNote: 'waiting', origin: 'site', createdAt: at },
  );
  const woke = wakeSuggestionRenders(db, true, { kind: 'need', id: 'N-2' });
  assert.ok(woke.some((j) => j.suggestionId === 'A-3'), 'latest needs_data wakes despite older error');
});

test('concurrent POST /api/jobs/:id/retry admits inside the lock and deduplicates on the pending job', async () => {
  const dir = mediaDir();
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  const quota = accountQuota({ limits: { tryon: 1, packshot: 10, intake: 10, styling: 10, advice: 10 }, tryonQueue: 3, budgetUsd: null }, usage, 'u-retry', false);
  const store = meteredStore(createStore(dir, () => {
    const db = fixture();
    db.jobs.push({ id: 'J-err', suggestionId: 'A-1', lookVersion: 0, snapshot: { lookName: 'A1', slots: [], basePhotoIds: ['P-BASE'], basePhotoPaths: [] }, instructions: '', state: 'error', stateNote: 'boom', origin: 'site', createdAt: at });
    return db;
  }), quota);
  const ctx = { store, projectRoot: dir, drain: () => undefined, autoTryOn: false, admit: (k: Parameters<typeof quota.admit>[1]) => quota.admit(store.read(), k) };
  try {
    const [r1, r2] = await Promise.all([
      dispatch(ctx, 'POST', '/api/jobs/J-err/retry', {}) as Promise<Job>,
      dispatch(ctx, 'POST', '/api/jobs/J-err/retry', {}) as Promise<Job>,
    ]);
    assert.equal(r1.id, r2.id, 'both concurrent retries resolve to the same surviving queued job');
    assert.equal(store.read().jobs.filter((j) => j.state === 'queued').length, 1);
    // Repeating retry while pending returns the pending job instead of 429.
    const r3 = await dispatch(ctx, 'POST', '/api/jobs/J-err/retry', {}) as Job;
    assert.equal(r3.id, r1.id);
  } finally {
    usage.close();
  }
});

test('cleanupUnreferencedSuggestionRenders removes an in-flight thumbnail once its source cover is deleted', async () => {
  const dir = mediaDir();
  const rel = 'media/renders/J-race.png';
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  await sharp({ create: { width: 400, height: 600, channels: 3, background: '#cccccc' } }).png().toFile(abs);
  const thumbPromise = thumbnail(dir, dir, rel, rel, 160).catch(() => undefined);
  cleanupUnreferencedSuggestionRenders(dir, dir, fixture(), [rel]);
  await thumbPromise;
  // Let microtask finally cleanup settle.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fs.existsSync(abs), false, 'source cover removed');
  const thumbsDir = path.join(dir, 'media', 'thumbs');
  const left = fs.existsSync(thumbsDir) ? fs.readdirSync(thumbsDir).filter((f) => f.includes('J-race')) : [];
  assert.deepEqual(left, [], 'no orphan thumbnail left behind after in-flight completion');
});
