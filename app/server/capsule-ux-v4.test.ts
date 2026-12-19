// Plan v4: the capsule set edited in place (strict revisions, the derived-set snapshot, piece toggles, periods, the
// shared replacement projection) and the post-setup photo burst («Перегляд»): sealing, placement, reconciliation,
// the one transactional apply, dismissal, retry, privacy and isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { Capsule, DB, Item, Job, Look, Slots, UploadBatch } from './schema.ts';
import { SCHEMA_VERSION, emptySlots, validateDb } from './schema.ts';
import { HttpError, createStore } from './store.ts';
import { coverNeed, dispatch, upload } from './routes.ts';
import { createRunner, finishIntakeBurst, intakeEnded, verifiedPlacementFile } from './runner.ts';
import { quotaKind } from './quota.ts';
import { applyAdvice } from './advisor.ts';
import {
  ABANDONED_BATCH_MS, MAX_FINISHED_BATCHES, PLACEMENT_FALLBACK_NOTE, abandonedBatches, applyBatchPlacement, batchPlacePrompt, coverBlocked,
  lookDraftProblem, maybeEnqueueBatchPlacement, placementPictures, recordBatchIntake, reconcileUploadBatches, stalledBatches,
} from './upload-batch.ts';
import { capsulePieceRefs, pieceKey, visibleCapsuleLooks } from '../src/capsule-pieces.ts';
import { freeze, initialDraft, rebaseDraft, sameDraft } from '../src/capsule-set-draft.ts';
import { createHistoryIndex, type HistoryLike } from '../src/history-index.ts';
import crypto from 'node:crypto';
import { projectCapsuleReplacements, wearsPiece } from '../src/capsule-replace.ts';
import { en, enPatterns } from '../src/i18n/en.ts';
import { setLanguage, t } from '../src/i18n.ts';

const at = '2026-12-19T00:00:00.000Z';
const ref = (id: string) => ({ kind: 'item' as const, id });
const slotsOf = (s: Partial<Slots>): Slots => ({ ...emptySlots(), ...s });
type Category = Item['category'];

const item = (id: string, category: Category, extra: Partial<Item> = {}): Item =>
  ({ id, rev: 1, category, title: id, status: 'confirmed', photoIds: [], origin: 'manual', history: [], createdAt: at, updatedAt: at, ...extra });
const look = (id: string, capsuleId: string, slots: Slots, extra: Partial<Look> = {}): Look =>
  ({ id, rev: 1, capsuleId, name: id, slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at, ...extra });
const capsule = (id: string, extra: Partial<Capsule> = {}): Capsule =>
  ({ id, rev: 1, kind: 'capsule', name: id, season: 'all', description: '', situations: [], favorite: false, lookIds: [], origin: 'owner', createdAt: at, updatedAt: at, ...extra });

/** A finished setup with two capsules: C-1 read from its looks (no saved set), C-2 with a saved set. */
function fixture(): DB {
  const db: DB = {
    schemaVersion: SCHEMA_VERSION,
    revision: 1,
    updatedAt: at,
    photos: [],
    items: [
      item('T1', 'tees'), item('T2', 'tees'), item('T3', 'shirts'), item('O1', 'outerwear'),
      item('B1', 'trousers'), item('B2', 'trousers'), item('S1', 'shoes'), item('S2', 'shoes'), item('A1', 'accessories'),
      item('X', 'tees', { status: 'inactive' }), item('U1', 'tees', { status: 'needs_confirmation', origin: 'intake' }),
    ],
    needs: [{ id: 'N-1', rev: 1, title: 'Grey tee', category: 'tees', priority: 'core', description: '', why: '', fitCheck: '', status: 'open', origin: 'source', createdAt: at, updatedAt: at }],
    products: [],
    looks: [],
    variants: [],
    capsules: [capsule('C-1', { name: 'Smart Casual' }), capsule('C-2', { name: 'Outdoor', pieces: [ref('T3'), ref('B2'), ref('S2')] })],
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
    onboarding: { step: 4, completedAt: at } as DB['onboarding'],
  };
  const add = (l: Look) => {
    db.looks.push(l);
    db.capsules.find((c) => c.id === l.capsuleId)!.lookIds.push(l.id);
  };
  add(look('L-1', 'C-1', slotsOf({ top: [ref('T1')], bottom: [ref('B1')], shoes: [ref('S1')] })));
  add(look('L-2', 'C-2', slotsOf({ top: [ref('T3')], bottom: [ref('B2')], shoes: [ref('S2')] })));
  return db;
}

function setup(seed: () => DB = fixture, extra: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-v4-'));
  const store = createStore(dir, seed);
  let drained = 0;
  const ctx = { store, projectRoot: dir, drain: () => void drained++, autoTryOn: false, ...extra };
  const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx as never, method, p, body) as Promise<any>;
  return { dir, store, ctx, call, drained: () => drained };
}

/** A refused write leaves the whole wardrobe as it was. */
async function unchanged(s: ReturnType<typeof setup>, run: () => Promise<unknown>, status: number, message: string | RegExp) {
  const before = s.store.read();
  await assert.rejects(run(), { status, message });
  const after = s.store.read();
  assert.deepEqual(after.capsules, before.capsules);
  assert.deepEqual(after.looks, before.looks);
  assert.deepEqual(after.items, before.items);
  assert.deepEqual(after.jobs, before.jobs);
}

const patch = (s: ReturnType<typeof setup>, id: string, body: Record<string, unknown>) => s.call('PATCH', `/api/capsules/${id}`, body);
const derived = (db: DB, id: string) => capsulePieceRefs(db, db.capsules.find((c) => c.id === id)!);

// ── Part 1: the capsule set ──

test('v4 PATCH: a composition write needs an integer and current rev; a hidden capsule refuses it; metadata alone needs none', async () => {
  const s = setup();
  await unchanged(s, () => patch(s, 'C-2', { pieces: [ref('T3'), ref('B2'), ref('S2'), ref('T2')] }), 400, 'Потрібна ревізія капсули');
  await unchanged(s, () => patch(s, 'C-2', { rev: '1', pieceOps: { add: [ref('T2')] } }), 400, 'Потрібна ревізія капсули');
  await unchanged(s, () => patch(s, 'C-2', { rev: 7, pieceOps: { add: [ref('T2')] } }), 409, /оновіть сторінку/);
  await s.store.mutate((db) => { db.capsules[1].disliked = true; });
  await unchanged(s, () => patch(s, 'C-2', { rev: s.store.read().capsules[1].rev, pieceOps: { add: [ref('T2')] } }), 409, 'Спочатку поверни приховану капсулу');
  const renamed = await patch(s, 'C-1', { name: 'Smart Casual II' });
  assert.equal(renamed.name, 'Smart Casual II');
});

test('v4 PATCH: a set read from the looks is written only against the snapshot the owner saw', async () => {
  const s = setup();
  const seen = derived(s.store.read(), 'C-1');
  const next = [...seen, ref('T2')];
  await unchanged(s, () => patch(s, 'C-1', { rev: 1, pieces: next }), 400, 'Потрібен склад капсули, який ти бачив');
  await unchanged(s, () => patch(s, 'C-1', { rev: 1, pieces: next, expectedDerivedPieces: 'T1' }), 400, 'Потрібен склад капсули, який ти бачив');
  await unchanged(s, () => patch(s, 'C-1', { rev: 1, pieces: next, expectedDerivedPieces: [ref('T1')] }), 409, 'Склад капсули вже змінився — онови сторінку');
  // The same set in another order is the same snapshot.
  const out = await patch(s, 'C-1', { rev: 1, pieces: next, expectedDerivedPieces: [...seen].reverse() });
  assert.deepEqual(out.pieces.map((r: { id: string }) => r.id).sort(), ['B1', 'S1', 'T1', 'T2']);
  // A saved set needs no snapshot.
  await patch(s, 'C-1', { rev: out.rev, pieces: next.filter((r) => r.id !== 'T2') });
});

