// Regression tests for the adversarial review of the early exit, the starter ledger and the runner (2.12):
// one block per finding. Prompt (LOW 4), advisor (LOW 3) and E2E-probe tests are in review-fixes.test.ts and
// e2e-agent.test.ts; the Step 4 progress fixtures are in onboarding.test.ts and quota-paywall.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { SUBSCRIPTION_REQUIRED, accountQuota, createUsage, quotaConfigFromEnv } from './quota.ts';
import { createTenants, emptyDb } from './tenants.ts';
import { dispatch, queueNewLookRenders, resumeWaitingTryonsForRef, upload, type Ctx } from './routes.ts';
import { HttpError } from './store.ts';
import { applyStarterLooks, queueStarterLooks } from './onboarding.ts';
import { createLimiter, createRunner, finishIntakeBurst, identityPrepError } from './runner.ts';
import { stateView } from './state-view.ts';
import { IdentityPrepError } from './identity-prep.ts';
import { inSetup, starterActivationPending, starterStage, starterTryonParked } from '../src/starter-activation.ts';
import { createMockEngine } from '../../scripts/e2e/mock-openai.ts';
import type { DB, Item, Job, Look, Slots } from './schema.ts';
import { emptySlots, validateDb } from './schema.ts';

process.env.CAPSULA_NO_SWIFT = '1';
const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = '2026-12-02T10:00:00.000Z';
const ref = (id: string) => ({ kind: 'item' as const, id });
const slotsOf = (s: Partial<Slots>): Slots => ({ ...emptySlots(), ...s });

