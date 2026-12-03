// The Free Starter Onboarding Grant and the Capsula Pro paywall: one free setup per new `free` account, bucket by
// bucket; after it, reading and editing stay free while new uploads and AI work answer 402; `pro` and the owner pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { STARTER_GRANT_CAPS, SUBSCRIPTION_REQUIRED, accountQuota, createUsage, quotaConfigFromEnv } from './quota.ts';
import { createTenants, emptyDb } from './tenants.ts';
import { dispatch, upload, type Ctx } from './routes.ts';
import { HttpError } from './store.ts';
import { testAccounts } from './test-accounts.ts';
import type { Capsule, DB, Item, Look } from './schema.ts';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = 'owner@example.test';

const noisePng = (w = 96, h = 128) => {
  const raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(Math.random() * 256);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
};

const isPaywall = (bucket?: string) => (e: unknown) => {
  const err = e as HttpError;
  const details = err.details as { paywall?: boolean; code?: string; bucket?: string } | undefined;
  return err.status === 402 && err.message === SUBSCRIPTION_REQUIRED && details?.paywall === true && details.code === 'subscription_required' && (bucket === undefined || details.bucket === bucket);
};

function ledger(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-paywall-'));
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  t.after(() => {
    usage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, usage };
}

test('grant: a new account is free with the whole starter grant; buckets refuse past their caps; identity has a first try and two redos', (t) => {
  const { usage } = ledger(t);
  const db = emptyDb();
  const quota = accountQuota(quotaConfigFromEnv({}), usage, 'new-account', false);
  assert.equal(quota.plan(), 'free');
  const grant = quota.onboardingGrant(db)!;
  assert.equal(grant.active, true);
  assert.equal(grant.completed, false);
  assert.deepEqual(grant.remaining, { identity: 1, identityRedo: 2, starterPhotos: 25, triageRerender: 5, capsuleBootstrap: 2, starterTryon: 6 });
  assert.deepEqual(grant.caps, STARTER_GRANT_CAPS);
  const status = quota.status(db);
  assert.equal(status.plan, 'free');
  assert.equal(status.paywallRequired, false);
  assert.deepEqual(status.onboardingGrant?.remaining, grant.remaining);

  for (let i = 0; i < 3; i++) {
    quota.admitOnboarding(db, 'identity');
    quota.spendOnboarding('identity');
  }
  assert.deepEqual([quota.onboardingGrant(db)!.remaining.identity, quota.onboardingGrant(db)!.remaining.identityRedo], [0, 0]);
  assert.throws(() => quota.admitOnboarding(db, 'identity'), isPaywall('identityRedo'));
  quota.admitOnboarding(db, 'capsuleBootstrap', 2);
  assert.throws(() => quota.admitOnboarding(db, 'capsuleBootstrap', 3), isPaywall('capsuleBootstrap'));
  usage.addOnboardingUsage('new-account', 'starterPhotos', 25);
  assert.throws(() => quota.admitUpload(db, true), isPaywall('starterPhotos'));
  quota.admitUpload(db, false); // a base photo for «Опора» is not a starter photo
  assert.equal(quota.starterTryonsLeft(db), 6);
  usage.addOnboardingUsage('new-account', 'starterTryon', 4);
  assert.equal(quota.starterTryonsLeft(db), 2);
  // The free setup holds its six try-ons in the queue at once (the usual queue is three).
  assert.equal(quota.status(db).paywallRequired, false);
});

test('paywall: after the setup a free account gets 402 for uploads, redraws and every AI kind; pro restores monthly allowances; the owner passes', (t) => {
  const { usage } = ledger(t);
  const db = emptyDb();
  const quota = accountQuota(quotaConfigFromEnv({}), usage, 'free-account', false);
  quota.status(db);
  quota.completeOnboarding();
  const first = usage.getPlan('free-account')!.onboardingCompletedAt;
  quota.completeOnboarding();
  assert.equal(usage.getPlan('free-account')!.onboardingCompletedAt, first, 'finished once');
  assert.equal(quota.paywallRequired(db), true);
  assert.equal(quota.onboardingGrant(db)!.active, false);
  assert.equal(quota.starterTryonsLeft(db), 0);
  for (const kind of ['tryon', 'packshot', 'intake', 'styling', 'advice'] as const) assert.throws(() => quota.admit(db, kind), isPaywall(), kind);
  assert.throws(() => quota.admitUpload(db, false), isPaywall());
  assert.throws(() => quota.admitUpload(db, true), isPaywall());
  assert.throws(() => quota.admitRerender(db), isPaywall());
  assert.throws(() => quota.admitOnboarding(db, 'starterTryon'), isPaywall());
  quota.spendOnboarding('starterTryon');
  assert.equal(usage.onboardingCounts('free-account').starterTryon, 0, 'nothing is counted outside the setup');

  quota.setPlan('pro');
  assert.equal(quota.paywallRequired(db), false);
  quota.admit(db, 'tryon');
  quota.admitUpload(db, true);
  quota.admitRerender(db);
  quota.admitOnboarding(db, 'starterPhotos', 999);
  assert.equal(quota.status(db).kinds.tryon.limit, 10, 'pro keeps the monthly allowances');
  quota.setPlan('free');
  assert.throws(() => quota.admit(db, 'styling'), isPaywall(), 'back to free: the setup stays finished');

  const owner = accountQuota(quotaConfigFromEnv({}), usage, 'owner-account', true);
  owner.completeOnboarding();
  owner.admit(db, 'tryon', 50);
  owner.admitUpload(db, true, 99);
  owner.admitRerender(db);
  owner.admitOnboarding(db, 'starterTryon', 99);
  const ownerView = owner.status(db);
  assert.equal(ownerView.plan, null);
  assert.equal(ownerView.paywallRequired, false);
  assert.equal(ownerView.onboardingGrant, null);
  assert.equal(usage.getPlan('owner-account'), null, 'the owner has no plan row');

  // A plan is never inferred at request time, even from a wardrobe in use (only the startup migration does that);
  // a deleted account forgets its plan and grant.
  const used = { ...emptyDb(), photos: [{ id: 'P-1', kind: 'item', path: 'x.jpg', originalName: 'x', source: 'upload', createdAt: db.updatedAt }] } as DB;
  const unseen = accountQuota(quotaConfigFromEnv({}), usage, 'unseen-account', false);
  assert.equal(unseen.plan(), 'free');
  assert.equal(unseen.status(used).plan, 'free');
  usage.addOnboardingUsage('free-account', 'identity');
  usage.forget('free-account');
  assert.equal(usage.getPlan('free-account'), null);
  assert.equal(usage.onboardingCounts('free-account').identity, 0);
});

test('paywall over routes: reads and manual edits stay open after the setup, gated writes answer 402; accounts never share a grant', async (t) => {
  const { dir, usage } = ledger(t);
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => tenants.stopAll());
  const a = tenants.forUser('user-paywall-a');
  const b = tenants.forUser('user-paywall-b');
  a.runner.stop();
  b.runner.stop();
  // Seen first through the session, empty, like a new sign-in.
  assert.equal(a.quota!.status(a.store.read()).plan, 'free');
  assert.equal(b.quota!.status(b.store.read()).plan, 'free');
  const quiet = (ctx: Ctx): Ctx => ({ ...ctx, drain: () => undefined });
  const ca = quiet(a.ctx);
  const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ca, method, p, body) as Promise<any>;

  // During the setup: a base photo is free of the starter photos, a wardrobe photo uses one.
  await upload(ca, new URLSearchParams({ kind: 'base', role: 'face' }), await noisePng(), 'face.png');
  assert.equal(usage.onboardingCounts('user-paywall-a').starterPhotos, 0);
  await upload(ca, new URLSearchParams({ kind: 'intake', intent: 'garments', run: '0' }), await noisePng(), 'shirt.png');
  assert.equal(usage.onboardingCounts('user-paywall-a').starterPhotos, 1);
  usage.addOnboardingUsage('user-paywall-a', 'starterPhotos', 24);
  await assert.rejects(upload(ca, new URLSearchParams({ kind: 'intake', intent: 'garments' }), await noisePng(), 'more.png'), isPaywall('starterPhotos'));
  assert.equal(usage.onboardingCounts('user-paywall-b').starterPhotos, 0, 'account B keeps its own grant');
  await upload(quiet(b.ctx), new URLSearchParams({ kind: 'intake', intent: 'garments', run: '0' }), await noisePng(), 'b.png');
  assert.equal(usage.onboardingCounts('user-paywall-b').starterPhotos, 1);

  // A small wardrobe made by hand, then the setup is finished.
  const shirt: Item = await call('POST', '/api/items', { title: 'Oxford', category: 'shirts' });
  const chinos: Item = await call('POST', '/api/items', { title: 'Chinos', category: 'trousers' });
  const shoes: Item = await call('POST', '/api/items', { title: 'Loafers', category: 'shoes' });
  const tee: Item = await call('POST', '/api/items', { title: 'Tee', category: 'tees' });
  const capsule: Capsule = await call('POST', '/api/capsules', { name: 'Smart Casual' });
  const look: Look = await call('POST', '/api/looks', { capsuleId: capsule.id, name: 'Office', slots: { top: [{ kind: 'item', id: shirt.id }], bottom: [{ kind: 'item', id: chinos.id }], shoes: [{ kind: 'item', id: shoes.id }] } });
  const variantReply = await call('POST', `/api/looks/${look.id}/variants`, { name: 'Tee day', slots: { top: [{ kind: 'item', id: tee.id }], bottom: [{ kind: 'item', id: chinos.id }], shoes: [{ kind: 'item', id: shoes.id }] } });
  const variantId: string = variantReply.variant.id;
  const need = await call('POST', '/api/needs', { title: 'Navy blazer', category: 'outerwear' });
  // While the queued intake from earlier is still pending, finishing setup waits with 409.
  await assert.rejects(call('PATCH', '/api/onboarding', { complete: true }), (e: { status?: number }) => e.status === 409);
  await a.store.mutate((d) => {
    for (const j of d.jobs) if (j.state === 'queued' || j.state === 'running') j.state = 'done';
  });
  await call('PATCH', '/api/onboarding', { complete: true });
  assert.equal(a.quota!.paywallRequired(a.store.read()), true);
  assert.equal(b.quota!.paywallRequired(b.store.read()), false, 'finishing A leaves B in its setup');

  // Gated: every new upload and every AI request.
  await assert.rejects(upload(ca, new URLSearchParams({ kind: 'intake', intent: 'garments' }), await noisePng(), 'after.png'), isPaywall());
  await assert.rejects(upload(ca, new URLSearchParams({ kind: 'base' }), await noisePng(), 'base.png'), isPaywall());
  const gated: [string, string, Record<string, unknown>][] = [
    ['POST', '/api/jobs', { lookId: look.id }],
    ['POST', '/api/packshots', { itemIds: [shirt.id] }],
    ['POST', '/api/packshots', { itemIds: [shirt.id], force: true }],
    ['POST', '/api/discover', { prompt: 'more' }],
    ['POST', `/api/needs/${need.id}/search`, {}],
    ['POST', '/api/onboarding/bootstrap-capsules', {}],
    ['POST', '/api/onboarding/approve-bootstrap', { capsules: [{ name: 'Weekend', ownedItemIds: [tee.id] }] }],
    ['POST', '/api/onboarding/plan-capsules', { prompt: 'Smart casual' }],
    ['POST', '/api/onboarding/match-capsules', {}],
    ['POST', '/api/identity/prepare', { facePhotoId: 'P-x', bodyPhotoId: 'P-x' }],
    ['POST', '/api/analyze', {}],
  ];
  for (const [method, p, body] of gated) await assert.rejects(call(method, p, body), isPaywall(), `${method} ${p}`);
  assert.ok(!a.store.read().jobs.some((j) => j.kind === 'discover' || j.kind === 'capsule_bootstrap'), 'nothing was queued');

  // Open: manual edits of everything the account has.
  const db = a.store.read();
  await call('PATCH', `/api/items/${shirt.id}`, { rev: db.items.find((i) => i.id === shirt.id)!.rev, title: 'White oxford' });
  await call('PATCH', `/api/capsules/${capsule.id}`, { rev: db.capsules.find((c) => c.id === capsule.id)!.rev, description: 'Clean navy and sand.' });
  await call('PATCH', `/api/looks/${look.id}`, { rev: db.looks.find((l) => l.id === look.id)!.rev, name: 'Office day' });
  await call('PATCH', `/api/variants/${variantId}`, { rev: (db.variants ?? []).find((v) => v.id === variantId)!.rev, name: 'Tee weekend' });
  await call('POST', `/api/looks/${look.id}/rating`, { value: 'like' });
  const after = a.store.read();
  assert.equal(after.items.find((i) => i.id === shirt.id)!.title, 'White oxford');
  assert.equal(after.looks.find((l) => l.id === look.id)!.name, 'Office day');
  assert.equal((after.variants ?? []).find((v) => v.id === variantId)!.name, 'Tee weekend');

  // Pro: the same requests go through again.
  a.quota!.setPlan('pro');
  await upload(ca, new URLSearchParams({ kind: 'intake', intent: 'garments', run: '0' }), await noisePng(), 'pro.png');
  assert.equal((await call('POST', '/api/discover', { prompt: 'more' })).kind, 'discover');
});

