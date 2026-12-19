// Soft capsule sizes (a seasonal guide, a hard ceiling, a starter size) and the atomic one-click replacement of a piece
// across a capsule's looks and variants: every invariant is checked before anything changes, and a refusal changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Capsule, DB, Look, LookVariant, Slots } from './schema.ts';
import { SCHEMA_VERSION, emptySlots, validateDb } from './schema.ts';
import { createStore } from './store.ts';
import { dispatch } from './routes.ts';
import { placePurchaseInSet } from './capsule-membership.ts';
import { applyAdvice } from './advisor.ts';
import { applyDiscover, discoverPrompt } from './discover.ts';
import { CAPSULE_LIMITS, STARTER_CAPSULE_LIMITS, buysFitSet, capsuleGuide, capsuleLimits, capsuleSet, pieceSetError, visibleCapsuleLooks } from '../src/capsule-pieces.ts';
import { replaceInSlots, wearsPiece } from '../src/capsule-replace.ts';
import { itemSearchOptions, openSuggestions } from '../src/lib.ts';
import { en, enPatterns } from '../src/i18n/en.ts';
import { setLanguage, t } from '../src/i18n.ts';

const at = '2026-12-19T00:00:00.000Z';
const ref = (id: string) => ({ kind: 'item' as const, id });
const need = (id: string) => ({ kind: 'need' as const, id });
const product = (id: string) => ({ kind: 'product' as const, id });
const slotsOf = (s: Partial<Slots>): Slots => ({ ...emptySlots(), ...s });
type Category = DB['items'][number]['category'];

const item = (id: string, category: Category, extra: Partial<DB['items'][number]> = {}): DB['items'][number] =>
  ({ id, rev: 1, category, title: id, status: 'confirmed', photoIds: [], origin: 'manual', history: [], createdAt: at, updatedAt: at, ...extra });
const look = (id: string, slots: Slots, extra: Partial<Look> = {}): Look =>
  ({ id, rev: 1, capsuleId: 'C-1', name: id, slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at, ...extra });
const variant = (id: string, lookId: string, slots: Slots, extra: Partial<LookVariant> = {}): LookVariant =>
  ({ id, rev: 1, lookId, name: id, slots, version: 1, versions: [{ version: 1, slots, at }], origin: 'owner', createdAt: at, updatedAt: at, ...extra });
const capsule = (id: string, extra: Partial<Capsule> = {}): Capsule =>
  ({ id, rev: 1, kind: 'capsule', name: id === 'C-1' ? 'Smart' : id, season: 'all', description: '', situations: [], favorite: false, lookIds: [], origin: 'owner', createdAt: at, updatedAt: at, ...extra });

/** Colourless pieces (closeness by piece only), an inactive and a merged tee, eyewear, a closed purchase and a chosen product. */
function fixture(): DB {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 1,
    updatedAt: at,
    photos: [],
    items: [
      item('T1', 'tees'), item('T2', 'tees'), item('T3', 'shirts'), item('T4', 'tees'), item('O1', 'outerwear'), item('O2', 'outerwear'),
      item('B1', 'trousers'), item('B2', 'trousers'), item('B3', 'trousers'), item('S1', 'shoes'), item('S2', 'shoes'), item('S3', 'shoes'),
      item('A1', 'accessories'), item('GL', 'accessories', { title: 'Sun glasses' }),
      item('X', 'tees', { status: 'inactive' }), item('M', 'tees', { mergedInto: 'T2', status: 'inactive' }),
    ],
    needs: [
      { id: 'N-1', rev: 1, title: 'Top need', category: 'tees', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'source', createdAt: at, updatedAt: at },
      { id: 'N-C', rev: 1, title: 'Covered tee', category: 'tees', priority: 'core', description: '', why: '', fitCheck: '', status: 'covered', coveredByItem: 'T4', origin: 'source', createdAt: at, updatedAt: at },
      { id: 'N-A', rev: 1, title: 'Belt need', category: 'accessories', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'source', createdAt: at, updatedAt: at },
    ],
    products: [{ id: 'PR-A', rev: 1, needId: 'N-A', store: 'Shop', brand: 'Brand', model: 'Belt', onlineAvailability: 'unknown', towerAvailability: 'unknown', status: 'chosen', createdAt: at, updatedAt: at }],
    looks: [],
    variants: [],
    capsules: [capsule('C-1')],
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
}

const addLook = (db: DB, l: Look) => {
  db.looks.push(l);
  db.capsules.find((c) => c.id === l.capsuleId)!.lookIds.push(l.id);
};

/** The main scenario: L-1 (T1 B1 S1, a chosen belt) with its variant V-1 (other shoes), L-2 (T3 B2 S2), a saved set with base T1. */
function replaceFixture(): DB {
  const db = fixture();
  addLook(db, look('L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')], accessories: [product('PR-A')] })));
  addLook(db, look('L-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S2')] })));
  db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S2')], accessories: [product('PR-A')] }))];
  db.capsules[0].pieces = [ref('T1'), ref('T3'), ref('B1'), ref('B2'), ref('S1'), ref('S2'), need('N-A')];
  db.capsules[0].base = [ref('T1')];
  return db;
}

function setup(seed: () => DB = replaceFixture, autoTryOn?: boolean) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-limits-'));
  const store = createStore(dir, seed);
  let drained = 0;
  const ctx = { store, projectRoot: dir, drain: () => void drained++, autoTryOn };
  const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx, method, p, body) as Promise<any>;
  return { dir, store, call, drained: () => drained };
}

function targetsOf(db: DB, capsuleId: string, replacements: { from: { kind: 'item' | 'need' | 'product'; id: string }; to: { kind: 'item' | 'need' | 'product'; id: string } }[]) {
  const c = db.capsules.find((x) => x.id === capsuleId)!;
  const fresh: DB = { ...db, looks: [...db.looks] };
  return visibleCapsuleLooks(fresh, c).flatMap((l) => [
    { lookId: l.id, variantId: undefined as string | undefined, rev: l.rev, slots: l.slots },
    ...(db.variants ?? []).filter((v) => v.lookId === l.id).map((v) => ({ lookId: l.id, variantId: v.id as string | undefined, rev: v.rev, slots: v.slots })),
  ]).filter((t) => replacements.some((p) => wearsPiece(db, t.slots, p.from)))
    .map(({ lookId, variantId, rev }) => (variantId ? { lookId, variantId, rev } : { lookId, rev }));
}