test('v4 pieceOps: exclusive and strict; adds materialise a derived set without touching the piece; worn, unavailable and full are refused', async () => {
  const s = setup();
  const rev = () => s.store.read().capsules[0].rev;
  await unchanged(s, () => patch(s, 'C-1', { rev: rev(), pieceOps: { add: [ref('T2')] }, pieces: [] }), 400, 'Некоректна зміна набору капсули');
  await unchanged(s, () => patch(s, 'C-1', { rev: rev(), pieceOps: {} }), 400, 'Некоректна зміна набору капсули');
  await unchanged(s, () => patch(s, 'C-1', { rev: rev(), pieceOps: { add: 'T2' } }), 400, 'Некоректна зміна набору капсули');
  await unchanged(s, () => patch(s, 'C-1', { rev: rev(), pieceOps: { add: [ref('T2')], remove: [ref('T2')] } }), 400, 'Некоректна зміна набору капсули');
  await unchanged(s, () => patch(s, 'C-1', { rev: rev(), pieceOps: { remove: [ref('T1')] } }), 409, /є в образах капсули/);
  await unchanged(s, () => patch(s, 'C-1', { rev: rev(), pieceOps: { add: [ref('X')] } }), 422, /неактуальна/);
  // An unconfirmed piece joins the set and stays unconfirmed.
  const added = await patch(s, 'C-1', { rev: rev(), pieceOps: { add: [ref('U1')] } });
  assert.ok(added.pieces.some((r: { id: string }) => r.id === 'U1'), 'the derived set is saved with the new piece');
  assert.equal(s.store.read().items.find((i) => i.id === 'U1')!.status, 'needs_confirmation');
  await unchanged(s, () => patch(s, 'C-1', { rev: rev(), pieceOps: { add: [ref('U1')] } }), 409, /уже в наборі капсули/);
  // Removing an unworn piece also drops it from the base.
  await s.store.mutate((db) => { db.capsules[0].base = [ref('U1')]; });
  const removed = await patch(s, 'C-1', { rev: rev(), pieceOps: { remove: [ref('U1')] } });
  assert.ok(!removed.pieces.some((r: { id: string }) => r.id === 'U1'));
  assert.deepEqual(removed.base ?? [], []);
  // The ceiling counts every group: a 25th garment is refused.
  await s.store.mutate((db) => {
    for (let i = 0; i < 22; i++) db.items.push(item(`G${i}`, 'tees'));
    db.capsules[0].pieces = [...db.items.filter((x) => x.id.startsWith('G')).map((x) => ref(x.id)), ref('T1'), ref('B1'), ref('S1')];
  });
  const full = s.store.read().capsules[0];
  assert.equal(full.pieces!.filter((r) => r.id !== 'S1').length, 24);
  await unchanged(s, () => patch(s, 'C-1', { rev: full.rev, pieceOps: { add: [ref('T2')] } }), 422, /24/);
});

test('v4 periods: omitted keeps them, [] clears them, repeats collapse, an unknown one is refused; a refused set write changes no metadata', async () => {
  const s = setup();
  const a = await patch(s, 'C-2', { periods: ['summer', 'summer', 'spring'] });
  assert.deepEqual(a.periods, ['summer', 'spring']);
  const b = await patch(s, 'C-2', { description: 'Hills' });
  assert.deepEqual(b.periods, ['summer', 'spring'], 'omitted keeps');
  await unchanged(s, () => patch(s, 'C-2', { periods: ['monsoon'] }), 400, 'Некоректний період');
  await unchanged(s, () => patch(s, 'C-2', { periods: 'summer' }), 400, 'Некоректний період');
  await unchanged(s, () => patch(s, 'C-2', { name: 'Renamed', periods: [], rev: b.rev, pieceOps: { remove: [ref('T3')] } }), 409, /є в образах капсули/);
  const c = await patch(s, 'C-2', { periods: [] });
  assert.equal(c.periods, undefined, '[] clears');
  const bad = structuredClone(s.store.read());
  bad.capsules[1].periods = ['monsoon' as never];
  assert.match(validateDb(bad) ?? '', /невідомий період/);
});

test('v4 parity: the client projection accepts exactly what the server saves', async () => {
  const cases = [
    { from: ref('T1'), to: ref('T2') },
    { from: ref('T1'), to: ref('X') },
    { from: ref('T1'), to: ref('S2') },
    { from: ref('B1'), to: ref('B2') },
    { from: ref('T1'), to: { kind: 'need' as const, id: 'N-1' } },
  ];
  for (const pair of cases) {
    const s = setup();
    const db = s.store.read();
    const c = db.capsules[0];
    const affected = visibleCapsuleLooks({ ...db, looks: [...db.looks] }, c).filter((l) => wearsPiece(db, l.slots, pair.from)).map((l) => ({ lookId: l.id, rev: l.rev }));
    const pieces = derived(db, 'C-1').map((r) => (r.id === pair.from.id ? pair.to : r));
    const body = { rev: c.rev, pieces, replacements: [pair], affectedTargets: affected, expectedDerivedPieces: derived(db, 'C-1') };
    const projected = projectCapsuleReplacements(db, c, body);
    const saved = await patch(s, 'C-1', body).then(() => true, () => false);
    assert.equal(projected.ok, saved, `${pair.from.id} → ${pair.to.id}`);
  }
});

// ── Part 2: the photo burst ──

let seed = 1;
const photoBytes = () => {
  const raw = Buffer.alloc(64 * 64 * 3);
  let x = seed++ * 7919;
  for (let i = 0; i < raw.length; i++) raw[i] = (x = (x * 1103515245 + 12345) & 0x7fffffff) & 0xff;
  return sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).png().toBuffer();
};
const KEY = 'burst-key-000001';
const q = (extra: Record<string, string>) => new URLSearchParams({ kind: 'intake', intent: 'garments', batch: '1', run: '0', ...extra });

test('v4 burst: a batch exists only once a photo is admitted; the last photo and the seal both close it; a closed key is refused; the setup ignores keys', async () => {
  const blocked = setup(fixture, { paywall: () => { throw new HttpError(402, 'Pro'); } });
  await assert.rejects(upload(blocked.ctx as never, q({ batchKey: KEY }), await photoBytes(), 'a.png'), { status: 402 });
  assert.equal(blocked.store.read().uploadBatches, undefined, 'no orphan burst on 402');
  assert.equal(blocked.store.read().photos.length, 0);
  assert.equal(blocked.store.read().jobs.length, 0);

  const s = setup();
  await assert.rejects(upload(s.ctx as never, q({ batchKey: 'bad key' }), await photoBytes(), 'a.png'), { status: 400 });
  await upload(s.ctx as never, q({ batchKey: KEY }), await photoBytes(), 'a.png');
  await upload(s.ctx as never, q({ batchKey: KEY, seal: '1' }), await photoBytes(), 'b.png');
  let db = s.store.read();
  assert.equal(db.uploadBatches!.length, 1);
  const b = db.uploadBatches![0];
  assert.equal(b.photoIds.length, 2);
  assert.ok(b.sealedAt, 'the last photo seals the burst');
  assert.ok(db.jobs.every((j) => j.kind === 'intake' && j.uploadBatchId === b.id));
  assert.equal(b.placeJobId, undefined, 'nothing is placed before recognition');
  assert.deepEqual(await s.call('POST', '/api/upload-batches/seal', { batchKey: KEY }), { sealed: true, batchId: b.id });
  await assert.rejects(upload(s.ctx as never, q({ batchKey: KEY }), await photoBytes(), 'c.png'), { status: 409, message: 'Цю партію вже закрито' });
  assert.deepEqual(await s.call('POST', '/api/upload-batches/seal', { batchKey: 'never-used-key-1' }), { sealed: false });
  // A tombstoned key stays closed after its burst is gone.
  await s.store.mutate((d) => { d.closedBatchKeys = ['old-burst-key-01']; });
  await assert.rejects(upload(s.ctx as never, q({ batchKey: 'old-burst-key-01' }), await photoBytes(), 'd.png'), { status: 409 });

  const setupStore = setup(() => ({ ...fixture(), onboarding: { step: 2 } as DB['onboarding'] }));
  await upload(setupStore.ctx as never, q({ batchKey: KEY, seal: '1' }), await photoBytes(), 'e.png');
  db = setupStore.store.read();
  assert.equal(db.uploadBatches, undefined, 'the setup keeps its own flow');
  assert.equal(db.jobs[0].uploadBatchId, undefined);
});

/** A sealed burst of one photo whose recognition created `created` new pieces (as the runner records it). */
async function recognised(s: ReturnType<typeof setup>, created: Item[], covers: { itemId: string; needId: string }[] = []) {
  await upload(s.ctx as never, q({ batchKey: KEY, seal: '1' }), await photoBytes(), 'p.png');
  return s.store.mutate((db) => {
    const job = db.jobs.find((j) => j.kind === 'intake')!;
    for (const it of created) db.items.push({ ...it, photoIds: [job.inputPhotoIds![0]], status: 'needs_confirmation', origin: 'intake' });
    recordBatchIntake(db, job, { created: created.map((i) => i.id), attachedTo: [], labelFor: null, covers });
    job.state = 'done';
    job.finishedAt = at;
    return maybeEnqueueBatchPlacement(db, job.uploadBatchId);
  });
}

