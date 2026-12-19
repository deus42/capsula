// Post-setup upload bursts («Перегляд»): one file-picker selection is one UploadBatch. Its photos are recognised, then
// one placement proposes where the new pieces go and stages purchase covers; nothing reaches capsules, looks,
// purchases or an item's status until the person applies the review. Onboarding uploads never come here.
import path from 'node:path';
import type { BatchItemDraft, BatchLookDraft, Category, DB, Item, Job, SlotKey, SlotRef, Slots, StagedCover, UploadBatch } from './schema.ts';
import { BATCH_KEY, SLOT_KEYS, emptySlots } from './schema.ts';
import { HttpError, newId, now } from './store.ts';
import { CAPSULE_LIMITS, DEFAULT_ROLE, capsuleSet, fashionCapsules, lookFitsSet, pieceGroup, pieceKey, pieceSetError } from '../src/capsule-pieces.ts';
import { SLOT_CATEGORIES, hasPieces, isBlockedEyewear, isEyewear, weakPiece } from '../src/lib.ts';
import { alreadySeen } from '../src/look-memory.ts';
import { variantsOf } from '../src/look-variation.ts';

/** Finished (applied or dismissed) bursts kept for their history. */
export const MAX_FINISHED_BATCHES = 20;
export const MAX_CLOSED_KEYS = 200;
/** An unsealed burst idle this long is sealed by the runner (the browser closed mid-upload). */
export const ABANDONED_BATCH_MS = 120_000;
export const MAX_BATCH_LOOKS = 2;
export const PLACEMENT_FALLBACK_NOTE = 'Розміщення не вдалося — вибери капсули сам';

const terminal = (j: Job | undefined) => !j || j.state === 'done' || j.state === 'error' || j.state === 'needs_data';
const pending = (j: Job | undefined) => Boolean(j && (j.state === 'queued' || j.state === 'running'));
const liveItem = (db: DB, id: string) => db.items.find((i) => i.id === id && !i.mergedInto && i.status !== 'inactive');
const uniq = <T,>(list: T[]) => [...new Set(list)];

export const findBatch = (db: DB, id: string | undefined) => (id ? db.uploadBatches?.find((b) => b.id === id) : undefined);
export const batchByKey = (db: DB, key: string) => db.uploadBatches?.find((b) => b.key === key);
const activeBatch = (b: UploadBatch) => b.status === 'processing' || b.status === 'ready';
/** A piece whose upload photo was split off or detached: the burst never proposes anything for it again. */
const invalidated = (b: Pick<UploadBatch, 'invalidatedItemIds'>, id: string) => Boolean(b.invalidatedItemIds?.includes(id));
/** The burst's own new pieces that still exist and still came from its photos. */
const createdLive = (db: DB, b: Pick<UploadBatch, 'createdItemIds' | 'invalidatedItemIds'>) => b.createdItemIds.filter((id) => !invalidated(b, id) && liveItem(db, id));

/** A post-setup burst key as sent by the browser (400 when malformed). */
export function parseBatchKey(raw: unknown): string {
  if (typeof raw !== 'string' || !BATCH_KEY.test(raw)) throw new HttpError(400, 'Некоректний ключ партії фото');
  return raw;
}

/** A closed, sealed or pruned burst never takes another photo (409). */
export function assertBatchOpen(db: DB, key: string) {
  const b = batchByKey(db, key);
  if (db.closedBatchKeys?.includes(key) || (b && (b.status !== 'processing' || b.sealedAt))) throw new HttpError(409, 'Цю партію вже закрито');
}

/** The queued intake joins its burst (created on the first photo that actually queues recognition). */
export function joinUploadBatch(db: DB, key: string, photoId: string, job: Job): UploadBatch {
  assertBatchOpen(db, key);
  let b = batchByKey(db, key);
  const at = now();
  if (!b) {
    b = { id: newId('B'), key, rev: 1, createdAt: at, updatedAt: at, photoIds: [], intakeJobIds: [], createdItemIds: [], attachedItemIds: [], status: 'processing' };
    (db.uploadBatches ??= []).push(b);
  }
  if (!b.photoIds.includes(photoId)) b.photoIds.push(photoId);
  b.intakeJobIds.push(job.id);
  b.updatedAt = at;
  job.uploadBatchId = b.id;
  return b;
}