/** A PATCH that must be refused with this status and message, leaving the whole wardrobe exactly as it was. */
async function refused(ctx: ReturnType<typeof setup>, body: Record<string, unknown>, status: number, message: string | RegExp) {
  const before = ctx.store.read();
  const payload = { ...body };
  if (Array.isArray(payload.replacements) && !('affectedTargets' in payload)) {
    const validPairs = (payload.replacements as any[]).filter((p) => p && typeof p === 'object' && p.from?.kind && p.from?.id && p.to?.kind && p.to?.id);
    if (validPairs.length === payload.replacements.length) payload.affectedTargets = targetsOf(before, 'C-1', validPairs);
  }
  await assert.rejects(ctx.call('PATCH', '/api/capsules/C-1', { rev: before.capsules[0].rev, ...payload }), { status, message });
  const after = ctx.store.read();
  assert.deepEqual(after.capsules, before.capsules, 'the set and its base are unchanged');
  assert.deepEqual(after.looks, before.looks, 'no look changed');
  assert.deepEqual(after.variants, before.variants, 'no variant changed');
  assert.deepEqual(after.jobs, before.jobs, 'no try-on or advice was queued');
}

const T1toT2 = { replacements: [{ from: ref('T1'), to: ref('T2') }] };

// ── 1. Capacity model ──

test('capacity: a seasonal soft guide, a hard ceiling and a starter size; the legacy multisport flag is inert', () => {
  assert.deepEqual(CAPSULE_LIMITS, { garments: 24, shoes: 8, accessories: 8 });
  assert.deepEqual(STARTER_CAPSULE_LIMITS, { garments: 12, shoes: 4, accessories: 4 });
  const compact = { garments: 12, shoes: 4, accessories: 4 };
  const roomy = { garments: 16, shoes: 5, accessories: 5 };
  assert.deepEqual(capsuleGuide({ periods: ['winter'], season: 'all' }), compact, 'one period');
  assert.deepEqual(capsuleGuide({ periods: ['winter', 'late-autumn'], season: 'all' }), compact, 'two periods');
  assert.deepEqual(capsuleGuide({ periods: ['winter', 'late-autumn', 'spring'], season: 'cold' }), roomy, 'three periods');
  assert.deepEqual(capsuleGuide({ season: 'all' }), roomy, 'all year, no periods');
  assert.deepEqual(capsuleGuide({ season: 'warm' }), compact, 'one season, no periods');
  assert.deepEqual(capsuleLimits({ accessoryLimit: 4 }), CAPSULE_LIMITS, 'the multisport flag changes nothing');
  assert.deepEqual(capsuleLimits(), CAPSULE_LIMITS);

  const db = fixture();
  for (let i = 0; i < 9; i++) db.items.push(item(`AC-${i}`, 'accessories'));
  const accessories = (n: number) => Array.from({ length: n }, (_, i) => ref(`AC-${i}`));
  assert.equal(pieceSetError(db, accessories(8)), null, 'eight accessories fit');
  assert.equal(pieceSetError(db, accessories(9)), 'У капсулі до 8 аксесуарів. Що замінити?');
  assert.equal(pieceSetError(db, accessories(9), [], { accessoryLimit: 4 }), 'У капсулі до 8 аксесуарів. Що замінити?');
  // A stored legacy flag still validates, and a big set is «above the guide», never over the ceiling.
  db.capsules[0] = capsule('C-1', { accessoryLimit: 4, periods: ['winter'], pieces: accessories(6) });
  assert.equal(validateDb(db), null);
  const set = capsuleSet(db, db.capsules[0]);
  assert.deepEqual(set.guide, compact);
  assert.deepEqual(set.aboveGuide, ['accessories']);
  assert.deepEqual(set.over, []);
  // Purchases count toward the size too.
  db.capsules[0].pieces = [...accessories(4), need('N-A')];
  assert.equal(capsuleSet(db, db.capsules[0]).counts.accessories, 5);
  assert.deepEqual(capsuleSet(db, db.capsules[0]).aboveGuide, ['accessories']);
});

test('capacity: clearing the legacy flag over the API never refuses or trims a set of four or more accessories', async () => {
  const ctx = setup(() => {
    const db = fixture();
    db.items.push(item('A2', 'accessories'), item('A3', 'accessories'), item('A4', 'accessories'));
    db.capsules[0] = capsule('C-1', { accessoryLimit: 4, pieces: ['A1', 'A2', 'A3', 'A4'].map(ref) });
    return db;
  });
  const cleared = await ctx.call('PATCH', '/api/capsules/C-1', { accessoryLimit: null });
  assert.equal(cleared.accessoryLimit, undefined);
  assert.equal(cleared.pieces.length, 4);
});

// ── 2. One-click replacement across looks ──