let seed = 11;
const noisePng = (w = 96, h = 96) => {
  const raw = Buffer.alloc(w * h * 3);
  let x = (seed += 7919);
  for (let i = 0; i < raw.length; i++) raw[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
};
const isPaywall = (e: unknown) => {
  const err = e as HttpError;
  return err.status === 402 && err.message === SUBSCRIPTION_REQUIRED && (err.details as { paywall?: boolean } | undefined)?.paywall === true;
};
const item = (id: string, category: Item['category'], extra: Partial<Item> = {}): Item =>
  ({ id, rev: 1, category, title: id, status: 'confirmed', photoIds: [], origin: 'candidate', history: [], createdAt: at, updatedAt: at, ...extra }) as Item;
const look = (id: string, slots: Slots, capsuleId = 'C-1'): Look =>
  ({ id, rev: 1, capsuleId, name: id, slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'agent', createdAt: at, updatedAt: at }) as Look;
const job = (id: string, extra: Partial<Job>): Job =>
  ({ id, lookVersion: 1, snapshot: { lookName: id, slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'done', origin: 'site', createdAt: at, ...extra }) as Job;

/** Accounts mode with plans in a temp folder. `engine`: the tenants' AI engine (the e2e mock's answers by default none). */
function accounts(t: { after: (fn: () => void) => void }, engine?: Parameters<typeof createTenants>[0]['engine']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-early-'));
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', engine, quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => {
    tenants.stopAll();
    usage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = (id: string, stop = true) => {
    const tenant = tenants.forUser(id);
    if (stop) tenant.runner.stop();
    const ctx: Ctx = { ...tenant.ctx, drain: () => undefined };
    const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx, method, p, body) as Promise<any>;
    return { tenant, ctx, call, quota: tenant.quota! };
  };
  return { dir, usage, tenants, open };
}

/** The e2e stub as an OpenAI engine: real replies for every kind (intake, bounds, dedup, advice…) and PNGs. */
function mockEngine(readDb: () => DB | null, opts: { failImage?: string } = {}) {
  const mock = createMockEngine({ readDb });
  return {
    label: 'mock-text',
    imageLabel: 'mock-image',
    async json(req: { prompt: string; schema: object; images?: string[] }) {
      return { reply: mock.answer(req.schema, req.prompt, (req.images ?? []).map((f) => fs.readFileSync(f))) as Record<string, unknown> };
    },
    async image(req: { prompt: string; images: string[]; resultFile: string; packshot: boolean }) {
      if (opts.failImage) return { ok: false, err: opts.failImage };
      fs.writeFileSync(req.resultFile, await mock.render(req.prompt, req.images.map((f) => fs.readFileSync(f)), req.packshot));
      return { ok: true };
    },
  } as never;
}

/** A starter capsule with two looks of owned pieces; the profile shows P-me. */
function starterWardrobe(db: DB) {
  db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as never);
  db.profile.basePhotoIds = ['P-me'];
  db.items.push(item('T1', 'tees'), item('T2', 'shirts'), item('B1', 'trousers'), item('S1', 'shoes'));
  db.looks.push(look('L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] })), look('L-2', slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] })));
  db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L-1', 'L-2'], origin: 'agent', createdAt: at, updatedAt: at } as never);
  db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: ['C-1'] };
}

// ── CRITICAL 1: fail-closed completion and the ledger healing itself ────────────────────────────────────

test('CRITICAL 1: a crash after the wardrobe saves completedAt still answers 402; recover, open and the session heal the ledger once', async (t) => {
  const { dir, usage, open } = accounts(t);
  const a = open('crit-free-01');
  await a.tenant.store.mutate((db) => { db.onboarding = { step: 4 }; });
  const real = usage.completeOnboarding.bind(usage);
  usage.completeOnboarding = () => { throw new Error('SQLITE_BUSY: the ledger write failed'); };
  await assert.rejects(a.call('PATCH', '/api/onboarding', { complete: true }), /SQLITE_BUSY/);
  const db = a.tenant.store.read();
  assert.ok(db.onboarding?.completedAt, 'the wardrobe holds completedAt');
  assert.equal(usage.getPlan('crit-free-01')!.onboardingCompletedAt, null, 'the ledger missed the close');
  // Fail-closed: the wardrobe's own completedAt holds the paywall.
  assert.equal(a.quota.paywallRequired(db), true);
  assert.equal(a.quota.grantActive(db), false);
  await assert.rejects(upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments' }), await noisePng(), 'late.png'), isPaywall);
  for (const [m, p, b] of [['POST', '/api/discover', { prompt: 'x' }], ['POST', '/api/stores/find', {}], ['POST', '/api/onboarding/bootstrap-capsules', {}], ['POST', '/api/packshots', { all: true }]] as const) {
    await assert.rejects(a.call(m, p, b as Record<string, unknown>), isPaywall, p);
  }
  assert.equal(a.tenant.store.read().photos.length, 0, 'nothing saved');

  // The runner's settle/recover heals the ledger (idempotently) once the ledger works again.
  usage.completeOnboarding = real;
  let reconciled = 0;
  const runner = createRunner(a.tenant.store, dir, '/usr/bin/false', { weeklyDelayMs: 60_000, reconcileOnboarding: () => { reconciled += 1; a.quota.reconcileOnboarding(a.tenant.store.read()); } });
  t.after(() => runner.stop());
  await runner.recover();
  assert.equal(reconciled, 1);
  const healedAt = usage.getPlan('crit-free-01')!.onboardingCompletedAt;
  assert.ok(healedAt, 'recover() reconciled the ledger');
  await runner.recover();
  assert.equal(usage.getPlan('crit-free-01')!.onboardingCompletedAt, healedAt, 'idempotent: the first close is kept');

  // Opening the account heals it too (a restart after the crash), and so does a session read.
  const b = open('crit-free-02');
  await b.tenant.store.mutate((d) => { d.onboarding = { step: 4, completedAt: at }; });
  assert.equal(usage.getPlan('crit-free-02')!.onboardingCompletedAt, null);
  const restarted = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => restarted.stopAll());
  restarted.forUser('crit-free-02').runner.stop();
  assert.ok(usage.getPlan('crit-free-02')!.onboardingCompletedAt, 'tenant open reconciled the ledger');
  const c = open('crit-free-03');
  await c.tenant.store.mutate((d) => { d.onboarding = { step: 4, earlyExitedAt: at, completedAt: at }; });
  assert.equal(c.quota.status(c.tenant.store.read()).paywallRequired, true);
  assert.ok(usage.getPlan('crit-free-03')!.onboardingCompletedAt, 'the session read reconciled the ledger');
});

test('CRITICAL 1: the runner closing an early exit crashes on the ledger write — Free still gets 402 and recover() reconciles cleanly', async (t) => {
  const { usage, tenants } = accounts(t);
  const a = tenants.forUser('crit-early-01');
  await a.store.mutate((db) => {
    db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: [], earlyExitedAt: at };
    db.jobs.push(job('J-adv', { kind: 'advise', lookVersion: 0, state: 'queued', starter: true }));
  });
  const real = usage.completeOnboarding.bind(usage);
  let failed = 0;
  usage.completeOnboarding = () => { failed += 1; throw new Error('SQLITE_IOERR'); };
  await a.runner.drain();
  const db = a.store.read();
  assert.ok(db.onboarding?.completedAt, 'the runner saved the close');
  assert.ok(failed >= 1, 'the ledger write was attempted and failed');
  assert.equal(usage.getPlan('crit-early-01')!.onboardingCompletedAt, null);
  assert.equal(a.quota!.paywallRequired(db), true, 'fail-closed: 402 meanwhile');
  const ctx: Ctx = { ...a.ctx, drain: () => undefined };
  await assert.rejects(dispatch(ctx, 'POST', '/api/discover', { prompt: 'x' }), isPaywall);
  usage.completeOnboarding = real;
  await a.runner.recover();
  assert.ok(usage.getPlan('crit-early-01')!.onboardingCompletedAt, 'recover() healed the ledger');
});

// ── HIGH 1: starter provenance; an early exit suppresses every user-triggered AI side-effect ──────────────