test('v4 placement: one batch_place after recognition, metered as advice; a placement reply drafts capsules, covers and looks', async () => {
  const s = setup();
  const out = await recognised(s, [item('NEW1', 'tees'), item('NEW2', 'trousers')]);
  assert.equal(out.job?.kind, 'batch_place');
  assert.equal(quotaKind(out.job!), 'advice');
  let db = s.store.read();
  const b = db.uploadBatches![0];
  assert.equal(b.placeJobId, out.job!.id);
  assert.deepEqual(await s.store.mutate((d) => maybeEnqueueBatchPlacement(d, b.id)), {}, 'never a second placement');
  const note = await s.store.mutate((d) => applyBatchPlacement(d, d.jobs.find((j) => j.id === b.placeJobId)!, {
    status: 'ok', reason: '',
    items: [{ itemId: 'NEW1', capsuleIds: ['C-1', 'C-404'], why: 'Fits', coverNeedId: 'N-1' }, { itemId: 'NEW2', capsuleIds: ['C-1'], why: '', coverNeedId: '' }],
    looks: [{ capsuleId: 'C-1', name: 'Near', why: '', pieceIds: ['NEW1', 'B1', 'S1'] }, { capsuleId: 'C-1', name: 'Fresh', why: 'New tee', pieceIds: ['NEW1', 'NEW2', 'S1'] }, { capsuleId: 'C-1', name: 'Copy', why: '', pieceIds: ['T1', 'B1', 'S1'] }],
  }));
  assert.equal(note, 'Нові речі: 2 · образів: 1');
  db = s.store.read();
  const ready = db.uploadBatches![0];
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.itemDrafts!.find((d) => d.itemId === 'NEW1')!.suggestedCapsuleIds, ['C-1'], 'unknown capsules are dropped');
  assert.deepEqual(ready.stagedCovers!.map((c) => [c.itemId, c.needId]), [['NEW1', 'N-1']]);
  assert.deepEqual(ready.lookDrafts!.map((l) => l.name), ['Fresh'], 'one piece from an existing look, or only existing pieces, is no new look');
  assert.ok(coverBlocked(db, 'NEW1', 'N-1'), 'a staged cover holds the purchase away from the advisor');
});

test('v4 placement: a failed or interrupted placement leaves a ready burst with plain drafts; a burst without new pieces is ready at once', async () => {
  const s = setup();
  const out = await recognised(s, [item('NEW1', 'tees')]);
  await s.store.mutate((db) => {
    const job = db.jobs.find((j) => j.id === out.job!.id)!;
    job.state = 'error';
    intakeEnded(db, job);
  });
  const b = s.store.read().uploadBatches![0];
  assert.equal(b.status, 'ready');
  assert.equal(b.placementNote, PLACEMENT_FALLBACK_NOTE);
  assert.deepEqual(b.itemDrafts, [{ itemId: 'NEW1', suggestedCapsuleIds: [] }]);

  // A trimmed placement (the job vanished) settles in reconciliation.
  const t2 = setup();
  const out2 = await recognised(t2, [item('NEW1', 'tees')]);
  await t2.store.mutate((db) => { db.jobs = db.jobs.filter((j) => j.id !== out2.job!.id); });
  assert.equal(t2.store.read().uploadBatches![0].status, 'ready');

  const t3 = setup();
  const out3 = await recognised(t3, []);
  assert.equal(out3.job, undefined);
  assert.equal(t3.store.read().uploadBatches![0].status, 'applied', 'nothing to review closes itself');
});

test('v4 isolation of bursts from the legacy flow, abandoned bursts and the retention tombstone', async () => {
  const s = setup();
  await upload(s.ctx as never, q({ batchKey: KEY }), await photoBytes(), 'a.png');
  const job = s.store.read().jobs[0];
  assert.equal(finishIntakeBurst(s.store.read(), { ...job, state: 'done' }), null, 'the legacy advisor burst ignores burst jobs');
  const later = Date.parse(s.store.read().uploadBatches![0].updatedAt) + ABANDONED_BATCH_MS + 1;
  assert.equal(abandonedBatches(s.store.read(), later).length, 1, 'an unsealed idle burst is due for sealing');
  // Retention: the oldest finished bursts go, their keys and jobs stay closed.
  await s.store.mutate((db) => {
    const first = db.uploadBatches![0];
    first.status = 'dismissed';
    first.dismissedAt = '2026-01-01T00:00:00.000Z';
    first.sealedAt = at;
    for (let i = 0; i < MAX_FINISHED_BATCHES; i++) {
      db.uploadBatches!.push({ id: `B-old${i}`, key: `kept-burst-key-${String(i).padStart(2, '0')}`, rev: 1, createdAt: at, updatedAt: at, sealedAt: at, photoIds: [], intakeJobIds: [], createdItemIds: [], attachedItemIds: [], status: 'applied', appliedAt: at });
    }
  });
  const db = s.store.read();
  assert.equal(db.uploadBatches!.length, MAX_FINISHED_BATCHES);
  assert.ok(db.closedBatchKeys!.includes(KEY));
  assert.equal(db.jobs[0].uploadBatchId, undefined);
  assert.equal(db.jobs[0].uploadBatchClosed, true);
  await s.store.mutate((d) => { d.jobs[0].state = 'error'; });
  await assert.rejects(s.call('POST', `/api/jobs/${db.jobs[0].id}/retry`), { status: 409, message: 'Партію вже закрито — завантаж фото знову' });
});

test('v4 reconciliation: a piece split off its upload photo loses its drafts and covers; declined covers of closed purchases are forgotten', async () => {
  const s = setup();
  await recognised(s, [item('NEW1', 'tees')], [{ itemId: 'NEW1', needId: 'N-1' }]);
  assert.equal(s.store.read().uploadBatches![0].stagedCovers!.length, 1);
  await s.store.mutate((db) => {
    db.items.find((i) => i.id === 'NEW1')!.photoIds = [];
    db.declinedCovers = [{ itemId: 'T1', needId: 'N-1', at }];
  });
  let b = s.store.read().uploadBatches![0];
  assert.equal(b.stagedCovers?.length ?? 0, 0);
  assert.equal(s.store.read().declinedCovers!.length, 1);
  await s.store.mutate((db) => { db.needs[0].status = 'covered'; db.needs[0].coveredByItem = 'T1'; });
  assert.equal(s.store.read().declinedCovers, undefined);
  b = s.store.read().uploadBatches![0];
  assert.ok(b);
});

async function readyBurst(s: ReturnType<typeof setup>) {
  const out = await recognised(s, [item('NEW1', 'tees'), item('NEW2', 'trousers')], [{ itemId: 'NEW1', needId: 'N-1' }]);
  await s.store.mutate((d) => applyBatchPlacement(d, d.jobs.find((j) => j.id === out.job!.id)!, {
    status: 'ok', reason: '',
    items: [{ itemId: 'NEW1', capsuleIds: ['C-1'], why: '', coverNeedId: '' }, { itemId: 'NEW2', capsuleIds: [], why: '', coverNeedId: '' }],
    looks: [{ capsuleId: 'C-1', name: 'Fresh', why: '', pieceIds: ['NEW1', 'NEW2', 'S1'] }],
  }));
  return s.store.read().uploadBatches![0];
}

test('v4 apply: exact decisions, a fresh rev, then one atomic commit of pieces, capsules, covers and looks', async () => {
  const s = setup();
  const b = await readyBurst(s);
  const url = `/api/upload-batches/${b.id}/apply`;
  const items = [{ itemId: 'NEW1', action: 'confirm', capsuleIds: ['C-1'] }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }];
  const covers = [{ itemId: 'NEW1', needId: 'N-1', accept: false }];
  const lookDraftIds = b.lookDrafts!.map((l) => l.id);
  await unchanged(s, () => s.call('POST', url, { items, covers, lookDraftIds }), 400, 'Потрібна ревізія перегляду');
  await unchanged(s, () => s.call('POST', url, { rev: b.rev + 1, items, covers, lookDraftIds }), 409, 'Перегляд уже змінився — онови сторінку');
  await unchanged(s, () => s.call('POST', url, { rev: b.rev, items: items.slice(0, 1), covers, lookDraftIds }), 400, 'Потрібне рішення для кожної нової речі');
  await unchanged(s, () => s.call('POST', url, { rev: b.rev, items, covers: [], lookDraftIds }), 400, 'Потрібне рішення для кожної покупки');
  await unchanged(s, () => s.call('POST', url, { rev: b.rev, items: [items[0], { itemId: 'NEW2', action: 'merge', mergeIntoId: 'NEW1' }], covers, lookDraftIds }), 409, /Обʼєднати можна лише/);
  await unchanged(s, () => s.call('POST', url, { rev: b.rev, items: [items[0], { itemId: 'NEW2', action: 'delete' }], covers, lookDraftIds }), 409, 'Образ має річ, яку прибрано');

  const out = await s.call('POST', url, { rev: b.rev, items, covers, lookDraftIds });
  const db = s.store.read();
  assert.equal(out.batch.status, 'applied');
  assert.equal(db.items.find((i) => i.id === 'NEW1')!.status, 'confirmed');
  assert.equal(db.items.find((i) => i.id === 'NEW2')!.status, 'confirmed');
  assert.ok(db.capsules[0].pieces!.some((r) => r.id === 'NEW1'), 'the derived set is saved with the new piece');
  const created = db.looks.find((l) => l.name === 'Fresh')!;
  assert.ok(db.capsules[0].lookIds.includes(created.id));
  assert.deepEqual(db.declinedCovers!.map((d) => [d.itemId, d.needId]), [['NEW1', 'N-1']]);
  assert.equal(db.needs[0].status, 'open', 'the declined purchase stays open');
  assert.ok(db.jobs.some((j) => j.kind === 'advise' && j.state === 'queued'), 'one advisor run');
  assert.ok(!db.jobs.some((j) => j.kind === 'tryon'), 'autoTryOn=false queues no try-on');
  assert.deepEqual(db.uploadBatches![0].appliedTargets!.map((x) => x.lookId), [created.id]);
  // The advisor may not close a declined purchase either.
  const advise = { id: 'J-adv', kind: 'advise', lookVersion: 0, snapshot: { lookName: '', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'running', origin: 'site', createdAt: at } as Job;
  const advice = applyAdvice(structuredClone(db), advise, { status: 'ok', reason: '', items: [], newNeeds: [], coveredNeeds: [{ itemId: 'NEW1', needId: 'N-1', reason: 'Same tee' }] } as never);
  assert.deepEqual(advice.covered, []);
  await assert.rejects(s.call('POST', url, { rev: out.batch.rev, items: [], covers: [], lookDraftIds: [] }), { status: 409 });
  // The «Це я?» line is dismissed without touching the burst.
  const dismissed = await s.call('POST', `/api/upload-batches/${b.id}/dismiss-tryon-notif`);
  assert.ok(dismissed.tryonNotifDismissedAt);
  assert.equal(dismissed.status, 'applied');
});

