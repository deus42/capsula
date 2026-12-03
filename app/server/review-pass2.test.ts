// Regression tests for the second adversarial re-check of the early exit, the starter ledger and the runner (pass 2):
// one block per finding (C1, H1–H3, M1–M5, L1–L2). The Chromium touch probe (M5) is in e2e-agent.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { STARTER_GRANT_CAPS, SUBSCRIPTION_REQUIRED, QUEUE_FULL_PREFIX, accountQuota, createUsage, meteredStore, quotaConfigFromEnv } from './quota.ts';
import { createTenants, emptyDb } from './tenants.ts';
import { dispatch, upload, type Ctx } from './routes.ts';
import { HttpError, createStore } from './store.ts';
import { buildPackshotPrompt, buildPrompt, createLimiter, createRunner, identityPrepError } from './runner.ts';
import { FACE_CHECK_PROMPT, prepareGarmentCrops, sharpImaging } from './garment-references.ts';
import { IdentityPrepError, prepareBodyCrop } from './identity-prep.ts';
import { publicOnboarding, stateView } from './state-view.ts';
import { canEnterWardrobeEarly, starterActivationPending, starterPendingStage, starterStage, starterTryonParked, starterTryonProgress } from '../src/starter-activation.ts';
import type { DB, Item, Job, Look, Slots } from './schema.ts';
import { emptySlots, validateDb } from './schema.ts';

process.env.CAPSULA_NO_SWIFT = '1';
const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = '2026-12-02T10:00:00.000Z';
const ref = (id: string) => ({ kind: 'item' as const, id });
const slotsOf = (s: Partial<Slots>): Slots => ({ ...emptySlots(), ...s });

let seed = 23;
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
const photo = (id: string, extra: Partial<DB['photos'][number]> = {}) =>
  ({ id, kind: 'item', path: `media/${id}.png`, originalName: `${id}.png`, source: 'upload', createdAt: at, ...extra }) as DB['photos'][number];

/** Accounts mode with plans in a temp folder; each account's runner is stopped (the test drives it). */
function accounts(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-pass2-'));
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => {
    tenants.stopAll();
    usage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = (id: string) => {
    const tenant = tenants.forUser(id);
    tenant.runner.stop();
    const ctx: Ctx = { ...tenant.ctx, drain: () => undefined };
    const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx, method, p, body) as Promise<any>;
    return { tenant, ctx, call, quota: tenant.quota! };
  };
  return { dir, usage, open };
}