/**
 * A purchase cover is the person's decision while a burst stages it, and never again once declined: the advisor and
 * a plain upload leave such a purchase (or such a piece) alone.
 */
export function coverBlocked(db: DB, itemId: string, needId: string, exceptBatchId?: string): boolean {
  if (db.declinedCovers?.some((d) => d.itemId === itemId && d.needId === needId)) return true;
  return (db.uploadBatches ?? []).some((b) => b.id !== exceptBatchId && activeBatch(b) && (b.stagedCovers ?? []).some((c) => c.needId === needId || c.itemId === itemId));
}

/** What one finished intake of a burst brought: new pieces (with their photo), photos added to known pieces, staged covers. */
export function recordBatchIntake(db: DB, job: Job, outcome?: { created: string[]; attachedTo: string[]; labelFor: string | null; covers: { itemId: string; needId: string }[] }) {
  const b = findBatch(db, job.uploadBatchId);
  if (!b) return;
  const photoId = job.inputPhotoIds?.[0];
  const created = outcome?.created ?? [];
  const attached = uniq([...(outcome?.attachedTo ?? []), ...(outcome?.labelFor ? [outcome.labelFor] : [])]).filter((id) => !created.includes(id));
  for (const id of created) {
    if (!b.createdItemIds.includes(id)) b.createdItemIds.push(id);
    if (photoId) (b.itemPhotoMap ??= {})[id] = photoId;
  }
  for (const id of attached) if (!b.attachedItemIds.includes(id) && !b.createdItemIds.includes(id)) b.attachedItemIds.push(id);
  for (const c of outcome?.covers ?? []) {
    if (coverBlocked(db, c.itemId, c.needId, b.id) || (b.stagedCovers ?? []).some((x) => x.needId === c.needId || x.itemId === c.itemId)) continue;
    (b.stagedCovers ??= []).push({ itemId: c.itemId, needId: c.needId, source: created.includes(c.itemId) ? 'created' : 'attached', ...(photoId ? { photoId } : {}) });
  }
  if (!created.length && !attached.length && photoId && !(b.skippedPhotoIds ?? []).includes(photoId)) (b.skippedPhotoIds ??= []).push(photoId);
  b.updatedAt = now();
}

const fallbackDrafts = (db: DB, b: UploadBatch): BatchItemDraft[] =>
  createdLive(db, b).map((itemId) => b.itemDrafts?.find((d) => d.itemId === itemId) ?? { itemId, suggestedCapsuleIds: [] });

/** The burst is ready for its review: placed, or — without a placement — with plain drafts and a calm note. */
export function settleBatch(db: DB, b: UploadBatch, note?: string) {
  if (b.status !== 'processing') return;
  const at = now();
  b.placementSettledAt = at;
  b.itemDrafts = fallbackDrafts(db, b);
  if (note) b.placementNote = note;
  b.status = 'ready';
  b.rev += 1;
  b.updatedAt = at;
}

/**
 * Inside a metered write, before the account's trim: once a sealed burst's recognition is over, ONE placement job is
 * queued (the trim admits or drops it; a dropped one settles the burst in reconciliation). With no new piece or no
 * capsule the burst is ready at once. Returns `advise` when photos only joined known pieces (one advisor run).
 */