test('replacement: the set, its base, every look and variant wearing the piece change together; untouched product refs stay raw', async () => {
  const ctx = setup(() => {
    const db = replaceFixture();
    // An older try-on still waiting for the current version becomes obsolete.
    db.jobs.push({ id: 'J-old', lookId: 'L-1', lookVersion: 1, snapshot: { lookName: 'L-1', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at });
    return db;
  }, false);
  const before = ctx.store.read();
  const out = await ctx.call('PATCH', '/api/capsules/C-1', {
    rev: before.capsules[0].rev, ...T1toT2,
    affectedTargets: [{ lookId: 'L-1', rev: 1 }, { lookId: 'L-1', variantId: 'V-1', rev: 1 }],
  });
  assert.deepEqual(out.pieces, [ref('T2'), ref('T3'), ref('B1'), ref('B2'), ref('S1'), ref('S2'), need('N-A')], 'T2 takes T1\'s place in the set');
  assert.deepEqual(out.base, [ref('T2')], 'and in the base');
  const db = ctx.store.read();
  const l1 = db.looks.find((l) => l.id === 'L-1')!;
  const v1 = db.variants!.find((v) => v.id === 'V-1')!;
  for (const comp of [l1, v1]) {
    assert.deepEqual(comp.slots.top, [ref('T2')]);
    assert.deepEqual(comp.slots.accessories, [product('PR-A')], 'the chosen product is never turned into its purchase');
    assert.equal(comp.version, 2);
    assert.equal(comp.rev, 2);
    assert.equal(comp.updatedAt, comp.versions.at(-1)!.at);
    assert.equal(comp.versions.at(-1)!.note, 'Набір капсули: «T2» замість «T1»');
  }
  const l2 = db.looks.find((l) => l.id === 'L-2')!;
  assert.equal(l2.version, 1, 'a look without the piece is untouched');
  assert.ok(!db.jobs.some((j) => j.id === 'J-old'), 'the obsolete try-on of the old version is dropped');
  assert.ok(db.jobs.some((j) => j.kind === 'advise' && j.instructions === 'Замінено речі в капсулі «Smart»'), 'advice is queued once');
  assert.equal(db.jobs.filter((j) => j.kind === 'advise').length, 1);
  assert.equal(ctx.drained(), 1, 'the runner is woken after the commit');
  assert.equal(validateDb(db), null);
  setLanguage('en');
  assert.equal(t(l1.versions.at(-1)!.note!), 'Capsule set: «T2» instead of «T1»');
  assert.equal(t('Набір капсули: покупка замість «T1»'), 'Capsule set: a purchase instead of «T1»');
  assert.equal(t('Набір капсули: «A» замість «B»; «C» замість «D»'), 'Capsule set: «A» instead of «B»; «C» instead of «D»');
  setLanguage('uk');
});

test('replacement: with pieces omitted the server swaps the set; only compositions wearing the piece change', async () => {
  const ctx = setup(replaceFixture, true);
  const rev = ctx.store.read().capsules[0].rev;
  // `pieces` omitted: the set and base are swapped on the server.
  const reps = [{ from: ref('S1'), to: ref('S3') }];
  await ctx.call('PATCH', '/api/capsules/C-1', { rev, replacements: reps, affectedTargets: targetsOf(ctx.store.read(), 'C-1', reps) });
  const db = ctx.store.read();
  assert.deepEqual(db.capsules[0].pieces?.filter((r) => r.id.startsWith('S')), [ref('S3'), ref('S2')]);
  assert.deepEqual(db.looks.find((l) => l.id === 'L-1')!.slots.shoes, [ref('S3')]);
  assert.equal(db.looks.find((l) => l.id === 'L-1')!.version, 2);
  assert.equal(db.variants!.find((v) => v.id === 'V-1')!.version, 1, 'the variant did not wear S1');
  assert.deepEqual(db.capsules[0].base, [ref('T1')]);
});

test('replacement: a piece already in the set and already worn simply drops the replaced one', async () => {
  const ctx = setup(() => {
    const db = replaceFixture();
    db.looks[0].slots = slotsOf({ layer: [ref('T3')], top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] });
    db.looks[0].versions[0].slots = db.looks[0].slots;
    db.variants = [];
    return db;
  });
  const reps = [{ from: ref('T1'), to: ref('T3') }];
  await ctx.call('PATCH', '/api/capsules/C-1', { rev: 1, replacements: reps, affectedTargets: targetsOf(ctx.store.read(), 'C-1', reps) });
  const l1 = ctx.store.read().looks[0];
  assert.deepEqual(l1.slots.layer, [ref('T3')]);
  assert.deepEqual(l1.slots.top, [], 'no piece twice in one outfit');
  assert.deepEqual(ctx.store.read().capsules[0].base, [ref('T3')]);
});

test('replacement: placePurchaseInSet keeps untouched product refs raw and refuses a purchase that breaks an outfit', () => {
  const db = replaceFixture();
  const changed = placePurchaseInSet(db, db.capsules[0], need('N-1'), 'item:T1');
  assert.equal(changed.length, 2);
  for (const comp of [db.looks[0], db.variants![0]]) {
    assert.deepEqual(comp.slots.top, [need('N-1')]);
    assert.deepEqual(comp.slots.accessories, [product('PR-A')]);
  }
  const broken = replaceFixture();
  broken.needs.push({ ...broken.needs[0], id: 'N-T', title: 'Trousers need', category: 'trousers' });
  const snapshot = structuredClone(broken);
  // A pair of trousers in place of the tee would leave two bottoms and no top.
  assert.throws(() => placePurchaseInSet(broken, broken.capsules[0], need('N-T'), 'item:T1'), { status: 409, message: 'Заміна порушить склад образу «L-1»' });
  assert.deepEqual(broken.looks, snapshot.looks);
  assert.deepEqual(broken.capsules, snapshot.capsules);
});

test('replaceInSlots keeps each slot\'s rules: one piece per slot, two accessories, nothing in a slot it does not fit', () => {
  const db = fixture();
  const base = slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] });
  assert.equal(replaceInSlots(db, base, [{ from: ref('B1'), to: ref('T2') }]), null, 'a tee for the trousers: two tops, no bottom');
  assert.equal(replaceInSlots(db, slotsOf({ layer: [ref('O1')], top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] }), [{ from: ref('O1'), to: ref('T2') }]), null, 'a tee for the coat: two tops');
  assert.deepEqual(replaceInSlots(db, base, [{ from: ref('T1'), to: ref('T3') }])!.slots.top, [ref('T3')], 'a shirt fits the top slot');
  const coat = replaceInSlots(db, base, [{ from: ref('T1'), to: ref('O1') }])!;
  assert.deepEqual([coat.slots.top, coat.slots.layer], [[], [ref('O1')]], 'a coat goes to the layer and the outfit still has something on top');
});

// ── 3. P0: every outfit invariant, refused with a full rollback ──

test('P0: a replacement that breaks an outfit\'s slots is refused and changes nothing', async () => {
  await refused(setup(), { replacements: [{ from: ref('B1'), to: ref('T2') }] }, 409, 'Заміна порушить склад образу «L-1»');
  const withCoat = setup(() => {
    const db = replaceFixture();
    db.looks[1].slots = slotsOf({ layer: [ref('O1')], top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S2')] });
    db.looks[1].versions[0].slots = db.looks[1].slots;
    db.capsules[0].pieces!.push(ref('O1'));
    return db;
  });
  await refused(withCoat, { replacements: [{ from: ref('O1'), to: ref('T2') }] }, 409, 'Заміна порушить склад образу «L-2»');
});

test('P0: a composition that already holds the same piece twice is never rewritten', async () => {
  const ctx = setup(() => {
    const db = replaceFixture();
    db.looks[0].slots.accessories = [product('PR-A'), need('N-A')];
    db.looks[0].versions[0].slots = db.looks[0].slots;
    return db;
  });
  await refused(ctx, T1toT2, 409, 'Заміна порушить склад образу «L-1»');
});

test('P0: two outfits of the capsule never become the same — hidden ones count', async () => {
  const ctx = setup(() => {
    const db = replaceFixture();
    db.variants = [];
    addLook(db, look('L-H', slotsOf({ top: [ref('T2')], bottom: [ref('B3')], shoes: [ref('S1')], accessories: [product('PR-A')] }), { disliked: true }));
    return db;
  });
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('T2') }, { from: ref('B1'), to: ref('B3') }] }, 409, 'Заміна зробить два образи в капсулі однаковими');
});

