// Regression tests for the adversarial review of the free starter grant and the Capsula Pro paywall (29.11):
// one block per finding. The E2E agent's own findings (5, 6, 7, 9) are in e2e-agent.test.ts and variants-review.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { STARTER_GRANT_CAPS, SUBSCRIPTION_REQUIRED, accountQuota, createUsage, grandfatherExistingAccounts, quotaConfigFromEnv } from './quota.ts';
import { createTenants, emptyDb } from './tenants.ts';
import { createJob, dispatch, upload, type Ctx } from './routes.ts';
import { HttpError } from './store.ts';
import { applyStarterLooks } from './onboarding.ts';
import { renderableSlots } from './runner.ts';
import { starterActivationPending } from '../src/starter-activation.ts';
import { setLanguage, t as tr } from '../src/i18n.ts';
import type { DB, Item, Job, Look, Slots } from './schema.ts';
import { emptySlots, validateDb } from './schema.ts';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = '2026-11-29T00:00:00.000Z';
const ref = (id: string) => ({ kind: 'item' as const, id });
const slotsOf = (s: Partial<Slots>): Slots => ({ ...emptySlots(), ...s });

let seed = 1;
const noisePng = (w = 96, h = 96) => {
  const raw = Buffer.alloc(w * h * 3);
  let x = (seed += 7919);
  for (let i = 0; i < raw.length; i++) raw[i] = (x = (x * 1103515245 + 12345) >>> 0) >>> 24;
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
};

const isPaywall = (bucket?: string) => (e: unknown) => {
  const err = e as HttpError;
  const details = err.details as { paywall?: boolean; bucket?: string } | undefined;
  return err.status === 402 && err.message === SUBSCRIPTION_REQUIRED && details?.paywall === true && (bucket === undefined || details.bucket === bucket);
};

/** Accounts mode with plans: a temp data folder, its ledger and tenants (runners stopped, drains counted). */
function accounts(t: { after: (fn: () => void) => void }, prepare?: (dir: string) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-review-'));
  prepare?.(dir);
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
    let drains = 0;
    const ctx: Ctx = { ...tenant.ctx, drain: () => void drains++ };
    const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx, method, p, body) as Promise<any>;
    return { tenant, ctx, call, drains: () => drains, quota: tenant.quota! };
  };
  return { dir, usage, tenants, open };
}

const item = (id: string, category: Item['category'], extra: Partial<Item> = {}): Item =>
  ({ id, rev: 1, category, title: id, status: 'confirmed', photoIds: [], origin: 'candidate', history: [], createdAt: at, updatedAt: at, ...extra }) as Item;
const look = (id: string, slots: Slots): Look =>
  ({ id, rev: 1, capsuleId: 'C-1', name: id, slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at }) as Look;
const job = (id: string, extra: Partial<Job>): Job =>
  ({ id, lookVersion: 1, snapshot: { lookName: id, slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'done', origin: 'site', createdAt: at, ...extra }) as Job;

/** Eight tops on one bottom and shoes (eight separate looks), seven pieces that already have a catalogue picture. */
function wardrobe(db: DB) {
  // A base photo, so try-ons are not paused for want of a person to dress.
  db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as DB['photos'][number]);
  db.profile.basePhotoIds = ['P-me'];
  db.needs.push({ id: 'N-x', rev: 1, title: 'Navy blazer', category: 'outerwear', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'agent', createdAt: at, updatedAt: at } as DB['needs'][number]);
  for (let i = 1; i <= 8; i++) db.items.push(item(`T${i}`, 'tees'));
  db.items.push(item('B1', 'trousers'), item('S1', 'shoes'));
  for (let i = 1; i <= 7; i++) {
    db.photos.push({ id: `P-pk${i}`, kind: 'packshot', path: `media/pk${i}.png`, originalName: `pk${i}.png`, source: 'generated', createdAt: at } as DB['photos'][number]);
    db.items.push(item(`I${i}`, 'shirts', { packshotId: `P-pk${i}` }));
  }
  db.looks.push(...Array.from({ length: 8 }, (_, i) => look(`L${i + 1}`, slotsOf({ top: [ref(`T${i + 1}`)], bottom: [ref('B1')], shoes: [ref('S1')] }))));
  db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: db.looks.map((l) => l.id), origin: 'owner', createdAt: at, updatedAt: at } as DB['capsules'][number]);
}

// ── 1 (Critical). No self-promotion to `pro`: plans are never inferred at request time ──
test('review 1: a brand-new account that adds a piece by hand first stays free; only wardrobes on disk before boot are grandfathered', async (t) => {
  const legacy = 'legacy-account-01';
  const quiet = 'empty-account-01';
  const { dir, usage, open, tenants } = accounts(t, (d) => {
    for (const [id, items] of [[legacy, 1], [quiet, 0]] as const) {
      fs.mkdirSync(path.join(d, 'users', id), { recursive: true });
      const db = emptyDb();
      if (items) db.items.push(item('W-old', 'shirts'));
      fs.writeFileSync(path.join(d, 'users', id, 'db.json'), JSON.stringify(db));
    }
  });
  // At boot: the wardrobe in use is `pro`, the empty one has no plan yet.
  assert.equal(usage.getPlan(legacy)?.plan, 'pro');
  assert.equal(usage.getPlan(quiet), null);

  // A new sign-in: its folder is created with a `free` row before anything is written.
  const fresh = open('fresh-account-01');
  assert.equal(usage.getPlan('fresh-account-01')?.plan, 'free');
  // The first request adds a piece by hand (no quota call at all), then the account is looked at.
  await fresh.call('POST', '/api/items', { title: 'Oxford', category: 'shirts' });
  assert.equal(fresh.quota.status(fresh.tenant.store.read()).plan, 'free', 'never self-upgraded to pro');
  assert.equal(fresh.quota.paywallRequired(fresh.tenant.store.read()), false);
  assert.equal(fresh.quota.onboardingGrant(fresh.tenant.store.read())!.active, true);

  // The account with no row and a wardrobe now in use is still free at request time.
  const unseen = accountQuota(quotaConfigFromEnv({}), usage, 'unseen-account-01', false);
  assert.equal(unseen.plan(), 'free');
  // A restart runs the migration again: accounts with a row keep it; an unknown in-use folder would be grandfathered.
  assert.deepEqual(grandfatherExistingAccounts(dir, usage), []);
  assert.equal(usage.getPlan('fresh-account-01')?.plan, 'free', 'a restart never promotes an account that has a plan');
  tenants.stopAll();
});