export function maybeEnqueueBatchPlacement(db: DB, batchId: string | undefined): { job?: Job; advise?: boolean } {
  const b = findBatch(db, batchId);
  if (!b || b.status !== 'processing' || !b.sealedAt || b.placeJobId || b.placementSettledAt) return {};
  if (b.intakeJobIds.some((id) => !terminal(db.jobs.find((j) => j.id === id)))) return {};
  const created = createdLive(db, b);
  if (!created.length || !fashionCapsules(db).length) {
    settleBatch(db, b);
    return { advise: b.attachedItemIds.length > 0 || created.length > 0 };
  }
  const job: Job = { id: newId('J'), kind: 'batch_place', uploadBatchId: b.id, lookVersion: 0, snapshot: { lookName: 'Нові речі', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: now() };
  db.jobs.push(job);
  b.placeJobId = job.id;
  b.updatedAt = job.createdAt;
  return { job };
}

/** Seals a burst by its key (idempotent): no burst means every photo was already known. */
export function sealBatch(db: DB, key: string): { sealed: boolean; batchId?: string; advise?: boolean } {
  const b = batchByKey(db, key);
  if (!b) return { sealed: false };
  if (b.sealedAt) return { sealed: true, batchId: b.id };
  b.sealedAt = now();
  b.updatedAt = b.sealedAt;
  return { sealed: true, batchId: b.id, advise: maybeEnqueueBatchPlacement(db, b.id).advise };
}

/** Unsealed bursts idle past the limit (the page closed mid-upload). */
export const abandonedBatches = (db: DB, at = Date.now()) =>
  (db.uploadBatches ?? []).filter((b) => b.status === 'processing' && !b.sealedAt && at - Date.parse(b.updatedAt) > ABANDONED_BATCH_MS);

/** Sealed bursts whose recognition is over but whose placement never queued (the last intake was deleted, a restart). */
export const stalledBatches = (db: DB) =>
  (db.uploadBatches ?? []).filter((b) => b.status === 'processing' && b.sealedAt && !b.placeJobId && !b.placementSettledAt
    && !b.intakeJobIds.some((id) => !terminal(db.jobs.find((j) => j.id === id))));

/** A placement that will not run (paused budget, error, cancel, restart): the burst is ready without it. */
export function placementFailed(db: DB, job: Job) {
  const b = findBatch(db, job.uploadBatchId);
  if (!b || b.placeJobId !== job.id) return;
  delete b.placeJobId;
  settleBatch(db, b, PLACEMENT_FALLBACK_NOTE);
}

/** An intake of a burst ended in any way: its photo is counted, and the placement may start. */
export function batchIntakeEnded(db: DB, job: Job) {
  if (job.state !== 'done') recordBatchIntake(db, job);
  return maybeEnqueueBatchPlacement(db, job.uploadBatchId);
}

// ── Composition checks shared by placement validation, reconciliation and «Застосувати» ───────────────────────

const ITEM_SLOT = (c: Category): SlotKey => DEFAULT_ROLE[c] as SlotKey;

/** Slots for a draft look from item ids: each piece in its usual slot; null when two pieces want one place. */
export function draftSlots(db: DB, ids: string[]): Slots | null {
  const slots = emptySlots();
  for (const id of uniq(ids)) {
    const item = db.items.find((i) => i.id === id);
    if (!item) return null;
    const slot = ITEM_SLOT(item.category);
    slots[slot].push({ kind: 'item', id });
    if (slots[slot].length > (slot === 'accessories' ? 2 : 1)) return null;
  }
  return slots;
}

/** An outfit: something on top, a bottom (or a dress), shoes. */
const wearable = (db: DB, slots: Slots) => {
  const cat = (r: SlotRef) => db.items.find((i) => i.id === r.id)?.category;
  return hasPieces({ slots }) && (slots.top.length + slots.layer.length > 0) && (slots.bottom.length > 0 || slots.top.some((r) => cat(r) === 'dresses')) && slots.shoes.length > 0;
};

/**
 * Whether a draft look may be offered (and saved): a visible fashion capsule; only confirmed pieces or the burst's new
 * ones, none weak, no eyewear; at least one featured new piece; it fits the capsule's set with the featured pieces
 * joining it under the hard ceiling; and it repeats nothing seen (looks, variants, memory, earlier drafts).
 */
export function lookDraftProblem(db: DB, b: Pick<UploadBatch, 'createdItemIds' | 'invalidatedItemIds'>, draft: Pick<BatchLookDraft, 'capsuleId' | 'slots' | 'featuredItemIds'>, extra: Slots[] = []): string | null {
  const c = fashionCapsules(db).find((x) => x.id === draft.capsuleId);
  if (!c) return 'Капсули вже немає';
  const refs = Object.values(draft.slots).flat();
  if (!refs.length || refs.some((r) => r.kind !== 'item')) return 'Образ лише з речей';
  const isNew = (id: string) => b.createdItemIds.includes(id) && !invalidated(b, id);
  for (const r of refs) {
    if (invalidated(b, r.id)) return 'Річ уже неактуальна';
    const item = liveItem(db, r.id);
    if (!item || (item.status !== 'confirmed' && !isNew(item.id))) return 'Річ уже неактуальна';
    if (isEyewear(item.title) || isBlockedEyewear(db, item.title) || weakPiece(item)) return 'Слабка річ';
  }
  // Every piece still fits its slot (a piece's category may have changed since the draft was made).
  for (const slot of SLOT_KEYS) {
    const list = draft.slots[slot] ?? [];
    if (list.length > (slot === 'accessories' ? 2 : 1)) return 'Неповний образ';
    if (list.some((r) => !SLOT_CATEGORIES[slot].includes(liveItem(db, r.id)!.category))) return 'Неповний образ';
  }
  if (draft.slots.bottom.length && draft.slots.top.some((r) => liveItem(db, r.id)!.category === 'dresses')) return 'Неповний образ';
  if (!draft.featuredItemIds.length || draft.featuredItemIds.some((id) => !isNew(id) || !refs.some((r) => r.id === id))) return 'Немає нової речі';
  if (!wearable(db, draft.slots)) return 'Неповний образ';
  const candidate = c.pieces ? { ...c, pieces: uniqPieces([...c.pieces, ...draft.featuredItemIds.map((id) => ({ kind: 'item' as const, id }))]) } : c;
  if (c.pieces && pieceSetError(db, candidate.pieces!, c.base ?? [], c)) return 'У капсулі немає місця';
  if (!lookFitsSet(db, candidate, draft.slots)) return 'Поза набором капсули';
  if (alreadySeen(db, draft.slots, extra)) return 'Такий образ уже був';
  return null;
}

const uniqPieces = (refs: SlotRef[]) => refs.filter((r, i) => refs.findIndex((x) => pieceKey(x) === pieceKey(r)) === i);

/** Room for one more piece of this group in a capsule's set (saved or read from its looks). */
function hasRoom(db: DB, capsuleId: string, category: Category, extra: number) {
  const c = db.capsules.find((x) => x.id === capsuleId);
  if (!c) return false;
  const g = pieceGroup(category);
  return capsuleSet(db, c).counts[g] + extra < CAPSULE_LIMITS[g];
}

// ── Placement (the model's proposal, validated deterministically) ──────────────────────────────────────────────

export const BATCH_PLACE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'reason', 'items', 'looks'],
  properties: {
    status: { type: 'string', enum: ['done', 'error'] },
    reason: { type: 'string' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['itemId', 'capsuleIds', 'why', 'coverNeedId'],
        properties: { itemId: { type: 'string' }, capsuleIds: { type: 'array', items: { type: 'string' } }, why: { type: 'string' }, coverNeedId: { type: 'string' } },
      },
    },
    looks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['capsuleId', 'name', 'why', 'pieceIds'],
        properties: { capsuleId: { type: 'string' }, name: { type: 'string' }, why: { type: 'string' }, pieceIds: { type: 'array', items: { type: 'string' } } },
      },
    },
  },
} as const;