test('v4 apply: accepting a cover closes the purchase; a cumulative addition past 24 garments changes nothing', async () => {
  const s = setup();
  const b = await readyBurst(s);
  const out = await s.call('POST', `/api/upload-batches/${b.id}/apply`, {
    rev: b.rev,
    items: [{ itemId: 'NEW1', action: 'confirm', capsuleIds: [] }, { itemId: 'NEW2', action: 'inactive' }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: true }],
    lookDraftIds: [],
  });
  assert.equal(out.batch.status, 'applied');
  assert.equal(s.store.read().needs[0].status, 'covered');
  assert.equal(s.store.read().items.find((i) => i.id === 'NEW2')!.status, 'inactive');

  const full = setup();
  const fb = await readyBurst(full);
  await full.store.mutate((db) => {
    for (let i = 0; i < 23; i++) db.items.push(item(`G${i}`, 'tees'));
    db.capsules[0].pieces = [...db.items.filter((x) => x.id.startsWith('G')).map((x) => ref(x.id)), ref('T1'), ref('S1')];
  });
  const rev = full.store.read().uploadBatches![0].rev;
  await unchanged(full, () => full.call('POST', `/api/upload-batches/${fb.id}/apply`, {
    rev,
    items: [{ itemId: 'NEW1', action: 'confirm', capsuleIds: ['C-1'] }, { itemId: 'NEW2', action: 'confirm', capsuleIds: ['C-1'] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  }), 422, /24/);
});

test('v4 dismiss: only a ready burst, leaving its pieces unconfirmed and no declined cover; another account cannot reach it', async () => {
  const s = setup();
  const b = await readyBurst(s);
  const other = setup();
  await assert.rejects(other.call('POST', `/api/upload-batches/${b.id}/apply`, { rev: b.rev, items: [], covers: [], lookDraftIds: [] }), { status: 404 });
  await assert.rejects(other.call('POST', `/api/upload-batches/${b.id}/dismiss`), { status: 404 });
  await assert.rejects(s.call('POST', `/api/upload-batches/${b.id}/dismiss-tryon-notif`), { status: 409 });
  const out = await s.call('POST', `/api/upload-batches/${b.id}/dismiss`);
  assert.equal(out.status, 'dismissed');
  const db = s.store.read();
  assert.equal(db.items.find((i) => i.id === 'NEW1')!.status, 'needs_confirmation');
  assert.equal(db.declinedCovers, undefined);
  await assert.rejects(s.call('POST', `/api/upload-batches/${b.id}/dismiss`), { status: 409 });
});

test('v4 privacy: a placement sees only catalogue pictures or face-free crops, never an uploaded photo', () => {
  const db = fixture();
  db.photos.push(
    { id: 'P-up', kind: 'intake', path: 'media/up.jpg', originalName: 'up.jpg', source: 'upload', createdAt: at } as never,
    { id: 'P-pack', kind: 'packshot', path: 'media/pack.jpg', sha256: 'c'.repeat(64), originalName: 'pack.jpg', source: 'generated', createdAt: at } as never,
    { id: 'P-pack-nodigest', kind: 'packshot', path: 'media/pack2.jpg', originalName: 'pack2.jpg', source: 'generated', createdAt: at } as never,
  );
  db.items.push(
    item('N-a', 'tees', { photoIds: ['P-up'], packshotId: 'P-pack' } as never),
    item('N-b', 'tees', { photoIds: ['P-up'], tryonReference: { path: 'media/crop.jpg', sha256: 'a'.repeat(64), source: { path: 'media/up.jpg', sha256: 'b'.repeat(64) } } } as never),
    item('N-c', 'tees', { photoIds: ['P-up'], packshotId: 'P-pack-nodigest' } as never),
  );
  const b = { createdItemIds: ['N-a', 'N-b', 'N-c'] } as UploadBatch;
  assert.deepEqual(placementPictures(db, b), [
    { itemId: 'N-a', path: 'media/pack.jpg', kind: 'packshot', sha256: 'c'.repeat(64) },
    { itemId: 'N-b', path: 'media/crop.jpg', kind: 'crop', sha256: 'a'.repeat(64), sourcePath: 'media/up.jpg' },
  ]);
});

test('v4 i18n: the new server messages read in English', () => {
  setLanguage('en');
  for (const msg of [
    'Потрібна ревізія капсули', 'Спочатку поверни приховану капсулу', 'Некоректний період', 'Некоректна зміна набору капсули',
    'Потрібен склад капсули, який ти бачив', 'Склад капсули вже змінився — онови сторінку', 'Цю партію вже закрито',
    'Партію вже закрито — завантаж фото знову', 'Потрібне рішення для кожної нової речі', PLACEMENT_FALLBACK_NOTE,
  ]) assert.ok(msg in en, msg);
  assert.equal(t('«Tee» уже в наборі капсули'), '«Tee» is already in the capsule set');
  assert.equal(t('Нові речі: 2 · образів: 1'), 'New pieces: 2 · looks: 1');
  assert.equal(t('Партія фото B-1: немає фото'), 'Photo batch B-1: no photo');
  assert.ok(enPatterns.length > 0);
  setLanguage('uk');
});

// ── Round 1 review fixes ──

const need = (id: string, category: Category, title = id) =>
  ({ id, rev: 1, title, category, priority: 'core' as const, description: '', why: '', fitCheck: '', status: 'open' as const, origin: 'source' as const, createdAt: at, updatedAt: at });
const tryonJob = (id: string, lookId: string, lookVersion: number): Job =>
  ({ id, lookId, lookVersion, snapshot: { lookName: lookId, slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at }) as Job;

test('v4 apply: two covers in two capsules that would make their looks alike are refused, with nothing changed', async () => {
  const s = setup(() => {
    const db = fixture();
    db.needs.push(need('N-t', 'tees', 'White tee'), need('N-b', 'trousers', 'Navy chinos'));
    delete db.capsules[1].pieces;
    const la = look('L-a', 'C-1', slotsOf({ top: [{ kind: 'need', id: 'N-t' }], bottom: [ref('B2')], shoes: [ref('S1')] }));
    const lb = look('L-b', 'C-2', slotsOf({ top: [ref('T2')], bottom: [{ kind: 'need', id: 'N-b' }], shoes: [ref('S1')] }));
    db.looks.push(la, lb);
    db.capsules[0].lookIds.push('L-a');
    db.capsules[1].lookIds.push('L-b');
    return db;
  });
  await upload(s.ctx as never, q({ batchKey: KEY, seal: '1' }), await photoBytes(), 'p.png');
  const out = await s.store.mutate((db) => {
    const job = db.jobs.find((j) => j.kind === 'intake')!;
    const photo = job.inputPhotoIds![0];
    db.items.push({ ...item('NEW1', 'shirts'), photoIds: [photo], status: 'needs_confirmation', origin: 'intake' });
    // Known pieces the photo also showed: each covers one purchase, one in each capsule's look.
    for (const id of ['T2', 'B2']) db.items.find((i) => i.id === id)!.photoIds.push(photo);
    recordBatchIntake(db, job, { created: ['NEW1'], attachedTo: ['T2', 'B2'], labelFor: null, covers: [{ itemId: 'T2', needId: 'N-t' }, { itemId: 'B2', needId: 'N-b' }] });
    job.state = 'done';
    return maybeEnqueueBatchPlacement(db, job.uploadBatchId);
  });
  await s.store.mutate((d) => applyBatchPlacement(d, d.jobs.find((j) => j.id === out.job!.id)!, { status: 'ok', reason: '', items: [{ itemId: 'NEW1', capsuleIds: [], why: '', coverNeedId: '' }], looks: [] }));
  const b = s.store.read().uploadBatches![0];
  assert.equal(b.stagedCovers!.length, 2);
  const body = { rev: b.rev, items: [{ itemId: 'NEW1', action: 'confirm', capsuleIds: [] }], lookDraftIds: [] };
  // Each cover alone is fine; together they turn L-a and L-b into the same outfit in two capsules.
  await unchanged(s, () => s.call('POST', `/api/upload-batches/${b.id}/apply`, { ...body, covers: [{ itemId: 'T2', needId: 'N-t', accept: true }, { itemId: 'B2', needId: 'N-b', accept: true }] }), 409, 'Такий образ уже є в іншій капсулі');
  assert.equal(s.store.read().needs.find((n) => n.id === 'N-t')!.status, 'open');
  assert.equal(s.store.read().uploadBatches![0].status, 'ready');
  const ok = await s.call('POST', `/api/upload-batches/${b.id}/apply`, { ...body, covers: [{ itemId: 'T2', needId: 'N-t', accept: true }, { itemId: 'B2', needId: 'N-b', accept: false }] });
  assert.equal(ok.batch.status, 'applied');
});

test('v4 look drafts: a piece whose category changed (a tee now shoes) no longer fits its slot; drafts keep slot limits and no bottom with a dress', async () => {
  const s = setup();
  const b = await readyBurst(s);
  const draft = b.lookDrafts![0];
  assert.equal(lookDraftProblem(s.store.read(), b, draft), null);
  const db = s.store.read();
  // Unit checks on the same draft: two pieces in one slot, three accessories, a bottom beside a dress.
  assert.equal(lookDraftProblem(db, b, { ...draft, slots: { ...draft.slots, shoes: [ref('S1'), ref('S2')] } }), 'Неповний образ');
  db.items.push(item('A2', 'accessories'), item('A3', 'accessories'), item('D1', 'dresses'));
  assert.equal(lookDraftProblem(db, b, { ...draft, slots: { ...draft.slots, accessories: [ref('A1'), ref('A2'), ref('A3')] } }), 'Неповний образ');
  assert.equal(lookDraftProblem(db, b, { ...draft, slots: { ...draft.slots, top: [ref('D1')] }, featuredItemIds: ['NEW2'] }), 'Неповний образ');
  // The change made in the wardrobe drops the draft in the same write, and the review moves on.
  const rev = s.store.read().items.find((i) => i.id === 'NEW1')!.rev;
  await s.call('PATCH', '/api/items/NEW1', { rev, category: 'shoes' });
  const after = s.store.read().uploadBatches![0];
  assert.deepEqual(after.lookDrafts, []);
  assert.ok(after.rev > b.rev);
  const changed = s.store.read();
  assert.equal(lookDraftProblem(changed, after, draft), 'Неповний образ', '«Застосувати» refuses it too');
});

/** A ready burst whose new tee NEW1 already stands in L-1 for a covered purchase, with a try-on queued for that version. */
async function burstPieceInLook(s: ReturnType<typeof setup>) {
  const b = await readyBurst(s);
  await s.store.mutate((db) => {
    const l1 = db.looks.find((l) => l.id === 'L-1')!;
    l1.slots = slotsOf({ top: [{ kind: 'need', id: 'N-1' }], bottom: [ref('B1')], shoes: [ref('S1')] });
    l1.versions[0].slots = l1.slots;
    coverNeed(db, 'N-1', 'NEW1', false);
    db.jobs.push(tryonJob('J-old', 'L-1', db.looks.find((l) => l.id === 'L-1')!.version));
  });
  const db = s.store.read();
  assert.ok(wearsPiece(db, db.looks.find((l) => l.id === 'L-1')!.slots, ref('NEW1')));
  return { b, version: db.looks.find((l) => l.id === 'L-1')!.version, rev: db.uploadBatches![0].rev };
}

for (const action of ['inactive', 'delete'] as const) {
  test(`v4 apply: «${action}» cleans up like the wardrobe — its covered purchase returns and the obsolete try-on goes`, async () => {
    const s = setup();
    const { b, version, rev } = await burstPieceInLook(s);
    await s.call('POST', `/api/upload-batches/${b.id}/apply`, {
      rev,
      items: [{ itemId: 'NEW1', action }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
      covers: [],
      lookDraftIds: [],
    });
    const db = s.store.read();
    const l1 = db.looks.find((l) => l.id === 'L-1')!;
    assert.equal(db.needs.find((n) => n.id === 'N-1')!.status, 'open', 'the purchase is open again');
    assert.ok(!wearsPiece(db, l1.slots, ref('NEW1')), 'the look no longer wears the piece');
    assert.ok(l1.version > version, 'the look has a new version');
    assert.ok(!db.jobs.some((j) => j.id === 'J-old'), 'the try-on of the old version is gone');
    if (action === 'delete') assert.ok(!db.items.some((i) => i.id === 'NEW1'));
    else assert.equal(db.items.find((i) => i.id === 'NEW1')!.status, 'inactive');
    assert.deepEqual(db.uploadBatches![0].appliedTargets!.map((t) => [t.lookId, t.lookVersion]), [['L-1', l1.version]]);
  });
}

test('v4 privacy: canonical file identity and digests are verified for both packshots and crops (no ./ alias or upload leak)', () => {
  const db = fixture();
  db.photos.push(
    { id: 'P-up', kind: 'intake', path: 'media/up.jpg', originalName: 'up.jpg', source: 'upload', createdAt: at } as never,
    { id: 'P-heic', kind: 'intake', path: 'media/conv.jpg', originalPath: 'media/orig.heic', originalName: 'orig.heic', source: 'upload', createdAt: at } as never,
    { id: 'P-pack-bad', kind: 'packshot', path: './media/up.jpg', originalName: 'up.jpg', source: 'generated', createdAt: at } as never,
    { id: 'P-pack-ok', kind: 'packshot', path: 'media/pack.png', sha256: 'c'.repeat(64), originalName: 'pack.png', source: 'generated', createdAt: at } as never,
  );
  const crop = (p: string, source: string, sha256 = 'a'.repeat(64)) => ({ tryonReference: { path: p, sha256, source: { path: source, sha256: 'b'.repeat(64) } } });
  db.items.push(
    item('N-ok', 'tees', { photoIds: ['P-up'], ...crop('media/crop-ok.jpg', 'media/up.jpg') } as never),
    item('N-self', 'tees', { photoIds: ['P-up'], ...crop('./media/up.jpg', 'media/up.jpg') } as never),
    item('N-alias', 'tees', { photoIds: ['P-up'], ...crop('media/conv.jpg', 'media/other.jpg') } as never),
    item('N-orig', 'tees', { photoIds: ['P-up'], ...crop('media/orig.heic', 'media/other.jpg') } as never),
    item('N-pack-leak', 'tees', { photoIds: ['P-up'], packshotId: 'P-pack-bad' } as never),
    item('N-pack-ok', 'tees', { photoIds: ['P-up'], packshotId: 'P-pack-ok' } as never),
  );
  const b = { createdItemIds: ['N-ok', 'N-self', 'N-alias', 'N-orig', 'N-pack-leak', 'N-pack-ok'] } as UploadBatch;
  assert.deepEqual(placementPictures(db, b), [
    { itemId: 'N-ok', path: 'media/crop-ok.jpg', kind: 'crop', sha256: 'a'.repeat(64), sourcePath: 'media/up.jpg' },
    { itemId: 'N-pack-ok', path: 'media/pack.png', kind: 'packshot', sha256: 'c'.repeat(64) },
  ]);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-v4-pic-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });
  const bytes = Buffer.from('face-free crop');
  const upBytes = Buffer.from('raw upload');
  fs.writeFileSync(path.join(dataDir, 'media', 'crop.jpg'), bytes);
  fs.writeFileSync(path.join(dataDir, 'media', 'up.jpg'), upBytes);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const upSha = crypto.createHash('sha256').update(upBytes).digest('hex');
  const dbDisk = fixture();
  dbDisk.photos.push({ id: 'P-up', kind: 'item', path: 'data/media/up.jpg', originalName: 'up.jpg', source: 'upload', createdAt: at });
  const rel = 'data/media/crop.jpg';
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: rel, kind: 'crop', sha256: sha, sourcePath: 'data/media/up.jpg' }, dbDisk), fs.realpathSync(path.join(dataDir, 'media', 'crop.jpg')));
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: './data/media/up.jpg', kind: 'crop', sha256: upSha, sourcePath: 'data/media/up.jpg' }, dbDisk), null, 'canonical ./ alias of upload rejected');
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: './data/media/up.jpg', kind: 'packshot', sha256: upSha }, dbDisk), null, 'packshot aliasing upload rejected');
  // Differently-cased path on case-insensitive FS (APFS) / hardlink shares (dev, ino) with the upload and must be rejected.
  const hardlink = path.join(dataDir, 'media', 'up-link.jpg');
  fs.linkSync(path.join(dataDir, 'media', 'up.jpg'), hardlink);
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: 'data/media/up-link.jpg', kind: 'packshot', sha256: upSha }, dbDisk), null, 'hardlink/inode alias of upload rejected');
  // Case-alias checks apply on case-insensitive filesystems (APFS/macOS); skip safely on case-sensitive Linux CI.
  if (fs.existsSync(path.join(dataDir, 'media', 'UP.JPG'))) {
    assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: 'data/media/UP.JPG', kind: 'crop', sha256: upSha, sourcePath: 'data/media/up.jpg' }, dbDisk), null, 'case-alias of upload rejected');
    const dbUpper = fixture();
    dbUpper.photos.push({ id: 'P-up-upper', kind: 'item', path: 'data/MEDIA/up.jpg', originalName: 'up.jpg', source: 'upload', createdAt: at });
    assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: 'data/media/up.jpg', kind: 'packshot', sha256: upSha }, dbUpper), null, 'uppercase protected MEDIA/ dir blocks lowercase media/ candidate');
  }
  // Uninspectable protected path (EACCES/EPERM) fails closed rather than letting existsSync return false.
  const lockedDir = path.join(dataDir, 'locked');
  fs.mkdirSync(lockedDir, { recursive: true });
  fs.writeFileSync(path.join(lockedDir, 'orig.jpg'), upBytes);
  fs.chmodSync(lockedDir, 0o000);
  try {
    // Only assert EACCES fail-closed when non-root (root bypasses chmod 000).
    let blocked = false;
    try { fs.statSync(path.join(lockedDir, 'orig.jpg')); } catch { blocked = true; }
    if (blocked) {
      const dbLocked = fixture();
      dbLocked.photos.push({ id: 'P-locked', kind: 'item', path: 'data/locked/orig.jpg', originalName: 'orig.jpg', source: 'upload', createdAt: at });
      assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: rel, kind: 'packshot', sha256: sha }, dbLocked), null, 'uninspectable protected path fails closed');
    }
  } finally {
    fs.chmodSync(lockedDir, 0o755);
  }
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: rel, kind: 'packshot', sha256: 'f'.repeat(64) }, dbDisk), null, 'packshot wrong digest rejected');
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: rel, kind: 'packshot', sha256: '' }, dbDisk), null, 'packshot missing digest rejected');
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: rel, kind: 'crop', sha256: 'f'.repeat(64) }, dbDisk), null, 'crop wrong digest rejected');
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: '../etc/passwd', kind: 'packshot', sha256: sha }, dbDisk), null, 'outside the allowed folders');
  // Symlink inside dataDir/media resolving outside allowed roots must be rejected.
  const outsideFile = path.join(root, 'secret.jpg');
  fs.writeFileSync(outsideFile, bytes);
  fs.symlinkSync(outsideFile, path.join(dataDir, 'media', 'escape.jpg'));
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: 'data/media/escape.jpg', kind: 'packshot', sha256: sha }, dbDisk), null, 'symlink escaping allowed roots rejected');
  assert.equal(verifiedPlacementFile(root, dataDir, { itemId: 'X', path: 'data/media/missing.jpg', kind: 'crop', sha256: sha }, dbDisk), null, 'a missing file');
});

