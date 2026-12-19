// Regression tests for the second and third reviews of the LookVariant refactor (28.11): one block per finding.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { DB, Job, Look, LookVariant, Slots } from './schema.ts';
import { SCHEMA_VERSION, emptySlots, validateDb } from './schema.ts';
import { createStore, tryStoreLock } from './store.ts';
import { coverNeed, deleteVariant, dispatch, uncoverNeed } from './routes.ts';
import { acceptSuggestion, applyAdvice, seenLookSlots, seenRevs } from './advisor.ts';
import { lookToVariant, migrateLookVariants, promoteVariant, reparentVariant, variantToLook } from './variants.ts';
import { compositionRedirect, coveredLooks, distinctLooks, openSuggestions, sharedAdvice } from '../src/lib.ts';
import { wardrobeFiles } from '../../scripts/migrate-variants.ts';
import { piecesOutsideSet, visibleCapsuleLooks } from '../src/capsule-pieces.ts';
import { variantsOf } from '../src/look-variation.ts';

const at = '2026-11-28T00:00:00.000Z';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const ref = (id: string) => ({ kind: 'item' as const, id });
const need = (id: string) => ({ kind: 'need' as const, id });
const slotsOf = (s: Partial<Slots>): Slots => ({ ...emptySlots(), ...s });

/** Colourless pieces (so closeness is by piece only): tops T1–T3, bottoms B1–B2, shoes S1–S3, accessory A1. */
function fixture(): DB {
  const item = (id: string, category: DB['items'][number]['category']) => ({ id, rev: 1, category, title: id, status: 'confirmed' as const, photoIds: ['P-1'], origin: 'candidate' as const, history: [], createdAt: at, updatedAt: at });
  const main = slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] });
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 1,
    updatedAt: at,
    photos: [
      { id: 'P-1', kind: 'source', path: 'assets/photos/a.jpeg', originalName: 'a.jpeg', source: 'upload', createdAt: at },
      { id: 'P-2', kind: 'source', path: 'assets/photos/b.jpeg', originalName: 'b.jpeg', source: 'upload', createdAt: at },
      { id: 'P-worn', kind: 'worn', path: 'media/worn.jpg', originalName: 'worn.jpg', source: 'upload', createdAt: at },
    ],
    items: [item('T1', 'tees'), item('T2', 'tees'), item('T3', 'shirts'), item('B1', 'trousers'), item('B2', 'trousers'), item('S1', 'shoes'), item('S2', 'shoes'), item('S3', 'shoes'), item('A1', 'accessories')],
    needs: [{ id: 'N-1', rev: 1, title: 'Top need', category: 'tees', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'source', createdAt: at, updatedAt: at }],
    products: [],
    looks: [{ id: 'L-1', rev: 1, capsuleId: 'C-1', name: 'One', slots: main, version: 1, versions: [{ version: 1, slots: main, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at }],
    variants: [],
    capsules: [{ id: 'C-1', rev: 1, name: 'Smart', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L-1'], origin: 'owner', createdAt: at, updatedAt: at }],
    jobs: [],
    results: [],
    comparisons: [],
    profile: {
      rev: 1,
      basePhotoIds: ['P-2'],
      measurements: { height: { value: null }, chest: { value: null }, waist: { value: null }, hips: { value: null }, shoulders: { value: null }, sleeve: { value: null }, inseam: { value: null }, foot: { value: null } },
      knownSizes: [],
      preferences: { comfort: '', materials: '', fit: '', branding: '' },
    },
    settings: { codexModel: 'test-model', reasoningEffort: 'medium', tailscaleLogin: '' },
  };
}

const look = (id: string, slots: Slots, extra: Partial<Look> & Record<string, unknown> = {}): Look =>
  ({ id, rev: 1, capsuleId: 'C-1', name: id, slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at, ...extra }) as Look;
const variant = (id: string, lookId: string, slots: Slots, extra: Partial<LookVariant> = {}): LookVariant =>
  ({ id, rev: 1, lookId, name: id, slots, version: 1, versions: [{ version: 1, slots, at }], origin: 'owner', createdAt: at, updatedAt: at, ...extra });
const addLook = (db: DB, l: Look) => { db.looks.push(l); db.capsules.find((c) => c.id === l.capsuleId)!.lookIds.push(l.id); };
const job = (id: string, lookId: string, extra: Partial<Job> = {}): Job =>
  ({ id, lookId, lookVersion: 1, snapshot: { lookName: lookId, slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'done', origin: 'site', createdAt: at, ...extra });
const result = (id: string, jobId: string, lookId: string, extra: Partial<DB['results'][number]> = {}) =>
  ({ id, jobId, lookId, lookVersion: 1, imagePath: `${id}.png`, tool: 't', model: 'm', prompt: '', sources: [], usedItemPhotos: false, review: 'accepted' as const, favorite: false, createdAt: at, ...extra });

function setup(seed: () => DB = fixture, autoTryOn?: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-variants-'));
  const store = createStore(dir, seed);
  let drained = 0;
  const ctx = { store, projectRoot: dir, drain: () => void drained++, autoTryOn };
  const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx, method, p, body) as Promise<any>;
  return { dir, store, call, drained: () => drained };
}

// ── 1. Undo restores exactly the compositions a cover changed ──
test('1: uncover restores only the covered compositions, follows a moved or promoted variant, and is pruned on delete', () => {
  const seed = () => {
    const db = fixture();
    // The look already wears the owner's tee; its variant planned the purchase instead.
    db.looks[0].slots.accessories = [ref('A1')];
    db.looks[0].versions[0].slots = db.looks[0].slots;
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [need('N-1')], bottom: [ref('B1')], shoes: [ref('S1')] }))];
    addLook(db, look('L-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] })));
    return db;
  };
  const db = seed();
  const cover = coverNeed(db, 'N-1', 'T1', false);
  assert.deepEqual(cover.looks, [{ lookId: 'L-1', variantId: 'V-1' }]);
  assert.deepEqual(db.needs[0].coveredLookIds, [], 'the look\'s own composition did not change');
  assert.deepEqual(db.needs[0].coveredVariantIds, ['V-1']);
  assert.equal(validateDb(db), null);
  assert.deepEqual(coveredLooks(db, db.needs[0]).map((l) => l.id), ['L-1'], 'Shopping shows the variant\'s look once');
  const before = structuredClone(db.looks[0]);
  uncoverNeed(db, 'N-1', false);
  assert.deepEqual(db.looks[0], before, 'the unchanged main look keeps the owner\'s tee and its version');
  assert.deepEqual(db.variants![0].slots.top, [need('N-1')]);
  assert.equal(db.needs[0].coveredVariantIds, undefined);

  // A variant that moved to another look is still restored there.
  const moved = seed();
  coverNeed(moved, 'N-1', 'T1', false);
  reparentVariant(moved, moved.variants![0], moved.looks.find((l) => l.id === 'L-2')!);
  uncoverNeed(moved, 'N-1', false);
  assert.deepEqual(moved.variants![0].slots.top, [need('N-1')], 'the moved variant gets its stand-in back');
  assert.deepEqual(moved.looks[0].slots.top, [ref('T1')]);

  // After «Зробити головним» the covered composition is the look's own: the mark follows it.
  const promoted = seed();
  coverNeed(promoted, 'N-1', 'T1', false);
  promoteVariant(promoted, promoted.looks[0], promoted.variants![0]);
  assert.deepEqual(promoted.needs[0].coveredLookIds, ['L-1']);
  assert.equal(promoted.needs[0].coveredVariantIds, undefined);
  uncoverNeed(promoted, 'N-1', false);
  assert.deepEqual(promoted.looks[0].slots.top, [need('N-1')], 'the promoted composition is restored');
  assert.deepEqual(promoted.variants![0].slots.top, [ref('T1')], 'the demoted original keeps the owner\'s tee');

  // A variant that becomes a look of its own carries its mark as a look.
  const detached = seed();
  coverNeed(detached, 'N-1', 'T1', false);
  const standalone = variantToLook(detached, detached.variants![0]);
  assert.deepEqual(detached.needs[0].coveredLookIds, [standalone.id]);
  assert.equal(detached.needs[0].coveredVariantIds, undefined);
  assert.equal(validateDb(detached), null);

  // A deleted variant leaves no dangling mark; validateDb refuses one.
  const deleted = seed();
  coverNeed(deleted, 'N-1', 'T1', false);
  deleteVariant(deleted, 'V-1');
  assert.equal(deleted.needs[0].coveredVariantIds, undefined);
  assert.equal(validateDb(deleted), null);
  const broken = structuredClone(deleted);
  broken.needs[0].coveredVariantIds = ['V-gone'];
  assert.match(validateDb(broken) ?? '', /немає варіанта образу/);
});