export interface BatchPlaceReply {
  status: string;
  reason?: string;
  items?: { itemId?: unknown; capsuleIds?: unknown; why?: unknown; coverNeedId?: unknown }[];
  looks?: { capsuleId?: unknown; name?: unknown; why?: unknown; pieceIds?: unknown }[];
}

export interface PlacementPicture { itemId: string; path: string; kind: 'packshot' | 'crop'; sha256: string; sourcePath?: string }

const normRel = (p: string) => path.posix.normalize(p.replace(/\\/g, '/')).replace(/^\/+/, '').replace(/\/$/, '');

/**
 * The pieces a placement sees: catalogue pictures or face-free crops only, never an uploaded photo. Any packshot or
 * crop that aliases a non-generated photo, aliases its own source, or lacks a recorded SHA-256 digest is left out so
 * the runner always verifies canonical file identity, allowed-root containment and bytes before attaching.
 */
export function placementPictures(db: DB, b: UploadBatch): PlacementPicture[] {
  const out: PlacementPicture[] = [];
  const personal = new Set(db.photos.filter((p) => p.source !== 'generated').flatMap((p) => [normRel(p.path), ...(p.originalPath ? [normRel(p.originalPath)] : [])]));
  for (const id of createdLive(db, b)) {
    const item = liveItem(db, id)!;
    const packshot = item.packshotId ? db.photos.find((p) => p.id === item.packshotId && p.kind === 'packshot' && p.source === 'generated') : undefined;
    if (packshot && packshot.path && packshot.sha256 && !personal.has(normRel(packshot.path))) {
      out.push({ itemId: id, path: packshot.path, kind: 'packshot', sha256: packshot.sha256 });
    } else if (item.tryonReference) {
      const crop = item.tryonReference;
      if (!crop.path || !crop.sha256 || normRel(crop.path) === normRel(crop.source?.path ?? '') || personal.has(normRel(crop.path))) continue;
      out.push({ itemId: id, path: crop.path, kind: 'crop', sha256: crop.sha256, ...(crop.source?.path ? { sourcePath: crop.source.path } : {}) });
    }
  }
  return out;
}