test('P0: an outfit never becomes a copy of a look another capsule shows', async () => {
  const ctx = setup(() => {
    const db = replaceFixture();
    db.variants = [];
    db.capsules.push(capsule('C-2', { name: 'Med' }));
    addLook(db, look('L-9', slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')], accessories: [product('PR-A')] }), { capsuleId: 'C-2' }));
    return db;
  });
  await refused(ctx, T1toT2, 409, 'Такий образ уже є в іншій капсулі');
});

test('P0: two separate looks never become one piece apart', async () => {
  const ctx = setup(() => {
    const db = replaceFixture();
    db.variants = [];
    db.looks[1].slots = slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S1')] });
    db.looks[1].versions[0].slots = db.looks[1].slots;
    return db;
  });
  await refused(ctx, { replacements: [{ from: ref('B2'), to: ref('B1') }] }, 409, 'Заміна зробить два образи в капсулі надто схожими');
});

test('P0: a variant never drifts away from its look and its siblings', async () => {
  // The variant is close to its look by kind and colour only; a black tee in place of its white one takes it away.
  const ctx = setup(() => {
    const db = fixture();
    db.items.push(
      item('TW1', 'tees', { color: 'white' }), item('TW2', 'tees', { color: 'white' }), item('TK', 'tees', { color: 'black' }),
      item('BN1', 'trousers', { color: 'navy' }), item('BN2', 'trousers', { color: 'navy' }), item('SB', 'shoes', { color: 'brown' }),
    );
    addLook(db, look('L-1', slotsOf({ top: [ref('TW1')], bottom: [ref('BN1')], shoes: [ref('SB')] })));
    db.variants = [variant('V-1', 'L-1', slotsOf({ top: [ref('TW2')], bottom: [ref('BN2')], shoes: [ref('SB')] }))];
    db.capsules[0].pieces = ['TW1', 'TW2', 'BN1', 'BN2', 'SB'].map(ref);
    return db;
  });
  await refused(ctx, { replacements: [{ from: ref('TW2'), to: ref('TK') }] }, 409, 'Заміна віддалить варіант від його образу');
});

test('P0: stale targets are refused — a variant added meanwhile leaves the capsule\'s revision unchanged', async () => {
  const ctx = setup();
  const seen = [{ lookId: 'L-1', rev: 1 }, { lookId: 'L-1', variantId: 'V-1', rev: 1 }];
  await ctx.store.mutate((db) => {
    db.variants!.push(variant('V-2', 'L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B2')], shoes: [ref('S1')] })));
  });
  assert.equal(ctx.store.read().capsules[0].rev, 1, 'adding a variant does not touch the capsule');
  await refused(ctx, { ...T1toT2, affectedTargets: seen }, 409, 'Образи в капсулі вже змінились — онови сторінку');
  // A look edited meanwhile (new revision) is stale too, and so is a target the replacement no longer changes.
  await ctx.store.mutate((db) => {
    db.variants = db.variants!.filter((v) => v.id !== 'V-2');
    db.looks[0].rev = 2;
  });
  await refused(ctx, { ...T1toT2, affectedTargets: seen }, 409, 'Образи в капсулі вже змінились — онови сторінку');
  await refused(ctx, { ...T1toT2, affectedTargets: [...seen, { lookId: 'L-2', rev: 1 }] }, 409, 'Образи в капсулі вже змінились — онови сторінку');
  await refused(ctx, { ...T1toT2, affectedTargets: 'L-1' }, 400, 'Некоректний список образів для заміни');
});

// ── 4. P1: request shape, pieces and tenants ──

test('P1: pairs are well formed and disjoint — no chains, cycles, repeated sources or fan-in', async () => {
  const ctx = setup();
  const overlap = 'Заміни в наборі не можуть перетинатися';
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('T2') }, { from: ref('T2'), to: ref('T4') }] }, 400, overlap);
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('T3') }, { from: ref('T3'), to: ref('T1') }] }, 400, overlap);
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('T2') }, { from: ref('T1'), to: ref('T4') }] }, 400, overlap);
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('T4') }, { from: ref('T3'), to: ref('T4') }] }, 400, overlap);
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('T1') }] }, 400, 'Річ не можна замінити нею самою');
  await refused(ctx, { replacements: [{ from: ref('T1') }] }, 400, 'Заміни в наборі — список пар речей');
  await refused(ctx, { replacements: 'T1>T2' }, 400, 'Заміни в наборі — список пар речей');
  await refused(ctx, { replacements: Array.from({ length: 41 }, () => ({ from: ref('T1'), to: ref('T2') })) }, 400, 'Забагато замін за раз');
  await refused(ctx, { replacements: [{ from: ref('T4'), to: ref('T2') }] }, 409, '«T4» уже не в наборі капсули');
  await refused(ctx, { pieces: [ref('T1'), ref('T2'), ref('T3'), ref('B1'), ref('B2'), ref('S1'), ref('S2'), need('N-A')], ...T1toT2 }, 409, 'Набір капсули не збігається із замінами');
});

test('P1: the replacing piece must be wearable, of the same group and allowed by the profile', async () => {
  const ctx = setup();
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('X') }] }, 422, '«X» уже неактуальна');
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('M') }] }, 422, '«M» уже неактуальна');
  await refused(ctx, { replacements: [{ from: ref('T1'), to: need('N-C') }] }, 422, 'Покупка «Covered tee» уже закрита');
  await refused(ctx, { replacements: [{ from: need('N-A'), to: ref('GL') }] }, 422, 'Окуляри в образи не беру');
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('S3') }] }, 409, 'Вибери заміну з тієї самої групи речей');
  await refused(ctx, { replacements: [{ from: ref('T1'), to: ref('NOPE') }] }, 422, 'Набір капсули: немає речі NOPE');
  // A plain set edit refuses the same pieces as new members (pieces already in the set may stay).
  const pieces = ctx.store.read().capsules[0].pieces!;
  await refused(ctx, { pieces: [...pieces, ref('GL')] }, 422, 'Окуляри в образи не беру');
  await refused(ctx, { pieces: [...pieces, ref('X')] }, 422, '«X» уже неактуальна');
  await refused(ctx, { pieces: [...pieces, need('N-C')] }, 422, 'Покупка «Covered tee» уже закрита');
  // With eyewear allowed in the profile, glasses are welcome.
  await ctx.store.mutate((db) => { db.profile.allowEyewear = true; });
  const rev = ctx.store.read().capsules[0].rev;
  const out = await ctx.call('PATCH', '/api/capsules/C-1', { rev, pieces: [...pieces, ref('GL')] });
  assert.ok(out.pieces.some((r: { id: string }) => r.id === 'GL'));
});