test('1: a purchase records changed variants, and the migration moves a covered look\'s mark onto its variant', async () => {
  const { store, call } = setup(() => {
    const db = fixture();
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [need('N-1')], bottom: [ref('B1')], shoes: [ref('S1')] }))];
    db.products = [{ id: 'S-1', rev: 1, needId: 'N-1', store: 'Shop', brand: 'B', model: 'Tee', onlineAvailability: 'unknown', towerAvailability: 'unknown', status: 'option', createdAt: at, updatedAt: at }];
    return db;
  });
  await call('POST', '/api/products/S-1/purchase', {});
  const db = store.read();
  assert.deepEqual(db.needs[0].coveredLookIds, []);
  assert.deepEqual(db.needs[0].coveredVariantIds, ['V-1']);

  const legacy = fixture();
  addLook(legacy, look('L-b', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }), { variantOf: 'L-1' }));
  legacy.needs[0] = { ...legacy.needs[0], status: 'covered', coveredByItem: 'T1', coveredLookIds: ['L-b', 'L-1'] };
  migrateLookVariants(legacy);
  assert.deepEqual(legacy.needs[0].coveredLookIds, ['L-1']);
  assert.deepEqual(legacy.needs[0].coveredVariantIds, ['V-b']);
  assert.equal(validateDb(legacy), null);
});

