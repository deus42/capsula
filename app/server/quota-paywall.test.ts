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