/** The real server in accounts mode on the owner's subscription (no API key), on a free port. */
async function startServer(dir: string): Promise<{ base: string; env: NodeJS.ProcessEnv; child: ChildProcess }> {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH, HOME: dir, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1', CAPSULA_DATA_DIR: dir,
    GOOGLE_CLIENT_ID: 'x.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'y', BETTER_AUTH_URL: base, BETTER_AUTH_SECRET: 's'.repeat(48),
    OWNER_EMAIL: OWNER, SIGNUP: 'invite', CODEX_HOME: path.join(dir, 'codex'), CAPSULA_CODEX_BIN: '/usr/bin/false',
  };
  const child = spawn(process.execPath, ['server/index.ts'], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.on('data', (c) => (out += c));
  child.stderr!.on('data', (c) => (out += c));
  for (let i = 0; i < 100; i++) {
    if ((await fetch(`${base}/health`).catch(() => null))?.ok) return { base, env, child };
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`server did not start:\n${out}`);
}

async function signIn(link: string) {
  const res = await fetch(link, { redirect: 'manual' });
  return res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

test('paywall over HTTP: session shows the grant, 402 carries paywall fields, the CLI and the admin switch plans, reads stay open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-paywall-http-'));
  const { base, env, child } = await startServer(dir);
  try {
    const cli = (...args: string[]) => execFileSync(process.execPath, ['../scripts/test-account.ts', ...args], { cwd: APP, env, encoding: 'utf8' }).trim().split('\n');
    const [made, link] = cli('create', 'Paywall');
    const testerId = made.split('\t')[1];
    const [, otherLink] = cli('create', 'Other');
    const tester = await signIn(link);
    const other = await signIn(otherLink);
    const get = (p: string, cookie: string) => fetch(`${base}${p}`, { headers: { cookie } });
    const send = (method: string, p: string, cookie: string, body?: unknown) =>
      fetch(`${base}${p}`, { method, headers: { cookie, 'x-capsula': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const put = async (cookie: string, name: string) => fetch(`${base}/api/upload?kind=intake&intent=garments&run=0`, { method: 'POST', headers: { cookie, 'x-capsula': '1', 'x-filename': name, 'content-type': 'image/png' }, body: new Uint8Array(await noisePng()) });

    let session = await (await get('/api/session', tester)).json();
    assert.equal(session.plan, 'free');
    assert.equal(session.paywallRequired, false);
    assert.equal(session.onboardingGrant.active, true);
    assert.equal(session.onboardingGrant.remaining.starterPhotos, 25);
    assert.equal(session.quota.plan, 'free');

    assert.equal((await put(tester, 'one.png')).status, 200);
    session = await (await get('/api/session', tester)).json();
    assert.equal(session.onboardingGrant.remaining.starterPhotos, 24);
    assert.equal((await get('/api/session', other).then((r) => r.json())).onboardingGrant.remaining.starterPhotos, 25, 'the other account keeps its own grant');

    // While the queued intake from `run=0` is still pending, finishing setup waits with 409; once drained, 200.
    assert.equal((await send('PATCH', '/api/onboarding', tester, { complete: true })).status, 409);
    assert.equal((await send('POST', '/api/runner/run', tester, {})).status, 200);
    for (let i = 0; i < 60; i++) {
      const st = await (await get('/api/state', tester)).json();
      if (!st.db.jobs.some((j: { state: string }) => j.state === 'queued' || j.state === 'running')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal((await send('PATCH', '/api/onboarding', tester, { complete: true })).status, 200);
    session = await (await get('/api/session', tester)).json();
    assert.equal(session.paywallRequired, true);
    const refused = await put(tester, 'two.png');
    assert.equal(refused.status, 402);
    const body = await refused.json();
    assert.equal(body.error, SUBSCRIPTION_REQUIRED);
    assert.equal(body.paywall, true);
    assert.equal(body.code, 'subscription_required');
    assert.equal((await send('POST', '/api/discover', tester, { prompt: 'x' })).status, 402);
    assert.equal((await get('/api/state', tester)).status, 200, 'reading stays open');
    const item = await (await send('POST', '/api/items', tester, { title: 'Chinos', category: 'trousers' })).json();
    assert.equal((await send('PATCH', `/api/items/${item.id}`, tester, { rev: item.rev, title: 'Sand chinos' })).status, 200, 'editing stays open');
    assert.equal((await put(other, 'other.png')).status, 200, 'the other account is still in its setup');

    // The CLI switches a test account's plan for operators and the E2E agent.
    assert.match(cli('plan', 'Paywall', 'pro')[0], new RegExp(`^${testerId}\\tpro`));
    assert.equal((await put(tester, 'three.png')).status, 200);
    cli('plan', testerId, 'free');
    assert.equal((await put(tester, 'four.png')).status, 402);

    // The owner switches plans in «Адмін»; nobody else can.
    const auth = new DatabaseSync(path.join(dir, 'app.sqlite'));
    const tests = testAccounts(auth);
    const ownerRow = tests.create('Owner');
    auth.prepare('UPDATE user SET email = ? WHERE id = ?').run(OWNER, ownerRow.id);
    const owner = await signIn(`${base}/t/${tests.link(ownerRow.id)}`);
    auth.prepare('DELETE FROM test_account WHERE userId = ?').run(ownerRow.id);
    auth.close();
    assert.equal((await send('POST', `/api/admin/users/${testerId}/plan`, other, { plan: 'pro' })).status, 403);
    assert.equal((await send('POST', `/api/admin/users/${testerId}/plan`, owner, { plan: 'gold' })).status, 400);
    assert.equal((await send('POST', '/api/admin/users/nobody-xxxxxx/plan', owner, { plan: 'pro' })).status, 404);
    const set = await send('POST', `/api/admin/users/${testerId}/plan`, owner, { plan: 'pro' });
    assert.equal(set.status, 200);
    assert.equal((await set.json()).plan, 'pro');
    const users = await (await get('/api/admin/users', owner)).json();
    assert.equal(users.find((u: { id: string }) => u.id === testerId).plan, 'pro');
    assert.equal(users.find((u: { email: string }) => u.email === OWNER).plan, null);
    assert.equal((await put(tester, 'five.png')).status, 200);
    const ownerSession = await (await get('/api/session', owner)).json();
    assert.equal(ownerSession.plan, null);
    assert.equal(ownerSession.paywallRequired, false);
  } finally {
    child.kill();
  }
});

// ── Early exit (2.12): «Відкрити гардероб» while the last starter work runs ─────────────────────────────

const earlyDb = (): DB => {
  const db = emptyDb();
  db.onboarding = { step: 4, starterActivatedAt: '2026-12-02T10:00:00.000Z', starterCapsuleIds: [], earlyExitedAt: '2026-12-02T10:05:00.000Z' };
  return db;
};
const queuedJob = (id: string, extra: Partial<DB['jobs'][number]>): DB['jobs'][number] =>
  ({ id, lookVersion: 1, snapshot: { lookName: id, slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: '2026-12-02T10:06:00.000Z', ...extra }) as DB['jobs'][number];
const snapshot = (db: DB) => new Map(db.jobs.map((j) => [j.id, { kind: j.kind, state: j.state, lookId: j.lookId, variantId: j.variantId, lookVersion: j.lookVersion, starter: j.starter }] as const));

test('early exit: the session and every new request ask for Capsula Pro; the runner\'s wake-ups (no wardrobe passed) do not', (t) => {
  const { usage } = ledger(t);
  const quota = accountQuota(quotaConfigFromEnv({}), usage, 'early-account', false);
  const db = earlyDb();
  assert.equal(quota.earlyExited(db), true);
  assert.equal(quota.paywallRequired(db), true);
  assert.equal(quota.status(db).paywallRequired, true, '/api/session shows the paywall');
  assert.equal(quota.paywallRequired(), false, 'without a wardrobe (the runner resuming starter try-ons) only a finished setup counts');
  assert.equal(quota.onboardingGrant(db)!.active, true, 'the grant itself is still open for the background follow-ups');
  for (const kind of ['tryon', 'packshot', 'intake', 'styling', 'advice'] as const) assert.throws(() => quota.admit(db, kind), isPaywall(), kind);
  assert.throws(() => quota.admitUpload(db, true), isPaywall());
  assert.throws(() => quota.admitUpload(db, false), isPaywall());
  assert.throws(() => quota.admitRerender(db), isPaywall());
  for (const bucket of ['identity', 'identityRedo', 'starterPhotos', 'triageRerender', 'capsuleBootstrap', 'starterTryon'] as const) assert.throws(() => quota.admitOnboarding(db, bucket), isPaywall(), bucket);

  // The runner closes the setup (completedAt): fail-closed, the wardrobe alone already holds the paywall, even before
  // the ledger is told (a crash between the two writes), and the grant is over.
  db.onboarding!.completedAt = '2026-12-02T10:30:00.000Z';
  assert.equal(quota.earlyExited(db), false);
  assert.equal(quota.paywallRequired(db), true, 'the wardrobe\'s completedAt alone closes the grant (fail-closed)');
  assert.equal(quota.grantActive(db), false);
  assert.equal(quota.onboardingGrant(db)!.completed, true);
  for (const bucket of ['starterTryon', 'starterPhotos'] as const) assert.throws(() => quota.admitOnboarding(db, bucket), isPaywall(), bucket);
  assert.equal(quota.paywallRequired(), false, 'the ledger alone does not know yet');
  // A session read heals the ledger (idempotent).
  assert.equal(quota.status(db).paywallRequired, true);
  assert.ok(usage.getPlan('early-account')!.onboardingCompletedAt, 'the session read closed the ledger');
  assert.equal(quota.reconcileOnboarding(db), false, 'nothing left to heal');
  quota.completeOnboarding();
  assert.equal(quota.paywallRequired(db), true);
  assert.equal(quota.paywallRequired(), true);

  // pro and the owner are never held by an early exit.
  const pro = accountQuota(quotaConfigFromEnv({}), usage, 'early-pro', false);
  pro.setPlan('pro');
  assert.equal(pro.paywallRequired(earlyDb()), false);
  pro.admit(earlyDb(), 'styling');
  const owner = accountQuota(quotaConfigFromEnv({}), usage, 'early-owner', true);
  assert.equal(owner.paywallRequired(earlyDb()), false);
  owner.admitOnboarding(earlyDb(), 'starterTryon');
});

test('early exit: inside a write only the starter follow-ups enter — a woken starter try-on and the first rating; uploads, pictures, try-ons and searches are dropped', (t) => {
  const { usage } = ledger(t);
  const quota = accountQuota(quotaConfigFromEnv({}), usage, 'early-trim', false);
  const db = earlyDb();
  db.jobs.push(queuedJob('J-wait', { kind: 'tryon', lookId: 'L-1', state: 'needs_data', starter: true }));
  const before = snapshot(db);
  // The concept picture arrived: the waiting try-on is replaced by a queued one (same look and version).
  db.jobs = db.jobs.filter((j) => j.id !== 'J-wait');
  db.jobs.push(
    queuedJob('J-wake', { kind: 'tryon', lookId: 'L-1', starter: true }),
    queuedJob('J-adv', { kind: 'advise', lookVersion: 0, starter: true }),
    queuedJob('J-new-try', { kind: 'tryon', lookId: 'L-2' }),
    queuedJob('J-pk', { kind: 'packshot', itemId: 'W-1', lookVersion: 0 }),
    queuedJob('J-in', { kind: 'intake', lookVersion: 0 }),
    queuedJob('J-disc', { kind: 'discover', lookVersion: 0 }),
    queuedJob('J-shop', { kind: 'shopsearch', lookVersion: 0 }),
    queuedJob('J-park', { kind: 'tryon', lookId: 'L-3', state: 'needs_data' }),
  );
  const charges: [string, number][] = [];
  const dropped = quota.trim(db, before, charges as never);
  assert.deepEqual(dropped.sort(), ['J-disc', 'J-in', 'J-new-try', 'J-park', 'J-pk', 'J-shop']);
  assert.deepEqual(db.jobs.map((j) => j.id).sort(), ['J-adv', 'J-wake']);
  assert.deepEqual(charges, [], 'a woken try-on replaces a waiting one: nothing more is spent');

  // A second rating after the starter one is not a follow-up.
  const again = earlyDb();
  again.jobs.push(queuedJob('J-adv-1', { kind: 'advise', lookVersion: 0, state: 'done', createdAt: '2026-12-02T10:02:00.000Z', starter: true }));
  const before2 = snapshot(again);
  again.jobs.push(queuedJob('J-adv-2', { kind: 'advise', lookVersion: 0, starter: true }));
  assert.deepEqual(quota.trim(again, before2), ['J-adv-2']);
});

test('HIGH 1: after an early exit only job.starter follow-ups enter: a finishing setup photo\'s pictures, a woken starter try-on, one starter rating', (t) => {
  const { usage } = ledger(t);
  const quota = accountQuota(quotaConfigFromEnv({}), usage, 'early-provenance', false);
  // (a) a setup photo recognised after the early exit keeps its new catalogue pictures; an edit's picture goes.
  const a = earlyDb();
  const beforeA = snapshot(a);
  a.jobs.push(queuedJob('J-pk-starter', { kind: 'packshot', itemId: 'W-1', lookVersion: 0, starter: true }), queuedJob('J-pk-edit', { kind: 'packshot', itemId: 'W-2', lookVersion: 0 }));
  assert.deepEqual(quota.trim(a, beforeA), ['J-pk-edit']);
  // (b) a woken try-on enters only when it replaces a waiting STARTER try-on; another waking one keeps waiting (no AI).
  const b = earlyDb();
  b.jobs.push(queuedJob('J-w1', { kind: 'tryon', lookId: 'L-1', state: 'needs_data', starter: true }), queuedJob('J-w2', { kind: 'tryon', lookId: 'L-2', state: 'needs_data' }));
  const beforeB = snapshot(b);
  b.jobs = [queuedJob('J-n1', { kind: 'tryon', lookId: 'L-1', starter: true }), queuedJob('J-n2', { kind: 'tryon', lookId: 'L-2' }), queuedJob('J-n3', { kind: 'tryon', lookId: 'L-3', starter: true })];
  // The wake comes from the runner's own write (or a cancellation opening queue room): see H1 for an edit's write.
  assert.deepEqual(quota.trim(b, beforeB, undefined, { starterWake: true }), ['J-n3'], 'a starter-tagged try-on that woke nothing is new work');
  assert.equal(b.jobs.find((j) => j.id === 'J-n1')!.state, 'queued');
  assert.equal(b.jobs.find((j) => j.id === 'J-n2')!.state, 'needs_data', 'the non-starter one keeps waiting, it never runs');
  // (c) at most one starter rating, none once one finished (a deleted job row makes no room), never an edit's rating.
  const c = earlyDb();
  const beforeC = snapshot(c);
  c.jobs.push(queuedJob('J-edit-adv', { kind: 'advise', lookVersion: 0 }));
  assert.deepEqual(quota.trim(c, beforeC), ['J-edit-adv'], 'an item edit\'s rating is suppressed');
  const c2 = earlyDb();
  const beforeC2 = snapshot(c2);
  c2.jobs.push(queuedJob('J-s1', { kind: 'advise', lookVersion: 0, starter: true }), queuedJob('J-s2', { kind: 'advise', lookVersion: 0, starter: true }));
  assert.deepEqual(quota.trim(c2, beforeC2), ['J-s2'], 'one starter rating at most');
  const c3 = earlyDb();
  c3.onboarding!.starterAdvisedAt = '2026-12-02T10:10:00.000Z';
  const beforeC3 = snapshot(c3);
  c3.jobs.push(queuedJob('J-s3', { kind: 'advise', lookVersion: 0, starter: true }));
  assert.deepEqual(quota.trim(c3, beforeC3), ['J-s3'], 'the starter rating already finished: none again, even with its job row deleted');
});

test('early exit over routes: «Відкрити гардероб» with one try-on ready opens early (no ledger close), every new request is 402, «Це я? — Ні» still works', async (t) => {
  const { dir, usage } = ledger(t);
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => tenants.stopAll());
  const a = tenants.forUser('user-early-a');
  const other = tenants.forUser('user-early-b');
  a.runner.stop();
  other.runner.stop();
  const ca: Ctx = { ...a.ctx, drain: () => undefined };
  const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ca, method, p, body) as Promise<any>;
  const at = '2026-12-02T10:00:00.000Z';
  const slots = { top: [], layer: [], bottom: [], shoes: [], accessories: [] };
  await a.store.mutate((db) => {
    db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L-1', 'L-2'], origin: 'agent', createdAt: at, updatedAt: at } as never);
    for (const id of ['L-1', 'L-2']) db.looks.push({ id, rev: 1, capsuleId: 'C-1', name: id, slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'agent', createdAt: at, updatedAt: at } as never);
    db.jobs.push(
      { id: 'J-sl', kind: 'starter_looks', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'done', origin: 'site', createdAt: at } as never,
      { id: 'J-t1', kind: 'tryon', lookId: 'L-1', lookVersion: 1, snapshot: { lookName: 'L-1', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'running', origin: 'site', createdAt: at } as never,
    );
    db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: ['C-1'] };
    // The person the profile shows: a try-on made of them counts as ready (the look cards' rule).
    db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as never);
    db.profile.basePhotoIds = ['P-me'];
  });
  // Nothing ready yet: still 409.
  await assert.rejects(call('PATCH', '/api/onboarding', { complete: true }), (e: HttpError) => e.status === 409);
  assert.equal(a.store.read().onboarding?.earlyExitedAt, undefined);
  // One starter try-on is in: the person may go in early.
  await a.store.mutate((db) => {
    db.jobs.push({ id: 'J-t0', kind: 'tryon', lookId: 'L-2', lookVersion: 1, snapshot: { lookName: 'L-2', slots: [], basePhotoIds: ['P-me'], basePhotoPaths: [] }, instructions: '', state: 'done', origin: 'site', createdAt: at } as never);
    db.results.push({ id: 'R-1', jobId: 'J-t0', lookId: 'L-2', lookVersion: 1, imagePath: 'media/r1.png', tool: 'x', model: 'x', prompt: '', sources: [], usedItemPhotos: true, review: 'pending', favorite: false, createdAt: at } as never);
  });
  const out = await call('PATCH', '/api/onboarding', { complete: true });
  assert.equal(out.backgroundFinishing, true);
  assert.ok(out.earlyExitedAt);
  assert.equal(out.completedAt, undefined);
  assert.equal(usage.getPlan('user-early-a')!.onboardingCompletedAt, null, 'the ledger closes only when the starter work settles');
  assert.equal(a.quota!.status(a.store.read()).paywallRequired, true);
  assert.equal(other.quota!.paywallRequired(other.store.read()), false, 'another account is untouched');

  await assert.rejects(upload(ca, new URLSearchParams({ kind: 'intake', intent: 'garments' }), await noisePng(), 'late.png'), isPaywall());
  await assert.rejects(upload(ca, new URLSearchParams({ kind: 'base' }), await noisePng(), 'base.png'), isPaywall());
  for (const [method, p, body] of [
    ['POST', '/api/discover', { prompt: 'more' }],
    ['POST', '/api/jobs', { lookId: 'L-2' }],
    ['POST', '/api/onboarding/bootstrap-capsules', {}],
    ['POST', '/api/identity/prepare', { facePhotoId: 'P-x', bodyPhotoId: 'P-x' }],
    ['POST', '/api/stores/find', {}],
  ] as [string, string, Record<string, unknown>][]) await assert.rejects(call(method, p, body), isPaywall(), `${method} ${p}`);
  await assert.rejects(call('POST', '/api/results/R-1/review', { decision: 'rework', reason: 'garment' }), isPaywall(), 'a re-run is new AI work');
  assert.ok(!a.store.read().jobs.some((j) => j.kind === 'discover'), 'nothing was queued');

  // «Це я? — Ні» is no AI work: it hides the render and answers 200.
  const rejected = await call('POST', '/api/results/R-1/review', { decision: 'rework', reason: 'face' });
  assert.equal(rejected.result.review, 'rework');
  assert.ok(rejected.result.hiddenAt);
  assert.equal(rejected.retry, undefined);
  // Asking again while the try-on still runs keeps the early exit.
  assert.equal((await call('PATCH', '/api/onboarding', { complete: true })).backgroundFinishing, true);
});

test('early exit: the runner closes the setup and the ledger once the starter work settles (after a finished job and on recover)', async (t) => {
  const { dir, usage } = ledger(t);
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false', quota: { cfg: quotaConfigFromEnv({}), usage } });
  t.after(() => tenants.stopAll());
  const a = tenants.forUser('user-early-run');
  const at = '2026-12-02T10:00:00.000Z';
  // The last starter job (the first rating) is still queued: nothing closes on recover.
  await a.store.mutate((db) => {
    db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: [], earlyExitedAt: at };
    db.jobs.push({ id: 'J-adv', kind: 'advise', lookVersion: 0, snapshot: { lookName: 'Порадник', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: 'Перші образи', state: 'queued', origin: 'site', createdAt: at, starter: true } as never);
  });
  await a.runner.recover();
  assert.equal(a.store.read().onboarding?.completedAt, undefined);
  assert.equal(usage.getPlan('user-early-run')!.onboardingCompletedAt, null);
  // It runs (and fails: no Codex here) — a finished job settles the setup.
  await a.runner.drain();
  const db = a.store.read();
  assert.equal(db.jobs.find((j) => j.id === 'J-adv')?.state, 'error');
  assert.ok(db.onboarding?.completedAt, 'closed by the runner');
  assert.ok(usage.getPlan('user-early-run')!.onboardingCompletedAt, 'the ledger is closed after the write');
  assert.equal(a.quota!.paywallRequired(db), true);
});