// ── 2. No edit or accepted proposal makes a duplicate card ──
test('2A: editing a look into a copy is refused; into a near-copy it becomes that look\'s variant (unless it has variants)', async () => {
  const { store, call } = setup(() => {
    const db = fixture();
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    addLook(db, look('L-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] })));
    addLook(db, look('L-3', slotsOf({ top: [ref('T2')], bottom: [ref('B2')], shoes: [ref('S3')], accessories: [ref('A1')] })));
    db.variants.push(variant('V-3', 'L-3', slotsOf({ top: [ref('T2')], bottom: [ref('B2')], shoes: [ref('S2')], accessories: [ref('A1')] })));
    return db;
  });
  const rev = (id: string) => store.read().looks.find((l) => l.id === id)!.rev;
  await assert.rejects(call('PATCH', '/api/looks/L-2', { rev: rev('L-2'), slots: store.read().looks[0].slots }), { status: 409 });
  await assert.rejects(call('PATCH', '/api/looks/L-2', { rev: rev('L-2'), slots: store.read().variants![0].slots }), { status: 409 }, 'a copy of a variant too');
  const near = slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S3')] });
  const out = await call('PATCH', '/api/looks/L-2', { rev: rev('L-2'), slots: near });
  assert.equal(out.lookId, 'L-1', 'the edited look folds under the look it is one piece from');
  assert.ok(out.variant?.id);
  let db = store.read();
  assert.ok(!db.looks.some((l) => l.id === 'L-2'));
  assert.deepEqual(db.capsules[0].lookIds, ['L-1', 'L-3']);
  assert.equal(db.variants!.find((v) => v.id === out.variant.id)!.legacyLookId, 'L-2');
  // A look with variants of its own stays a look.
  const kept = await call('PATCH', '/api/looks/L-3', { rev: rev('L-3'), slots: slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')], accessories: [ref('A1')] }) });
  assert.equal(kept.id, 'L-3');
  db = store.read();
  assert.ok(db.looks.some((l) => l.id === 'L-3'));
  assert.equal(validateDb(db), null);
});

test('2B: a proposal whose purchase is an open need is compared as that need; accepting a near-copy makes a variant', async () => {
  const proposal = (id: string, slots: Slots) => ({ id, kind: 'look' as const, status: 'open' as const, name: id, why: '', capsuleId: 'C-1', looks: [{ name: id, why: '', slots, buy: [{ slot: 'top' as const, title: 'Top need', category: 'tees' as const }] }], jobId: 'J-x', createdAt: at });
  const seed = () => {
    const db = fixture();
    db.looks[0].slots.top = [need('N-1')];
    db.looks[0].versions[0].slots = db.looks[0].slots;
    db.suggestions = [proposal('A-same', slotsOf({ bottom: [ref('B1')], shoes: [ref('S1')] })), proposal('A-near', slotsOf({ bottom: [ref('B1')], shoes: [ref('S2')] }))];
    return db;
  };
  const db = seed();
  assert.deepEqual(openSuggestions(db), [], 'both would repeat the look once the purchase is reused');
  const { call } = setup(seed);
  await assert.rejects(call('POST', '/api/suggestions/A-same/accept'), { status: 409 });
  await assert.rejects(call('POST', '/api/suggestions/A-near/accept'), { status: 409 });
  // Accepting directly never inserts a duplicate look.
  const same = seed();
  const a = acceptSuggestion(same, same.suggestions![0]);
  assert.deepEqual(a.lookIds, []);
  assert.equal(a.href, '/looks/L-1');
  assert.equal(same.looks.length, 1);
  assert.equal(same.needs.length, 1, 'the open purchase is reused');
  const near = seed();
  const b = acceptSuggestion(near, near.suggestions![1]);
  assert.deepEqual(b.lookIds, []);
  assert.equal(near.looks.length, 1);
  assert.equal(near.variants!.length, 1);
  assert.equal(near.variants![0].lookId, 'L-1');
  assert.deepEqual(near.variants![0].slots.top, [need('N-1')]);
  assert.equal(b.href, `/looks/L-1?v=${near.variants![0].id}`);
  assert.deepEqual(b.variants, [{ lookId: 'L-1', variantId: near.variants![0].id }]);
  assert.equal(validateDb(near), null);
});

// ── 3. The migration never hides a visible look ──
test('3: a visible look linked to a disliked look stays a visible look of its own', () => {
  const db = fixture();
  db.looks[0].disliked = true;
  addLook(db, look('L-liked', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }), { variantOf: 'L-1', favorite: true }));
  // Two pieces from the disliked look, so not hidden as «схожий на прихований».
  addLook(db, look('L-plain', slotsOf({ top: [ref('T2')], bottom: [ref('B2')], shoes: [ref('S1')] }), { variantOf: 'L-1' }));
  // A hidden near-copy of the disliked look may still go under it: both sides are hidden.
  addLook(db, look('L-hidden', slotsOf({ top: [ref('T3')], bottom: [ref('B1')], shoes: [ref('S1')] }), { variantOf: 'L-1' }));
  migrateLookVariants(db);
  assert.equal(validateDb(db), null);
  const visible = distinctLooks(db, db.looks).map((l) => l.id);
  assert.deepEqual(visible.sort(), ['L-liked', 'L-plain'], 'both visible looks keep their own cards');
  assert.deepEqual(db.variants!.map((v) => [v.legacyLookId, v.lookId]), [['L-hidden', 'L-1']], 'only hidden history goes under the disliked look');
});

// ── 4. Promotion never revives a stale score or files a wear under the swapped outfit ──
test('4: promotion drops a stale score; a wear started before it is refused by the composition revision', async () => {
  const db = fixture();
  db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
  db.looks[0].slots = slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] });
  db.looks[0].versions.push({ version: 2, slots: db.looks[0].slots, at });
  db.looks[0].version = 2;
  db.looks[0].advice = { score: 9, why: 'for version 1', version: 1 };
  promoteVariant(db, db.looks[0], db.variants[0]);
  assert.equal(db.looks[0].version, 1, 'the incoming composition has version 1, like the stale score');
  assert.equal(db.looks[0].advice, undefined);
  assert.equal(sharedAdvice(db, db.looks[0]), null);

  const { store, call } = setup(() => {
    const d = fixture();
    d.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    return d;
  });
  const before = store.read();
  const pinned = { lookVersion: before.variants![0].version, compRev: before.variants![0].rev };
  // The main look's tab still shows the old main outfit, now the demoted variant (it has a fresh id, same version).
  const mainPin = { lookVersion: before.looks[0].version, compRev: before.looks[0].rev };
  await call('POST', '/api/variants/V-1/primary', {});
  // The old variant id is gone (it now opens the look), so a wear started on it cannot land on the demoted outfit.
  await assert.rejects(call('POST', '/api/looks/L-1/wears', { key: 'k-1', photoIds: ['P-worn'], variantId: 'V-1', ...pinned }), { status: 404 });
  await assert.rejects(call('POST', '/api/looks/L-1/wears', { key: 'k-1b', photoIds: ['P-worn'], ...mainPin }), { status: 409, message: 'Образ щойно оновився — спробуй ще раз' });
  assert.equal(store.read().wears?.length ?? 0, 0);
  const fresh = store.read().variants![0];
  assert.notEqual(fresh.id, 'V-1');
  const ok = await call('POST', '/api/looks/L-1/wears', { key: 'k-2', photoIds: ['P-worn'], variantId: fresh.id, lookVersion: fresh.version, compRev: fresh.rev });
  assert.equal(ok.wear.variantId, fresh.id);
  const legacy = await call('POST', '/api/looks/L-1/wears', { key: 'k-3', photoIds: ['P-worn'] });
  assert.equal(legacy.wear.lookId, 'L-1', 'callers without compRev still work');
});

// ── 5. The explicit migration for every wardrobe ──
test('5: migrate-variants folds an implicit-only wardrobe with a backup, is idempotent, and refuses a running job', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-migrate-'));
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'migrate-variants.ts'), '--data-dir', dir, ...args], { encoding: 'utf8' });
  try {
    const implicit = fixture();
    addLook(implicit, look('L-near', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] })));
    assert.equal(validateDb(implicit), null, 'a current database with a near-copy and no variantOf');
    const busy = structuredClone(implicit);
    busy.jobs.push(job('J-run', 'L-1', { state: 'running' }));
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(implicit));
    fs.mkdirSync(path.join(dir, 'users', 'u-1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'users', 'u-1', 'db.json'), JSON.stringify(implicit));
    fs.mkdirSync(path.join(dir, 'users', 'u-2'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'users', 'u-2', 'db.json'), JSON.stringify(busy));
    assert.equal(wardrobeFiles(dir).length, 3);

    const dry = run('--dry-run');
    assert.equal(dry.status, 1, 'the running job makes the run fail');
    assert.match(dry.stdout, /would-migrate/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8')).variants.length, 0, 'a dry run writes nothing');

    const first = run();
    assert.equal(first.status, 1);
    const lines = first.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.file, l.status, l.migrated]), [['db.json', 'migrated', 1], ['users/u-1/db.json', 'migrated', 1], ['users/u-2/db.json', 'refused', 0]]);
    for (const file of ['db.json', 'users/u-1/db.json']) {
      const db = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as DB;
      assert.equal(validateDb(db), null);
      assert.deepEqual(db.looks.map((l) => l.id), ['L-1']);
      assert.equal(db.variants![0].legacyLookId, 'L-near');
      const backups = fs.readdirSync(path.dirname(path.join(dir, file))).filter((f) => f.startsWith('db.json.pre-variants-'));
      assert.equal(backups.length, 1);
      assert.equal((JSON.parse(fs.readFileSync(path.join(path.dirname(path.join(dir, file)), backups[0]), 'utf8')) as DB).looks.length, 2, 'the backup is the old wardrobe');
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'users', 'u-2', 'db.json'), 'utf8')).looks.length, 2, 'a busy wardrobe is left as it was');

    const again = run();
    assert.match(again.stdout, /"file":"db.json","status":"unchanged"/);
    assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('db.json.pre-variants-')).length, 1, 'no second backup');
    const free = tryStoreLock(dir);
    assert.ok(free, 'the lock is released');
    free.release();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6. A full-set swap is checked with the edited composition's new pieces ──