test('HIGH 1: starter jobs carry provenance — setup photos and pictures, the first looks, their try-ons and rating; woken try-ons keep it', async () => {
  const db = emptyDb();
  starterWardrobe(db);
  db.onboarding = { step: 2 };
  assert.equal(inSetup(db), true);
  // The starter activation: the starter_looks job, its try-ons and its rating.
  db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: ['C-1'] };
  const sl = queueStarterLooks(db, ['C-1']);
  assert.equal(sl.starter, true);
  db.looks = [];
  db.capsules[0].lookIds = [];
  db.capsules[0].pieces = ['T1', 'T2', 'B1', 'S1'].map((id) => ref(id));
  const out = applyStarterLooks(db, sl, { status: 'done', reason: '', looks: [{ capsuleId: 'C-1', name: 'One', why: '', pieceIds: ['T1', 'B1', 'S1'] }, { capsuleId: 'C-1', name: 'Two', why: '', pieceIds: ['T2', 'B1', 'S1'] }] } as never, 6, queueNewLookRenders);
  assert.ok(out.tryonJobIds.length > 0);
  for (const id of out.tryonJobIds) assert.equal(db.jobs.find((j) => j.id === id)!.starter, true, 'starter try-on');
  assert.equal(db.jobs.find((j) => j.id === out.adviceJobId)!.starter, true, 'the starter rating');

  // A waiting starter try-on woken by its picture: the replacement is a starter try-on too.
  const l1 = db.looks[0];
  for (const j of db.jobs) if (j.lookId === l1.id) { j.state = 'needs_data'; j.stateNote = 'Чекає фото речі'; }
  db.items.find((i) => i.id === 'T1')!.packshotId = undefined;
  db.photos.push({ id: 'P-t1', kind: 'item', path: 'media/t1.png', originalName: 't1.png', source: 'upload', createdAt: at } as never);
  db.items.find((i) => i.id === 'T1')!.photoIds = ['P-t1'];
  const woken = resumeWaitingTryonsForRef(db, 'item', 'T1', true);
  if (woken.length) for (const j of woken) assert.equal(j.starter, true, 'a woken starter try-on stays one');

  // The burst rating after the setup's own photos is a starter rating; after a non-starter burst it is not.
  const burst = emptyDb();
  burst.items.push(item('W-1', 'tees'));
  burst.photos.push({ id: 'P-1', kind: 'item', path: 'media/p1.png', originalName: 'p1.png', source: 'upload', createdAt: at } as never);
  burst.jobs.push(job('J-in', { kind: 'intake', lookVersion: 0, inputPhotoIds: ['P-1'], state: 'done', finishedAt: at, createdItemIds: ['W-1'], starter: true }));
  assert.equal(finishIntakeBurst(burst, burst.jobs[0])!.starter, true);
  const later = emptyDb();
  later.items.push(item('W-1', 'tees'));
  later.photos.push({ id: 'P-1', kind: 'item', path: 'media/p1.png', originalName: 'p1.png', source: 'upload', createdAt: at } as never);
  later.jobs.push(job('J-in', { kind: 'intake', lookVersion: 0, inputPhotoIds: ['P-1'], state: 'done', finishedAt: at, createdItemIds: ['W-1'] }));
  assert.equal(finishIntakeBurst(later, later.jobs[0])!.starter, undefined);
  assert.equal(validateDb(db), null);
});

test('HIGH 1: a setup upload is a starter recognition; after an early exit item edits, new pieces and ratings save with no AI work, uploads and new jobs answer 402, «Це я? — Ні» is 200', async (t) => {
  const { open } = accounts(t);
  const a = open('high1-free-01');
  await a.tenant.store.mutate((db) => { db.onboarding = { step: 2 }; });
  const photo = await upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments', run: '0' }), await noisePng(), 'setup.png');
  const intake = a.tenant.store.read().jobs.find((j) => j.kind === 'intake' && j.inputPhotoIds?.includes(photo.id))!;
  assert.equal(intake.starter, true, 'a photo recognised during the setup is starter work');
  assert.equal(intake.starterCharge, 'starterPhotos', 'charged to its bucket with the job');

  await a.tenant.store.mutate((db) => {
    db.jobs = [];
    starterWardrobe(db);
    db.jobs.push(job('J-t1', { kind: 'tryon', lookId: 'L-1', state: 'running', starter: true, snapshot: { lookName: 'L-1', slots: [], basePhotoIds: ['P-me'], basePhotoPaths: [] } }));
    db.jobs.push(job('J-t0', { kind: 'tryon', lookId: 'L-2', state: 'done', starter: true, snapshot: { lookName: 'L-2', slots: [], basePhotoIds: ['P-me'], basePhotoPaths: [] } }));
    db.results.push({ id: 'R-1', jobId: 'J-t0', lookId: 'L-2', lookVersion: 1, imagePath: 'media/r1.png', tool: 'x', model: 'x', prompt: '', sources: [], usedItemPhotos: true, review: 'pending', favorite: false, createdAt: at } as never);
  });
  const early = await a.call('PATCH', '/api/onboarding', { complete: true });
  assert.equal(early.backgroundFinishing, true);
  const jobsBefore = a.tenant.store.read().jobs.map((j) => j.id).sort();
  const edited = await a.call('PATCH', '/api/items/T1', { rev: 1, title: 'Navy tee' });
  assert.equal(edited.title, 'Navy tee', 'the edit saves (200)');
  const added = await a.call('POST', '/api/items', { title: 'Grey knit', category: 'knitwear' });
  assert.ok(added.id, 'a piece added by hand saves');
  await a.call('POST', '/api/capsules/C-1/rating', { rating: 'like' });
  assert.deepEqual(a.tenant.store.read().jobs.map((j) => j.id).sort(), jobsBefore, 'no rating, picture or try-on was queued behind the edits');
  await assert.rejects(upload(a.ctx, new URLSearchParams({ kind: 'item', item: 'T1' }), await noisePng(), 'attach.png'), isPaywall, 'a photo attach is an upload: 402');
  await assert.rejects(a.call('POST', '/api/jobs', { lookId: 'L-2' }), isPaywall);
  await assert.rejects(a.call('POST', '/api/packshots', { itemIds: ['T1'] }), isPaywall);
  const face = await a.call('POST', '/api/results/R-1/review', { decision: 'rework', reason: 'face' });
  assert.equal(face.result.review, 'rework');
  assert.deepEqual(a.tenant.store.read().jobs.map((j) => j.id).sort(), jobsBefore, '«Це я? — Ні» starts no AI work');
  assert.equal(a.tenant.store.read().photos.filter((p) => p.originalName === 'attach.png').length, 0);
});