test('v4 placement: a piece split off its photo mid-placement gets nothing from a late reply, for good', async () => {
  const s = setup();
  const out = await recognised(s, [item('NEW1', 'tees'), item('NEW2', 'trousers')], [{ itemId: 'NEW1', needId: 'N-1' }]);
  await s.store.mutate((db) => { db.items.find((i) => i.id === 'NEW1')!.photoIds = []; });
  let b = s.store.read().uploadBatches![0];
  assert.deepEqual(b.invalidatedItemIds, ['NEW1']);
  assert.equal(b.itemPhotoMap?.NEW1, undefined);
  // The placement answers late, as if nothing happened.
  await s.store.mutate((d) => applyBatchPlacement(d, d.jobs.find((j) => j.id === out.job!.id)!, {
    status: 'ok', reason: '',
    items: [{ itemId: 'NEW1', capsuleIds: ['C-1'], why: '', coverNeedId: 'N-1' }, { itemId: 'NEW2', capsuleIds: ['C-1'], why: '', coverNeedId: '' }],
    looks: [{ capsuleId: 'C-1', name: 'Split', why: '', pieceIds: ['NEW1', 'NEW2', 'S1'] }],
  }));
  b = s.store.read().uploadBatches![0];
  assert.equal(b.status, 'ready');
  assert.deepEqual(b.stagedCovers ?? [], [], 'no cover for the split piece');
  assert.deepEqual(b.lookDrafts, [], 'no look featuring it');
  assert.deepEqual(b.itemDrafts!.map((d) => d.itemId), ['NEW2']);
  assert.deepEqual(b.invalidatedItemIds, ['NEW1']);
  // It waits in the wardrobe, not in this review: the review needs a decision for NEW2 only.
  await s.call('POST', `/api/upload-batches/${b.id}/apply`, { rev: b.rev, items: [{ itemId: 'NEW2', action: 'confirm', capsuleIds: [] }], covers: [], lookDraftIds: [] });
  assert.equal(s.store.read().items.find((i) => i.id === 'NEW1')!.status, 'needs_confirmation');
});