export function batchPlacePrompt(db: DB, job: Job, images: string[]): string {
  const b = findBatch(db, job.uploadBatchId);
  const created = (b ? createdLive(db, b) : []).map((id) => liveItem(db, id)).filter((i): i is Item => Boolean(i));
  const line = (i: Item) => `${i.id} | ${i.category} | ${i.title}${i.color ? ` | ${i.color}` : ''}${i.observation ? ` | ${i.observation.slice(0, 160)}` : ''}`;
  const capsules = fashionCapsules(db).map((c) => {
    const set = capsuleSet(db, c);
    return `${c.id} | ${c.name} | ${(c.description ?? '').slice(0, 200)} | pieces: ${set.pieces.map((p) => p.ref.id).join(', ')} | garments ${set.counts.garments}/${CAPSULE_LIMITS.garments}, shoes ${set.counts.shoes}/${CAPSULE_LIMITS.shoes}, accessories ${set.counts.accessories}/${CAPSULE_LIMITS.accessories}`;
  });
  const owned = db.items.filter((i) => i.status === 'confirmed' && !i.mergedInto).map(line);
  const needs = db.needs.filter((n) => n.status === 'open').map((n) => `${n.id} | ${n.category} | ${n.title}`);
  return [
    'You place newly photographed wardrobe pieces into the person\'s existing capsules (each capsule is one distinct style). Reply with JSON only, per the schema.',
    'items: for every NEW piece below, the ids of 0–2 capsules whose style it truly serves (never a capsule of another style just to fill it), one short why, and coverNeedId: the id of an open purchase it is (same category and garment type, same colour family), else an empty string.',
    `looks: at most ${MAX_BATCH_LOOKS} first outfits, each in one capsule, made ONLY of confirmed pieces and the new pieces, featuring at least one new piece: a top (or a dress), a bottom, shoes, optional outer layer and up to two accessories. Never eyewear. Never repeat an existing look of the capsule. Empty when none is strong.`,
    images.length ? `Attached: catalogue pictures of new pieces, named by item id (${images.length}).` : 'No pictures: judge by the descriptions.',
    `NEW pieces (id | category | title | colour | notes):\n${created.map(line).join('\n')}`,
    `Capsules:\n${capsules.join('\n')}`,
    `Confirmed pieces:\n${owned.join('\n') || '—'}`,
    `Open purchases:\n${needs.join('\n') || '—'}`,
  ].join('\n\n');
}

/**
 * A successful placement, kept only where it holds: capsules that are visible, of the same style choice and with
 * room under the ceiling; covers of open purchases of the same category not declined or staged elsewhere (one piece
 * per purchase); at most two looks passing every look check. The burst becomes ready; nothing else changes.
 */