// ── HIGH 2: legitimate starter work survives the early exit; cancellation and recovery close the setup ────

test('HIGH 2: a setup photo recognised after the early exit keeps its catalogue pictures and the one starter rating; the setup then closes by itself', async (t) => {
  let readDb: () => DB | null = () => null;
  const { open } = accounts(t, mockEngine(() => readDb()));
  const a = open('high2-free-01', false);
  readDb = () => a.tenant.store.read();
  a.tenant.runner.stop();
  await a.tenant.store.mutate((db) => { db.onboarding = { step: 2 }; });
  await upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments', run: '0' }), await noisePng(160, 200), 'jacket.png');
  // The person goes in early while that recognition still waits in the queue.
  await a.tenant.store.mutate((db) => {
    db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: [], earlyExitedAt: at };
  });
  assert.equal(starterActivationPending(a.tenant.store.read()), true);
  const runner = createRunner(a.tenant.store, a.tenant.root, '/usr/bin/false', { engine: mockEngine(() => readDb()), autoTryOn: false, weeklyDelayMs: 60_000, onOnboardingComplete: () => void a.quota.completeOnboarding() });
  t.after(() => runner.stop());
  await runner.drain();
  const db = a.tenant.store.read();
  const intake = db.jobs.find((j) => j.kind === 'intake')!;
  assert.equal(intake.state, 'done', intake.stateNote ?? '');
  const created = intake.createdItemIds ?? [];
  assert.ok(created.length > 0, 'the photo made a piece');
  const pictures = db.jobs.filter((j) => j.kind === 'packshot' && j.itemId && created.includes(j.itemId));
  assert.ok(pictures.length > 0, 'its catalogue pictures were kept, not trimmed away');
  assert.ok(pictures.every((j) => j.starter === true && j.state === 'done'), pictures.map((j) => `${j.state} ${j.starter}`).join(', '));
  const ratings = db.jobs.filter((j) => j.kind === 'advise');
  assert.equal(ratings.length, 1, 'one starter rating');
  assert.equal(ratings[0].starter, true);
  assert.ok(db.onboarding?.starterAdvisedAt, 'the finished starter rating is stamped');
  assert.ok(db.onboarding?.completedAt, 'the setup closed once the starter work settled');
  assert.ok(a.quota.paywallRequired(db));
  // A later edit never gets a free rating, even with the rating's job row gone.
  await a.tenant.store.mutate((d) => { d.jobs = d.jobs.filter((j) => j.kind !== 'advise'); });
  await a.call('PATCH', `/api/items/${created[0]}`, { rev: db.items.find((i) => i.id === created[0])!.rev, title: 'Renamed' });
  assert.equal(a.tenant.store.read().jobs.filter((j) => j.kind === 'advise').length, 0);
});

test('HIGH 2: a starter try-on parked for its picture or queue room keeps the setup open; a stopped one does not', () => {
  const db = emptyDb();
  starterWardrobe(db);
  db.onboarding!.earlyExitedAt = at;
  db.needs.push({ id: 'N-1', rev: 1, title: 'Loafers', category: 'shoes', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'agent', createdAt: at, updatedAt: at } as never);
  db.looks[0].slots.shoes = [{ kind: 'need', id: 'N-1' }];
  const parked = job('J-park', { kind: 'tryon', lookId: 'L-1', state: 'needs_data', starter: true, stateNote: 'Немає фото речі' });
  db.jobs.push(parked, job('J-pk', { kind: 'packshot', needId: 'N-1', lookVersion: 0, state: 'running', starter: true }));
  assert.equal(starterTryonParked(db, parked), true, 'its concept picture is still being drawn');
  db.jobs[1].state = 'error';
  assert.equal(starterTryonParked(db, parked), false, 'the picture failed: nothing will wake it');
  assert.equal(starterActivationPending(db), false);
  parked.stateNote = 'У черзі вже 6 примірки — дочекайся, поки вони будуть готові';
  assert.equal(starterActivationPending(db), true, 'waiting only for queue room');
  parked.stateNote = 'Змінилися референси зовнішності. Створи нову примірку.';
  assert.equal(starterActivationPending(db), false, 'stopped for good');
  delete parked.starter;
  parked.stateNote = 'У черзі вже 6 примірки';
  assert.equal(starterActivationPending(db), false, 'only starter try-ons hold the setup');
});

test('HIGH 2: cancelling the last starter job of an early exit closes the setup and the ledger, with the runner idle', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('high2-cancel-01');
  let closed = 0;
  const ctx: Ctx = { ...a.ctx, completeOnboarding: () => { closed += 1; a.quota.completeOnboarding(); } };
  await a.tenant.store.mutate((db) => {
    starterWardrobe(db);
    db.jobs.push(job('J-t1', { kind: 'tryon', lookId: 'L-1', state: 'queued', starter: true }), job('J-adv', { kind: 'advise', lookVersion: 0, state: 'queued', starter: true }));
  });
  await a.tenant.store.mutate((db) => { db.onboarding!.earlyExitedAt = at; });
  await dispatch(ctx, 'DELETE', '/api/jobs/J-t1', {});
  assert.equal(a.tenant.store.read().onboarding?.completedAt, undefined, 'the rating is still queued');
  assert.equal(closed, 0);
  await dispatch(ctx, 'DELETE', '/api/jobs/J-adv', {});
  assert.ok(a.tenant.store.read().onboarding?.completedAt, 'closed by the cancellation itself');
  assert.equal(closed, 1);
  assert.ok(usage.getPlan('high2-cancel-01')!.onboardingCompletedAt);
});