test('v4 burst: cancelling its last queued photo queues the placement; a sealed burst left without one gets it on recovery', async () => {
  const s = setup();
  await upload(s.ctx as never, q({ batchKey: KEY }), await photoBytes(), 'a.png');
  await upload(s.ctx as never, q({ batchKey: KEY, seal: '1' }), await photoBytes(), 'b.png');
  await s.store.mutate((db) => {
    const job = db.jobs.find((j) => j.kind === 'intake')!;
    db.items.push({ ...item('NEW1', 'tees'), photoIds: [job.inputPhotoIds![0]], status: 'needs_confirmation', origin: 'intake' });
    recordBatchIntake(db, job, { created: ['NEW1'], attachedTo: [], labelFor: null, covers: [] });
    job.state = 'done';
    assert.deepEqual(maybeEnqueueBatchPlacement(db, job.uploadBatchId), {}, 'the second photo still waits');
  });
  const second = s.store.read().jobs.filter((j) => j.kind === 'intake')[1];
  const drained = s.drained();
  await s.call('DELETE', `/api/jobs/${second.id}`);
  let db = s.store.read();
  assert.ok(db.uploadBatches![0].placeJobId, 'the placement is queued');
  assert.ok(db.jobs.some((j) => j.kind === 'batch_place' && j.state === 'queued'));
  assert.ok(s.drained() > drained, 'and the runner is woken');

  // A burst stuck before this fix: sealed, recognition over, no placement.
  const t = setup();
  await upload(t.ctx as never, q({ batchKey: KEY }), await photoBytes(), 'a.png');
  await upload(t.ctx as never, q({ batchKey: KEY, seal: '1' }), await photoBytes(), 'b.png');
  await t.store.mutate((d) => {
    const [first, last] = d.jobs.filter((j) => j.kind === 'intake');
    d.items.push({ ...item('NEW1', 'tees'), photoIds: [first.inputPhotoIds![0]], status: 'needs_confirmation', origin: 'intake' });
    recordBatchIntake(d, first, { created: ['NEW1'], attachedTo: [], labelFor: null, covers: [] });
    first.state = 'done';
    d.jobs = d.jobs.filter((j) => j.id !== last.id);
  });
  assert.equal(stalledBatches(t.store.read()).length, 1);
  const runner = createRunner(t.store, t.dir, '/usr/bin/false', { autoTryOn: false });
  try {
    assert.ok(await runner.recover() >= 1);
  } finally {
    runner.stop();
  }
  db = t.store.read();
  assert.ok(db.uploadBatches![0].placeJobId, 'recovery queues the placement');
  assert.equal(stalledBatches(db).length, 0);
});