test('6: replacing a set piece worn only by the edited variant succeeds', async () => {
  const { store, call } = setup(() => {
    const db = fixture();
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    db.capsules[0].pieces = [ref('T1'), ref('B1'), ref('S1'), ref('S2')];
    return db;
  });
  const db = store.read();
  const v = db.variants![0];
  const out = await call('PATCH', '/api/variants/V-1', { rev: v.rev, slots: { ...v.slots, shoes: [ref('S3')] }, capsuleRev: db.capsules[0].rev, replaceCapsulePiece: 'item:S2' });
  assert.equal(out.variant.id, 'V-1');
  const after = store.read();
  assert.deepEqual(after.variants![0].slots.shoes, [ref('S3')]);
  assert.deepEqual(after.capsules[0].pieces!.map((r) => r.id).sort(), ['B1', 'S1', 'S3', 'T1']);
  // Giving up a piece the look itself still wears is refused as before.
  await assert.rejects(call('PATCH', '/api/variants/V-1', { rev: after.variants![0].rev, slots: { ...v.slots, shoes: [ref('S2')] }, capsuleRev: after.capsules[0].rev, replaceCapsulePiece: 'item:S1' }), { status: 409 }, 'the main look still wears S1');
});

// ── 7. Saved links follow a moved, detached or promoted composition ──
test('7: old links redirect after a variant moves, detaches or is promoted', () => {
  const db = fixture();
  addLook(db, look('L-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] })));
  db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }), { legacyLookId: 'L-old' })];
  assert.equal(compositionRedirect(db, 'L-1', 'V-1'), undefined);
  assert.equal(compositionRedirect(db, 'L-old'), '/looks/L-1?v=V-1');
  reparentVariant(db, db.variants[0], db.looks[1]);
  assert.equal(compositionRedirect(db, 'L-1', 'V-1'), '/looks/L-2?v=V-1', 'a link to the old parent follows the variant');
  const standalone = variantToLook(db, db.variants[0]);
  assert.deepEqual(standalone.legacyIds, ['V-1', 'L-old']);
  assert.equal(validateDb(db), null);
  assert.equal(compositionRedirect(db, 'L-2', 'V-1'), `/looks/${standalone.id}`);
  assert.equal(compositionRedirect(db, 'V-1'), `/looks/${standalone.id}`);
  assert.equal(compositionRedirect(db, 'L-old'), `/looks/${standalone.id}`);
  assert.equal(compositionRedirect(db, 'L-1', 'V-nowhere'), '/looks/L-1');

  const promoted = fixture();
  promoted.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }), { legacyLookId: 'L-old' })];
  promoteVariant(promoted, promoted.looks[0], promoted.variants[0]);
  assert.deepEqual(promoted.looks[0].legacyIds, ['V-1', 'L-old']);
  assert.equal(promoted.variants[0].legacyLookId, undefined, 'the demoted composition no longer claims the old link');
  assert.equal(compositionRedirect(promoted, 'L-old'), '/looks/L-1');
  assert.equal(compositionRedirect(promoted, 'L-1', 'V-1'), '/looks/L-1');
  const broken = structuredClone(promoted);
  broken.looks[0].legacyIds = [''];
  assert.match(validateDb(broken) ?? '', /попередні id/);
});

// ── 8. validateDb refuses inconsistent history ──
test('8: validateDb checks variant versions, results against their jobs, and wear renders against the wear', () => {
  const db = fixture();
  const vslots = slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] });
  db.variants = [variant('V-1', 'L-1', vslots)];
  db.jobs.push(job('J-main', 'L-1'), job('J-v', 'L-1', { variantId: 'V-1' }));
  db.results.push(result('R-main', 'J-main', 'L-1'), result('R-v', 'J-v', 'L-1', { variantId: 'V-1' }));
  db.wears = [{ id: 'E-1', lookId: 'L-1', variantId: 'V-1', lookVersion: 1, photoIds: ['P-worn'], resultId: 'R-v', key: 'k', createdAt: at }];
  assert.equal(validateDb(db), null);
  const broken: [string, (d: DB) => void, RegExp][] = [
    ['empty versions', (d) => { d.variants![0].versions = []; d.wears = []; }, /немає версій/],
    ['duplicate version', (d) => { d.variants![0].versions.push({ version: 1, slots: vslots, at }); }, /повторна версія/],
    ['malformed version', (d) => { d.variants![0].versions.push({ version: 0, slots: vslots, at }); }, /некоректна/],
    ['malformed version pieces', (d) => { d.variants![0].versions.push({ version: 2, slots: { top: 'x' } as unknown as Slots, at }); }, /некоректні речі/],
    ['missing kept version', (d) => { d.variants![0].keptVersion = 5; }, /збереженої версії/],
    ['variant result of a main-look job', (d) => { d.results[1].jobId = 'J-main'; }, /завдання іншого образу/],
    ['variant result at a version it never had', (d) => { d.results[1].lookVersion = 99; d.jobs[1].lookVersion = 99; d.wears = []; }, /немає версії варіанта/],
    ['result version other than its job', (d) => { d.looks[0].versions.push({ version: 2, slots: d.looks[0].slots, at }); d.results[0].lookVersion = 2; }, /завдання іншого образу/],
    ['result version not positive', (d) => { d.results[0].lookVersion = 0; }, /некоректна версія/],
    ['wear pinned to the main look\'s render', (d) => { d.wears![0].resultId = 'R-main'; }, /рендер іншого образу/],
  ];
  for (const [label, breakIt, error] of broken) {
    const copy = structuredClone(db);
    breakIt(copy);
    assert.match(validateDb(copy) ?? '', error, label);
  }
});

// ── 9. Migration: final parents in the report, and cycles resolved the same way in any order ──
test('9: migration pairs name the final look, and a variantOf cycle has one root in any order', () => {
  const db = fixture();
  db.looks[0].favorite = true;
  // L-c is a near-copy of the liked L-1 and has its own explicit variant L-d: both end under L-1.
  addLook(db, look('L-c', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] })));
  addLook(db, look('L-d', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')], accessories: [ref('A1')] }), { variantOf: 'L-c' }));
  const out = migrateLookVariants(db);
  assert.equal(validateDb(db), null);
  for (const pair of out.pairs) assert.equal(pair.toLookId, db.variants!.find((v) => v.id === pair.variantId)!.lookId, `${pair.from} points at its final look`);
  assert.deepEqual(out.pairs.map((p) => [p.from, p.toLookId]).sort(), [['L-c', 'L-1'], ['L-d', 'L-1']]);

  const cycle = (order: 'xy' | 'yx') => {
    const d = fixture();
    d.looks = [];
    d.capsules[0].lookIds = [];
    const x = look('L-x', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] }), { variantOf: 'L-y' });
    const y = look('L-y', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] }), { variantOf: 'L-x', favorite: true });
    for (const l of order === 'xy' ? [x, y] : [y, x]) addLook(d, l);
    migrateLookVariants(d);
    assert.equal(validateDb(d), null);
    return { looks: d.looks.map((l) => l.id), variants: d.variants!.map((v) => [v.legacyLookId, v.lookId]) };
  };
  assert.deepEqual(cycle('xy'), { looks: ['L-y'], variants: [['L-x', 'L-y']] }, 'the liked look of the cycle is its root');
  assert.deepEqual(cycle('yx'), cycle('xy'));
});