export function applyBatchPlacement(db: DB, job: Job, reply: BatchPlaceReply): string {
  const b = findBatch(db, job.uploadBatchId);
  if (!b || b.status !== 'processing') return 'Партію вже закрито';
  const visible = new Set(fashionCapsules(db).map((c) => c.id));
  const created = createdLive(db, b);
  const extraRoom = new Map<string, number>();
  const drafts: BatchItemDraft[] = [];
  for (const raw of Array.isArray(reply.items) ? reply.items : []) {
    const itemId = typeof raw?.itemId === 'string' ? raw.itemId : '';
    const item = created.includes(itemId) ? liveItem(db, itemId) : undefined;
    if (!item || drafts.some((d) => d.itemId === itemId)) continue;
    const ids = uniq(Array.isArray(raw.capsuleIds) ? raw.capsuleIds.filter((x): x is string => typeof x === 'string' && visible.has(x)) : []);
    const fits = ids.filter((cid) => hasRoom(db, cid, item.category, extraRoom.get(`${cid}|${pieceGroup(item.category)}`) ?? 0)).slice(0, 2);
    for (const cid of fits) extraRoom.set(`${cid}|${pieceGroup(item.category)}`, (extraRoom.get(`${cid}|${pieceGroup(item.category)}`) ?? 0) + 1);
    drafts.push({ itemId, suggestedCapsuleIds: fits, ...(typeof raw.why === 'string' && raw.why.trim() ? { why: raw.why.trim().slice(0, 300) } : {}) });
    const needId = typeof raw.coverNeedId === 'string' ? raw.coverNeedId.trim() : '';
    const need = needId ? db.needs.find((n) => n.id === needId && n.status === 'open' && n.category === item.category && !isBlockedEyewear(db, n.title)) : undefined;
    if (need && !coverBlocked(db, item.id, need.id, b.id) && !(b.stagedCovers ?? []).some((c) => c.needId === need.id || c.itemId === item.id)) {
      const photoId = b.itemPhotoMap?.[item.id];
      (b.stagedCovers ??= []).push({ itemId: item.id, needId: need.id, source: 'created', ...(photoId ? { photoId } : {}) });
    }
  }
  b.itemDrafts = [...drafts, ...created.filter((id) => !drafts.some((d) => d.itemId === id)).map((itemId) => ({ itemId, suggestedCapsuleIds: [] }))];
  const looks: BatchLookDraft[] = [];
  for (const raw of Array.isArray(reply.looks) ? reply.looks : []) {
    if (looks.length >= MAX_BATCH_LOOKS) break;
    const capsuleId = typeof raw?.capsuleId === 'string' ? raw.capsuleId : '';
    const ids = Array.isArray(raw.pieceIds) ? raw.pieceIds.filter((x): x is string => typeof x === 'string') : [];
    const slots = draftSlots(db, ids);
    if (!slots) continue;
    const featuredItemIds = uniq(ids.filter((id) => created.includes(id)));
    const draft = { capsuleId, slots, featuredItemIds };
    if (lookDraftProblem(db, b, draft, looks.map((l) => l.slots))) continue;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : 'Новий образ';
    looks.push({ id: newId('BL'), name, why: typeof raw.why === 'string' ? raw.why.trim().slice(0, 300) : '', ...draft });
  }
  b.lookDrafts = looks;
  delete b.placeJobId;
  const at = now();
  b.placementSettledAt = at;
  b.status = 'ready';
  b.rev += 1;
  b.updatedAt = at;
  return `Нові речі: ${created.length}${looks.length ? ` · образів: ${looks.length}` : ''}`;
}

// ── Reconciliation inside every write ───────────────────────────────────────────────────────────────────────────

/** Items of a burst still waiting for a decision: unconfirmed, or a possible duplicate still open. */
export const outstandingItems = (db: DB, b: UploadBatch) =>
  b.createdItemIds.filter((id) => {
    if (invalidated(b, id)) return false;
    const item = liveItem(db, id);
    return Boolean(item && (item.status === 'needs_confirmation' || item.possibleDuplicateOf));
  });