test('v4 review revision: a piece confirmed elsewhere, or its duplicate target taken out, moves the review', async () => {
  const s = setup();
  const b = await readyBurst(s);
  const rev = (id: string) => s.store.read().items.find((i) => i.id === id)!.rev;
  await s.call('PATCH', '/api/items/NEW2', { rev: rev('NEW2'), status: 'confirmed' });
  const r1 = s.store.read().uploadBatches![0].rev;
  assert.ok(r1 > b.rev, 'confirmed in the wardrobe: the review changed');
  await s.store.mutate((db) => { db.items.find((i) => i.id === 'NEW1')!.possibleDuplicateOf = 'T2'; });
  const r2 = s.store.read().uploadBatches![0].rev;
  assert.ok(r2 > r1, 'a possible duplicate appeared');
  await s.call('PATCH', '/api/items/T2', { rev: rev('T2'), status: 'inactive' });
  const r3 = s.store.read().uploadBatches![0].rev;
  assert.ok(r3 > r2, 'the duplicate target was taken out');
  // A stale merge is refused, never turned into a confirmation.
  await unchanged(s, () => s.call('POST', `/api/upload-batches/${b.id}/apply`, { rev: r3, items: [{ itemId: 'NEW1', action: 'merge', mergeIntoId: 'T2' }], covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }], lookDraftIds: [] }), 409, /Обʼєднати можна лише/);
});

test('v4 set editor: a rebase on a fresh snapshot keeps a base piece the owner unchecked unchecked, and Save stays on', () => {
  const db = fixture();
  db.capsules[1].base = [ref('T3'), ref('B2')];
  const old = freeze(db as never, db.capsules[1] as never);
  const draft = { ...initialDraft(old), base: [pieceKey(ref('B2'))] };
  // Another tab added a piece meanwhile.
  const db2 = structuredClone(db);
  db2.capsules[1].pieces = [...db2.capsules[1].pieces!, ref('T2')];
  db2.capsules[1].rev = 2;
  const next = freeze(db2 as never, db2.capsules[1] as never);
  const out = rebaseDraft(old, draft, next);
  assert.ok(!out.base.includes(pieceKey(ref('T3'))), 'the unchecked base piece stays unchecked');
  assert.ok(out.base.includes(pieceKey(ref('B2'))));
  assert.ok(out.pieces.some((r) => r.id === 'T2'), 'the other tab\'s piece is kept');
  assert.equal(sameDraft(out, initialDraft(next)), false, 'Save stays enabled');
  // Base choices the owner did not touch follow the fresh snapshot (here: another tab unchecked B2).
  const db3 = structuredClone(db2);
  db3.capsules[1].base = [ref('T3')];
  const untouched = rebaseDraft(old, initialDraft(old), freeze(db3 as never, db3.capsules[1] as never));
  assert.deepEqual(untouched.base, [pieceKey(ref('T3'))]);
});

/** A browser history stack: entries with state, a position, and `go` that fires `popstate` like the browser. */
function fakeHistory(start: string) {
  const entries: { url: string; state: unknown }[] = [{ url: start, state: null }];
  let at = 0;
  let onPop: (state: unknown, url: string) => void = () => undefined;
  const queue: (() => void)[] = [];
  let firing = false;
  const h: HistoryLike & { url: () => string; length: () => number; back: () => void; forward: () => void; listen: (f: typeof onPop) => void } = {
    get state() { return entries[at].state; },
    pushState(state, _u, url) { entries.splice(at + 1); entries.push({ url: url ?? entries[at].url, state }); at += 1; },
    replaceState(state, _u, url) { entries[at] = { url: url ?? entries[at].url, state }; },
    // Like the browser, popstate fires after the current handler has returned.
    go(delta) {
      const to = at + delta;
      if (to < 0 || to >= entries.length) return;
      at = to;
      queue.push(() => onPop(entries[at].state, entries[at].url));
      if (firing) return;
      firing = true;
      while (queue.length) queue.shift()!();
      firing = false;
    },
    url: () => entries[at].url,
    length: () => entries.length,
    back: () => h.go(-1),
    forward: () => h.go(1),
    listen: (f) => { onPop = f; },
  };
  return h;
}

test('v4 navigation: a refused back returns with history.go and keeps the entries ahead', () => {
  const h = fakeHistory('/home');
  const index = createHistoryIndex(h);
  let shown = '/home';
  let allow = true;
  const outcomes: string[] = [];
  h.listen((state, url) => {
    const o = index.pop(state, url === shown, () => allow, shown);
    outcomes.push(o);
    if (o === 'moved') shown = url;
  });
  const go = (url: string) => { index.push(url); shown = url; };
  go('/capsules/C-1');
  go('/looks/L-1');
  h.back();
  assert.equal(shown, '/capsules/C-1');
  // Unsaved edits on the capsule: «back» is refused and the page stays, the forward entry too.
  allow = false;
  h.back();
  assert.equal(h.url(), '/capsules/C-1');
  assert.equal(shown, '/capsules/C-1');
  assert.deepEqual(outcomes.slice(-2), ['refused', 'ignored']);
  assert.equal(h.length(), 3, 'nothing pushed over the entries ahead');
  allow = true;
  h.forward();
  assert.equal(shown, '/looks/L-1', 'forward still goes to the next page');
  // A refused forward returns too.
  h.back();
  allow = false;
  h.forward();
  assert.equal(h.url(), '/capsules/C-1');
  assert.equal(h.length(), 3);
});