// ── 10. Older open tabs creating a variant through POST /api/looks still get an id ──
test('10: the legacy POST /api/looks variant reply carries the variant id', async () => {
  const { store, call } = setup();
  const base = store.read().looks[0];
  const out = await call('POST', '/api/looks', { variant: { lookId: base.id, rev: base.rev, slot: 'shoes', from: ref('S1'), to: ref('S2') } });
  assert.match(out.id, /^V-/);
  assert.equal(out.id, out.variant.id);
  assert.equal(out.lookId, base.id);
  assert.equal(compositionRedirect(store.read(), out.id), `/looks/${base.id}?v=${out.id}`, '/looks/<id> redirects to the variant');
});

// ── 11. Deleting a purchase or a shop option refreshes the try-ons it changed ──
test('11: deleting a need or product re-renders changed looks and variants and drops obsolete waiting try-ons', async () => {
  const seed = () => {
    const db = fixture();
    db.products = [{ id: 'S-1', rev: 1, needId: 'N-1', store: 'Shop', brand: 'B', model: 'Tee', onlineAvailability: 'unknown', towerAvailability: 'unknown', status: 'option', createdAt: at, updatedAt: at }];
    db.looks[0].slots.top = [need('N-1')];
    db.looks[0].versions[0].slots = db.looks[0].slots;
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [{ kind: 'product', id: 'S-1' }], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    db.jobs.push(job('J-old', 'L-1', { state: 'queued' }), job('J-old-v', 'L-1', { variantId: 'V-1', state: 'needs_data' }));
    return db;
  };
  for (const [route, target] of [['/api/needs/N-1', 'L-1'], ['/api/products/S-1', 'V-1']] as const) {
    const { store, call, drained } = setup(seed);
    await call('DELETE', route);
    const db = store.read();
    assert.equal(drained(), 1, `${route}: the runner is woken`);
    const changed = target === 'L-1' ? db.looks[0] : db.variants![0];
    assert.equal(changed.version, 2, `${route}: the composition got a new version`);
    const tryons = db.jobs.filter((j) => (target === 'L-1' ? !j.variantId : j.variantId === 'V-1'));
    assert.deepEqual(tryons.map((j) => [j.lookVersion, j.state]), [[2, 'queued']], `${route}: the old waiting try-on is gone, a fresh one is queued`);
    assert.equal(validateDb(db), null);
  }
  // Try-ons by hand: nothing new is queued, but the obsolete one still goes.
  const manual = setup(seed, false);
  await manual.call('DELETE', '/api/needs/N-1');
  assert.deepEqual(manual.store.read().jobs.filter((j) => !j.variantId).map((j) => j.id), []);
});

// ── 12. Switching variants moves nothing ──
test('12: the look page keeps the verdict line with a non-breaking space and the wear section below the deck', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'src', 'pages', 'Look.tsx'), 'utf8');
  const verdict = source.slice(source.indexOf('className="item-verdict"'), source.indexOf('</p>', source.indexOf('className="item-verdict"')));
  assert.match(verdict, /rating === null && !indoor && '\\u00a0'/);
  assert.doesNotMatch(verdict, /&& ' '\}/, 'a collapsible space would let the line collapse');
  const deck = source.indexOf('<LookDeck');
  const asks = source.indexOf('deck-asks');
  const wear = source.indexOf('<WearPair');
  assert.ok(deck > 0 && asks > deck && wear > asks, 'the wear section comes after the deck and its questions');
});

// ════ Third review (Pass 3) ════

// ── P3 #5 (High). The runbook migrates while nothing can write ──
test('P3 #5: the variants runbook pulls, stops, dry-runs, migrates and only then starts the new image', () => {
  const readme = fs.readFileSync(path.join(ROOT, 'deploy', 'README.md'), 'utf8');
  const section = readme.slice(readme.indexOf('### Look variants'), readme.indexOf('## AI without an API key'));
  const at = (needle: string) => {
    const i = section.indexOf(needle);
    assert.ok(i >= 0, `the runbook has «${needle}»`);
    return i;
  };
  const pull = at('docker compose pull capsula');
  const stop = at('docker compose stop capsula');
  const dry = at('migrate-variants.ts --data-dir /data --dry-run');
  const run = section.indexOf('migrate-variants.ts --data-dir /data\n');
  const up = at('docker compose up -d capsula\n');
  const health = at('/health\n');
  assert.ok(pull < stop && stop < dry && dry < run && run < up && up < health, 'pull → stop → dry run → migrate → start → health');
  assert.ok(section.match(/docker compose run --rm --no-deps capsula/g)?.length === 2, 'both runs use a one-off container without starting the service');
  assert.match(section, /`\/health` does not read any wardrobe/);
  assert.match(section, /no\s+`invalid` and no `refused`/);
  assert.doesNotMatch(section, /docker exec/, 'never against the running container');
});