// ── HIGH 3: the limiter never runs more than max; a slot is rechecked before AI work ───────────────────

test('HIGH 3: createLimiter hands a freed slot straight to the next waiter — never more than max=1 or max=2, even when a caller lands in the release tick', async () => {
  for (const max of [1, 2]) {
    const limiter = createLimiter(max);
    let active = 0;
    let peak = 0;
    const track = (p: Promise<unknown>) => async () => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        return await p;
      } finally {
        active -= 1;
      }
    };
    const tick = () => new Promise((r) => setTimeout(r, 2));
    // The old race: holders return the gate itself; a new caller queued on the same gate runs right after a holder's
    // release, before the woken waiter resumes.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const holders: Promise<unknown>[] = [];
    for (let i = 0; i < max; i++) {
      void gate.then(() => { active -= 1; });
      holders.push(limiter.run(() => { active += 1; peak = Math.max(peak, active); return gate; }));
    }
    const waiters = [1, 2, 3].map(() => limiter.run(track(tick())));
    const late: Promise<unknown>[] = [];
    void gate.then(() => { late.push(limiter.run(track(tick()))); });
    release();
    await Promise.all([...holders, ...waiters]);
    await new Promise((r) => setTimeout(r, 10));
    await Promise.all(late);
    assert.ok(peak <= max, `max=${max}: ${peak} ran at once in the release tick`);
    // A flood: rapid submissions with mixed micro- and macrotask delays.
    peak = 0;
    const flood = Array.from({ length: 60 }, (_, i) => limiter.run(track(i % 3 === 0 ? Promise.resolve() : i % 3 === 1 ? tick() : new Promise((r) => setImmediate(r)))).then(() => (i % 5 === 0 ? limiter.run(track(tick())) : undefined)));
    await Promise.all(flood);
    assert.ok(peak <= max && peak === max, `max=${max}: flood peaked at ${peak}`);
  }
  const src = fs.readFileSync(path.join(APP, 'server', 'runner.ts'), 'utf8');
  assert.match(src, /const next = waiting\.shift\(\);\s*if \(next\) next\(\);\s*else running -= 1;/);
});

test('HIGH 3: a job that waited for the shared slot is rechecked — paused budget, cancellation or a gone folder start no AI work', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-slot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createStore } = await import('./store.ts');
  const store = createStore(dir, emptyDb);
  await store.mutate((db) => {
    db.items.push(item('W-1', 'tees'));
    db.jobs.push(job('J-a', { kind: 'advise', lookVersion: 0, state: 'queued' }), job('J-b', { kind: 'storefind', lookVersion: 0, state: 'queued' }));
  });
  let calls = 0;
  let open = true;
  const engine = { label: 'x', imageLabel: 'x', json: async () => { calls += 1; return { reply: null }; }, image: async () => ({ ok: false }) } as never;
  // A limiter whose slot opens only after the state changed: the budget pauses and one job is cancelled meanwhile.
  let admit!: () => void;
  const opened = new Promise<void>((r) => { admit = r; });
  const limiter = { run: async <T>(fn: () => Promise<T>) => { await opened; return fn(); } };
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, limiter, canStart: () => open, weeklyDelayMs: 60_000 });
  t.after(() => runner.stop());
  const draining = runner.drain();
  await new Promise((r) => setTimeout(r, 30));
  open = false;
  await store.mutate((db) => { db.jobs = db.jobs.filter((j) => j.id !== 'J-b'); });
  admit();
  await new Promise((r) => setTimeout(r, 50));
  runner.stop();
  await draining;
  assert.equal(calls, 0, 'no AI call after the slot opened');
  assert.equal(store.read().jobs.find((j) => j.id === 'J-a')!.state, 'queued', 'the paused job waits, untouched');
});

// ── MEDIUM 1: admission is rechecked inside the locked write ───────────────────────────────────────────