/**
 * What the review would show of a burst: a change of it in a ready burst moves its revision. It includes the pieces
 * still waiting for a decision and each one's possible duplicate (and whether that piece is still in the wardrobe),
 * so a confirmation elsewhere or a duplicate target taken out moves it too.
 */
function actionable(db: DB, b: UploadBatch) {
  const waiting = outstandingItems(db, b).map((id) => {
    const item = liveItem(db, id)!;
    const dup = item.possibleDuplicateOf;
    return [id, item.status, dup ?? null, dup ? Boolean(liveItem(db, dup)) : null];
  });
  return JSON.stringify([b.status, b.createdItemIds, b.attachedItemIds, b.invalidatedItemIds ?? [], b.stagedCovers ?? [], b.itemDrafts ?? [], b.lookDrafts ?? [], waiting]);
}

/** Each active burst's review fingerprint, taken before a write so reconciliation sees what the write changed. */
export function reviewFingerprints(db: DB): Map<string, string> | undefined {
  if (!db.uploadBatches?.some(activeBatch)) return undefined;
  return new Map(db.uploadBatches.filter(activeBatch).map((b) => [b.id, actionable(db, b)] as const));
}

function coverValid(db: DB, c: StagedCover) {
  const item = liveItem(db, c.itemId);
  const need = db.needs.find((n) => n.id === c.needId);
  if (!item || !need || need.status !== 'open' || need.category !== item.category) return false;
  if (db.declinedCovers?.some((d) => d.itemId === c.itemId && d.needId === c.needId)) return false;
  return !c.photoId || item.photoIds.includes(c.photoId);
}

/**
 * Runs inside every write after the change and the account's trim, before validation; never queues work. It keeps
 * bursts pointing only at what exists, settles bursts whose placement vanished, closes reviews the person finished
 * elsewhere, prunes old finished bursts (their keys and jobs stay closed) and forgets declined covers of closed purchases.
 */