/** A starter capsule with two looks of owned pieces; the profile shows P-me. */
function starterWardrobe(db: DB) {
  db.photos.push(photo('P-me', { kind: 'base', path: 'media/me.png' }));
  db.profile.basePhotoIds = ['P-me'];
  db.items.push(item('T1', 'tees'), item('T2', 'shirts'), item('B1', 'trousers'), item('S1', 'shoes'));
  db.looks.push(look('L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] })), look('L-2', slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] })));
  db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L-1', 'L-2'], origin: 'agent', createdAt: at, updatedAt: at } as never);
  db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: ['C-1'] };
}
const snap = (j: Job) => ({ lookName: j.lookId ?? j.id, slots: [], basePhotoIds: ['P-me'], basePhotoPaths: [] });

// ── C1: the Free grant's close is irreversible ──────────────────────────────────────────────────────────

test('C1: after a failed SQLite completion write, PATCH /api/onboarding { complete: false } is 402 and Free admission stays closed', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('c1-free-0001');
  await a.tenant.store.mutate((db) => { db.onboarding = { step: 4 }; db.items.push(item('W-1', 'tees')); });
  const real = usage.completeOnboarding.bind(usage);
  usage.completeOnboarding = () => { throw new Error('SQLITE_IOERR: the ledger write failed'); };
  await assert.rejects(a.call('PATCH', '/api/onboarding', { complete: true }), /SQLITE_IOERR/);
  assert.equal(usage.getPlan('c1-free-0001')!.onboardingCompletedAt, null, 'the wardrobe holds the only record of the close');
  const completedAt = a.tenant.store.read().onboarding!.completedAt;
  assert.ok(completedAt);
  // The reset that would erase that record is refused, and nothing changed.
  await assert.rejects(a.call('PATCH', '/api/onboarding', { complete: false }), isPaywall);
  assert.equal(a.tenant.store.read().onboarding!.completedAt, completedAt, 'completedAt survives the reset attempt');
  assert.equal(a.quota.paywallRequired(a.tenant.store.read()), true);
  await assert.rejects(a.call('POST', '/api/onboarding/bootstrap-capsules', {}), isPaywall, 'Free admission stays closed (402)');
  await assert.rejects(upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments' }), await noisePng(), 'late.png'), isPaywall);
  usage.completeOnboarding = real;

  // An early exit (no completedAt yet) and a ledger-only close are just as final.
  const b = open('c1-free-0002');
  await b.tenant.store.mutate((db) => { db.onboarding = { step: 4, earlyExitedAt: at }; });
  await assert.rejects(b.call('PATCH', '/api/onboarding', { complete: false }), isPaywall);
  assert.equal(b.tenant.store.read().onboarding!.earlyExitedAt, at);
  const c = open('c1-free-0003');
  await c.tenant.store.mutate((db) => { db.onboarding = { step: 4 }; });
  usage.completeOnboarding('c1-free-0003');
  await assert.rejects(c.call('PATCH', '/api/onboarding', { complete: false }), isPaywall, 'the ledger alone says closed');

  // Pro and the local (unmetered) site keep the reset.
  const p = open('c1-pro-00001');
  usage.setPlan('c1-pro-00001', 'pro');
  await p.tenant.store.mutate((db) => { db.onboarding = { step: 4, completedAt: at }; });
  const reopened = await p.call('PATCH', '/api/onboarding', { complete: false });
  assert.equal(reopened.completedAt, undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-c1-local-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  await store.mutate((db) => { db.onboarding = { step: 4, completedAt: at }; });
  const local = await dispatch({ store, projectRoot: dir, drain: () => undefined }, 'PATCH', '/api/onboarding', { complete: false }) as { completedAt?: string };
  assert.equal(local.completedAt, undefined);
});

// ── H1: a photo attached by hand never wakes a starter try-on after the early exit ───────────────────────

test('H1: attaching a saved photo to a piece of a parked starter look after the early exit saves (200) with zero new or replacement jobs', async (t) => {
  const { open } = accounts(t);
  const a = open('h1-free-0001');
  await a.tenant.store.mutate((db) => {
    starterWardrobe(db);
    db.photos.push(photo('P-x'));
    db.jobs.push(job('J-park', { kind: 'tryon', lookId: 'L-1', state: 'needs_data', stateNote: 'Потрібні окремі фото речей: T1.', starter: true, snapshot: snap({ lookId: 'L-1' } as Job) }));
    db.jobs.push(job('J-pk', { kind: 'packshot', itemId: 'T2', lookVersion: 0, state: 'queued', starter: true }));
    db.onboarding!.earlyExitedAt = at;
  });
  const before = a.tenant.store.read().jobs.map((j) => `${j.id}:${j.state}:${j.stateNote ?? ''}`).sort();
  const saved = await a.call('PATCH', '/api/photos/P-x', { attachItemId: 'T1' });
  assert.equal(saved.id, 'P-x', 'the attachment answers 200');
  const after = a.tenant.store.read();
  assert.ok(after.items.find((i) => i.id === 'T1')!.photoIds.includes('P-x'), 'the photo is attached');
  assert.deepEqual(after.jobs.map((j) => `${j.id}:${j.state}:${j.stateNote ?? ''}`).sort(), before, 'no picture, no woken or replacement try-on');
  assert.equal(validateDb(after), null);
});

test('H1: inside a write, an early-exited starter try-on wakes only with the runner\'s signal; an edit\'s wake keeps waiting with its own note', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-h1-trim-'));
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  t.after(() => { usage.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const quota = accountQuota(quotaConfigFromEnv({}), usage, 'h1-trim-001', false);
  const make = () => {
    const db = emptyDb();
    starterWardrobe(db);
    db.onboarding!.earlyExitedAt = at;
    db.jobs.push(job('J-w', { kind: 'tryon', lookId: 'L-1', state: 'needs_data', stateNote: 'Потрібні окремі фото речей: T1.', starter: true }));
    const before = new Map(db.jobs.map((j) => [j.id, { kind: j.kind, state: j.state, lookId: j.lookId, variantId: j.variantId, lookVersion: j.lookVersion, starter: j.starter, stateNote: j.stateNote }] as const));
    db.jobs = [job('J-new', { kind: 'tryon', lookId: 'L-1', state: 'queued', starter: true })];
    return { db, before };
  };
  const edit = make();
  assert.deepEqual(quota.trim(edit.db, edit.before), []);
  const kept = edit.db.jobs.find((j) => j.id === 'J-new')!;
  assert.equal(kept.state, 'needs_data', 'an edit never starts the try-on');
  assert.equal(kept.stateNote, 'Потрібні окремі фото речей: T1.', 'it keeps waiting for what it waited for');
  const runner = make();
  assert.deepEqual(quota.trim(runner.db, runner.before, undefined, { starterWake: true }), []);
  assert.equal(runner.db.jobs.find((j) => j.id === 'J-new')!.state, 'queued', 'the runner\'s own write wakes it');
});

// ── H2: queue-full starter try-ons wake on cancellation, recovery and an idle drain before the setup settles ─

async function queueFullStarter(t: { after: (fn: () => void) => void }, userId: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-h2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  t.after(() => usage.close());
  const quota = accountQuota({ ...quotaConfigFromEnv({}), tryonQueue: 1 }, usage, userId, false);
  const userDir = path.join(dir, 'u');
  const store = meteredStore(createStore(userDir, emptyDb), quota);
  fs.mkdirSync(path.join(userDir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(userDir, 'media', 'me.png'), await noisePng());
  for (const id of ['T1', 'B1', 'S1']) fs.writeFileSync(path.join(userDir, 'media', `P-${id}.png`), await noisePng());
  await store.mutate((db) => {
    starterWardrobe(db);
    for (const id of ['T1', 'B1', 'S1']) {
      db.photos.push(photo(`P-${id}`));
      db.items.find((i) => i.id === id)!.photoIds = [`P-${id}`];
    }
    db.jobs.push(job('J-full', { kind: 'tryon', lookId: 'L-1', state: 'needs_data', stateNote: `${QUEUE_FULL_PREFIX}6 примірки — дочекайся, поки вони будуть готові`, starter: true, snapshot: snap({ lookId: 'L-1' } as Job) }));
  });
  // Queued during the setup, then the person went in early (a write of its own).
  await store.mutate((db) => { db.onboarding!.earlyExitedAt = at; });
  assert.equal(store.read().jobs.length, 1);
  const rendered: string[] = [];
  const engine = {
    label: 'mock',
    imageLabel: 'mock-img',
    json: async (req: { prompt?: string; images?: string[] }) => {
      const crops = [...(req.prompt ?? '').matchAll(/^(\d+)\. .* — photos ([\d, ]+)\./gm)].map((m) => ({ slot: Number(m[1]), image: Number(m[2].split(',')[0].trim()), x: 0.05, y: 0.05, width: 0.9, height: 0.9 }));
      return { reply: { faces: (req.images ?? []).map(() => false), crops } };
    },
    image: async (req: { resultFile: string; packshot?: boolean }) => {
      if (!req.packshot) rendered.push(req.resultFile);
      fs.writeFileSync(req.resultFile, await noisePng(128, 192));
      return { ok: true };
    },
  } as never;
  let closed = 0;
  const runner = createRunner(store, userDir, '/usr/bin/false', { engine, autoTryOn: false, resumeTryOns: () => true, weeklyDelayMs: 60_000, onOnboardingComplete: () => { closed += 1; quota.completeOnboarding(); } });
  t.after(() => runner.stop());
  return { usage, store, runner, rendered, closed: () => closed, userDir, quota };
}

test('H2: one queue-full starter try-on and no active jobs — recover() and drain() wake it, run it, then close the setup', async (t) => {
  const s = await queueFullStarter(t, 'h2-free-0001');
  const waiting = await s.runner.recover();
  assert.equal(waiting, 1, 'recover() woke the parked try-on instead of closing the setup');
  assert.equal(s.store.read().onboarding?.completedAt, undefined);
  assert.equal(s.store.read().jobs.filter((j) => j.lookId === 'L-1' && j.state === 'queued').length, 1);
  await s.runner.drain();
  assert.equal(s.rendered.length, 1, `the woken starter try-on ran: ${JSON.stringify(s.store.read().jobs.map((j) => [j.id, j.state, j.stateNote]))}`);
  assert.ok(s.store.read().results.some((r) => r.lookId === 'L-1'));
  assert.ok(s.store.read().onboarding?.completedAt, 'the setup closed once the try-on settled');
  assert.equal(s.closed(), 1);
  assert.ok(s.usage.getPlan('h2-free-0001')!.onboardingCompletedAt);
});

test('H2: an idle drain (no recover) wakes the parked try-on before settling too', async (t) => {
  const s = await queueFullStarter(t, 'h2-free-0002');
  await s.runner.drain();
  assert.equal(s.rendered.length, 1);
  assert.ok(s.store.read().onboarding?.completedAt);
});

test('H2: DELETE /api/jobs wakes a queue-full starter try-on before checking whether the setup settled, and nudges the runner', async (t) => {
  const { open } = accounts(t);
  const a = open('h2-free-0003');
  let drained = 0;
  const ctx: Ctx = { ...a.ctx, drain: () => { drained += 1; } };
  await a.tenant.store.mutate((db) => {
    starterWardrobe(db);
    // Every piece of L-2 has its picture: the woken try-on can run.
    for (const id of ['T2', 'B1', 'S1']) {
      db.photos.push(photo(`P-${id}`));
      db.items.find((i) => i.id === id)!.photoIds = [`P-${id}`];
    }
    db.jobs.push(job('J-adv', { kind: 'advise', lookVersion: 0, state: 'queued', starter: true }));
    db.jobs.push(job('J-full', { kind: 'tryon', lookId: 'L-2', state: 'needs_data', stateNote: `${QUEUE_FULL_PREFIX}6 примірки — дочекайся, поки вони будуть готові`, starter: true, snapshot: snap({ lookId: 'L-2' } as Job) }));
  });
  await a.tenant.store.mutate((db) => { db.onboarding!.earlyExitedAt = at; });
  assert.equal(a.tenant.store.read().jobs.length, 2);
  await dispatch(ctx, 'DELETE', '/api/jobs/J-adv', {});
  const db = a.tenant.store.read();
  assert.equal(db.onboarding?.completedAt, undefined, 'the setup stays open: its try-on had room to run');
  assert.equal(db.jobs.filter((j) => j.lookId === 'L-2' && j.state === 'queued' && j.starter).length, 1, 'the parked starter try-on is queued');
  assert.equal(drained, 1, 'the runner was nudged');
});

// ── H3: one exclusive claim under the lock, the budget rechecked at claim time ───────────────────────────

test('H3: two runners sharing one store and a limiter(2) that read the same queued job make exactly one provider call', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-claim-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  await store.mutate((db) => { db.jobs.push(job('J-one', { kind: 'storefind', lookVersion: 0, state: 'queued' })); });
  let calls = 0;
  const engine = { label: 'x', imageLabel: 'x', json: async () => { calls += 1; await new Promise((r) => setTimeout(r, 20)); return { reply: null }; }, image: async () => ({ ok: false }) } as never;
  const limiter = createLimiter(2);
  const a = createRunner(store, dir, '/usr/bin/false', { engine, limiter, weeklyDelayMs: 60_000 });
  const b = createRunner(store, dir, '/usr/bin/false', { engine, limiter, weeklyDelayMs: 60_000 });
  t.after(() => { a.stop(); b.stop(); });
  await Promise.all([a.drain(), b.drain()]);
  assert.equal(calls, 1, 'one claim, one provider call');
  assert.equal(store.read().jobs[0].state, 'error', 'the one run finished it');
});

test('H3: the budget running out right before the claim write means zero provider calls; the job keeps waiting', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-claim-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = createStore(dir, emptyDb);
  await base.mutate((db) => { db.jobs.push(job('J-one', { kind: 'storefind', lookVersion: 0, state: 'queued' })); });
  let allowed = true;
  let armed = true;
  // The flip happens as the claim write starts: drain saw the job as startable, the claim does not.
  const store = { ...base, mutate: <T>(fn: (db: DB) => T, o?: object) => { if (armed) { armed = false; allowed = false; } return base.mutate(fn, o); } };
  let calls = 0;
  const engine = { label: 'x', imageLabel: 'x', json: async () => { calls += 1; return { reply: null }; }, image: async () => { calls += 1; return { ok: false }; } } as never;
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, limiter: createLimiter(2), canStart: () => allowed, weeklyDelayMs: 60_000 });
  t.after(() => runner.stop());
  await runner.drain();
  assert.equal(armed, false, 'the claim write ran');
  assert.equal(calls, 0, 'no provider call');
  const j = base.read().jobs[0];
  assert.equal(j.state, 'queued');
  assert.equal(j.startedAt, undefined);
});