// ── P3 #1. Undo never takes a piece out of a closed set that another composition still wears ──
function setFixture(extraGarments = 0) {
  const db = fixture();
  const item = (id: string, category: DB['items'][number]['category']) => ({ ...db.items[0], id, title: id, category });
  for (let i = 1; i <= 20; i++) db.items.push(item(`G${i}`, 'shirts'));
  // Sibling 1 (the look) wears T1; sibling 2 (its variant) plans the purchase N-1.
  db.variants = [variant('V-1', 'L-1', slotsOf({ top: [need('N-1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
  db.capsules[0].pieces = [ref('T1'), need('N-1'), ref('B1'), ref('S1'), ref('S2'), ...Array.from({ length: extraGarments }, (_, i) => ref(`G${i + 1}`))];
  return db;
}
const misfits = (db: DB) => db.capsules.flatMap((c) => visibleCapsuleLooks(db, c).flatMap((l) => [l.slots, ...variantsOf(db, l.id).map((v) => v.slots)]).flatMap((slots) => piecesOutsideSet(db, c, slots)));

test('P3 #1: undoing a cover keeps the item a sibling still wears and brings the need back beside it', () => {
  const db = setFixture();
  coverNeed(db, 'N-1', 'T1', false);
  assert.deepEqual(db.capsules[0].pieces!.filter((r) => r.id === 'T1' || r.id === 'N-1'), [ref('T1')], 'the cover dedupes N-1 into T1');
  assert.deepEqual(db.needs[0].coveredCapsuleIds, ['C-1']);
  uncoverNeed(db, 'N-1', false);
  assert.deepEqual(db.looks[0].slots.top, [ref('T1')], 'sibling 1 still wears T1');
  assert.deepEqual(db.variants![0].slots.top, [need('N-1')], 'sibling 2 has the purchase back');
  const pieces = db.capsules[0].pieces!;
  assert.ok(pieces.some((r) => r.kind === 'item' && r.id === 'T1'), 'T1 stays in the set');
  assert.ok(pieces.some((r) => r.kind === 'need' && r.id === 'N-1'), 'N-1 is back in the set');
  assert.deepEqual(misfits(db), []);
  assert.equal(validateDb(db), null);

  // Nobody else wears the item: the undo replaces it in the set as before.
  const alone = setFixture();
  alone.looks[0].slots.top = [ref('T3')];
  alone.looks[0].versions[0].slots = alone.looks[0].slots;
  alone.capsules[0].pieces!.push(ref('T3'));
  coverNeed(alone, 'N-1', 'T1', false);
  uncoverNeed(alone, 'N-1', false);
  assert.ok(!alone.capsules[0].pieces!.some((r) => r.id === 'T1'), 'T1 leaves the set again');
  assert.ok(alone.capsules[0].pieces!.some((r) => r.id === 'N-1'));
  assert.deepEqual(misfits(alone), []);
});

test('P3 #1: an undo that would overfill the closed set is refused with 409 and changes nothing', async () => {
  // A set at the hard ceiling: 24 garments (T1, N-1, B1, G1–G19, T2, T3).
  const seed = () => {
    const db = setFixture(19);
    db.capsules[0].pieces!.push(ref('T2'), ref('T3'));
    return db;
  };
  assert.equal(validateDb(seed()), null, '24 garments: the set is full');
  const { store, call } = setup(seed);
  await call('POST', '/api/needs/N-1/cover', { itemId: 'T1' });
  // The cover freed a place; the owner fills it before undoing.
  await store.mutate((db) => { db.capsules[0].pieces!.push(ref('G20')); });
  const before = store.read();
  await assert.rejects(call('POST', '/api/needs/N-1/uncover'), { status: 409, message: 'У капсулі «Smart» немає вільного місця, щоб повернути «Top need» у набір' });
  const after = store.read();
  assert.deepEqual(after.capsules, before.capsules);
  assert.deepEqual(after.variants, before.variants, 'the variant keeps T1: the mutation rolled back');
  assert.equal(after.needs[0].status, 'covered');
  const { enPatterns } = await import('../src/i18n/en.ts');
  assert.ok(enPatterns.some(([re]) => re.test('У капсулі «Smart» немає вільного місця, щоб повернути «Top need» у набір')), 'the message has an English line');
});

// ── P3 #2A. Moving a look to another capsule runs the same checks as editing it ──
test('P3 #2A: a capsule move refuses a copy, folds a near-copy, and checks every variant against the destination', async () => {
  const seed = (l2: Slots, v2?: Slots, pieces?: string[]) => () => {
    const db = fixture();
    addLook(db, look('L-2', l2));
    if (v2) db.variants = [variant('V-2', 'L-2', v2)];
    db.capsules.push({ ...db.capsules[0], id: 'C-2', name: 'Med', lookIds: [], ...(pieces ? { pieces: pieces.map(ref) } : {}) });
    addLook(db, look('L-9', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] }), { capsuleId: 'C-2' }));
    return db;
  };
  // An exact copy of the destination's look.
  const dup = setup(seed(slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] })));
  await assert.rejects(dup.call('PATCH', '/api/looks/L-2', { capsuleId: 'C-2' }), { status: 409, message: 'Такий образ уже є в цій капсулі' });
  assert.equal(dup.store.read().looks.find((l) => l.id === 'L-2')!.capsuleId, 'C-1', 'nothing moved');

  // A one-piece near-copy becomes the destination look's variant.
  const near = setup(seed(slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S2')] })));
  const out = await near.call('PATCH', '/api/looks/L-2', { capsuleId: 'C-2' });
  assert.equal(out.lookId, 'L-9');
  assert.equal(out.variant.legacyLookId, 'L-2');
  let db = near.store.read();
  assert.ok(!db.looks.some((l) => l.id === 'L-2'));
  assert.deepEqual(db.capsules.find((c) => c.id === 'C-1')!.lookIds, ['L-1']);
  assert.deepEqual(db.capsules.find((c) => c.id === 'C-2')!.lookIds, ['L-9']);
  assert.equal(validateDb(db), null);

  // A look whose variant is an exact copy of the destination's look.
  const vdup = setup(seed(slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S1')] }), slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] })));
  await assert.rejects(vdup.call('PATCH', '/api/looks/L-2', { capsuleId: 'C-2' }), { status: 409, message: 'Такий образ уже є в цій капсулі' });
  assert.equal(vdup.store.read().looks.find((l) => l.id === 'L-2')!.capsuleId, 'C-1');

  // A variant with a piece outside the destination's closed set.
  const out2 = setup(seed(slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] }), slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S2')] }), ['T2', 'T3', 'B1', 'B2', 'S1', 'S3']));
  await assert.rejects(out2.call('PATCH', '/api/looks/L-2', { capsuleId: 'C-2' }), { status: 409, message: /Поза набором капсули «Med»: S2/ });
  db = out2.store.read();
  assert.equal(db.looks.find((l) => l.id === 'L-2')!.capsuleId, 'C-1');
  // Moving to the same capsule is not a move: no fold, no refusal.
  const same = await out2.call('PATCH', '/api/looks/L-2', { capsuleId: 'C-1' });
  assert.equal(same.id, 'L-2');
});

// ── P3 #2B. A stale proposal that lands as a variant still respects the closed set ──
test('P3 #2B: accepting a proposal as a variant refuses a piece outside the capsule set', () => {
  const db = fixture();
  db.capsules[0].pieces = [ref('T1'), ref('B1'), ref('S1')];
  db.suggestions = [{ id: 'A-stale', kind: 'look', status: 'open', name: 'Stale', why: '', capsuleId: 'C-1', looks: [{ name: 'Stale', why: '', slots: slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }) }], jobId: 'J-x', createdAt: at }];
  assert.throws(() => acceptSuggestion(db, db.suggestions![0]), { status: 409, message: /Поза набором капсули «Smart»: S2/ });
  assert.equal(db.variants!.length, 0, 'no variant was added');
  // Inside the set it still becomes the look's variant.
  const ok = fixture();
  ok.capsules[0].pieces = [ref('T1'), ref('B1'), ref('S1'), ref('S2')];
  ok.suggestions = structuredClone(db.suggestions);
  const res = acceptSuggestion(ok, ok.suggestions![0]);
  assert.equal(ok.variants!.length, 1);
  assert.equal(res.href, `/looks/L-1?v=${ok.variants![0].id}`);
  assert.equal(validateDb(ok), null);
});

// ── P3 #4. A late score never lands on an outfit promoted meanwhile ──
test('P3 #4: advice for the old main outfit is ignored after promoting a variant with the same version', () => {
  const seed = () => {
    const db = fixture();
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    return db;
  };
  const reply = { status: 'ok', reason: '', items: [], looks: [{ id: 'L-1', score: 9, weakItem: '', swapTo: '', why: 'for T1/B1/S1' }], newLooks: [], newCapsules: [] };
  const adviseJob = job('J-adv', 'L-1', { kind: 'advise', state: 'running' });

  // The advisor's prompt is built while L-1 shows T1/B1/S1 (version 1); then the variant (also version 1) is promoted.
  const db = seed();
  const seen = seenRevs(db);
  const slots = seenLookSlots(db);
  promoteVariant(db, db.looks[0], db.variants![0]);
  assert.equal(db.looks[0].version, seen.get('L-1'), 'the same version number: the version stamp alone cannot tell');
  const stale = structuredClone(db);
  applyAdvice(db, adviseJob, reply, seen, slots);
  assert.equal(db.looks[0].advice, undefined, 'the late score is not written onto the promoted outfit');
  // Without the pieces snapshot the old score would have landed (the bug).
  applyAdvice(stale, adviseJob, reply, seen);
  assert.equal(stale.looks[0].advice?.score, 9);

  // Unchanged outfits still get their score.
  const calm = seed();
  applyAdvice(calm, adviseJob, reply, seenRevs(calm), seenLookSlots(calm));
  assert.equal(calm.looks[0].advice?.score, 9);
  // The snapshot is a copy: later edits never change what the advisor saw.
  const snap = seenLookSlots(calm);
  calm.looks[0].slots.top.push(ref('T2'));
  assert.deepEqual(snap.get('L-1')!.top, [ref('T1')]);

  // The runner snapshots the pieces beside the versions and passes both.
  const runner = fs.readFileSync(path.join(HERE, 'runner.ts'), 'utf8');
  assert.match(runner, /adviseRevs\.set\(jobId, seenRevs\(db0\)\);\s*adviseSlots\.set\(jobId, seenLookSlots\(db0\)\);/);
  assert.match(runner, /applyAdvice\(db, j, reply as never, adviseRevs\.get\(jobId\), adviseSlots\.get\(jobId\)\)/);
});

// ── P3 #7. Saved links open the right outfit after promotion or a detach-then-refold ──
test('P3 #7: promotion gives the demoted outfit a fresh id; a refolded look keeps its old variant link', async () => {
  // Promotion: /looks/L-1?v=V-1 now opens the promoted outfit (the look itself), never the demoted one.
  const { store, call } = setup(() => {
    const db = fixture();
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    db.jobs.push(job('J-main', 'L-1'), job('J-v', 'L-1', { variantId: 'V-1' }));
    db.results.push(result('R-main', 'J-main', 'L-1'), result('R-v', 'J-v', 'L-1', { variantId: 'V-1' }));
    db.wears = [{ id: 'E-1', lookId: 'L-1', variantId: 'V-1', lookVersion: 1, photoIds: ['P-worn'], resultId: 'R-v', key: 'k', createdAt: at }];
    return db;
  });
  const reply = await call('POST', '/api/variants/V-1/primary', {});
  const db = store.read();
  const demoted = db.variants![0];
  assert.equal(reply.variant.id, demoted.id);
  assert.notEqual(demoted.id, 'V-1');
  assert.deepEqual(db.looks[0].slots.shoes, [ref('S2')], 'the look shows the promoted outfit');
  assert.deepEqual(demoted.slots.shoes, [ref('S1')]);
  assert.equal(compositionRedirect(db, 'L-1', 'V-1'), '/looks/L-1', 'the old variant link opens the promoted outfit');
  assert.equal(compositionRedirect(db, 'V-1'), '/looks/L-1');
  assert.equal(compositionRedirect(db, 'L-1', demoted.id), undefined);
  // Pictures and wears follow their outfits.
  assert.deepEqual(db.results.map((r) => [r.id, r.variantId]), [['R-main', demoted.id], ['R-v', undefined]]);
  assert.deepEqual(db.jobs.map((j) => [j.id, j.variantId]), [['J-main', demoted.id], ['J-v', undefined]]);
  assert.equal(db.wears![0].variantId, undefined);
  assert.equal(validateDb(db), null);

  // Detach then refold: V1 leaves as L-x, later L-x refolds as V2 — the V1 link opens V2.
  const refold = fixture();
  addLook(refold, look('L-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] })));
  refold.variants = [variant('V1', 'L-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S2')] }))];
  const detached = variantToLook(refold, refold.variants[0]);
  assert.deepEqual(detached.legacyIds, ['V1']);
  const v2 = lookToVariant(refold, detached, refold.looks[0]);
  assert.deepEqual(v2.legacyIds, ['V1'], 'the old variant id goes with the composition, not to its new main look');
  assert.equal(refold.looks[0].legacyIds, undefined);
  assert.equal(validateDb(refold), null);
  assert.equal(compositionRedirect(refold, 'L-1', 'V1'), `/looks/L-1?v=${v2.id}`);
  assert.equal(compositionRedirect(refold, 'L-2', 'V1'), `/looks/L-1?v=${v2.id}`);
  assert.equal(compositionRedirect(refold, 'V1'), `/looks/L-1?v=${v2.id}`);
  assert.equal(compositionRedirect(refold, detached.id), `/looks/L-1?v=${v2.id}`);
  // Detaching once more carries every id it was known by.
  const again = variantToLook(refold, v2);
  assert.deepEqual(again.legacyIds, [v2.id, detached.id, 'V1']);
  assert.equal(compositionRedirect(refold, 'L-1', 'V1'), `/looks/${again.id}`);
  const broken = structuredClone(refold);
  broken.variants = [{ ...variant('V-x', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S3')] })), legacyIds: [''] }];
  assert.match(validateDb(broken) ?? '', /Варіант V-x: некоректні попередні id/);
});

test('P3 #7: promotion keeps purchase-undo marks on the right outfits, including both marked', () => {
  const seed = () => {
    const db = fixture();
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    return db;
  };
  const both = seed();
  both.needs[0].coveredLookIds = ['L-1'];
  both.needs[0].coveredVariantIds = ['V-1'];
  const demoted = promoteVariant(both, both.looks[0], both.variants![0]);
  assert.deepEqual(both.needs[0].coveredLookIds, ['L-1']);
  assert.deepEqual(both.needs[0].coveredVariantIds, [demoted.id]);
  assert.equal(validateDb(both), null);

  const lookOnly = seed();
  lookOnly.needs[0].coveredLookIds = ['L-1'];
  const d2 = promoteVariant(lookOnly, lookOnly.looks[0], lookOnly.variants![0]);
  assert.deepEqual(lookOnly.needs[0].coveredLookIds, []);
  assert.deepEqual(lookOnly.needs[0].coveredVariantIds, [d2.id], 'the look\'s mark follows its outfit to the demoted id');
  assert.equal(validateDb(lookOnly), null);

  const variantOnly = seed();
  variantOnly.needs[0].coveredVariantIds = ['V-1'];
  promoteVariant(variantOnly, variantOnly.looks[0], variantOnly.variants![0]);
  assert.deepEqual(variantOnly.needs[0].coveredLookIds, ['L-1']);
  assert.equal(variantOnly.needs[0].coveredVariantIds, undefined);
  assert.equal(validateDb(variantOnly), null);
});

// ── P3 #8. Looks and results are held to the same strict history as variants ──
test('P3 #8: validateDb checks look histories like variants and results against a try-on job of that version', () => {
  const db = fixture();
  db.looks[0].versions.push({ version: 2, slots: db.looks[0].slots, at });
  db.looks[0].version = 2;
  db.jobs.push(job('J-main', 'L-1', { lookVersion: 2 }));
  db.results.push(result('R-main', 'J-main', 'L-1', { lookVersion: 2 }));
  assert.equal(validateDb(db), null);
  const broken: [string, (d: DB) => void, RegExp][] = [
    ['duplicate look history entry', (d) => { d.looks[0].versions.push({ version: 1, slots: d.looks[0].slots, at }); }, /Образ L-1: некоректна або повторна версія/],
    ['look kept version absent', (d) => { d.looks[0].keptVersion = 7; }, /Образ L-1: немає збереженої версії/],
    ['look history with broken pieces', (d) => { d.looks[0].versions[0].slots = { top: 'x' } as unknown as Slots; }, /Образ L-1: версія 1: некоректні речі/],
    ['look without its current version', (d) => { d.looks[0].version = 3; }, /Образ L-1: немає поточної версії/],
    ['job without lookVersion', (d) => { delete (d.jobs[0] as Partial<Job>).lookVersion; }, /Результат R-main: завдання іншого образу/],
    ['main-look result at an absent version', (d) => { d.results[0].lookVersion = 5; d.jobs[0].lookVersion = 5; }, /Результат R-main: немає версії образу/],
    ['result of a non-try-on job', (d) => { d.jobs[0].kind = 'packshot'; d.jobs[0].itemId = 'T1'; }, /Результат R-main: завдання не примірка/],
    ['result of a missing look', (d) => { d.results[0].lookId = 'L-gone'; }, /Результат R-main: немає образу/],
  ];
  for (const [label, breakIt, error] of broken) {
    const copy = structuredClone(db);
    breakIt(copy);
    assert.match(validateDb(copy) ?? '', error, label);
  }
});

test('P3 #8: promotion cleans both histories, so a duplicate entry never survives the swap', () => {
  const db = fixture();
  const vslots = slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] });
  db.variants = [variant('V-1', 'L-1', vslots, { keptVersion: 9 })];
  // Histories a stricter validator refuses (e.g. written before it): a duplicate version and a missing kept version.
  db.variants[0].versions.push({ version: 1, slots: vslots, at, note: 'dup' });
  db.looks[0].versions.push({ version: 1, slots: db.looks[0].slots, at, note: 'dup' });
  const demoted = promoteVariant(db, db.looks[0], db.variants[0]);
  assert.deepEqual(db.looks[0].versions.map((v) => v.version), [1]);
  assert.equal(db.looks[0].keptVersion, undefined, 'a kept version that never existed is dropped');
  assert.deepEqual(demoted.versions.map((v) => v.version), [1]);
  assert.deepEqual(db.looks[0].slots, vslots);
  assert.equal(validateDb(db), null);
});