test('P1: a replacement only reaches the account\'s own capsule and pieces', async () => {
  const { createTenants, emptyDb } = await import('./tenants.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-limits-tenants-'));
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb, codexBin: '/usr/bin/false' });
  const a = tenants.forUser('limits-tenant-a');
  const b = tenants.forUser('limits-tenant-b');
  a.runner.stop();
  b.runner.stop();
  const seed = (db: DB, own: string) => {
    const source = replaceFixture();
    db.items = [...source.items, item(own, 'tees')];
    db.needs = source.needs;
    db.products = source.products;
    db.looks = source.looks;
    db.variants = source.variants;
    db.capsules = source.capsules;
  };
  await a.store.mutate((db) => seed(db, 'A-ONLY'));
  await b.store.mutate((db) => seed(db, 'B-ONLY'));
  const beforeA = a.store.read();
  const beforeB = b.store.read();
  const bReps = [{ from: ref('T1'), to: ref('B-ONLY') }];
  await assert.rejects(dispatch(a.ctx, 'PATCH', '/api/capsules/C-1', { rev: 1, replacements: bReps, affectedTargets: targetsOf(a.store.read(), 'C-1', bReps) }), { status: 422, message: 'Набір капсули: немає речі B-ONLY' });
  assert.deepEqual(a.store.read(), beforeA, 'another account\'s piece never enters the set');
  assert.deepEqual(b.store.read(), beforeB);
  await dispatch(b.ctx, 'PATCH', '/api/capsules/C-1', { rev: 1, replacements: bReps, affectedTargets: targetsOf(b.store.read(), 'C-1', bReps) });
  assert.deepEqual(a.store.read().looks, beforeA.looks, 'B\'s replacement leaves A\'s looks alone');
  assert.deepEqual(b.store.read().looks[0].slots.top, [ref('B-ONLY')]);
});

// ── 5. AI policies follow the soft guide ──