test('H3: recover() never puts back a job a runner of this process has claimed and still runs', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-claim-recover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  await store.mutate((db) => { db.jobs.push(job('J-one', { kind: 'storefind', lookVersion: 0, state: 'queued' })); });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  let entered!: () => void;
  const inside = new Promise<void>((r) => { entered = r; });
  const engine = { label: 'x', imageLabel: 'x', json: async () => { calls += 1; entered(); await gate; return { reply: null }; }, image: async () => ({ ok: false }) } as never;
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, weeklyDelayMs: 60_000 });
  t.after(() => runner.stop());
  const draining = runner.drain();
  await inside;
  const j = store.read().jobs[0];
  assert.equal(j.state, 'running');
  assert.ok(j.logPath && j.startedAt, 'claimed with its log and start time in one write');
  const other = createRunner(store, dir, '/usr/bin/false', { engine, weeklyDelayMs: 60_000 });
  t.after(() => other.stop());
  assert.equal(await other.recover(), 0, 'a live claim is not taken back');
  assert.equal(store.read().jobs[0].state, 'running');
  release();
  await draining;
  assert.equal(calls, 1);
});

// ── M1: same-byte worn duplicates and «Розпізнати ще раз» are gated under the lock ───────────────────────

test('M1: a worn photo repeat racing the early exit answers 402 under the lock instead of returning the saved photo', async (t) => {
  const { open } = accounts(t);
  const a = open('m1-free-0001');
  await a.tenant.store.mutate((db) => { starterWardrobe(db); });
  const buf = await noisePng(120, 160);
  const first = await upload(a.ctx, new URLSearchParams({ kind: 'worn' }), buf, 'worn.png');
  assert.ok(first.id);
  await a.tenant.store.mutate((db) => { db.onboarding!.earlyExitedAt = at; });
  // The early check before the lock still sees the setup open (the race); only the recheck under the lock can refuse.
  let calls = 0;
  const raced: Ctx = { ...a.ctx, paywall: () => { calls += 1; if (calls > 1) a.ctx.paywall!(); } };
  await assert.rejects(upload(raced, new URLSearchParams({ kind: 'worn' }), buf, 'worn.png'), isPaywall);
  assert.ok(calls >= 2, 'rechecked under the lock');
});