test('MEDIUM 1: an upload or AI request racing «Відкрити гардероб» answers 402 under the lock — nothing saved, unarchived or queued', async (t) => {
  const { open } = accounts(t);
  const a = open('med1-free-01');
  await a.tenant.store.mutate((db) => {
    db.onboarding = { step: 4 };
    db.photos.push({ id: 'P-old', kind: 'item', path: 'media/old.png', originalName: 'old.png', source: 'upload', archivedAt: at, createdAt: at } as never);
  });
  // The request is admitted, then the setup closes before its write takes the lock.
  const racing = (): Ctx => {
    let raced = false;
    const store = {
      ...a.tenant.store,
      mutate: <T>(fn: (db: DB) => T) => {
        if (raced) return a.tenant.store.mutate(fn);
        raced = true;
        return (dispatch(a.ctx, 'PATCH', '/api/onboarding', { complete: true }) as Promise<unknown>).then(() => a.tenant.store.mutate(fn));
      },
    };
    return { ...a.ctx, store };
  };
  await assert.rejects(upload(racing(), new URLSearchParams({ kind: 'intake', intent: 'garments' }), await noisePng(), 'race.png'), isPaywall);
  const db = a.tenant.store.read();
  assert.ok(db.onboarding?.completedAt);
  assert.equal(db.photos.length, 1, 'no photo saved');
  assert.equal(db.jobs.length, 0, 'no recognition queued');
  assert.equal(fs.readdirSync(path.join(a.tenant.root, 'media')).filter((f) => f.startsWith('P-')).length, 0, 'the saved file was removed again');
  // Same race on explicit AI routes (a fresh account each, so the ledger is still open when the request is admitted):
  // 402 instead of a 200 for a job the write would drop.
  for (const [i, [p, body]] of ([['/api/discover', { prompt: 'x' }], ['/api/stores/find', {}], ['/api/onboarding/bootstrap-capsules', {}], ['/api/analyze', {}]] as const).entries()) {
    const b = open(`med1-route-0${i}`);
    await b.tenant.store.mutate((d) => { d.onboarding = { step: 4 }; });
    let raced = false;
    const ctx: Ctx = { ...b.ctx, store: { ...b.tenant.store, mutate: <T>(fn: (db: DB) => T) => (raced ? b.tenant.store.mutate(fn) : ((raced = true), (dispatch(b.ctx, 'PATCH', '/api/onboarding', { complete: true }) as Promise<unknown>).then(() => b.tenant.store.mutate(fn)))) } };
    assert.equal(b.quota.paywallRequired(b.tenant.store.read()), false, 'admitted before the race');
    await assert.rejects(dispatch(ctx, 'POST', p, body as Record<string, unknown>), isPaywall, p);
    assert.equal(raced, true);
    assert.equal(b.tenant.store.read().jobs.length, 0, `${p}: nothing queued`);
  }
  const routes = fs.readFileSync(path.join(APP, 'server', 'routes.ts'), 'utf8');
  assert.match(routes, /const apply = \(db: DB, saved\?: Awaited<ReturnType<typeof saveUpload>>\) => \{\s*\/\/ Rechecked under the lock[^\n]*\n[^\n]*\n\s*ctx\.paywall\?\.\(\);/);
});

// ── MEDIUM 2: replayable starter receipts; a deleted tenant never throws ───────────────────────────────

test('MEDIUM 2: a starter charge saved with its job is replayed once after a crash between the two writes, never twice', async (t) => {
  const { dir, usage, open } = accounts(t);
  const a = open('med2-free-01');
  await a.tenant.store.mutate((db) => { db.onboarding = { step: 2 }; });
  const real = usage.chargeOnboarding.bind(usage);
  let fail = true;
  usage.chargeOnboarding = (...args: Parameters<typeof real>) => {
    if (fail) throw new Error('SQLITE_BUSY');
    return real(...args);
  };
  await upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments', run: '0' }), await noisePng(), 'one.png');
  const intake = a.tenant.store.read().jobs.find((j) => j.kind === 'intake')!;
  assert.equal(intake.starterCharge, 'starterPhotos');
  assert.equal(usage.onboardingCounts('med2-free-01').starterPhotos, 0, 'the ledger write failed after the wardrobe was saved');
  fail = false;
  // The next write replays the missing receipt first, exactly once.
  await a.tenant.store.mutate(() => undefined);
  assert.equal(usage.onboardingCounts('med2-free-01').starterPhotos, 1);
  assert.ok(usage.chargedJobs('med2-free-01').has(intake.id));
  await a.tenant.store.mutate(() => undefined);
  assert.equal(a.quota.reconcileCharges(a.tenant.store.read()), 0, 'nothing owed');
  // A restart reconciles on open and never double-charges.
  const restarted = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => restarted.stopAll());
  restarted.forUser('med2-free-01').runner.stop();
  assert.equal(usage.onboardingCounts('med2-free-01').starterPhotos, 1);
  assert.equal(usage.chargeOnboarding('med2-free-01', intake.id, 'starterPhotos'), false, 'a receipt is charged once');
  // A charge left only in the wardrobe (crash before any receipt) is replayed on open.
  // (written straight to db.json, as a crash right after the wardrobe write would leave it)
  const { createStore } = await import('./store.ts');
  await createStore(a.tenant.root, emptyDb).mutate((db) => { db.jobs.push(job('J-crashed', { kind: 'intake', lookVersion: 0, inputPhotoIds: [intake.inputPhotoIds![0]], state: 'queued', starter: true, starterCharge: 'starterPhotos' })); });
  assert.equal(usage.onboardingCounts('med2-free-01').starterPhotos, 1);
  const again = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => again.stopAll());
  again.forUser('med2-free-01').runner.stop();
  assert.equal(usage.onboardingCounts('med2-free-01').starterPhotos, 2);
  // The identity attempt and the capsule proposal are charged with receipts in the same write too.
  const quota = accountQuota(quotaConfigFromEnv({}), usage, 'med2-free-02', false);
  const db = emptyDb();
  const before = new Map<string, never>();
  db.jobs.push(job('J-id1', { kind: 'identity_prep', lookVersion: 0, state: 'queued' }), job('J-id2', { kind: 'identity_prep', lookVersion: 0, state: 'queued' }), job('J-cb', { kind: 'capsule_bootstrap', lookVersion: 0, state: 'queued' }));
  quota.trim(db, before);
  assert.deepEqual(db.jobs.map((j) => j.starterCharge), ['identity', 'identityRedo', 'capsuleBootstrap']);
  assert.deepEqual([...usage.chargedJobs('med2-free-02')].sort(), ['J-cb', 'J-id1', 'J-id2']);
});