test('review 1: the server grandfathers before it serves — a wardrobe on disk at boot is pro over HTTP, a new account is free', async () => {
  const { spawn, execFileSync } = await import('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-review-http-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH, HOME: dir, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1', CAPSULA_DATA_DIR: dir,
    GOOGLE_CLIENT_ID: 'x.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'y', BETTER_AUTH_URL: base, BETTER_AUTH_SECRET: 's'.repeat(48),
    OWNER_EMAIL: 'owner@example.test', SIGNUP: 'invite', CODEX_HOME: path.join(dir, 'codex'), CAPSULA_CODEX_BIN: '/usr/bin/false',
  };
  const start = async () => {
    const child = spawn(process.execPath, ['server/index.ts'], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout!.on('data', (c) => (out += c));
    child.stderr!.on('data', (c) => (out += c));
    for (let i = 0; i < 100; i++) {
      if ((await fetch(`${base}/health`).catch(() => null))?.ok) return child;
      await new Promise((r) => setTimeout(r, 100));
    }
    child.kill();
    throw new Error(`server did not start:\n${out}`);
  };
  const stop = (child: ReturnType<typeof spawn>) => new Promise<void>((r) => { child.once('exit', () => r()); child.kill(); });
  let child = await start();
  try {
    const cli = (...args: string[]) => execFileSync(process.execPath, ['../scripts/test-account.ts', ...args], { cwd: APP, env, encoding: 'utf8' }).trim().split('\n');
    const [legacyRow, legacyLink] = cli('create', 'Legacy');
    const legacyId = legacyRow.split('\t')[1];
    const [, freshLink] = cli('create', 'Fresh');
    // The legacy account predates plans: its wardrobe is on disk and it has no plan row.
    await stop(child);
    fs.mkdirSync(path.join(dir, 'users', legacyId), { recursive: true });
    const db = emptyDb();
    db.items.push(item('W-old', 'shirts'));
    fs.writeFileSync(path.join(dir, 'users', legacyId, 'db.json'), JSON.stringify(db));
    const { DatabaseSync } = await import('node:sqlite');
    const ledger = new DatabaseSync(path.join(dir, 'usage.sqlite'));
    ledger.prepare('DELETE FROM account_plans WHERE userId = ?').run(legacyId);
    ledger.close();
    child = await start();
    const signIn = async (link: string) => (await fetch(link, { redirect: 'manual' })).headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const legacy = await signIn(legacyLink);
    const fresh = await signIn(freshLink);
    const send = (cookie: string, method: string, p: string, body?: unknown) => fetch(`${base}${p}`, { method, headers: { cookie, 'x-capsula': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.equal((await (await send(legacy, 'GET', '/api/session')).json()).plan, 'pro');
    assert.equal((await send(fresh, 'POST', '/api/items', { title: 'Chinos', category: 'trousers' })).status, 200, 'the first request is a manual piece');
    const session = await (await send(fresh, 'GET', '/api/session')).json();
    assert.equal(session.plan, 'free');
    assert.equal(session.onboardingGrant.active, true);
  } finally {
    await stop(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2 (High). A finished free setup: no AI work through any door, manual edits stay open ──
test('review 2: after the free setup every generation route answers 402, and manual edits succeed with no AI job behind them', async (t) => {
  const { open } = accounts(t);
  const a = open('done-free-01');
  await a.tenant.store.mutate((db) => {
    wardrobe(db);
    db.jobs.push(job('J-try', { lookId: 'L1' }), job('J-err', { kind: 'packshot', itemId: 'I1', lookVersion: 0, state: 'error' }));
    db.results.push({ id: 'R-1', jobId: 'J-try', lookId: 'L1', lookVersion: 1, imagePath: 'media/r1.png', tool: 't', model: 'm', prompt: '', sources: [], usedItemPhotos: false, review: 'pending', favorite: false, createdAt: at } as DB['results'][number]);
  });
  a.quota.completeOnboarding();
  const jobsBefore = a.tenant.store.read().jobs.length;
  const refused: [string, string, Record<string, unknown>][] = [
    ['POST', '/api/results/R-1/review', { decision: 'rework', reason: 'garment' }],
    ['POST', '/api/onboarding/approve-sets', { sets: [{ capsuleId: 'C-1', ownedItemIds: ['T1'] }] }],
    ['POST', '/api/jobs/J-err/retry', {}],
    ['POST', '/api/jobs/J-try/retry', {}],
    ['POST', '/api/jobs', { lookId: 'L2' }],
    ['POST', '/api/discover', { prompt: 'something for Friday' }],
    ['POST', '/api/renders/missing', {}],
    ['POST', '/api/packshots', { itemIds: ['I2'] }],
    // The fit analysis reads the full-length base photo (AI); the composer on Home is «Нові» (discover) above.
    ['POST', '/api/profile/analyze-fit', {}],
  ];
  for (const [method, p, body] of refused) await assert.rejects(a.call(method, p, body), isPaywall(), `${method} ${p}`);
  assert.equal(a.tenant.store.read().results[0].review, 'pending', 'a refused rework records nothing');
  // «Це я? — Ні» on the face starts no new picture, so it is never paywalled: a wrong face can always be hidden.
  await a.call('POST', '/api/results/R-1/review', { decision: 'rework', reason: 'face' });
  assert.ok(a.tenant.store.read().results[0].hiddenAt);

  // Manual edits that used to queue background AI (the advisor, a purchase picture): 200, nothing queued.
  const db = a.tenant.store.read();
  await a.call('PATCH', '/api/items/T1', { rev: db.items.find((i) => i.id === 'T1')!.rev, title: 'White tee' });
  await a.call('PATCH', '/api/looks/L1', { rev: db.looks.find((l) => l.id === 'L1')!.rev, slots: slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')], accessories: [] }), name: 'Office' });
  await a.call('POST', '/api/needs', { title: 'Navy blazer', category: 'outerwear' });
  await a.call('POST', '/api/items', { title: 'Loafers', category: 'shoes' });
  const after = a.tenant.store.read();
  assert.equal(after.items.find((i) => i.id === 'T1')!.title, 'White tee');
  assert.equal(after.looks.find((l) => l.id === 'L1')!.name, 'Office');
  assert.ok(after.needs.some((n) => n.title === 'Navy blazer'));
  assert.equal(after.jobs.length, jobsBefore, 'zero AI jobs were queued by manual edits');
  assert.equal(validateDb(after), null);
});

// ── 3 (High). The three starter caps hold under concurrency and through every route ──
test('review 3: concurrent uploads never exceed the 25 starter photos', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('photos-free-01');
  const files = await Promise.all(Array.from({ length: STARTER_GRANT_CAPS.starterPhotos + 3 }, () => noisePng()));
  const out = await Promise.allSettled(files.map((buf, i) => upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments', run: '0' }), buf, `p${i}.png`)));
  const ok = out.filter((r) => r.status === 'fulfilled').length;
  assert.equal(ok, STARTER_GRANT_CAPS.starterPhotos);
  for (const r of out.filter((x): x is PromiseRejectedResult => x.status === 'rejected')) assert.ok(isPaywall('starterPhotos')(r.reason), String(r.reason));
  assert.equal(usage.onboardingCounts('photos-free-01').starterPhotos, STARTER_GRANT_CAPS.starterPhotos);
  assert.equal(a.tenant.store.read().jobs.filter((j) => j.kind === 'intake').length, STARTER_GRANT_CAPS.starterPhotos);
});

test('review 3: ordinary, forced and retried redraws of pictured pieces share the 5 picture redos', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('redo-free-01');
  await a.tenant.store.mutate((db) => wardrobe(db));
  // Six plain requests at once (no `force`), each for a piece that already has a picture.
  const out = await Promise.allSettled(['I1', 'I2', 'I3', 'I4', 'I5', 'I6'].map((id) => a.call('POST', '/api/packshots', { itemIds: [id] })));
  assert.equal(out.filter((r) => r.status === 'fulfilled' && (r.value as { created: number }).created === 1).length, STARTER_GRANT_CAPS.triageRerender);
  const refused = out.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
  assert.equal(refused.length, 1);
  assert.ok(isPaywall('triageRerender')(refused[0].reason));
  assert.equal(usage.onboardingCounts('redo-free-01').triageRerender, STARTER_GRANT_CAPS.triageRerender);
  // A retry and a forced redraw are redos too: refused once the bucket is used.
  await a.tenant.store.mutate((db) => db.jobs.push(job('J-perr', { kind: 'packshot', itemId: 'I7', lookVersion: 0, state: 'error' })));
  await assert.rejects(a.call('POST', '/api/jobs/J-perr/retry', {}), isPaywall('triageRerender'));
  await assert.rejects(a.call('POST', '/api/packshots', { itemIds: ['I7'], force: true }), isPaywall('triageRerender'));
  assert.equal(a.tenant.store.read().jobs.filter((j) => j.kind === 'packshot' && j.state === 'queued').length, STARTER_GRANT_CAPS.triageRerender);
});

test('review 3: starter, manual, retried and reworked try-ons together never exceed the 6 starter try-ons', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('tryon-free-01');
  await a.tenant.store.mutate((db) => {
    wardrobe(db);
    db.jobs.push(job('J-done', { lookId: 'L8' }));
    db.results.push({ id: 'R-8', jobId: 'J-done', lookId: 'L8', lookVersion: 1, imagePath: 'media/r8.png', tool: 't', model: 'm', prompt: '', sources: [], usedItemPhotos: false, review: 'pending', favorite: false, createdAt: at } as DB['results'][number]);
  });
  // The starter activation already used two.
  usage.addOnboardingUsage('tryon-free-01', 'starterTryon', 2);
  const out = await Promise.allSettled(['L1', 'L2', 'L3', 'L4', 'L5', 'L6'].map((lookId) => a.call('POST', '/api/jobs', { lookId })));
  assert.equal(out.filter((r) => r.status === 'fulfilled').length, 4);
  for (const r of out.filter((x): x is PromiseRejectedResult => x.status === 'rejected')) assert.ok(isPaywall('starterTryon')(r.reason), String(r.reason));
  assert.equal(usage.onboardingCounts('tryon-free-01').starterTryon, STARTER_GRANT_CAPS.starterTryon);
  await assert.rejects(a.call('POST', '/api/jobs/J-done/retry', {}), isPaywall('starterTryon'));
  await assert.rejects(a.call('POST', '/api/results/R-8/review', { decision: 'rework', reason: 'garment' }), isPaywall('starterTryon'));
  await assert.rejects(a.call('POST', '/api/renders/missing', {}), isPaywall('starterTryon'));
  assert.equal(a.tenant.store.read().jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && j.state !== 'done').length, 4);
  assert.equal(usage.onboardingCounts('tryon-free-01').starterTryon, STARTER_GRANT_CAPS.starterTryon);

  // A waiting try-on that resumes (its picture arrived) replaces itself: it costs nothing more.
  const before = usage.onboardingCounts('tryon-free-01').starterTryon;
  await a.tenant.store.mutate((db) => {
    const waiting = db.jobs.find((j) => j.lookId === 'L1')!;
    db.jobs = db.jobs.filter((j) => j !== waiting);
    db.jobs.push({ ...waiting, id: 'J-resumed', state: 'queued' });
  });
  assert.equal(usage.onboardingCounts('tryon-free-01').starterTryon, before);
});

test('review 3: the starter activation reads its bucket and queues its try-ons in the same write', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('starter-free-01');
  usage.addOnboardingUsage('starter-free-01', 'starterTryon', 4);
  await a.tenant.store.mutate((db) => {
    wardrobe(db);
    db.capsules[0].pieces = db.items.filter((i) => ['T1', 'T2', 'T3', 'T4', 'B1', 'S1'].includes(i.id)).map((i) => ref(i.id));
    db.capsules[0].lookIds = [];
    db.looks = [];
  });
  const reply = { status: 'done', reason: '', looks: [] as { capsuleId: string; name: string; why: string; pieceIds: string[] }[] };
  let left = -1;
  await a.tenant.store.mutate((db) => {
    left = a.quota.starterTryonsLeft();
    const starter = { ...job('J-st', { kind: 'starter_looks', lookVersion: 0, state: 'running' }), targetCapsuleIds: ['C-1'] };
    reply.looks = [{ capsuleId: 'C-1', name: 'A', why: '', pieceIds: ['T1', 'B1', 'S1'] }];
    applyStarterLooks(db, starter, reply, left, (d, targets) => targets.map((target) => {
      const j = job(`J-${String(target)}`, { lookId: String(target), state: 'queued' });
      d.jobs.push(j);
      return j;
    }));
  });
  assert.equal(left, 2);
  assert.equal(usage.onboardingCounts('starter-free-01').starterTryon, 5, 'the one try-on it queued is counted inside that write');
});

// ── 4 (High). Starter activation delivers its try-ons before the setup can finish ──
test('review 4: approving capsules needs a saved proposal; the setup cannot finish while the first looks are still at work', async (t) => {
  const { open } = accounts(t);
  const a = open('activate-free-01');
  await a.tenant.store.mutate((db) => wardrobe(db));
  await assert.rejects(a.call('POST', '/api/onboarding/approve-bootstrap', { capsules: [{ name: 'Weekend', ownedItemIds: ['T1', 'B1', 'S1'] }] }),
    (e: HttpError) => e.status === 400 && e.message === 'Спершу запропонуй капсули з гардероба');
  assert.ok(!a.tenant.store.read().jobs.some((j) => j.kind === 'starter_looks'), 'nothing was activated');

  await a.tenant.store.mutate((db) => {
    db.onboarding = { ...db.onboarding, starterActivatedAt: at };
    db.jobs.push(job('J-starter', { kind: 'starter_looks', lookVersion: 0, state: 'queued' }));
  });
  assert.equal(starterActivationPending(a.tenant.store.read()), true);
  await assert.rejects(a.call('PATCH', '/api/onboarding', { complete: true }), (e: HttpError) => e.status === 409 && e.message === 'Перші образи ще готуються — зачекай');
  assert.equal(a.quota.paywallRequired(a.tenant.store.read()), false, 'the free setup is still open');
  for (const [kind, extra] of [['tryon', { lookId: 'L1' }], ['advise', {}], ['packshot', { needId: 'N-x' }]] as const) {
    await a.tenant.store.mutate((db) => {
      db.jobs = db.jobs.map((j) => ({ ...j, state: 'done' as const }));
      db.jobs.push(job(`J-${kind}`, { ...(kind === 'tryon' ? {} : { kind }), ...extra, state: 'running' }));
    });
    assert.equal(starterActivationPending(a.tenant.store.read()), true, `${kind} still running`);
  }
  // In-flight setup jobs (identity, intake, bootstrap, item or need packshots) also hold off completion before completedAt.
  for (const [label, extra] of [
    ['identity_prep', { kind: 'identity_prep', identityInput: { facePhotoId: 'P-me', bodyPhotoId: 'P-me', noGlasses: false }, lookVersion: 0 }],
    ['intake', { kind: 'intake', inputPhotoIds: ['P-me'], lookVersion: 0 }],
    ['capsule_bootstrap', { kind: 'capsule_bootstrap', lookVersion: 0 }],
    ['item packshot', { kind: 'packshot', itemId: 'I1', lookVersion: 0 }],
  ] as [string, Partial<Job>][]) {
    await a.tenant.store.mutate((db) => {
      db.jobs = db.jobs.map((j) => ({ ...j, state: 'done' as const }));
      db.jobs.push(job(`J-${label}`, { ...extra, state: 'queued' }));
    });
    assert.equal(starterActivationPending(a.tenant.store.read()), true, `${label} still queued`);
    await assert.rejects(a.call('PATCH', '/api/onboarding', { complete: true }), (e: HttpError) => e.status === 409);
  }
  await a.tenant.store.mutate((db) => {
    db.jobs = db.jobs.map((j) => ({ ...j, state: 'done' as const }));
  });
  assert.equal(starterActivationPending(a.tenant.store.read()), false);
  await a.call('PATCH', '/api/onboarding', { complete: true });
  assert.equal(a.quota.paywallRequired(a.tenant.store.read()), true);
});

test('review 4: starter try-ons go first to looks whose every piece has a picture; a failed filler picture never takes a slot', () => {
  const db = emptyDb();
  db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as DB['photos'][number]);
  db.profile.basePhotoIds = ['P-me'];
  for (const [id, category] of [['T1', 'tees'], ['T2', 'shirts'], ['B1', 'trousers'], ['B2', 'trousers'], ['S1', 'shoes'], ['S2', 'shoes']] as const) {
    db.photos.push({ id: `P-${id}`, kind: 'item', path: `media/${id}.png`, originalName: `${id}.png`, source: 'upload', createdAt: at } as DB['photos'][number]);
    db.items.push(item(id, category, { photoIds: [`P-${id}`] }));
  }
  // The filler's concept picture failed: it has none.
  db.needs.push({ id: 'N-1', rev: 1, title: 'Cream knit', category: 'knitwear', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'agent', createdAt: at, updatedAt: at } as DB['needs'][number]);
  db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: [], pieces: [...['T1', 'T2', 'B1', 'B2', 'S1', 'S2'].map(ref), { kind: 'need', id: 'N-1' }], origin: 'agent', createdAt: at, updatedAt: at } as DB['capsules'][number]);
  const starter = { ...job('J-st', { kind: 'starter_looks', lookVersion: 0, state: 'running' }), targetCapsuleIds: ['C-1'] };
  const rendered: string[] = [];
  const out = applyStarterLooks(db, starter, { status: 'done', reason: '', looks: [
    { capsuleId: 'C-1', name: 'Knit day', why: '', pieceIds: ['N-1', 'B1', 'S1'] },
    { capsuleId: 'C-1', name: 'Tee day', why: '', pieceIds: ['T1', 'B2', 'S2'] },
  ] }, 1, (_d, targets) => (rendered.push(...targets.map(String)), []), renderableSlots);
  assert.equal(out.looks.length, 2);
  const tee = out.looks.find((l) => l.name === 'Tee day')!;
  assert.deepEqual(rendered, [tee.id], 'the one slot goes to the look that can be rendered, though it came second');
  assert.equal(renderableSlots(db, out.looks.find((l) => l.name === 'Knit day')!.slots), false);
  assert.equal(renderableSlots(db, tee.slots), true);
});

test('review 4: a waiting try-on wakes for an account while its free setup runs or on pro, never behind the paywall', async (t) => {
  const { open } = accounts(t);
  const a = open('wake-free-01');
  const b = open('wake-done-01');
  for (const x of [a, b]) {
    await x.tenant.store.mutate((db) => {
      db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as DB['photos'][number]);
      db.profile.basePhotoIds = ['P-me'];
      for (const [id, category] of [['T1', 'tees'], ['B1', 'trousers'], ['S1', 'shoes']] as const) {
        if (id !== 'T1') db.photos.push({ id: `P-${id}`, kind: 'item', path: `media/${id}.png`, originalName: `${id}.png`, source: 'upload', createdAt: at } as DB['photos'][number]);
        db.items.push(item(id, category, { photoIds: id === 'T1' ? [] : [`P-${id}`] }));
      }
      db.looks.push(look('L1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] })));
      db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L1'], origin: 'owner', createdAt: at, updatedAt: at } as DB['capsules'][number]);
      db.jobs.push(job('J-wait', { lookId: 'L1', state: 'needs_data' }));
    });
  }
  b.quota.completeOnboarding();
  // The waiting try-on itself was a starter try-on when it was queued.
  const spentBefore = a.tenant.quota!.onboardingGrant(a.tenant.store.read())!.remaining.starterTryon;
  assert.equal(spentBefore, STARTER_GRANT_CAPS.starterTryon - 1);
  assert.equal(a.ctx.resumeTryOns?.(), true);
  assert.equal(b.ctx.resumeTryOns?.(), false);
  for (const x of [a, b]) await upload(x.ctx, new URLSearchParams({ kind: 'item', item: 'T1' }), await noisePng(), 'tee.png').catch(() => undefined);
  const woke = a.tenant.store.read().jobs.filter((j) => j.lookId === 'L1');
  assert.deepEqual(woke.map((j) => j.state), ['queued'], 'the free setup wakes it (the waiting job is replaced)');
  assert.equal(a.tenant.quota!.onboardingGrant(a.tenant.store.read())!.remaining.starterTryon, spentBefore, 'a resumed try-on is not a new one');
  assert.deepEqual(b.tenant.store.read().jobs.filter((j) => j.lookId === 'L1').map((j) => j.state), ['needs_data'], 'behind the paywall it keeps waiting');
  b.quota.setPlan('pro');
  assert.equal(b.ctx.resumeTryOns?.(), true, 'pro wakes them again');
});

// ── 8 (Medium). Upload and redraw stalls ──
test('review 8: at the photo cap a repeat returns the photo already saved (no 402) and still starts the queue; a redraw starts the runner', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('cap-free-01');
  const first = await noisePng();
  const photo = await upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments', run: '0' }), first, 'first.png');
  usage.addOnboardingUsage('cap-free-01', 'starterPhotos', STARTER_GRANT_CAPS.starterPhotos - 1);
  await assert.rejects(upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments' }), await noisePng(), 'new.png'), isPaywall('starterPhotos'));
  const drainsBefore = a.drains();
  const again = await upload(a.ctx, new URLSearchParams({ kind: 'intake', intent: 'garments' }), first, 'first.png');
  assert.equal(again.id, photo.id, 'the same photo, not a 402');
  assert.equal(usage.onboardingCounts('cap-free-01').starterPhotos, STARTER_GRANT_CAPS.starterPhotos, 'a repeat uses no starter photo');
  assert.equal(a.drains(), drainsBefore + 1, 'the queued recognition from the burst is started');

  // «Перерендер» in the setup sends `run: true`; any queued picture starts the runner unless held with run: false.
  await a.tenant.store.mutate((db) => wardrobe(db));
  const d0 = a.drains();
  await a.call('POST', '/api/packshots', { itemIds: ['T1'] });
  assert.equal(a.drains(), d0 + 1);
  await a.call('POST', '/api/packshots', { itemIds: ['T2'], run: false });
  assert.equal(a.drains(), d0 + 1);
  const setup = fs.readFileSync(path.join(APP, 'src', 'pages', 'Setup.tsx'), 'utf8');
  assert.match(setup, /api\('POST', '\/api\/packshots', \{ itemIds: \[item\.id\], force: true, run: true,/);
});

// ── 4 / 10 / 11. The interface wiring ──
test('review 4, 10, 11: the finish button waits for the activation, the admin switches plans, the triage grid keeps its rows, server texts read in English', () => {
  const setup = fs.readFileSync(path.join(APP, 'src', 'pages', 'Setup.tsx'), 'utf8');
  assert.match(setup, /const settling = starterActivationPending\(db\);/);
  // Since 2.12 the button opens early, once the first looks are composed and one try-on is in (canEnterWardrobeEarly).
  assert.match(setup, /const canEnterEarly = canEnterWardrobeEarly\(db\);/);
  assert.match(setup, /disabled=\{!canEnterEarly\} data-testid="setup-finish-btn"/);
  assert.match(setup, /const ok = await act\(\(\) => api\('PATCH', '\/api\/onboarding', \{ complete: true \}\)\);\s*if \(ok\) go\('\/home'\);/);
  assert.match(setup, /disabled=\{Boolean\(sending\)\} onClick=\{\(\) => void approve\(\)\} data-testid="upload-approve-btn"/, 'repeat photos at cap are not blocked client-side');
  assert.match(setup, /className="quiet-toggle" onClick=\{leave\}>\{t\('Вийти в гардероб'\)\}/, 'the non-finishing escape stays clickable');
  const profile = fs.readFileSync(path.join(APP, 'src', 'pages', 'Profile.tsx'), 'utf8');
  assert.match(profile, /`\/api\/admin\/users\/\$\{encodeURIComponent\(a\.id\)\}\/plan`, \{ plan: a\.plan === 'pro' \? 'free' : 'pro' \}/);
  assert.match(profile, /a\.owner \? null :/, 'the owner has no plan to switch');
  const css = fs.readFileSync(path.join(APP, 'src', 'styles.css'), 'utf8');
  assert.match(css, /\.setup-triage-grid \{[^}]*align-items: start;/);
  setLanguage('en');
  try {
    assert.equal(tr('Спершу запропонуй капсули з гардероба'), 'First get capsules proposed from your wardrobe');
    assert.equal(tr('Перші образи ще готуються — зачекай'), 'The first looks are still being prepared: please wait');
    assert.equal(tr('Дві капсули з назвою «Smart Casual»'), 'Two capsules are named «Smart Casual»');
    assert.equal(tr('Капсула «Weekend» без речей'), 'The «Weekend» capsule has no pieces');
    assert.equal(tr('Запропоновано капсул: 3'), 'Capsules proposed: 3');
    assert.equal(tr('Перших образів: 4, варіантів: 1 — примірки в черзі: 5'), 'First looks: 4, variants: 1, try-ons queued: 5');
    assert.equal(tr('Готуємо перші образи, примірки й рейтинги…'), 'Preparing the first looks, try-ons and ratings…');
    assert.equal(tr('Перемкнути план «{name}»', { name: 'Ann' }), 'Switch the plan of «Ann»');
  } finally {
    setLanguage('uk');
  }
});

// ── Pass 2 review fixes (29.11): lifecycle, rollback, queue cap & drain ───────

test('review p2-1: a deleted tenant folder stops the cached runner cleanly without crashing or recreating files', async (t) => {
  const { createStore } = await import('./store.ts');
  const { createRunner } = await import('./runner.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-deleted-tenant-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, emptyDb);
  store.read();
  const runner = createRunner(store, dir, '/usr/bin/false', { weeklyDelayMs: 25 });
  t.after(() => runner.stop());
  // Simulate external CLI `test-account.ts delete` removing the folder while the runner is still alive.
  fs.rmSync(dir, { recursive: true, force: true });
  await new Promise((r) => setTimeout(r, 80));
  await runner.drain();
  assert.equal(fs.existsSync(dir), false, 'weeklyCheck and drain never recreate or crash on a deleted tenant folder');
});

test('review p2-2: a failed store write spends zero onboarding credits', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('rollback-free-01');
  await a.tenant.store.mutate((db) => wardrobe(db));
  assert.equal(usage.onboardingCounts('rollback-free-01').triageRerender, 0);
  await assert.rejects(
    a.tenant.store.mutate((db) => {
      db.jobs.push(job('J-bad', { kind: 'packshot', itemId: 'I1', lookVersion: 0, state: 'queued' }));
      (db.items[0] as { category: string }).category = 'not-a-valid-category';
    }),
    (e: HttpError) => e.status === 422,
  );
  assert.equal(usage.onboardingCounts('rollback-free-01').triageRerender, 0, 'failed validateDb spends no starter credit');
  assert.equal(a.tenant.store.read().jobs.some((j) => j.id === 'J-bad'), false);
});

test('review p2-4: waking a needs_data try-on when the try-on queue is at cap keeps it waiting and wakes it once capacity opens', async (t) => {
  const { createStore } = await import('./store.ts');
  const { meteredStore } = await import('./quota.ts');
  const { createRunner } = await import('./runner.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-wake-cap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  t.after(() => usage.close());
  usage.ensurePlan('pro-cap-01', 'pro', at);
  const cfg = { ...quotaConfigFromEnv({}), tryonQueue: 1 };
  const quota = accountQuota(cfg, usage, 'pro-cap-01', false);
  const userDir = path.join(dir, 'u');
  const store = meteredStore(createStore(userDir, emptyDb), quota);
  const ctx: Ctx = { store, projectRoot: userDir, drain: () => undefined, autoTryOn: false, resumeTryOns: () => true };
  fs.mkdirSync(path.join(userDir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(userDir, 'media', 'me.png'), await noisePng());
  for (const id of ['T2', 'B1', 'S1']) fs.writeFileSync(path.join(userDir, 'media', `${id}.png`), await noisePng());
  await store.mutate((db) => {
    db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as DB['photos'][number]);
    db.profile.basePhotoIds = ['P-me'];
    for (const [id, category] of [['T1', 'tees'], ['T2', 'tees'], ['B1', 'trousers'], ['S1', 'shoes']] as const) {
      if (id !== 'T1') db.photos.push({ id: `P-${id}`, kind: 'item', path: `media/${id}.png`, originalName: `${id}.png`, source: 'upload', createdAt: at } as DB['photos'][number]);
      db.items.push(item(id, category, { photoIds: id === 'T1' ? [] : [`P-${id}`] }));
    }
    db.looks.push(
      look('L1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] })),
      look('L2', slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] })),
    );
    db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L1', 'L2'], origin: 'owner', createdAt: at, updatedAt: at } as DB['capsules'][number]);
    createJob(db, db.looks[1], ['P-me'], '');
    db.jobs.push(job('J-wait', { lookId: 'L1', state: 'needs_data' }));
  });
  await upload(ctx, new URLSearchParams({ kind: 'item', item: 'T1' }), await noisePng(), 't1.png');
  const l1 = store.read().jobs.filter((j) => j.lookId === 'L1');
  assert.equal(l1.length, 1, 'waiting try-on is preserved, never dropped');
  assert.equal(l1[0].state, 'needs_data');
  assert.match(l1[0].stateNote ?? '', /У черзі вже 1 примірки/);
  // Once the busy try-on finishes and frees queue capacity, the runner automatically wakes and renders L1.
  const rendered: string[] = [];
  const engine = {
    label: 'mock',
    imageLabel: 'mock-img',
    json: async (req: { prompt?: string; images?: string[] }) => {
      const crops = [...(req.prompt ?? '').matchAll(/^(\d+)\. .* — photos ([\d, ]+)\./gm)].map((m) => ({
        slot: Number(m[1]), image: Number(m[2].split(',')[0].trim()), x: 0.05, y: 0.05, width: 0.9, height: 0.9,
      }));
      return { reply: { faces: (req.images ?? []).map(() => false), crops } };
    },
    image: async (req: { resultFile: string; packshot?: boolean }) => {
      if (!req.packshot) rendered.push(req.resultFile);
      fs.writeFileSync(req.resultFile, await noisePng(128, 192));
      return { ok: true };
    },
  } as never;
  const runner = createRunner(store, userDir, '/usr/bin/false', { engine, autoTryOn: false, resumeTryOns: () => true });
  t.after(() => runner.stop());
  await runner.drain();
  assert.equal(rendered.length, 2, `L2 finishes, frees capacity, and preserved L1 wakes and renders: ${JSON.stringify(store.read().jobs.map((j) => ({ id: j.id, kind: j.kind, lookId: j.lookId, state: j.state, note: j.stateNote })))}`);
  assert.ok(store.read().results.some((r) => r.lookId === 'L1'), 'L1 produced its try-on result');
  assert.ok(store.read().results.some((r) => r.lookId === 'L2'), 'L2 produced its try-on result');
});

test('review p2-6: repeat POST /api/packshots for an already-queued piece (including a held force redo at cap) drains without tripping quota', async (t) => {
  const { usage, open } = accounts(t);
  const a = open('drain-packshot-01');
  await a.tenant.store.mutate((db) => {
    wardrobe(db);
    db.photos.push({ id: 'P-i1src', kind: 'item', path: 'media/i1.png', originalName: 'i1.png', source: 'upload', createdAt: at } as DB['photos'][number]);
    db.items.find((i) => i.id === 'I1')!.photoIds = ['P-i1src'];
  });
  const d0 = a.drains();
  await a.call('POST', '/api/packshots', { itemIds: ['T1'], run: false });
  assert.equal(a.drains(), d0, 'held while run: false');
  const repeat = await a.call('POST', '/api/packshots', { itemIds: ['T1'] });
  assert.equal(repeat.created, 0, 'no duplicate packshot job created');
  assert.equal(a.drains(), d0 + 1, 'already-queued packshot starts on repeat request');
  await a.call('POST', '/api/packshots', { itemIds: ['T1'], run: false });
  assert.equal(a.drains(), d0 + 1, 'still held when repeat sets run: false');

  // Last free redo held with run: false (triageRerender left === 0 now): repeating force wakes it without 402.
  usage.addOnboardingUsage('drain-packshot-01', 'triageRerender', STARTER_GRANT_CAPS.triageRerender - 1);
  const held = await a.call('POST', '/api/packshots', { itemIds: ['I1'], force: true, run: false });
  assert.equal(held.created, 1);
  assert.equal(usage.onboardingCounts('drain-packshot-01').triageRerender, STARTER_GRANT_CAPS.triageRerender);
  const d1 = a.drains();
  const wake = await a.call('POST', '/api/packshots', { itemIds: ['I1'], force: true });
  assert.equal(wake.created, 0, 'does not charge or duplicate the held redraw');
  assert.equal(a.drains(), d1 + 1, 'drains the held redraw even at 0 redos remaining');
});

test('live Wave 1 fix: applyStarterLooks schedules every capsule main look before spending try-ons on variants', () => {
  const db = emptyDb();
  db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as DB['photos'][number]);
  db.profile.basePhotoIds = ['P-me'];
  for (const [id, category] of [['T1', 'tees'], ['T2', 'shirts'], ['T3', 'knitwear'], ['B1', 'trousers'], ['B2', 'trousers'], ['B3', 'shorts'], ['S1', 'shoes'], ['S2', 'shoes'], ['S3', 'shoes']] as const) {
    db.items.push(item(id, category));
  }
  const allPieces = db.items.map((i) => ref(i.id));
  for (const cid of ['C-1', 'C-2', 'C-3']) {
    db.capsules.push({ id: cid, rev: 1, kind: 'capsule', name: cid, season: 'all', description: '', situations: [], favorite: false, lookIds: [], pieces: allPieces, origin: 'agent', createdAt: at, updatedAt: at } as DB['capsules'][number]);
  }
  const starter = { ...job('J-st', { kind: 'starter_looks', lookVersion: 0, state: 'running' }), targetCapsuleIds: ['C-1', 'C-2', 'C-3'] };
  const picked: unknown[] = [];
  // C-1 has 1 main + 2 variants, C-2 has 2 mains + 1 variant, C-3 has 3 mains (6 mains total across 3 capsules).
  const out = applyStarterLooks(db, starter, { status: 'done', reason: '', looks: [
    { capsuleId: 'C-1', name: 'C1 M1', why: '', pieceIds: ['T1', 'B1', 'S1'] },
    { capsuleId: 'C-1', name: 'C1 V1', why: '', pieceIds: ['T2', 'B1', 'S1'] },
    { capsuleId: 'C-1', name: 'C1 V2', why: '', pieceIds: ['T3', 'B1', 'S1'] },
    { capsuleId: 'C-2', name: 'C2 M1', why: '', pieceIds: ['T2', 'B2', 'S2'] },
    { capsuleId: 'C-2', name: 'C2 M2', why: '', pieceIds: ['T3', 'B3', 'S1'] },
    { capsuleId: 'C-2', name: 'C2 V1', why: '', pieceIds: ['T1', 'B2', 'S2'] },
    { capsuleId: 'C-3', name: 'C3 M1', why: '', pieceIds: ['T1', 'B3', 'S2'] },
    { capsuleId: 'C-3', name: 'C3 M2', why: '', pieceIds: ['T2', 'B1', 'S3'] },
    { capsuleId: 'C-3', name: 'C3 M3', why: '', pieceIds: ['T3', 'B2', 'S3'] },
  ] }, 6, (_d, targets) => (picked.push(...targets), []));
  assert.equal(out.looks.length, 6);
  assert.equal(out.variants.length, 3);
  assert.equal(picked.length, 6);
  // Every single picked try-on must be a main look string id (never a { lookId, variantId } variant object!).
  assert.ok(picked.every((t) => typeof t === 'string'), `expected 6 mains before any variant, got ${JSON.stringify(picked)}`);
  assert.deepEqual(new Set(picked), new Set(out.looks.map((l) => l.id)));
});

test('live Wave 1 fix: transient connection error on packshot auto-retries once and succeeds', async (t) => {
  const { createStore } = await import('./store.ts');
  const { createRunner } = await import('./runner.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-retry-img-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'media', 't1.png'), await noisePng());
  const store = createStore(dir, emptyDb);
  await store.mutate((db) => {
    db.photos.push({ id: 'P-t1', kind: 'item', path: 'media/t1.png', originalName: 't1.png', source: 'upload', createdAt: at } as DB['photos'][number]);
    db.items.push(item('T1', 'tees', { photoIds: ['P-t1'] }));
    db.jobs.push(job('J-pk', { kind: 'packshot', itemId: 'T1', lookVersion: 0, state: 'queued', snapshot: { lookName: 'T1', slots: [{ slot: 'top', kind: 'item', id: 'T1', title: 'T1', description: '', owned: true, photoPaths: ['media/t1.png'], originalPhotoPaths: ['media/t1.png'] }], basePhotoIds: [], basePhotoPaths: [] } }));
  });
  let calls = 0;
  const engine = {
    label: 'mock',
    imageLabel: 'mock-img',
    json: async () => ({ reply: { faces: [false], crops: [{ slot: 1, image: 1, x: 0.05, y: 0.05, width: 0.9, height: 0.9 }] } }),
    image: async (req: { resultFile: string }) => {
      calls += 1;
      if (calls === 1) return { ok: false, err: 'Image generation failed due to a connection error; no PNG was saved.' };
      fs.writeFileSync(req.resultFile, await noisePng(256, 256));
      return { ok: true };
    },
  } as never;
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, weeklyDelayMs: 60_000 });
  t.after(() => runner.stop());
  await runner.drain();
  assert.equal(calls, 2, 'auto-retried once after transient connection error');
  assert.equal(store.read().jobs.find((j) => j.id === 'J-pk')?.state, 'done');
  assert.ok(store.read().items.find((i) => i.id === 'T1')?.packshotId);
});

// ── 2.12 polish: prompt hardening, calibrated starter scores, Codex effort and concurrency, packshot quality ──

test('2.12 prompts: try-ons keep hips, thighs, waist and shoulders, never garble lettering, keep boot height and show belts; packshots keep cropped lengths', async () => {
  const { buildPrompt, buildPackshotPrompt } = await import('./runner.ts');
  const identity = { sourcePhotoId: 'P-me', original: { path: 'media/me.png', sha256: 'a'.repeat(64) }, face: { path: 'media/face.png', sha256: 'b'.repeat(64) }, body: { path: 'media/body.png', sha256: 'c'.repeat(64) }, approvedPortrait: { approvedAt: at, provisional: false }, preserveHeadAngle: false, noGlasses: true, confirmedAt: at };
  const slot = (s: 'top' | 'bottom' | 'shoes' | 'accessories', title: string) => ({ slot: s, kind: 'item' as const, id: title, title, description: '', owned: true, photoPaths: [`media/${title}.png`] });
  const tryon = job('J-try', { kind: 'tryon', state: 'queued', snapshot: { lookName: 'Office', slots: [slot('top', 'Navy polo'), slot('bottom', 'Black chinos'), slot('shoes', 'Chelsea boots'), slot('accessories', 'Brown belt')], basePhotoIds: ['P-me'], basePhotoPaths: [], identity } as never });
  const prompt = buildPrompt(tryon, '/tmp/result.png');
  assert.match(prompt, /hip width, thigh volume/);
  assert.match(prompt, /dark colours, tailored cuts/);
  assert.match(prompt, /never slim the hips, thighs or waist, never narrow the shoulders and never elongate the legs/);
  assert.match(prompt, /omit tiny unreadable text inside small crests/);
  assert.match(prompt, /instead of garbled, invented or pseudo characters/);
  assert.match(prompt, /exact footwear silhouette and shaft height/);
  assert.match(prompt, /every listed belt, bag, watch or other accessory is clearly and naturally visible/);
  const noShoes = buildPrompt(job('J-top', { kind: 'tryon', state: 'queued', snapshot: { lookName: 'Top', slots: [slot('top', 'Tee'), slot('bottom', 'Shorts')], basePhotoIds: ['P-me'], basePhotoPaths: [], identity } as never }), '/tmp/r.png');
  assert.doesNotMatch(noShoes, /shaft height/, 'no footwear line when the look shows no shoes or accessories');
  // LOW 4: a look with an accessory but no shoes gets the accessory line and never the footwear one.
  const beltNoShoes = buildPrompt(job('J-belt', { kind: 'tryon', state: 'queued', snapshot: { lookName: 'Belted', slots: [slot('top', 'Tee'), slot('bottom', 'Chinos'), slot('accessories', 'Belt')], basePhotoIds: ['P-me'], basePhotoPaths: [], identity } as never }), '/tmp/r.png');
  assert.doesNotMatch(beltNoShoes, /footwear silhouette|shaft height|toe shape and sole/, 'no conflicting footwear instruction without shoes');
  assert.match(beltNoShoes, /No shoes, socks or other footwear are permitted/);
  assert.match(beltNoShoes, /every listed belt, bag, watch or other accessory/);
  assert.doesNotMatch(buildPrompt(job('J-shoes', { kind: 'tryon', state: 'queued', snapshot: { lookName: 'Shoes', slots: [slot('top', 'Tee'), slot('bottom', 'Chinos'), slot('shoes', 'Loafers')], basePhotoIds: ['P-me'], basePhotoPaths: [], identity } as never }), '/tmp/r.png'), /every listed belt/, 'no accessory line without accessories');

  const packshot = job('J-pk', { kind: 'packshot', itemId: 'W-cap', lookVersion: 0, state: 'queued', snapshot: { lookName: 'Capris', slots: [slot('bottom', 'Linen capris')], basePhotoIds: [], basePhotoPaths: [] } });
  const pk = buildPackshotPrompt(packshot, '/tmp/result.png');
  // LOW 4: legs only for trousers, shorts and capris; skirts keep waist, drape and their exact length.
  assert.match(pk, /For trousers, shorts and capris, give each leg its own rounded cross-section/);
  assert.match(pk, /keep the exact hem length/);
  assert.match(pk, /For skirts, preserve the natural waist, the drape and the exact mini, midi or maxi length; never split a skirt into legs/);
  assert.doesNotMatch(pk, /Dress an invisible lower body\. Show a shaped waistband, seat and hips\. Give each leg/, 'the leg rule is no longer unconditional');
  assert.match(pk, /never extended into full-length trousers/);
  assert.match(pk, /high-detail studio texture/);
  assert.match(pk, /hardware \(buttons, zips, buckles, eyelets, rivets\)/);
});

test('2.12 advisor: fewer than 12 looks score on the absolute starter scale, 12 or more keep the rank quota', async () => {
  const { advisePrompt, SMALL_WARDROBE_LOOK_THRESHOLD, scaleRule } = await import('./advisor.ts');
  const { siteLooks } = await import('../src/lib.ts');
  assert.equal(SMALL_WARDROBE_LOOK_THRESHOLD, 12);
  const db = emptyDb();
  wardrobe(db);
  const advise = job('J-adv', { kind: 'advise', lookVersion: 0, state: 'queued', snapshot: { lookName: 'Порадник', slots: [], basePhotoIds: [], basePhotoPaths: [] } });
  assert.equal(siteLooks(db).length, 8);
  const small = advisePrompt(db, advise, []);
  assert.match(small, /do NOT rank by percentile and do NOT force any share of low scores/);
  assert.match(small, /cohesive, wearable looks and pieces that combine well score 7\.5–9\.0/);
  assert.match(small, /a look with any TO BUY piece is still at most 8\.0/);
  assert.match(small, /6\.0 or lower ONLY for a genuine clash of colour, silhouette, season or formality/);
  assert.doesNotMatch(small, /bottom 30 %/, 'no forced low-score quota for a starter wardrobe');

  // LOW 3: empty manual drafts are no looks to rank — 8 scoreable + 4 empty drafts still score on the starter scale.
  const { looksToScore } = await import('./advisor.ts');
  const { SCORE_SCALE } = await import('../src/lib.ts');
  const empty = slotsOf({});
  const drafts = [1, 2, 3, 4].map((i) => look(`L-draft${i}`, empty));
  db.looks.push(...drafts);
  db.capsules[0].lookIds = db.looks.map((l) => l.id);
  assert.equal(siteLooks(db).length, 12, 'twelve shown looks, four of them empty drafts');
  assert.match(advisePrompt(db, advise, []), /do NOT rank by percentile/, 'empty drafts never push a starter wardrobe onto the rank quota');
  db.looks = db.looks.filter((l) => !l.id.startsWith('L-draft'));
  db.capsules[0].lookIds = db.looks.map((l) => l.id);
  // Scores of the current versions stay frozen when the wardrobe crosses twelve: only the new looks are scored.
  for (const l of db.looks) l.advice = { score: 8.2, why: 'ok', version: l.version, scale: SCORE_SCALE };

  // Twelve distinct looks: the rank scale applies again, unchanged.
  for (let i = 1; i <= 4; i++) db.looks.push(look(`L${8 + i}`, slotsOf({ top: [ref(`I${i}`)], bottom: [ref('B1')], shoes: [ref('S1')] })));
  db.capsules[0].lookIds = db.looks.map((l) => l.id);
  assert.equal(siteLooks(db).length, 12);
  assert.deepEqual(looksToScore(db).map((l) => l.id).sort(), ['L10', 'L11', 'L12', 'L9'], 'the eight starter scores are not redone on the rank scale');
  const large = advisePrompt(db, advise, []);
  assert.match(large, /Score by RANK against the whole set .*top 10 % → 9–10, next 20 % → 8, middle 40 % → 6–7, bottom 30 % → 5 or lower/);
  assert.doesNotMatch(large, /do NOT rank by percentile/);
  assert.equal(scaleRule(11), scaleRule(0));
  assert.notEqual(scaleRule(11), scaleRule(12));
});

test('2.12 Codex: image workers and micro checks run at low effort, styling keeps the configured one', async () => {
  const { codexReasoningEffort } = await import('./runner.ts');
  for (const kind of ['identity_prep', 'packshot', 'tryon', 'face-check', 'head-bounds', 'garment-bounds', 'visual-dedup', 'visual-dedup-2']) {
    assert.equal(codexReasoningEffort(kind, 'high'), 'low', kind);
  }
  for (const kind of ['advise', 'intake', 'discover', 'shopsearch', 'storefind', 'wearreview', 'fit_analysis', 'capsule_bootstrap', 'starter_looks', 'capsule_plan', 'capsule_match', 'analyze']) {
    assert.equal(codexReasoningEffort(kind, 'xhigh'), 'xhigh', kind);
    assert.equal(codexReasoningEffort(kind, 'medium'), 'medium', kind);
  }
  const src = fs.readFileSync(path.join(APP, 'server', 'runner.ts'), 'utf8');
  assert.doesNotMatch(src, /model_reasoning_effort="\$\{settings\.reasoningEffort\}"/, 'every Codex call goes through codexReasoningEffort');
  assert.equal(src.match(/model_reasoning_effort="\$\{codexReasoningEffort\(/g)?.length, 4, 'codexJson, analyses, identity and image jobs');
});

test('2.12 runner: one wardrobe runs up to four jobs at once by default (the server limiter still caps the total)', async (t) => {
  const { createStore } = await import('./store.ts');
  const { createRunner, createLimiter } = await import('./runner.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-concurrency-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  const store = createStore(dir, emptyDb);
  const pieces = 6;
  for (let i = 1; i <= pieces; i++) fs.writeFileSync(path.join(dir, 'media', `t${i}.png`), await noisePng());
  await store.mutate((db) => {
    assert.equal(db.settings.concurrency, undefined, 'no setting: the default applies');
    for (let i = 1; i <= pieces; i++) {
      db.photos.push({ id: `P-t${i}`, kind: 'item', path: `media/t${i}.png`, originalName: `t${i}.png`, source: 'upload', createdAt: at } as DB['photos'][number]);
      db.items.push(item(`T${i}`, 'tees', { photoIds: [`P-t${i}`] }));
      db.jobs.push(job(`J-pk${i}`, { kind: 'packshot', itemId: `T${i}`, lookVersion: 0, state: 'queued', snapshot: { lookName: `T${i}`, slots: [{ slot: 'top', kind: 'item', id: `T${i}`, title: `T${i}`, description: '', owned: true, photoPaths: [`media/t${i}.png`], originalPhotoPaths: [`media/t${i}.png`] }], basePhotoIds: [], basePhotoPaths: [] } }));
    }
  });
  const run = async (limiter?: ReturnType<typeof createLimiter>) => {
    let inFlight = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const engine = {
      label: 'mock',
      imageLabel: 'mock-img',
      json: async () => ({ reply: { faces: [false], crops: [{ slot: 1, image: 1, x: 0.05, y: 0.05, width: 0.9, height: 0.9 }] } }),
      image: async (req: { resultFile: string }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        if (peak >= (limiter ? 2 : 4)) release();
        await gate;
        fs.writeFileSync(req.resultFile, await noisePng(256, 256));
        inFlight -= 1;
        return { ok: true };
      },
    } as never;
    const runner = createRunner(store, dir, '/usr/bin/false', { engine, limiter, weeklyDelayMs: 60_000 });
    t.after(() => runner.stop());
    setTimeout(() => release(), 20_000).unref();
    await runner.drain();
    return peak;
  };
  assert.equal(await run(), 4, 'four of six packshots ran at once');
  assert.ok(store.read().jobs.every((j) => j.state === 'done'));
  await store.mutate((db) => { for (const j of db.jobs) { j.state = 'queued'; delete j.finishedAt; } for (const i of db.items) delete i.packshotId; });
  assert.equal(await run(createLimiter(2)), 2, 'the server-wide limiter still caps the total');
});

test('2.12 OpenAI: catalogue pictures default to high quality; the env still overrides it', async () => {
  const { openAIConfigFromEnv } = await import('./openai-engine.ts');
  const base = { OPENAI_API_KEY: 'sk-test', OPENAI_TEXT_MODEL: 'text', OPENAI_IMAGE_MODEL: 'image' };
  assert.equal(openAIConfigFromEnv(base)!.packshotQuality, 'high');
  assert.equal(openAIConfigFromEnv({ ...base, OPENAI_PACKSHOT_QUALITY: 'medium' })!.packshotQuality, 'medium');
  assert.match(fs.readFileSync(path.join(APP, '..', 'deploy', 'capsula.env.example'), 'utf8'), /^OPENAI_PACKSHOT_QUALITY=high$/m);
});