test('M1: «Розпізнати ще раз» at the starter photo cap or after the early exit is 402 before the photo is unarchived or a job queued', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('m1-free-0002');
  await a.tenant.store.mutate((db) => {
    db.onboarding = { step: 2 };
    db.photos.push(photo('P-a', { archivedAt: at }));
    db.jobs.push(job('J-in', { kind: 'intake', lookVersion: 0, inputPhotoIds: ['P-a'], state: 'done' }));
  });
  usage.addOnboardingUsage('m1-free-0002', 'starterPhotos', STARTER_GRANT_CAPS.starterPhotos);
  await assert.rejects(a.call('POST', '/api/photos/P-a/reanalyze', {}), (e) => (e as HttpError).status === 402 && (e as { details?: { bucket?: string } }).details?.bucket === 'starterPhotos');
  let db = a.tenant.store.read();
  assert.equal(db.photos.find((p) => p.id === 'P-a')!.archivedAt, at, 'still archived');
  assert.equal(db.jobs.length, 1, 'no recognition queued');

  const b = open('m1-free-0003');
  await b.tenant.store.mutate((d) => {
    d.onboarding = { step: 4, earlyExitedAt: at };
    d.photos.push(photo('P-b', { archivedAt: at }));
  });
  await assert.rejects(b.call('POST', '/api/photos/P-b/reanalyze', {}), isPaywall);
  db = b.tenant.store.read();
  assert.equal(db.photos.find((p) => p.id === 'P-b')!.archivedAt, at);
  assert.equal(db.jobs.length, 0);

  // Within the cap it still works, and the recognition is starter work.
  const c = open('m1-free-0004');
  await c.tenant.store.mutate((d) => { d.onboarding = { step: 2 }; d.photos.push(photo('P-c', { archivedAt: at })); });
  const queued = await c.call('POST', '/api/photos/P-c/reanalyze', {});
  assert.equal(queued.kind, 'intake');
  assert.equal(c.tenant.store.read().photos.find((p) => p.id === 'P-c')!.archivedAt, undefined);
});

// ── M2: pending starter charges live with the wardrobe until the ledger receipts them ────────────────────

test('M2: with SQLite receipt writes failing, the cap of 2 proposals holds; deleting a job keeps its pending charge until reconciled', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('m2-free-0001');
  await a.tenant.store.mutate((db) => { db.onboarding = { step: 4 }; db.items.push(item('W-1', 'tees'), item('W-2', 'trousers')); });
  const real = usage.chargeOnboarding.bind(usage);
  usage.chargeOnboarding = () => { throw new Error('SQLITE_BUSY: receipt write failed'); };
  const finish = (id: string) => a.tenant.store.mutate((db) => { db.jobs.find((j) => j.id === id)!.state = 'done'; });
  const one = await a.call('POST', '/api/onboarding/bootstrap-capsules', {});
  await finish(one.id);
  const two = await a.call('POST', '/api/onboarding/bootstrap-capsules', {});
  await finish(two.id);
  assert.deepEqual(a.tenant.store.read().onboarding!.pendingCharges!.map((c) => [c.jobId, c.bucket]).sort(), [[one.id, 'capsuleBootstrap'], [two.id, 'capsuleBootstrap']].sort());
  assert.equal(usage.onboardingCounts('m2-free-0001').capsuleBootstrap, 0, 'the ledger has nothing');
  await assert.rejects(a.call('POST', '/api/onboarding/bootstrap-capsules', {}), (e) => (e as HttpError).status === 402, 'a third proposal is refused');
  assert.equal(a.tenant.store.read().jobs.filter((j) => j.kind === 'capsule_bootstrap').length, 2);
  assert.equal(a.quota.onboardingGrant(a.tenant.store.read())!.remaining.capsuleBootstrap, 0, 'the session counts the pending charges');
  // Deleting a charged job never erases its charge.
  await a.call('DELETE', `/api/jobs/${one.id}`);
  assert.equal(a.tenant.store.read().onboarding!.pendingCharges!.length, 2);
  await assert.rejects(a.call('POST', '/api/onboarding/bootstrap-capsules', {}), (e) => (e as HttpError).status === 402);
  // The ledger works again: the next write receipts both (once) and clears them from the wardrobe.
  usage.chargeOnboarding = real;
  await a.tenant.store.mutate(() => undefined);
  assert.equal(a.tenant.store.read().onboarding!.pendingCharges, undefined);
  assert.equal(usage.onboardingCounts('m2-free-0001').capsuleBootstrap, 2);
  assert.ok(usage.chargeReceipts('m2-free-0001').has(`${one.id}|capsuleBootstrap`));
  await a.tenant.store.mutate(() => undefined);
  assert.equal(usage.onboardingCounts('m2-free-0001').capsuleBootstrap, 2, 'idempotent replay');
  await assert.rejects(a.call('POST', '/api/onboarding/bootstrap-capsules', {}), (e) => (e as HttpError).status === 402);
  // The browser never sees them.
  await a.tenant.store.mutate((db) => { db.onboarding!.pendingCharges = [{ jobId: 'J-x', bucket: 'starterTryon', amount: 1 }]; });
  assert.equal((stateView(a.tenant.store.read()).onboarding as { pendingCharges?: unknown }).pendingCharges, undefined);
});