test('MEDIUM 2: deleting a tenant folder mid-flight — drain, recover and a running job end quietly, with no unhandled rejection and nothing re-created', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-gone-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'tenant');
  const { createStore } = await import('./store.ts');
  const store = createStore(root, emptyDb);
  await store.mutate((db) => {
    db.items.push(item('W-1', 'tees'));
    db.jobs.push(job('J-a', { kind: 'advise', lookVersion: 0, state: 'queued' }));
  });
  const rejections: unknown[] = [];
  const onRejection = (e: unknown) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const engine = { label: 'x', imageLabel: 'x', json: async () => { await gate; return { reply: null }; }, image: async () => ({ ok: false }) } as never;
  const runner = createRunner(store, root, '/usr/bin/false', { engine, weeklyDelayMs: 60_000 });
  const draining = runner.drain();
  await new Promise((r) => setTimeout(r, 40));
  fs.rmSync(root, { recursive: true, force: true });
  release();
  await draining;
  assert.equal(await runner.recover(), 0);
  await runner.drain();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fs.existsSync(root), false, 'the deleted folder was not re-created');
  assert.deepEqual(rejections, []);
});

// ── MEDIUM 3: Home and Step 4 agree; the Home line names what is still running ─────────────────────────

test('MEDIUM 3: Home names the starter stage still running — photos, try-ons, then only the ratings', () => {
  const db = emptyDb();
  starterWardrobe(db);
  assert.equal(starterStage(db), null, 'no early exit: no line');
  db.onboarding!.earlyExitedAt = at;
  db.jobs.push(job('J-in', { kind: 'intake', lookVersion: 0, state: 'running', inputPhotoIds: [] }), job('J-t', { kind: 'tryon', lookId: 'L-1', state: 'queued', starter: true }), job('J-adv', { kind: 'advise', lookVersion: 0, state: 'queued', starter: true }));
  assert.equal(starterStage(db), 'photos');
  db.jobs[0].state = 'done';
  assert.equal(starterStage(db), 'tryons');
  db.jobs[1].state = 'done';
  assert.equal(starterStage(db), 'ratings');
  db.jobs[2].state = 'done';
  assert.equal(starterStage(db), null, 'nothing left');
  const src = fs.readFileSync(path.join(APP, 'src', 'pages', 'Home.tsx'), 'utf8');
  assert.match(src, /stage === 'photos'\s*\? t\('Розпізнаємо речі та готуємо фото…'\)/);
});

// ── MEDIUM 4: body framing is only certified with evidence ─────────────────────────────────────────────

test('MEDIUM 4: the Linux fallback certifies full length only for a found person with a clear answer; the Swift tool never guesses', async (t) => {
  const { prepareBodyCrop } = await import('./identity-prep.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-frame-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'body.png');
  fs.writeFileSync(source, await sharp({ create: { width: 200, height: 420, channels: 3, background: '#8899aa' } }).png().toBuffer());
  const crop = (answer: unknown) => prepareBodyCrop({ sourceAbs: source, destAbs: path.join(dir, 'out', 'body.png'), jobDir: dir, preferSharp: true, locateHead: async () => answer as never, faceCheck: async () => [false] });
  assert.deepEqual(await crop({ hasPerson: true, headBottom: 0.2, fullBody: true }), { fullBody: true });
  assert.deepEqual(await crop({ hasPerson: true, headBottom: 0.2, fullBody: false }), { fullBody: false });
  assert.deepEqual(await crop({ hasPerson: true, headBottom: 0.2, fullBody: 'yes' }), { fullBody: undefined }, 'a malformed flag: unknown');
  // M4 (pass 2): no explicit person, no answer, or no finite head bottom never crops by guess.
  await assert.rejects(crop({ headBottom: 0.2, fullBody: true }), /не видно людину/, 'no explicit person');
  await assert.rejects(crop(null), /не видно людину/, 'no answer');
  await assert.rejects(crop({ hasPerson: false, headBottom: 0, fullBody: true }), /не видно людину/);

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/swift')) {
    const { execFileSync } = await import('node:child_process');
    const run = async (name: string, buf: Buffer | string) => {
      const file = path.join(dir, `${name}.png`);
      fs.writeFileSync(file, buf);
      const input = path.join(dir, `${name}.json`);
      fs.writeFileSync(input, JSON.stringify({ source: file, destination: path.join(dir, `${name}-out.png`) }));
      return JSON.parse(execFileSync('/usr/bin/swift', [path.join(APP, 'server', 'garment-imaging.swift'), 'bodycrop', input], { encoding: 'utf8', timeout: 120_000 }));
    };
    const blank = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: '#f4f4f4' } }).png().toBuffer();
    const landscape = await run('landscape', await blank(600, 300));
    assert.equal(landscape.ok, true);
    assert.equal(landscape.fullBody, null, 'a landscape with nobody: unknown');
    const headless = await run('headless', await noisePng(240, 520));
    assert.equal(headless.ok, true);
    assert.equal(headless.fullBody, null, 'no face and no body pose: never certified');
    const tiny = await run('tiny', await blank(30, 40));
    assert.deepEqual([tiny.ok, tiny.fullBody], [false, null], 'undersized');
    const broken = await run('broken', 'not an image');
    assert.deepEqual([broken.ok, broken.fullBody], [false, null], 'malformed');
  }
  const swift = fs.readFileSync(path.join(APP, 'server', 'garment-imaging.swift'), 'utf8');
  assert.match(swift, /let landmarkConfidence: Float = 0\.3/);
  assert.match(swift, /func primaryPose\(_ poses: \[VNHumanBodyPoseObservation\], face: CGRect\?\)/, 'multi-person photos: the person under the largest face');
  assert.match(swift, /if y > cropTop && y < 1\.0 \{ return true \}/, 'knees or ankles strictly inside the kept crop');
  assert.match(swift, /case \.none:\s*if let face = largestFace, face\.height > 0 \{\s*fullBody = Double\(cropH\) \/ \(Double\(face\.height\) \* Double\(h\)\) >= 5\.2/, 'no pose at all: the face height stands in');
});