export function reconcileUploadBatches(db: DB, before?: Map<string, string>) {
  if (!db.uploadBatches?.length && !db.declinedCovers && !db.closedBatchKeys) return;
  const at = now();
  // 1. Retention: the oldest finished bursts go; their keys and their jobs stay closed for good.
  const finished = (db.uploadBatches ?? []).filter((b) => b.status === 'applied' || b.status === 'dismissed')
    .sort((a, b) => (a.appliedAt ?? a.dismissedAt ?? a.updatedAt).localeCompare(b.appliedAt ?? b.dismissedAt ?? b.updatedAt));
  const prune = new Set(finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_BATCHES)).map((b) => b.id));
  if (prune.size) {
    const keys = db.uploadBatches!.filter((b) => prune.has(b.id)).map((b) => b.key);
    db.closedBatchKeys = uniq([...(db.closedBatchKeys ?? []), ...keys]).slice(-MAX_CLOSED_KEYS);
    db.jobs = db.jobs.filter((j) => !(j.kind === 'batch_place' && j.uploadBatchId && prune.has(j.uploadBatchId)));
    for (const j of db.jobs) {
      if (!j.uploadBatchId || !prune.has(j.uploadBatchId)) continue;
      delete j.uploadBatchId;
      j.uploadBatchClosed = true;
    }
    db.uploadBatches = db.uploadBatches!.filter((b) => !prune.has(b.id));
  }
  // 2. Declined covers of purchases that closed, or of pieces that left, are forgotten.
  if (db.declinedCovers) {
    db.declinedCovers = db.declinedCovers.filter((d) => db.items.some((i) => i.id === d.itemId) && db.needs.some((n) => n.id === d.needId && n.status === 'open'));
    if (!db.declinedCovers.length) delete db.declinedCovers;
  }
  if (db.closedBatchKeys && !db.closedBatchKeys.length) delete db.closedBatchKeys;
  const photos = new Set(db.photos.map((p) => p.id));
  const jobs = new Map(db.jobs.map((j) => [j.id, j] as const));
  const items = new Set(db.items.filter((i) => !i.mergedInto).map((i) => i.id));
  for (const b of db.uploadBatches ?? []) {
    const prior = before?.get(b.id) ?? actionable(db, b);
    const wasReady = b.status === 'ready';
    // 3. References.
    b.photoIds = b.photoIds.filter((id) => photos.has(id));
    if (b.skippedPhotoIds) b.skippedPhotoIds = b.skippedPhotoIds.filter((id) => photos.has(id));
    b.intakeJobIds = b.intakeJobIds.filter((id) => jobs.has(id));
    if (b.appliedTryonJobIds) b.appliedTryonJobIds = b.appliedTryonJobIds.filter((id) => jobs.has(id));
    b.createdItemIds = b.createdItemIds.filter((id) => items.has(id));
    b.attachedItemIds = b.attachedItemIds.filter((id) => items.has(id));
    // A piece whose upload photo was split off or detached loses what the burst proposed for it, for good: a late
    // placement reply never proposes anything for it again.
    for (const [itemId, photoId] of Object.entries(b.itemPhotoMap ?? {})) {
      const item = db.items.find((i) => i.id === itemId);
      if (!b.createdItemIds.includes(itemId) || !item || !photos.has(photoId)) delete b.itemPhotoMap![itemId];
      else if (!item.photoIds.includes(photoId)) {
        if (!invalidated(b, itemId)) (b.invalidatedItemIds ??= []).push(itemId);
        delete b.itemPhotoMap![itemId];
      }
    }
    if (b.itemPhotoMap && !Object.keys(b.itemPhotoMap).length) delete b.itemPhotoMap;
    if (b.invalidatedItemIds) {
      b.invalidatedItemIds = b.invalidatedItemIds.filter((id) => b.createdItemIds.includes(id));
      if (!b.invalidatedItemIds.length) delete b.invalidatedItemIds;
    }
    const detached = new Set(b.invalidatedItemIds ?? []);
    if (b.stagedCovers) {
      const seen = new Set<string>();
      b.stagedCovers = b.stagedCovers.filter((c) => !detached.has(c.itemId) && coverValid(db, c) && !seen.has(c.needId) && (seen.add(c.needId), true));
    }
    const visible = new Set(fashionCapsules(db).map((c) => c.id));
    if (b.itemDrafts) {
      b.itemDrafts = b.itemDrafts.filter((d) => !detached.has(d.itemId) && b.createdItemIds.includes(d.itemId) && liveItem(db, d.itemId))
        .map((d) => ({ ...d, suggestedCapsuleIds: d.suggestedCapsuleIds.filter((id) => visible.has(id)) }));
    }
    if (b.lookDrafts?.length && activeBatch(b)) {
      const kept: BatchLookDraft[] = [];
      for (const d of b.lookDrafts) {
        if (d.featuredItemIds.some((id) => detached.has(id))) continue;
        if (lookDraftProblem(db, b, d, kept.map((k) => k.slots))) continue;
        kept.push(d);
      }
      b.lookDrafts = kept;
    }
    if (b.appliedTargets) {
      b.appliedTargets = b.appliedTargets.filter((t) => db.looks.some((l) => l.id === t.lookId) && (!t.variantId || variantsOf(db, t.lookId).some((v) => v.id === t.variantId)));
    }
    // 4. A placement job that vanished (trimmed, deleted) or stopped settles the burst with plain drafts.
    if (b.placeJobId) {
      const job = jobs.get(b.placeJobId);
      if (!job || (b.status === 'processing' && terminal(job) && job.state !== 'done')) {
        delete b.placeJobId;
        if (b.status === 'processing' && b.sealedAt && !b.intakeJobIds.some((id) => pending(jobs.get(id)))) settleBatch(db, b, PLACEMENT_FALLBACK_NOTE);
      }
    }
    // 5. A review finished elsewhere (every piece decided in the wardrobe, nothing staged, no look left) closes itself.
    if (b.status === 'ready' && !outstandingItems(db, b).length && !(b.stagedCovers ?? []).length && !(b.lookDrafts ?? []).length) {
      b.status = 'applied';
      b.appliedAt = at;
    }
    if ((wasReady || b.status === 'ready') && actionable(db, b) !== prior) {
      b.rev += 1;
      b.updatedAt = at;
    }
  }
}