test('M2: the schema validates pending charges; receipts and their lookup are keyed by (user, job, bucket)', (t) => {
  const db = emptyDb();
  db.onboarding = { pendingCharges: [{ jobId: 'J-1', bucket: 'starterTryon', amount: 1 }] };
  assert.equal(validateDb(db), null);
  db.onboarding.pendingCharges = [{ jobId: 'J-1', bucket: 'nope' as never, amount: 1 }];
  assert.match(validateDb(db) ?? '', /списання/);
  db.onboarding.pendingCharges = [{ jobId: '', bucket: 'starterTryon', amount: 0 }];
  assert.match(validateDb(db) ?? '', /списання/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-m2-ledger-'));
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  t.after(() => { usage.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(usage.chargeOnboarding('u-m2', 'J-1', 'identity'), true);
  assert.equal(usage.chargeOnboarding('u-m2', 'J-1', 'identity'), false, 'a replay changes nothing');
  assert.equal(usage.chargeOnboarding('u-m2', 'J-1', 'identityRedo'), true, 'the same job in another bucket is its own receipt');
  assert.deepEqual([...usage.chargeReceipts('u-m2')].sort(), ['J-1|identity', 'J-1|identityRedo']);
});

// ── M3: one visibility and identity rule, one stage classifier ───────────────────────────────────────────

function m3Db() {
  const db = emptyDb();
  starterWardrobe(db);
  db.jobs.push(job('J-l1', { kind: 'tryon', lookId: 'L-1', state: 'done', starter: true, snapshot: snap({ lookId: 'L-1' } as Job) }));
  db.results.push({ id: 'R-1', jobId: 'J-l1', lookId: 'L-1', lookVersion: 1, imagePath: 'media/r1.png', tool: 'x', model: 'x', prompt: '', sources: [], usedItemPhotos: true, review: 'accepted', favorite: false, createdAt: at } as never);
  db.jobs.push(job('J-l2', { kind: 'tryon', lookId: 'L-2', state: 'running', starter: true, snapshot: snap({ lookId: 'L-2' } as Job) }));
  return db;
}

test('M3: a hidden (disliked) look never counts toward the starter try-ons or the early exit', () => {
  const db = m3Db();
  assert.deepEqual(starterTryonProgress(db), { ready: 1, total: 2 });
  assert.equal(canEnterWardrobeEarly(db), true);
  // A new looks array, as every saved state is (the hidden-look cache is per array).
  // L-2 is one piece from L-1 (a near copy hides with it) unless it is liked.
  db.looks = db.looks.map((l) => (l.id === 'L-1' ? { ...l, disliked: true } : { ...l, favorite: true }));
  assert.deepEqual(starterTryonProgress(db), { ready: 0, total: 1 }, 'the hidden look leaves the count');
  assert.equal(canEnterWardrobeEarly(db), false, 'its picture never unlocks the early exit');
});

test('M3: an accepted picture of an earlier identity is stale and never unlocks the early exit', () => {
  const db = m3Db();
  db.photos.push(photo('P-new', { kind: 'base', path: 'media/new.png' }));
  db.profile.basePhotoIds = ['P-new'];
  assert.equal(db.results[0].review, 'accepted');
  assert.deepEqual(starterTryonProgress(db), { ready: 0, total: 2 });
  assert.equal(canEnterWardrobeEarly(db), false);
});

test('M3: starterPendingStage names identity, photos, try-ons and ratings by one rule for Step 4 and Home', () => {
  const db = emptyDb();
  starterWardrobe(db);
  db.jobs.push(job('J-id', { kind: 'identity_prep', lookVersion: 0, state: 'running' }));
  db.jobs.push(job('J-in', { kind: 'intake', lookVersion: 0, state: 'queued' }));
  db.jobs.push(job('J-t', { kind: 'tryon', lookId: 'L-1', state: 'queued', starter: true }));
  db.jobs.push(job('J-adv', { kind: 'advise', lookVersion: 0, state: 'queued', starter: true }));
  assert.equal(starterPendingStage(db), 'identity', 'never classified as ratings');
  db.jobs = db.jobs.filter((j) => j.id !== 'J-id');
  assert.equal(starterPendingStage(db), 'photos');
  db.jobs = db.jobs.filter((j) => j.id !== 'J-in');
  assert.equal(starterPendingStage(db), 'tryons');
  db.jobs = db.jobs.filter((j) => j.id !== 'J-t');
  assert.equal(starterPendingStage(db), 'ratings', 'only the ratings remain: never «try-ons finishing»');
  db.jobs = [];
  assert.equal(starterPendingStage(db), null);
  // Home uses the same classifier once the person went in early.
  db.jobs.push(job('J-id2', { kind: 'identity_prep', lookVersion: 0, state: 'queued' }));
  assert.equal(starterStage(db), null, 'Home shows nothing before the early exit');
  db.onboarding!.earlyExitedAt = at;
  assert.equal(starterStage(db), 'identity');
  const setup = fs.readFileSync(path.join(APP, 'src', 'pages', 'Setup.tsx'), 'utf8');
  const home = fs.readFileSync(path.join(APP, 'src', 'pages', 'Home.tsx'), 'utf8');
  assert.match(setup, /const stage = starterPendingStage\(db\);/);
  assert.match(setup, /stage === 'ratings' \? t\('Стартові оцінки добіжать у фоні'\)/);
  assert.match(home, /db\.onboarding\?\.earlyExitedAt \? starterPendingStage\(db\) : null/);
  assert.match(home, /stage === 'identity'\s*\? t\('Готуємо опору зовнішності…'\)/);
  const flow = fs.readFileSync(path.join(APP, '..', 'scripts', 'e2e', 'flow.ts'), 'utf8');
  assert.match(flow, /el\.getBoundingClientRect\(\)\.top \+ window\.scrollY\);/, 'unrounded tile position');
  assert.doesNotMatch(flow, /Math\.round\(el\.getBoundingClientRect\(\)\.top/);
  assert.match(flow, /Math\.abs\(topWith - topWithout\) > 0\.5/);
});

// ── M4: strict head bounds on Linux, head-landmark agreement in Swift ───────────────────────────────────

test('M4: the Linux fallback crops only with a found person and a finite head bottom; Swift matches the face to a pose by its head landmarks', async (t) => {
  const { prepareBodyCrop } = await import('./identity-prep.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-m4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'body.png');
  fs.writeFileSync(source, await sharp({ create: { width: 200, height: 420, channels: 3, background: '#8899aa' } }).png().toBuffer());
  const crop = (answer: unknown) => prepareBodyCrop({ sourceAbs: source, destAbs: path.join(dir, 'out', 'body.png'), jobDir: dir, preferSharp: true, locateHead: async () => answer as never, faceCheck: async () => [false] });
  for (const bad of [{ hasPerson: true }, { hasPerson: true, headBottom: null }, { hasPerson: true, headBottom: '0.2' }, { hasPerson: true, headBottom: Number.NaN }, { hasPerson: 'yes', headBottom: 0.2 }, undefined]) {
    await assert.rejects(crop(bad), (e) => e instanceof IdentityPrepError && /не видно людину/.test(e.message), JSON.stringify(bad));
    assert.equal(fs.existsSync(path.join(dir, 'out', 'body.png')), false, 'nothing cropped by guess');
  }
  assert.deepEqual(await crop({ hasPerson: true, headBottom: 0.2 }), { fullBody: undefined });
  assert.deepEqual(await crop({ hasPerson: true, headBottom: 0.2, fullBody: false }), { fullBody: false });

  const swift = fs.readFileSync(path.join(APP, 'server', 'garment-imaging.swift'), 'utf8');
  assert.match(swift, /let headJoints: \[VNHumanBodyPoseObservation\.JointName\] = \[\.nose, \.leftEye, \.rightEye, \.leftEar, \.rightEar, \.neck\]/);
  assert.match(swift, /func headAgreement\(_ pose: VNHumanBodyPoseObservation, face: CGRect\) -> Int/);
  assert.match(swift, /guard let best = scored\.first else \{ return \.ambiguous \}/, 'no head on the face: ambiguous');
  assert.match(swift, /if scored\.count > 1 && scored\[1\]\.1 == best\.1 \{ return \.ambiguous \}/, 'a tie: ambiguous');
  assert.match(swift, /case \.ambiguous:\s*fullBody = nil/);
  assert.doesNotMatch(swift, /reduce\(0, \+\) \/ Double/, 'no mean-X matching across the whole body');

  // Real photos (the local persona datasets, when present) and a two-person composite through the Swift tool itself.
  const ds = path.join(APP, '..', '.local', 'e2e-datasets', 'p01-men-smart-casual', 'identity');
  const other = path.join(APP, '..', '.local', 'e2e-datasets', 'p02-women-minimal', 'identity', 'body.jpg');
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/swift') || !fs.existsSync(path.join(ds, 'body.jpg')) || !fs.existsSync(other)) return;
  const { execFileSync } = await import('node:child_process');
  const run = (name: string, file: string) => {
    const input = path.join(dir, `${name}.json`);
    fs.writeFileSync(input, JSON.stringify({ source: file, destination: path.join(dir, `${name}-out.png`) }));
    return JSON.parse(execFileSync('/usr/bin/swift', [path.join(APP, 'server', 'garment-imaging.swift'), 'bodycrop', input], { encoding: 'utf8', timeout: 180_000 })) as { ok: boolean; fullBody: boolean | null };
  };
  const standing = run('standing', path.join(ds, 'body.jpg'));
  assert.deepEqual([standing.ok, standing.fullBody], [true, true], 'a real standing photo is full length');
  const face = run('face', path.join(ds, 'face.jpg'));
  assert.deepEqual([face.ok, face.fullBody], [true, false], 'a face photo is not');
  // The person under the biggest face is cut at the waist; a small full-length person stands beside them.
  const big = await sharp(path.join(ds, 'body.jpg')).rotate().toBuffer({ resolveWithObject: true });
  const upper = await sharp(big.data).extract({ left: 0, top: 0, width: big.info.width, height: Math.round(big.info.height * 0.45) }).resize({ height: 1400 }).toBuffer({ resolveWithObject: true });
  const small = await sharp(other).rotate().resize({ height: 1400 }).toBuffer({ resolveWithObject: true });
  const mixed = path.join(dir, 'mixed.jpg');
  fs.writeFileSync(mixed, await sharp({ create: { width: upper.info.width + small.info.width, height: 1400, channels: 3, background: '#eeeeee' } }).composite([{ input: small.data, left: 0, top: 0 }, { input: upper.data, left: small.info.width, top: 0 }]).jpeg().toBuffer());
  const two = run('mixed', mixed);
  assert.equal(two.fullBody, false, 'the face\'s own pose decides, not the full-length neighbour');
});

// ── L1: one public projection; errors localised by where they came from ─────────────────────────────────

test('L1: publicOnboarding strips the worker note and pending charges in the state and in PATCH /api/onboarding', async (t) => {
  const state = { step: 4 as const, identityDraft: { notes: 'Visible deviations: exact facial fidelity unverified.' } as never, pendingCharges: [{ jobId: 'J-1', bucket: 'starterTryon' as const, amount: 1 }] };
  const pub = publicOnboarding(state) as Record<string, unknown>;
  assert.equal(pub.pendingCharges, undefined);
  assert.equal((pub.identityDraft as { notes?: string }).notes, undefined);
  assert.ok(state.pendingCharges.length && (state.identityDraft as { notes?: string }).notes, 'the data keeps both');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-l1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  await store.mutate((db) => {
    db.photos.push(photo('P-f', { kind: 'base' }), photo('P-b', { kind: 'base' }));
    db.onboarding = { step: 1, pendingCharges: [{ jobId: 'J-1', bucket: 'starterTryon', amount: 1 }] };
  });
  const ctx: Ctx = { store, projectRoot: dir, drain: () => undefined };
  const answer = await dispatch(ctx, 'PATCH', '/api/onboarding', { step: 2 }) as Record<string, unknown>;
  assert.equal(answer.step, 2);
  assert.equal(answer.pendingCharges, undefined, 'the PATCH answer uses the same projection');
  assert.doesNotMatch(JSON.stringify(stateView(store.read())), /pendingCharges/);
  const routes = fs.readFileSync(path.join(APP, 'server', 'routes.ts'), 'utf8');
  assert.match(routes, /return publicOnboarding\(out\.state\);/);
});

test('L1: identity errors are localised by their source — our own checks pass, any provider text (even Ukrainian) maps to a fixed line', () => {
  assert.equal(identityPrepError(new IdentityPrepError('Фото занадто мале для опори статури')), 'Фото занадто мале для опори статури');
  assert.equal(identityPrepError('Помилка постачальника: req_42 відхилено'), 'Не вдалося підготувати опору — спробуй ще раз або вибери інше фото', 'a Ukrainian provider string is still provider text');
  assert.equal(identityPrepError(new Error('Помилка: ліміт')), 'Не вдалося підготувати опору — спробуй ще раз або вибери інше фото');
  assert.equal(identityPrepError(new Error('503 Service Unavailable')), 'Сервіс зображень тимчасово недоступний — спробуй ще раз за хвилину');
  assert.equal(identityPrepError(undefined), 'Не вдалося підготувати опору — спробуй ще раз або вибери інше фото');
  const runner = fs.readFileSync(path.join(APP, 'server', 'runner.ts'), 'utf8');
  assert.doesNotMatch(runner, /\[А-Яа-яІіЇїЄєҐґ\]/, 'no Cyrillic sniffing');
});

// ── L2: one monotonic Step 2 bar, a reserved status height on phones ────────────────────────────────────

test('L2: Step 2 runs one monotonic 0–100 % bar across sending (0–15), recognition (15–55) and pictures (55–100); the status keeps its room on phones', () => {
  const setup = fs.readFileSync(path.join(APP, 'src', 'pages', 'Setup.tsx'), 'utf8');
  assert.match(setup, /const raw = sending \? 0\.15 \* \(sending\.sent \/ Math\.max\(1, sending\.total\)\) : 0\.15 \+ 0\.4 \* intakeShare \+ 0\.45 \* pictureShare;/);
  assert.match(setup, /else peak\.current = Math\.max\(peak\.current, raw\);/);
  assert.equal((setup.match(/data-testid="upload-progress"/g) ?? []).length, 1, 'one bar, never swapped for another');
  assert.doesNotMatch(setup, /sending\.sent \/ Math\.max\(1, sending\.total\)\) \* 100/, 'no separate 0–100 % sending bar');
  // The same formula, replayed: never backwards at the handoff from sending to recognition.
  const steps = [
    { sending: { sent: 0, total: 4 } }, { sending: { sent: 2, total: 4 } }, { sending: { sent: 4, total: 4 } },
    { intake: 0, pictures: 0 }, { intake: 0.5, pictures: 0 }, { intake: 1, pictures: 0 }, { intake: 1, pictures: 0.5 }, { intake: 1, pictures: 1 },
  ];
  let peak = 0;
  const seen: number[] = [];
  for (const s of steps) {
    const raw = 'sending' in s ? 0.15 * (s.sending!.sent / s.sending!.total) : 0.15 + 0.4 * s.intake! + 0.45 * s.pictures!;
    peak = 'sending' in s && s.sending!.sent === 0 ? 0 : Math.max(peak, raw);
    seen.push(Math.round(peak * 100));
  }
  assert.deepEqual(seen, [0, 8, 15, 15, 35, 55, 78, 100]);
  const css = fs.readFileSync(path.join(APP, 'src', 'styles.css'), 'utf8');
  assert.match(css, /@media \(max-width: 820px\) \{ \.setup-status \{ line-height: 1\.45; min-height: calc\(2 \* 1\.45em\); \} \}/);
  assert.match(css, /@media \(max-width: 420px\) \{ \.setup-status \{ min-height: calc\(3 \* 1\.45em\); \} \}/);
  assert.match(setup, /await refresh\(\);/, 'partial upload refreshes before clearing sending');
  assert.match(setup, /\(sending \|\| running\.length > 0 \|\| recognised\.total > 0 \|\| pictured\.total > 0\)/, 'packshot-only queue stays mounted');
});

// ── Pass 3 adversarial re-check fixes ───────────────────────────────────────────────────────────────────

test('Pass 3 H3: a losing contender seeing a live claim never clears the winner claim so recover() leaves the running job alone', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-p3-h3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  await store.mutate((db) => {
    db.items.push(item('W-1', 'tees'));
    db.jobs.push(job('J-1', { kind: 'advise', state: 'queued', lookVersion: 0 }));
  });
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const engine = {
    label: 'stub',
    imageLabel: 'stub-img',
    json: async () => {
      calls += 1;
      await gate;
      return { reply: { status: 'done', reason: '', items: [], looks: [], newLooks: [], newCapsules: [], newNeeds: [], coveredNeeds: [] } };
    },
    image: async () => ({ ok: true }),
  } as never;
  const limiter = createLimiter(2);
  const r1 = createRunner(store, dir, '/usr/bin/false', { engine, limiter });
  const r2 = createRunner(store, dir, '/usr/bin/false', { engine, limiter });
  const d1 = r1.drain();
  // Wait for r1 to claim J-1 and enter engine.json.
  while (calls < 1) await new Promise((r) => setTimeout(r, 10));
  // r2 contends on J-1 (sees liveClaims hit) and exits; it MUST NOT delete r1's live claim.
  await r2.drain();
  // recover() must see r1's live claim still intact and requeue 0 jobs.
  assert.equal(await r2.recover(), 0, 'live claim survived contender exit');
  assert.equal(calls, 1, 'still only 1 provider call while first is held');
  release();
  await d1;
  assert.equal(calls, 1);
  assert.equal(store.read().jobs.find((j) => j.id === 'J-1')?.state, 'done');
});

test('Pass 3 C1/M1: owner-only mode keeps Free closure and worn-duplicate 402 guards for existing signed-in accounts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-p3-owneronly-'));
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', aiOwnerOnly: true, quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => {
    tenants.stopAll();
    usage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const tenant = tenants.forUser('u-owneronly', false, false);
  tenant.runner.stop();
  const ctx: Ctx = { ...tenant.ctx, drain: () => undefined };
  const buf = await noisePng();
  await upload(ctx, new URLSearchParams({ kind: 'worn' }), buf, 'worn.png');
  // Simulate wardrobe-only completedAt (as after a failed SQLite ledger write).
  await tenant.store.mutate((db) => {
    db.onboarding = { step: 4, completedAt: at };
  });
  await assert.rejects(() => dispatch(ctx, 'PATCH', '/api/onboarding', { complete: false }), isPaywall);
  assert.ok(tenant.store.read().onboarding?.completedAt, 'completedAt survived reset attempt');
  await assert.rejects(() => upload(ctx, new URLSearchParams({ kind: 'worn' }), buf, 'worn.png'), isPaywall);
});