test('v4 R2: merge recategorization/cross-capsule dupes, disliked-cover hiding another capsule, delete dropReplacementsFor, invalidated look slot, empty capsule desc, and sealed queued recovery', async () => {
  // 1. Merge into recategorized target (shoes into top slot) and merge creating cross-capsule duplicate are both refused 409.
  const s1 = setup();
  const b1 = await readyBurst(s1);
  await s1.store.mutate((db) => {
    db.looks.find((l) => l.id === 'L-1')!.slots.top = [ref('NEW1')];
    db.items.find((i) => i.id === 'T2')!.category = 'shoes';
  });
  await unchanged(s1, () => s1.call('POST', `/api/upload-batches/${b1.id}/apply`, {
    rev: s1.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'merge', mergeIntoId: 'T2' }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  }), 409, /порушить склад образу/);

  const s2 = setup();
  const b2 = await readyBurst(s2);
  await s2.store.mutate((db) => {
    // L-1 in C-1 wears NEW1 + B1 + S1; L-2 in C-2 wears T3 + B1 + S1 → merging NEW1 into T3 would make L-1 == L-2 across capsules.
    db.looks.find((l) => l.id === 'L-1')!.slots = slotsOf({ top: [ref('NEW1')], bottom: [ref('B1')], shoes: [ref('S1')] });
    db.looks.find((l) => l.id === 'L-2')!.slots = slotsOf({ top: [ref('T3')], bottom: [ref('B1')], shoes: [ref('S1')] });
    db.capsules[1].pieces = [ref('T3'), ref('B1'), ref('S1')];
  });
  await unchanged(s2, () => s2.call('POST', `/api/upload-batches/${b2.id}/apply`, {
    rev: s2.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'merge', mergeIntoId: 'T3' }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  }), 409, /іншій капсулі/);

  // 2. Covering a disliked look must not hide an untouched capsule's visible look.
  const s3 = setup();
  const b3 = await readyBurst(s3);
  await s3.store.mutate((db) => {
    // Before cover: L-DIS = [N-1, B1, S2] (disliked in C-1) and L-2 = [NEW1, B2, S2] (visible in C-2) are 2 pieces apart.
    // Covering N-1 → NEW1 makes L-DIS = [NEW1, B1, S2], only 1 piece apart from L-2 → would hide untouched C-2's L-2!
    db.looks.find((l) => l.id === 'L-2')!.slots = slotsOf({ top: [ref('NEW1')], bottom: [ref('B2')], shoes: [ref('S2')] });
    db.capsules[1].pieces = [ref('NEW1'), ref('B2'), ref('S2')];
    db.looks.push({ id: 'L-DIS', rev: 1, capsuleId: 'C-1', name: 'Disliked', slots: slotsOf({ top: [{ kind: 'need', id: 'N-1' }], bottom: [ref('B1')], shoes: [ref('S2')] }), version: 1, versions: [{ version: 1, slots: slotsOf({ top: [{ kind: 'need', id: 'N-1' }], bottom: [ref('B1')], shoes: [ref('S2')] }), at }], favorite: false, disliked: true, origin: 'owner', createdAt: at, updatedAt: at });
    db.capsules[0].lookIds.push('L-DIS');
  });
  await unchanged(s3, () => s3.call('POST', `/api/upload-batches/${b3.id}/apply`, {
    rev: s3.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'confirm', capsuleIds: [] }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: true }],
    lookDraftIds: [],
  }), 409, /прихований/);

  // 3. Batch deletion calls dropReplacementsFor (removes replacement need + settles obsolete queued try-on).
  const s4 = setup();
  const b4 = await readyBurst(s4);
  await s4.store.mutate((db) => {
    db.needs.push({ id: 'N-REP', rev: 1, title: 'Заміна', category: 'tees', priority: 'optional', description: '', why: '', fitCheck: '', status: 'open', origin: 'agent', replaces: 'NEW1', createdAt: at, updatedAt: at });
    db.looks.find((l) => l.id === 'L-1')!.slots.top = [{ kind: 'need', id: 'N-REP' }];
    db.jobs.push({ id: 'J-TRY-REP', kind: 'tryon', lookId: 'L-1', lookVersion: 1, snapshot: { lookName: 'L-1', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at });
  });
  await s4.call('POST', `/api/upload-batches/${b4.id}/apply`, {
    rev: s4.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'delete' }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  });
  const d4 = s4.store.read();
  assert.equal(d4.needs.some((n) => n.id === 'N-REP'), false, 'replacement need dropped on batch delete');
  assert.notEqual(d4.jobs.find((j) => j.id === 'J-TRY-REP')?.state, 'queued', 'obsolete queued try-on settled');

  // 4. Detached, separately confirmed item in invalidatedItemIds is rejected in ANY slot of a late placement look; missing capsule description does not throw.
  const s5 = setup();
  const out5 = await recognised(s5, [item('NEW1', 'tees'), item('NEW2', 'trousers')], []);
  await s5.store.mutate((db) => {
    const n1 = db.items.find((i) => i.id === 'NEW1')!;
    n1.photoIds = [];
    n1.status = 'confirmed';
    (db.capsules[0] as { description?: string }).description = undefined;
  });
  const d5 = s5.store.read();
  assert.doesNotThrow(() => batchPlacePrompt(d5, d5.jobs.find((j) => j.id === out5.job!.id)!, []));
  await s5.store.mutate((db) => applyBatchPlacement(db, db.jobs.find((j) => j.id === out5.job!.id)!, {
    status: 'done', reason: '',
    items: [{ itemId: 'NEW2', capsuleIds: ['C-1'], why: '', coverNeedId: '' }],
    looks: [{ capsuleId: 'C-1', name: 'Detached confirmed', why: '', pieceIds: ['NEW1', 'NEW2', 'S1'] }],
  }));
  assert.deepEqual(s5.store.read().uploadBatches![0].lookDrafts, [], 'invalidated item rejected even when separately confirmed');

  // 5. Sealed burst with queued intake (e.g. lost response + failed seal) is woken by recover().
  const s6 = setup();
  await upload(s6.ctx as never, q({ batchKey: KEY, seal: '1' }), await photoBytes(), 'solo.png');
  const runner6 = createRunner(s6.store, s6.dir, '/usr/bin/false', { autoTryOn: false });
  try {
    assert.ok(await runner6.recover() >= 1, 'recover signals drain for sealed queued intake');
  } finally {
    runner6.stop();
  }

  // 6. Cross-slot duplicate physical pieces (same item landing in both top and layer via merge or cover) are refused 409.
  const s7 = setup();
  const b7 = await readyBurst(s7);
  await s7.store.mutate((db) => {
    db.items.find((i) => i.id === 'T2')!.category = 'shirts';
    db.items.find((i) => i.id === 'NEW1')!.category = 'shirts';
    db.needs.find((n) => n.id === 'N-1')!.category = 'shirts';
    db.looks.find((l) => l.id === 'L-1')!.slots = slotsOf({ top: [ref('NEW1')], layer: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] });
  });
  await unchanged(s7, () => s7.call('POST', `/api/upload-batches/${b7.id}/apply`, {
    rev: s7.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'merge', mergeIntoId: 'T2' }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  }), 409, /порушить склад образу/);

  const s8 = setup();
  const b8 = await readyBurst(s8);
  await s8.store.mutate((db) => {
    db.items.find((i) => i.id === 'NEW1')!.category = 'shirts';
    db.needs.find((n) => n.id === 'N-1')!.category = 'shirts';
    db.looks.find((l) => l.id === 'L-1')!.slots = slotsOf({ top: [ref('NEW1')], layer: [{ kind: 'need', id: 'N-1' }], bottom: [ref('B1')], shoes: [ref('S1')] });
  });
  await unchanged(s8, () => s8.call('POST', `/api/upload-batches/${b8.id}/apply`, {
    rev: s8.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'confirm', capsuleIds: [] }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: true }],
    lookDraftIds: [],
  }), 409, /порушить склад образу/);

  // 7. Indirect cross-slot duplicate via coveredByItem moving on merge (look holds need covered by NEW1 + item T2 → merging NEW1 into T2 makes resolved [T2, T2]).
  const s9 = setup();
  const b9 = await readyBurst(s9);
  await s9.store.mutate((db) => {
    db.items.find((i) => i.id === 'T2')!.category = 'shirts';
    db.items.find((i) => i.id === 'NEW1')!.category = 'shirts';
    db.needs.find((n) => n.id === 'N-1')!.category = 'shirts';
    db.needs.push({ id: 'N-COV', rev: 1, title: 'Covered shirt', category: 'shirts', priority: 'core', description: '', why: '', fitCheck: '', status: 'covered', origin: 'agent', coveredByItem: 'NEW1', createdAt: at, updatedAt: at });
    db.looks.find((l) => l.id === 'L-1')!.slots = slotsOf({ top: [{ kind: 'need', id: 'N-COV' }], layer: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] });
  });
  await unchanged(s9, () => s9.call('POST', `/api/upload-batches/${b9.id}/apply`, {
    rev: s9.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'merge', mergeIntoId: 'T2' }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  }), 409, /порушить склад образу/);

  // 8. Indirect merge via coveredByItem: (a) creating cross-capsule duplicate, (b) making variant identical to parent, (c) shoes covering a shirt slot — all refused 409.
  const s10 = setup();
  const b10 = await readyBurst(s10);
  await s10.store.mutate((db) => {
    db.needs.push({ id: 'N-COV', rev: 1, title: 'Covered tee', category: 'tees', priority: 'core', description: '', why: '', fitCheck: '', status: 'covered', origin: 'agent', coveredByItem: 'NEW1', createdAt: at, updatedAt: at });
    db.looks.find((l) => l.id === 'L-1')!.slots = slotsOf({ top: [{ kind: 'need', id: 'N-COV' }], bottom: [ref('B1')], shoes: [ref('S1')] });
    db.looks.find((l) => l.id === 'L-2')!.slots = slotsOf({ top: [ref('T3')], bottom: [ref('B1')], shoes: [ref('S1')] });
    db.capsules[1].pieces = [ref('T3'), ref('B1'), ref('S1')];
  });
  await unchanged(s10, () => s10.call('POST', `/api/upload-batches/${b10.id}/apply`, {
    rev: s10.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'merge', mergeIntoId: 'T3' }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  }), 409, /іншій капсулі/);

  const s11 = setup();
  const b11 = await readyBurst(s11);
  await s11.store.mutate((db) => {
    db.needs.push({ id: 'N-COV', rev: 1, title: 'Covered tee', category: 'tees', priority: 'core', description: '', why: '', fitCheck: '', status: 'covered', origin: 'agent', coveredByItem: 'NEW1', createdAt: at, updatedAt: at });
    db.looks.find((l) => l.id === 'L-1')!.slots = slotsOf({ top: [ref('T2')], bottom: [ref('B1')], shoes: [ref('S1')] });
    db.variants = [{ id: 'V-1', rev: 1, lookId: 'L-1', name: 'Var', slots: slotsOf({ top: [{ kind: 'need', id: 'N-COV' }], bottom: [ref('B1')], shoes: [ref('S1')] }), version: 1, versions: [{ version: 1, slots: slotsOf({ top: [{ kind: 'need', id: 'N-COV' }], bottom: [ref('B1')], shoes: [ref('S1')] }), at }], origin: 'owner', createdAt: at, updatedAt: at }];
  });
  await unchanged(s11, () => s11.call('POST', `/api/upload-batches/${b11.id}/apply`, {
    rev: s11.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'merge', mergeIntoId: 'T2' }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  }), 409, /однаковими/);

  const s12 = setup();
  const b12 = await readyBurst(s12);
  await s12.store.mutate((db) => {
    db.items.find((i) => i.id === 'T2')!.category = 'shoes';
    db.needs.push({ id: 'N-COV', rev: 1, title: 'Covered shirt', category: 'shirts', priority: 'core', description: '', why: '', fitCheck: '', status: 'covered', origin: 'agent', coveredByItem: 'NEW1', createdAt: at, updatedAt: at });
    db.looks.find((l) => l.id === 'L-1')!.slots = slotsOf({ top: [{ kind: 'need', id: 'N-COV' }], bottom: [ref('B1')], shoes: [ref('S1')] });
  });
  await unchanged(s12, () => s12.call('POST', `/api/upload-batches/${b12.id}/apply`, {
    rev: s12.store.read().uploadBatches![0].rev,
    items: [{ itemId: 'NEW1', action: 'merge', mergeIntoId: 'T2' }, { itemId: 'NEW2', action: 'confirm', capsuleIds: [] }],
    covers: [{ itemId: 'NEW1', needId: 'N-1', accept: false }],
    lookDraftIds: [],
  }), 409, /порушить склад образу/);
});