// ── LOW 1: worker notes and provider errors stay on the server ─────────────────────────────────────────

test('LOW 1: the client state never carries the portrait worker note; identity errors read in Ukrainian with the raw text in the job log', async (t) => {
  const db = emptyDb();
  db.onboarding = { step: 1, identityDraft: { notes: 'Visible deviations: exact facial fidelity remains unverified.' } as never };
  const view = stateView(db);
  assert.equal((view.onboarding?.identityDraft as { notes?: string }).notes, undefined);
  assert.doesNotMatch(JSON.stringify(view), /facial fidelity/);
  assert.ok(db.onboarding.identityDraft!.notes, 'the data keeps it for the logs');
  assert.equal(identityPrepError('Error 400: invalid_request_error — moderation_blocked (req_abc123)'), 'Не вдалося підготувати опору — спробуй ще раз або вибери інше фото');
  assert.equal(identityPrepError('503 Service Unavailable'), 'Сервіс зображень тимчасово недоступний — спробуй ще раз за хвилину');
  assert.equal(identityPrepError(new IdentityPrepError('Не вдалося вирізати фігуру без обличчя — завантаж чітке фото в повний зріст')), 'Не вдалося вирізати фігуру без обличчя — завантаж чітке фото в повний зріст');

  // Through the runner: the provider's English error never reaches the job note.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-idprep-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { createStore } = await import('./store.ts');
  const store = createStore(dir, emptyDb);
  const ctx: Ctx = { store, projectRoot: dir, drain: () => undefined };
  const face = await upload(ctx, new URLSearchParams({ kind: 'base', role: 'face' }), await noisePng(120, 160), 'face.png');
  const body = await upload(ctx, new URLSearchParams({ kind: 'base' }), await noisePng(160, 320), 'body.png');
  const queued = await dispatch(ctx, 'POST', '/api/identity/prepare', { facePhotoId: face.id, bodyPhotoId: body.id }) as Job;
  const raw = 'Error 400: invalid_request_error — your request was rejected by the safety system (req_7f3a)';
  const engine = { label: 'x', imageLabel: 'x', json: async () => ({ reply: { hasPerson: true, headBottom: 0.2, fullBody: true, faces: [false] } }), image: async () => ({ ok: false, err: raw }) } as never;
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, weeklyDelayMs: 60_000 });
  t.after(() => runner.stop());
  await runner.drain();
  const done = store.read().jobs.find((j) => j.id === queued.id)!;
  assert.equal(done.state, 'error');
  assert.equal(done.stateNote, 'Не вдалося підготувати опору — спробуй ще раз або вибери інше фото');
  assert.match(fs.readFileSync(path.join(dir, 'jobs', queued.id, 'error.log'), 'utf8'), /req_7f3a/, 'the raw text stays in the job log');
});

// ── LOW 2: Step 2 progress never runs backwards and the button never bounces ───────────────────────────

test('LOW 2: Step 2 progress is monotonic (photos, then pictures) and the live strip sits below the action; only the status line is live', () => {
  const src = fs.readFileSync(path.join(APP, 'src', 'pages', 'Setup.tsx'), 'utf8');
  // Pass 2 (L2): one bar across sending, recognition and pictures (see review-pass2.test.ts).
  assert.match(src, /const pictureShare = intakeShare < 1 \? 0 : packshots\.length \? settled\(packshots\) \/ packshots\.length : running\.length \? 0 : 1;/);
  assert.match(src, /else peak\.current = Math\.max\(peak\.current, raw\);/);
  assert.match(src, /<p className="setup-status" role="status" aria-live="polite">/);
  assert.doesNotMatch(src, /<div className="setup-progress" role="status">/, 'the whole block is no longer live');
  const next = src.indexOf('data-testid="setup-next-triage"');
  const strip = src.indexOf('data-testid="upload-live-strip"');
  assert.ok(next > 0 && strip > next, 'the arriving pieces are below «Далі: перевірити речі →»');
  // Monotonic by construction: discovering more pictures never lowers the bar while photos are still recognised.
  const bar = (intakeDone: number, intakeTotal: number, picsDone: number, picsTotal: number) => {
    const intakeShare = intakeTotal ? intakeDone / intakeTotal : 1;
    return 0.15 + 0.4 * intakeShare + 0.45 * (intakeShare >= 1 && picsTotal ? picsDone / picsTotal : 0);
  };
  const steps = [bar(0, 4, 0, 0), bar(1, 4, 0, 2), bar(2, 4, 1, 5), bar(4, 4, 1, 8), bar(4, 4, 4, 8), bar(4, 4, 8, 8)];
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i] >= steps[i - 1], `step ${i}: ${steps[i - 1]} → ${steps[i]}`);
});