test('Pass 3 H2: a queue-full parked starter try-on for a hidden/disliked look does not block onboarding closure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-p3-h2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  const hiddenLook = { ...look('L-hidden', slotsOf({})), disliked: true };
  const parked = job('J-parked', { kind: 'tryon', lookId: 'L-hidden', state: 'needs_data', starter: true, stateNote: `${QUEUE_FULL_PREFIX}6 примірки` });
  await store.mutate((db) => {
    db.capsules.push({ id: 'C-1', rev: 1, name: 'Cap', season: 'all', description: '', situations: [], lookIds: ['L-hidden'], favorite: false, origin: 'agent', createdAt: at, updatedAt: at });
    db.looks.push(hiddenLook);
    db.jobs.push(parked);
    db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: ['C-1'], earlyExitedAt: at };
  });
  const db0 = store.read();
  assert.equal(starterTryonParked(db0, parked), false, 'hidden look try-on is not waiting');
  assert.equal(starterActivationPending(db0), false, 'onboarding can settle');
  let closed = 0;
  const runner = createRunner(store, dir, '/usr/bin/false', { onOnboardingComplete: () => { closed += 1; } });
  await runner.recover();
  await runner.drain();
  assert.ok(store.read().onboarding?.completedAt, 'completedAt stamped');
  assert.equal(closed, 1);
});