// ── P3 new. Editing a hidden variant never makes it visible ──
test('P3 hidden: a variant of a disliked look detaches as a disliked look, even beside a visible close look', async () => {
  const { store, call } = setup(() => {
    const db = fixture();
    db.looks[0].disliked = true;
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    // A visible look the edited variant will be one piece from.
    addLook(db, look('L-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] }), { favorite: true }));
    return db;
  });
  const v = store.read().variants![0];
  const out = await call('PATCH', '/api/variants/V-1', { rev: v.rev, slots: slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S2')] }) });
  assert.ok(out.promotedToLookId, 'it detached instead of moving under the visible L-2');
  assert.equal(out.movedToLookId, undefined);
  const db = store.read();
  const detached = db.looks.find((l) => l.id === out.promotedToLookId)!;
  assert.equal(detached.disliked, true);
  assert.ok(!variantsOf(db, 'L-2').length, 'L-2 gained no variant');
  assert.deepEqual(distinctLooks(db, db.looks).map((l) => l.id), ['L-2'], 'only the visible look shows');
  assert.equal(validateDb(db), null);

  // Hidden by its capsule: the detached look stays in that hidden capsule.
  const capsule = setup(() => {
    const db = fixture();
    db.capsules[0].disliked = true;
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
    addLook(db, look('L-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S3')] })));
    return db;
  });
  const cv = capsule.store.read().variants![0];
  const out2 = await capsule.call('PATCH', '/api/variants/V-1', { rev: cv.rev, slots: slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S2')] }) });
  assert.ok(out2.promotedToLookId);
  const d2 = capsule.store.read();
  assert.ok(d2.capsules[0].lookIds.includes(out2.promotedToLookId));
  assert.deepEqual(distinctLooks(d2, d2.looks), []);

  // A visible parent still re-parents as before.
  const visible = fixture();
  visible.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')] }))];
  const detachedVisible = variantToLook(visible, visible.variants[0]);
  assert.equal(detachedVisible.disliked, undefined);
});

// ── Review 7 (29.11): a dress look's shoe and bag swap is one core piece apart ──
test('review 7: a dress look with other shoes and another bag is a variant, not a new look', async (t) => {
  const { tooClose } = await import('../src/look-memory.ts');
  const seed = () => {
    const db = fixture();
    const base = db.items[0];
    db.items.push({ ...base, id: 'D1', category: 'dresses', title: 'D1' }, { ...base, id: 'A2', category: 'accessories', title: 'A2' });
    const dress = slotsOf({ top: [ref('D1')], shoes: [ref('S1')], accessories: [ref('A1')] });
    db.looks.push(look('L-D', dress));
    db.capsules[0].lookIds.push('L-D');
    return db;
  };
  const { dir, store, call } = setup(seed);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const swapped = slotsOf({ top: [ref('D1')], shoes: [ref('S2')], accessories: [ref('A2')] });
  const db = store.read();
  assert.equal(tooClose(db, db.looks.find((l) => l.id === 'L-D')!.slots, swapped), true, 'accessories never count; only the shoes differ among the core pieces');
  // Before the fix the variant was refused as «more than one piece» from its dress look.
  const reply = await call('POST', '/api/looks/L-D/variants', { name: 'Evening', slots: swapped });
  assert.equal(reply.lookId, 'L-D');
  assert.ok(reply.variant, 'saved as the dress look\'s variant');
  const after = store.read();
  assert.deepEqual(variantsOf(after, 'L-D').map((v) => v.name), ['Evening']);
  assert.equal(after.looks.length, db.looks.length, 'no new look');
  assert.equal(validateDb(after), null);
});