function adviseJob() {
  return { id: 'J-adv', kind: 'advise' as const, lookVersion: 0, snapshot: { lookName: 'Порадник', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'running' as const, origin: 'site' as const, createdAt: at };
}
const reply = (newNeeds: { capsuleId: string; title: string; category: string; why: string }[]) =>
  ({ status: 'done', reason: '', items: [], looks: [], newLooks: [], newCapsules: [], newNeeds });

test('advisor: gap purchases stop at the soft guide for saved and derived sets, one at a time, and never eyewear', () => {
  // A saved set at its guide (all year: 16 garments) takes no garment purchase; a shoe purchase still fits.
  const saved = fixture();
  for (let i = 0; i < 16; i++) saved.items.push(item(`G-${i}`, 'tees'));
  saved.capsules[0].pieces = Array.from({ length: 16 }, (_, i) => ref(`G-${i}`));
  applyAdvice(saved, adviseJob() as never, reply([
    { capsuleId: 'C-1', title: 'Льняна сорочка', category: 'shirts', why: 'x' },
    { capsuleId: 'C-1', title: 'Сонцезахисні окуляри', category: 'accessories', why: 'x' },
  ]) as never);
  assert.ok(!saved.needs.some((n) => n.title === 'Льняна сорочка'), 'a saved set at its guide gets no garment');
  assert.ok(!saved.needs.some((n) => n.title === 'Сонцезахисні окуляри'), 'eyewear is never proposed');
  applyAdvice(saved, adviseJob() as never, reply([{ capsuleId: 'C-1', title: 'Замшеві черевики', category: 'shoes', why: 'x' }]) as never);
  assert.ok(saved.capsules[0].pieces!.some((r) => r.kind === 'need' && saved.needs.find((n) => n.id === r.id)?.title === 'Замшеві черевики'), 'a shoe purchase takes its place in the set');

  // A set read from its looks (one period: 12 garments) at 11: one garment purchase in a reply, never two.
  const derived = fixture();
  derived.capsules[0] = capsule('C-1', { periods: ['winter'] });
  for (let i = 0; i < 6; i++) derived.items.push(item(`DT-${i}`, 'tees'), item(`DB-${i}`, 'trousers'));
  for (let i = 0; i < 6; i++) addLook(derived, look(`L-${i}`, slotsOf({ top: [ref(`DT-${i}`)], ...(i < 5 ? { bottom: [ref(`DB-${i}`)] } : {}), shoes: [ref('S1')] })));
  assert.equal(capsuleSet(derived, derived.capsules[0]).counts.garments, 11);
  applyAdvice(derived, adviseJob() as never, reply([
    { capsuleId: 'C-1', title: 'Вовняний светр', category: 'knitwear', why: 'x' },
    { capsuleId: 'C-1', title: 'Льняна сорочка', category: 'shirts', why: 'x' },
  ]) as never);
  assert.deepEqual(derived.needs.filter((n) => n.forCapsule === 'C-1').map((n) => n.title), ['Вовняний светр']);
  assert.equal(derived.capsules[0].pieces, undefined, 'a derived set stays derived');
});

test('search options: an unrelated unsaved capsule never hides a saved capsule with room', () => {
  const db = fixture();
  db.items.push(item('NEW', 'tees'));
  addLook(db, look('L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] })));
  db.capsules[0].pieces = [ref('T1'), ref('B1'), ref('S1')];
  db.capsules.push(capsule('C-U', { name: 'Unsaved' }));
  addLook(db, look('L-U', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S2')] }), { capsuleId: 'C-U' }));
  const options = itemSearchOptions(db, 'NEW');
  assert.equal(options.proposedItemId, 'NEW');
  assert.deepEqual(options.capsules.map((c) => c.id).sort(), ['C-1', 'C-U']);
  assert.ok(options.capsules.find((c) => c.id === 'C-1')!.pieces!.some((r) => r.id === 'NEW'), 'the saved set is previewed with the piece');
  // A capsule whose looks already wear the piece is where it is searched.
  const worn = itemSearchOptions(db, 'T3');
  assert.deepEqual(worn.capsules.map((c) => c.id), ['C-U']);
  assert.equal(worn.proposedItemId, undefined);
});

/** The search job as the runner leaves it once its answer is saved (one search runs at a time). */
const finished = (db: DB, id: string) => {
  const job = db.jobs.find((j) => j.id === id)!;
  job.state = 'done';
  return job;
};

test('«Нові»: an owned piece may take a set past its guide up to the ceiling; new purchases need the owner\'s own words', async () => {
  const seed = () => {
    const db = fixture();
    for (let i = 0; i < 13; i++) db.items.push(item(`G-${i}`, 'tees'));
    db.items.push(item('NEW', 'shirts'));
    addLook(db, look('L-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] })));
    // Sixteen garments: the all-year guide.
    db.capsules[0].pieces = [ref('T1'), ref('B1'), ref('B2'), ref('S1'), ref('S2'), ...Array.from({ length: 13 }, (_, i) => ref(`G-${i}`))];
    return db;
  };
  const ctx = setup(seed);
  const job = await ctx.call('POST', '/api/discover', { itemIds: ['NEW'] });
  assert.equal(job.proposedItemId, 'NEW');
  const outfit = { capsuleId: 'C-1', why: 'x', layer: [], bottom: ['B1'], shoes: ['S1'], accessories: [] };
  await ctx.store.mutate((db) => void applyDiscover(db, finished(db, job.id), { status: 'done', reason: '', looks: [
    { ...outfit, name: 'Shirt look', top: ['NEW'], bottom: ['B2'], shoes: ['S2'], buy: [] },
    { ...outfit, name: 'Shirt and coat', top: ['NEW'], bottom: ['B1'], buy: [{ slot: 'layer', title: 'Вовняне пальто', category: 'outerwear', replaces: '' }] },
  ] }));
  let db = ctx.store.read();
  assert.deepEqual(openSuggestions(db).map((s) => s.name), ['Shirt look'], 'a new purchase past the guide needs the owner\'s words');
  await ctx.call('POST', `/api/suggestions/${db.suggestions![0].id}/accept`);
  db = ctx.store.read();
  assert.equal(capsuleSet(db, db.capsules[0]).counts.garments, 17, 'the owned shirt joined the set past its guide');
  assert.deepEqual(capsuleSet(db, db.capsules[0]).aboveGuide, ['garments']);

  // Asked in words: the search may buy past the guide, up to the ceiling, and «Додати» keeps that permission.
  const asked = await ctx.call('POST', '/api/discover', { prompt: 'Хочу образ з пальтом', capsuleId: 'C-1' });
  assert.match(discoverPrompt(ctx.store.read(), ctx.store.read().jobs.find((j) => j.id === asked.id)!), /new pieces to buy: up to 7 garments/);
  await ctx.store.mutate((d) => void applyDiscover(d, finished(d, asked.id), { status: 'done', reason: '', looks: [
    { ...outfit, name: 'Coat look', top: ['G-3'], bottom: ['B2'], buy: [{ slot: 'layer', title: 'Вовняне пальто', category: 'outerwear', replaces: '' }] },
  ] }));
  db = ctx.store.read();
  const card = db.suggestions!.find((s) => s.name === 'Coat look')!;
  assert.equal(card.explicit, true);
  assert.ok(openSuggestions(db).includes(card));
  await ctx.call('POST', `/api/suggestions/${card.id}/accept`);
  db = ctx.store.read();
  assert.equal(capsuleSet(db, db.capsules[0]).counts.garments, 18);
  assert.equal(validateDb(db), null);

  // Without words the same purchase is not offered.
  const quiet = await ctx.call('POST', '/api/discover', { capsuleId: 'C-1' });
  assert.match(discoverPrompt(ctx.store.read(), ctx.store.read().jobs.find((j) => j.id === quiet.id)!), /new pieces to buy: up to 0 garments/);
  await ctx.store.mutate((d) => void applyDiscover(d, finished(d, quiet.id), { status: 'done', reason: '', looks: [
    { ...outfit, name: 'Blazer look', top: ['G-5'], bottom: ['B1'], shoes: ['S2'], buy: [{ slot: 'layer', title: 'Лляний піджак', category: 'outerwear', replaces: '' }] },
  ] }));
  assert.ok(!ctx.store.read().suggestions!.some((s) => s.name === 'Blazer look'));
});

test('i18n: every new server message has an English line', () => {
  const lines = [
    'У капсулі до 24 речей одягу. Що замінити?', 'У капсулі до 8 пар взуття. Що замінити?', 'У капсулі до 8 аксесуарів. Що замінити?',
    'Заміни в наборі — список пар речей', 'Забагато замін за раз', 'Річ не можна замінити нею самою', 'Заміни в наборі не можуть перетинатися',
    'Заміни потребують набору капсули', 'Набір капсули не збігається із замінами', 'Образи в капсулі вже змінились — онови сторінку',
    'Некоректний список образів для заміни', 'Заміна зробить два образи в капсулі однаковими', 'Такий образ уже є в іншій капсулі',
    'Заміна зробить два образи в капсулі надто схожими', 'Заміна віддалить варіант від його образу',
  ];
  for (const line of lines) assert.ok(line in en, line);
  for (const line of ['Заміна порушить склад образу «X»', '«X» уже не в наборі капсули', '«X» уже неактуальна', 'Покупка «X» уже закрита', 'Набір капсули: немає речі X', 'Замінено речі в капсулі «X»']) {
    assert.ok(enPatterns.some(([re]) => re.test(line)), line);
  }
  for (const gone of ['4 аксесуари (мультиспорт)', 'Спершу заміни річ в образах', 'У капсулі до 10 речей одягу. Що замінити?']) assert.ok(!(gone in en), gone);
});

// ── 6. Review v2 R1 regression tests ──

test('review v2 P1: omitting affectedTargets is refused; projected visibility, sibling-pair disconnect and placePurchaseInSet cross-capsule dupes are rejected', async () => {
  const ctx = setup();
  // Omitting affectedTargets cannot bypass concurrency checks.
  await assert.rejects(ctx.call('PATCH', '/api/capsules/C-1', { rev: 1, ...T1toT2 }), { status: 400, message: 'Некоректний список образів для заміни' });

  // Projected visibility: replacing B1→B3 makes L-1 one piece from disliked L-D (which has B3, S1, T4), hiding L-1.
  const hideCtx = setup(() => {
    const db = replaceFixture();
    db.variants = [];
    addLook(db, look('L-D', slotsOf({ top: [ref('T4')], bottom: [ref('B3')], shoes: [ref('S1')], accessories: [product('PR-A')] }), { disliked: true }));
    return db;
  });
  await refused(hideCtx, { replacements: [{ from: ref('B1'), to: ref('B3') }] }, 409, 'Заміна зробить образ надто схожим на прихований');

  // Variant connectivity: V-1 and V-2 stay close to each other while both disconnect from parent L-1.
  const connCtx = setup(() => {
    const db = fixture();
    db.items.push(
      item('TW1', 'tees', { color: 'white' }), item('TW2', 'tees', { color: 'white' }), item('TK', 'tees', { color: 'black' }),
      item('BN1', 'trousers', { color: 'navy' }), item('BN2', 'trousers', { color: 'navy' }),
      item('SB1', 'shoes', { color: 'brown' }), item('SB2', 'shoes', { color: 'black' }),
    );
    addLook(db, look('L-1', slotsOf({ top: [ref('TW1')], bottom: [ref('BN1')], shoes: [ref('SB1')] })));
    db.variants = [
      variant('V-1', 'L-1', slotsOf({ top: [ref('TW2')], bottom: [ref('BN2')], shoes: [ref('SB1')] })),
      variant('V-2', 'L-1', slotsOf({ top: [ref('TW2')], bottom: [ref('BN2')], shoes: [ref('SB2')] })),
    ];
    db.capsules[0].pieces = ['TW1', 'TW2', 'BN1', 'BN2', 'SB1', 'SB2'].map(ref);
    return db;
  });
  await refused(connCtx, { replacements: [{ from: ref('TW2'), to: ref('TK') }] }, 409, 'Заміна віддалить варіант від його образу');

  // placePurchaseInSet rejects creating a cross-capsule duplicate.
  const dupDb = replaceFixture();
  dupDb.variants = [];
  dupDb.capsules.push(capsule('C-2', { name: 'Other' }));
  addLook(dupDb, look('L-OTHER', slotsOf({ top: [need('N-1')], bottom: [ref('B1')], shoes: [ref('S1')], accessories: [product('PR-A')] }), { capsuleId: 'C-2' }));
  assert.throws(() => placePurchaseInSet(dupDb, dupDb.capsules[0], need('N-1'), 'item:T1'), { status: 409, message: 'Такий образ уже є в іншій капсулі' });
});

test('review v2 P1: replaceInSlots enforces strict cardinality and resolved identity for covered purchases', () => {
  const db = fixture();
  // Two tops already present cannot survive a bottom replacement.
  assert.equal(replaceInSlots(db, slotsOf({ top: [ref('T1'), ref('T3')], bottom: [ref('B1')], shoes: [ref('S1')] }), [{ from: ref('B1'), to: ref('B2') }]), null);
  // N-C (tees) is coveredByItem T4: replacing O1 (layer) with T4 when N-C is already in top drops O1 cleanly instead of duplicating T4.
  const dedup = replaceInSlots(db, slotsOf({ layer: [ref('O1')], top: [need('N-C')], bottom: [ref('B1')], shoes: [ref('S1')] }), [{ from: ref('O1'), to: ref('T4') }])!;
  assert.deepEqual(dedup.slots.layer, [], 'covered need and covering item resolve to the same physical piece');
  assert.deepEqual(dedup.slots.top, [need('N-C')]);
  // A look already holding both N-C (tees, coveredByItem T4) and T4 (tees) is refused on any replacement.
  const db2 = fixture();
  db2.needs.push({ id: 'N-SH', rev: 1, title: 'Covered shirt', category: 'shirts', priority: 'core', description: '', why: '', fitCheck: '', status: 'covered', coveredByItem: 'T3', origin: 'source', createdAt: at, updatedAt: at });
  assert.equal(replaceInSlots(db2, slotsOf({ layer: [need('N-SH')], top: [ref('T3')], bottom: [ref('B1')], shoes: [ref('S1')] }), [{ from: ref('B1'), to: ref('B2') }]), null);
});

test('review v2 P1 & P2: derived projected union caps owned + buys; consecutive advisor replies count floating forCapsule needs; explicit requires boolean true; missing replace target hides suggestion', async () => {
  // 1. Consecutive advisor replies on an 11/12 derived capsule add only 1 purchase total.
  const derived = fixture();
  derived.capsules[0] = capsule('C-1', { periods: ['winter'] });
  for (let i = 0; i < 6; i++) derived.items.push(item(`DT-${i}`, 'tees'), item(`DB-${i}`, 'trousers'));
  for (let i = 0; i < 6; i++) addLook(derived, look(`L-${i}`, slotsOf({ top: [ref(`DT-${i}`)], ...(i < 5 ? { bottom: [ref(`DB-${i}`)] } : {}), shoes: [ref('S1')] })));
  applyAdvice(derived, adviseJob() as never, reply([{ capsuleId: 'C-1', title: 'Светр 1', category: 'knitwear', why: 'x' }]) as never);
  applyAdvice(derived, adviseJob() as never, reply([{ capsuleId: 'C-1', title: 'Светр 2', category: 'knitwear', why: 'x' }]) as never);
  applyAdvice(derived, adviseJob() as never, reply([{ capsuleId: 'C-1', title: 'Светр 3', category: 'knitwear', why: 'x' }]) as never);
  assert.equal(derived.needs.filter((n) => n.forCapsule === 'C-1').length, 1);

  // 2. Derived capsule at 11/12: look adding 1 owned garment + 1 new buy (non-explicit) cannot grow 11→13.
  const dCtx = setup(() => {
    const db = fixture();
    db.capsules[0] = capsule('C-1', { periods: ['winter'] });
    for (let i = 0; i < 6; i++) db.items.push(item(`DT-${i}`, 'tees'), item(`DB-${i}`, 'trousers'));
    for (let i = 0; i < 6; i++) addLook(db, look(`L-${i}`, slotsOf({ top: [ref(`DT-${i}`)], ...(i < 5 ? { bottom: [ref(`DB-${i}`)] } : {}), shoes: [ref('S1')] })));
    return db;
  });
  const j1 = await dCtx.call('POST', '/api/discover', { capsuleId: 'C-1' });
  await dCtx.store.mutate((d) => void applyDiscover(d, finished(d, j1.id), { status: 'done', reason: '', looks: [
    { capsuleId: 'C-1', name: 'Over guide', why: 'x', top: ['T1'], layer: [], bottom: ['DB-0'], shoes: ['S1'], accessories: [], buy: [{ slot: 'layer', title: 'Пальто', category: 'outerwear', replaces: '' }] },
  ] }));
  assert.equal(dCtx.store.read().suggestions?.length ?? 0, 0, '11 derived + 1 new owned + 1 new buy exceeds 12 guide');

  // 3. Derived capsule at 24/24 ceiling: look introducing 2 new owned garments cannot grow 24→26.
  const fullCtx = setup(() => {
    const db = fixture();
    db.capsules[0] = capsule('C-1', { periods: ['winter'] });
    for (let i = 0; i < 12; i++) db.items.push(item(`FT-${i}`, 'tees'), item(`FB-${i}`, 'trousers'));
    for (let i = 0; i < 12; i++) addLook(db, look(`LF-${i}`, slotsOf({ top: [ref(`FT-${i}`)], bottom: [ref(`FB-${i}`)], shoes: [ref('S1')] })));
    return db;
  });
  const j2 = await fullCtx.call('POST', '/api/discover', { capsuleId: 'C-1', prompt: 'Ще образи' });
  await fullCtx.store.mutate((d) => void applyDiscover(d, finished(d, j2.id), { status: 'done', reason: '', looks: [
    { capsuleId: 'C-1', name: 'Over ceiling', why: 'x', top: ['T1'], layer: [], bottom: ['B1'], shoes: ['S1'], accessories: [], buy: [] },
  ] }));
  assert.equal(fullCtx.store.read().suggestions?.length ?? 0, 0, '24 derived + 2 new owned exceeds 24 ceiling');

  // 4. Schema validates explicit as literal true only; string "false" fails validation and grants no permission.
  const badExp = replaceFixture();
  badExp.suggestions = [{ id: 'A-1', kind: 'look', status: 'open', source: 'search', name: 'Bad', why: 'x', capsuleId: 'C-1', explicit: 'false' as unknown as true, looks: [{ name: 'Bad', why: 'x', slots: slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] }) }], jobId: 'J-1', createdAt: at }];
  assert.match(validateDb(badExp) ?? '', /некоректна ознака явного запиту/);

  // 5. buysFitSet returns false when b.replaces targets a piece already removed from the saved set — even if a planned need shares the title.
  const repDb = replaceFixture();
  repDb.needs.push({ ...repDb.needs[0], id: 'N-PLANNED', title: 'Top need', category: 'tees' });
  repDb.capsules[0].pieces!.push(need('N-PLANNED'));
  assert.equal(buysFitSet(repDb, repDb.capsules[0], [{ title: 'Top need', category: 'tees', replaces: 'item:T4' }], true), false);
});

test('review v2 R2 P1s: derived matchingNeed reuses in-set need ID; cross-family variant closeness is rejected; two buys into the same non-accessory slot are refused', async () => {
  // 1. Derived capsule at 12/12 with an earlier similarly named open need outside the set and an in-set need inside its looks:
  //    matchingNeed must pick the in-set need consistently across discover, openSuggestions and acceptSuggestion (no 12→13 growth).
  const ctx1 = setup(() => {
    const db = fixture();
    db.capsules[0] = capsule('C-1', { periods: ['winter'] });
    db.needs.unshift(
      { id: 'N-OUTSIDE', rev: 1, title: 'Біла лляна сорочка', category: 'shirts', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'source', createdAt: at, updatedAt: at },
      { id: 'N-INSET', rev: 1, title: 'Біла лляна сорочка', category: 'shirts', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'source', createdAt: at, updatedAt: at },
    );
    for (let i = 0; i < 6; i++) db.items.push(item(`MT-${i}`, 'tees'), item(`MB-${i}`, 'trousers'));
    addLook(db, look('LM-0', slotsOf({ top: [need('N-INSET')], bottom: [ref('MB-0')], shoes: [ref('S1')] })));
    for (let i = 1; i < 6; i++) addLook(db, look(`LM-${i}`, slotsOf({ top: [ref(`MT-${i}`)], bottom: [ref(`MB-${i}`)], shoes: [ref('S1')] })));
    // 11 owned garments + N-INSET = 12 derived garments (at soft guide).
    return db;
  });
  assert.equal(capsuleSet(ctx1.store.read(), ctx1.store.read().capsules[0]).counts.garments, 12);
  const jd = await ctx1.call('POST', '/api/discover', { capsuleId: 'C-1' });
  await ctx1.store.mutate((d) => void applyDiscover(d, finished(d, jd.id), { status: 'done', reason: '', looks: [
    { capsuleId: 'C-1', name: 'Reuse shirt', why: 'x', top: [], layer: [], bottom: ['MB-2'], shoes: ['S2'], accessories: [], buy: [{ slot: 'top', title: 'Біла лляна сорочка', category: 'shirts', replaces: '' }] },
  ] }));
  const sug = ctx1.store.read().suggestions![0];
  assert.ok(sug, 'reusing the in-set derived need is allowed');
  await ctx1.call('POST', `/api/suggestions/${sug.id}/accept`);
  assert.equal(capsuleSet(ctx1.store.read(), ctx1.store.read().capsules[0]).counts.garments, 12, 'accepted look reused N-INSET rather than N-OUTSIDE, keeping count at 12');

  // 2. Cross-family closeness with variants: in replaceFixture, L-2 (T3 B2 S2) replacing B2→B1 becomes 1 core piece from V-1 (T1 B1 S2).
  await refused(setup(), { replacements: [{ from: ref('B2'), to: ref('B1') }] }, 409, 'Заміна зробить два образи в капсулі надто схожими');

  // 3. Two buys targeting the same non-accessory slot (`top`) cannot both be added in discover or accepted.
  const ctx3 = setup();
  const j3 = await ctx3.call('POST', '/api/discover', { capsuleId: 'C-1', prompt: 'Два верхи' });
  await ctx3.store.mutate((d) => void applyDiscover(d, finished(d, j3.id), { status: 'done', reason: '', looks: [
    {
      capsuleId: 'C-1', name: 'Two tops', why: 'x', top: [], layer: [], bottom: ['B1'], shoes: ['S1'], accessories: [],
      buy: [
        { slot: 'top', title: 'Сіра футболка', category: 'tees', replaces: 'item:T1' },
        { slot: 'top', title: 'Чорне поло', category: 'shirts', replaces: 'item:T3' },
      ],
    },
  ] }));
  const twoTopCard = ctx3.store.read().suggestions?.find((s) => s.name === 'Two tops');
  assert.ok(!twoTopCard || twoTopCard.looks[0].buy!.filter((b) => b.slot === 'top').length <= 1, 'discover never keeps two buys in the same top slot');
  // Even a manually corrupted suggestion with two top buys is rejected on accept.
  await ctx3.store.mutate((d) => {
    d.suggestions = [{
      id: 'A-2TOP', kind: 'look', status: 'open', source: 'search', name: 'Corrupt', why: 'x', capsuleId: 'C-1', explicit: true,
      looks: [{
        name: 'Corrupt', why: 'x', slots: slotsOf({ bottom: [ref('B1')], shoes: [ref('S1')] }),
        buy: [
          { slot: 'top', title: 'Сіра футболка', category: 'tees', replaces: 'item:T1' },
          { slot: 'top', title: 'Чорне поло', category: 'shirts', replaces: 'item:T3' },
        ],
      }],
      jobId: j3.id, createdAt: at,
    }];
  });
  await assert.rejects(ctx3.call('POST', '/api/suggestions/A-2TOP/accept'), { status: 409, message: 'Пропозиція вже неактуальна' });
});