test('Pass 3 M4: Linux body crop rejects finite out-of-range headBottom (-0.01 and 1.2) instead of guessing 22%', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-p3-m4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const src = path.join(dir, 'blank.png');
  fs.writeFileSync(src, await noisePng(200, 400));
  for (const bad of [-0.01, 1.2, 0.66]) {
    const dest = path.join(dir, `out-${bad}.png`);
    await assert.rejects(
      () => prepareBodyCrop({ sourceAbs: src, destAbs: dest, jobDir: dir, preferSharp: true, locateHead: async () => ({ hasPerson: true, headBottom: bad, fullBody: true }), faceCheck: async () => [false] }),
      (e: unknown) => e instanceof IdentityPrepError,
      `headBottom=${bad} must be rejected`,
    );
    assert.equal(fs.existsSync(dest), false);
  }
});

test('Pass 3 L1/M3/M5: stateView sanitizes legacy raw identity_prep errors; Home hides setup chip on earlyExitedAt; touch sweep covers text inputs', () => {
  const db = emptyDb();
  db.jobs.push(
    job('J-legacy', { kind: 'identity_prep', state: 'error', stateNote: 'OpenAI 500: raw internal provider failure' }),
    job('J-own', { kind: 'identity_prep', state: 'error', stateNote: 'Фото занадто мале для опори статури' }),
  );
  const view = stateView(db);
  assert.equal(view.jobs.find((j) => j.id === 'J-legacy')?.stateNote, 'Не вдалося підготувати опору — спробуй ще раз або вибери інше фото');
  assert.equal(view.jobs.find((j) => j.id === 'J-own')?.stateNote, 'Фото занадто мале для опори статури');
  const home = fs.readFileSync(path.join(APP, 'src', 'pages', 'Home.tsx'), 'utf8');
  assert.match(home, /const needsSetup = !db\.onboarding\?\.completedAt && !db\.onboarding\?\.earlyExitedAt/);
  const assertions = fs.readFileSync(path.join(APP, '..', 'scripts', 'e2e', 'assertions.ts'), 'utf8');
  assert.match(assertions, /input:not\(\[type="hidden"\]\), textarea/);
  const css = fs.readFileSync(path.join(APP, 'src', 'styles.css'), 'utf8');
  assert.match(css, /\.setup-draft-name \{ min-height: 44px; \}/);
});

test('Live-gate fix: prepareGarmentCrops falls back to face-verified studio packshot when real photo cannot be cropped face-free', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-packshot-fb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mediaDir = path.join(dir, 'media', 'tryon-references', 'J-1');
  const jobDir = path.join(dir, 'jobs', 'J-1');
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  fs.mkdirSync(jobDir, { recursive: true });
  const worn = path.join(dir, 'media', 'worn.png');
  const pack = path.join(dir, 'media', 'packshot.png');
  fs.writeFileSync(worn, await noisePng(200, 200));
  fs.writeFileSync(pack, await noisePng(200, 200));
  const slot = {
    slot: 'accessories' as const,
    kind: 'item' as const,
    id: 'W-earrings',
    title: 'Сріблясті сережки',
    description: '',
    owned: true,
    photoPaths: [] as string[],
    originalPhotoPaths: ['media/worn.png'],
  };
  // 1. Real photo locates no face-free crop (earrings sit inside the face box): fallback packshot rescues the try-on.
  const out = await prepareGarmentCrops({
    slots: [slot],
    projectRoot: dir,
    mediaDir,
    jobDir,
    resolve: (p) => path.join(dir, p),
    locate: async () => ({ crops: [] }),
    faceCheck: async (files) => files.map(() => false),
    fallbackPhoto: (s) => (s.id === 'W-earrings' ? 'media/packshot.png' : undefined),
  });
  assert.deepEqual(out.missing, []);
  assert.equal(out.slots[0].photoPaths.length, 1);
  assert.equal(out.crops[0]?.source.path, 'media/packshot.png');
  assert.equal(out.slots[0].photoHashes?.length, 2, 'fallback crop and source are both SHA-256 hashed');

  // 2. Linux sharpImaging crop gate still rejects any fallback crop when faceCheck reports a face.
  const rejectedDest = path.join(mediaDir, 'rejected.png');
  const rejected = await sharpImaging('crop', [{ key: 0, source: pack, destination: rejectedDest, box: { x: 0, y: 0, width: 1, height: 1 } }], async () => [true]);
  assert.deepEqual(rejected, []);
  assert.equal(fs.existsSync(rejectedDest), false);
});

test('Live-gate fix: hardened packshot/tryon prompt clauses and face-check chin coverage', () => {
  assert.match(FACE_CHECK_PROMPT, /chin,\s*jaw/i);
  const topPrompt = buildPackshotPrompt(job('J-top', { kind: 'packshot', snapshot: { lookName: 'Білий топ', slots: [{ slot: 'top', kind: 'item', id: 'W-1', title: 'Білий топ', description: '', owned: true, photoPaths: ['a.png'] }], basePhotoIds: [], basePhotoPaths: [] } }), '/tmp/out.png');
  assert.match(topPrompt, /sleeveless.*strictly sleeveless.*never add sleeves/i);
  const bottomPrompt = buildPackshotPrompt(job('J-bot', { kind: 'packshot', snapshot: { lookName: 'Штани', slots: [{ slot: 'bottom', kind: 'item', id: 'W-2', title: 'Штани', description: '', owned: true, photoPaths: ['b.png'] }], basePhotoIds: [], basePhotoPaths: [] } }), '/tmp/out.png');
  assert.match(bottomPrompt, /smooth flat waistband stays smooth and flat/i);
  const shoePrompt = buildPackshotPrompt(job('J-sh', { kind: 'packshot', snapshot: { lookName: 'Шльопанці', slots: [{ slot: 'shoes', kind: 'item', id: 'W-3', title: 'Шльопанці', description: '', owned: true, photoPaths: ['c.png'] }], basePhotoIds: [], basePhotoPaths: [] } }), '/tmp/out.png');
  assert.match(shoePrompt, /puffy bows stay puffy/i);
  const tryonPrompt = buildPrompt(job('J-try', { snapshot: { lookName: 'Образ', slots: [{ slot: 'layer', kind: 'item', id: 'W-4', title: 'Куртка', description: '', owned: true, photoPaths: ['d.png'] }], basePhotoIds: ['P-1'], basePhotoPaths: ['face.png', 'body.png'] } }), '/tmp/out.png');
  assert.match(tryonPrompt, /omit tiny unreadable text inside small crests/i);
});
