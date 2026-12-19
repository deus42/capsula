import path from 'node:path';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { Capsule, DB, FitType, Item, Job, JobState, Look, LookVariant, Need, Photo, PhotoKind, Suggestion, ReworkReason, SlotKey, SlotRef, Slots, SnapshotSlot, Language, UploadBatch, WardrobeFocus, Wear } from './schema.ts';
import { CATEGORIES, FIT_TYPES, ITEM_STATUSES, LANGUAGES, MEASURE_KEYS, PERIODS, PHOTO_KINDS, REWORK_REASONS, SEASONS, SLOT_KEYS, WARDROBE_FOCUS, validateDb } from './schema.ts';
import type { Store } from './store.ts';
import { HttpError, bump, findOr404, newId, now } from './store.ts';
import { computeDhash, dhashDistance, folderBytesAsync, prewarm, resolveAllowed, sameVisualPhoto, saveUpload, type StorageLimits } from './media.ts';
import { pickTheme } from './analysis.ts';
import { acceptSuggestion, dropReplacementsFor, keepItem, queueAdvice, rememberDeclined } from './advisor.ts';
import { rendersPaused, targetsNeedingRender } from '../src/render-need.ts';
import { hiddenLookIds, isCapsuleHidden } from '../src/rating.ts';
import { normalizePiece, pieceCategory, pieceKey, resolveSuggestionSlots } from '../src/capsule-pieces.ts';
import { itemCoverOptions, primaryPhotoFirst } from '../src/item-images.ts';
import { SLOT_CATEGORIES, eyewearBlocked, hasPieces, isBlockedEyewear, isEyewear, needGarmentPhotos, openSuggestions, resolveRef, suggestionCover, suggestionJob, suggestionRender } from '../src/lib.ts';
import { matchesProfileIdentity } from '../src/identity-match.ts';
import { cleanupUnreferencedSuggestionRenders, suggestionPictures } from './suggestion-lifecycle.ts';
import { productKey, queueStoreFind } from './shop-search.ts';
import { QUEUE_FULL_PREFIX, paywallError, quotaKind, type QuotaKind, type StarterBucket } from './quota.ts';
import { STYLE_CATALOGUE, styleBrief } from '../src/style-catalogue.ts';
import { tooClose } from '../src/look-memory.ts';
import { canEnterWardrobeEarly, inSetup, starterActivationPending } from '../src/starter-activation.ts';
import { publicOnboarding } from './state-view.ts';
import { allCompositions, compositionSlots, findVariant, rowKey, targetKey, targetLookId, targetOf, uniqueTargets, variantsOf, type TargetIn } from '../src/look-variation.ts';
import { addVariant, closeLook, exactComposition, lookToVariant, promoteVariant, pruneCovered, reparentVariant, variantToLook } from './variants.ts';
import { assertBatchOpen, findBatch, joinUploadBatch, lookDraftProblem, maybeEnqueueBatchPlacement, outstandingItems, parseBatchKey, reconcileUploadBatches, sealBatch } from './upload-batch.ts';
import { compositionKey, resolvedKey, validateProjectedCompositions, type PlannedComposition } from '../src/capsule-replace.ts';
import { capsulePieceRefs, fashionCapsules, pieceSetError } from '../src/capsule-pieces.ts';
import { queueDiscover } from './discover.ts';
import { sameIdentity } from './identity.ts';
import { addLookPieceToSet, applyPieceOps, assertDerivedSnapshot, unavailablePiece, assertFitsCapsule, assertLookFits, placeLook, replaceCapsulePieces, replaceInSets, requireParentCapsule, setCapsulePieces, stripFromSets } from './capsule-membership.ts';
import { MAX_WEAR_PHOTOS, newWearId, queueWearReview, reviewPending, wearRender } from './wear-review.ts';
import { approveIdentityDraft, queueIdentityPrep } from './identity-prep.ts';
import { approveBootstrapCapsules, approveCapsules, approveSets, queueCapsuleBootstrap, queueCapsuleMatch, queueCapsulePlan, type ApprovedSetInput, type BootstrapApproval } from './onboarding.ts';
import { cleanFit, fitPhotoPath, queueFitAnalysis, suggestFitFromMeasurements } from './fit.ts';

type Body = Record<string, unknown>;
export interface Ctx {
  store: Store;
  projectRoot: string;
  drain: () => void;
  /** False when try-ons must be started explicitly. */
  autoTryOn?: boolean;
  /** Accounts mode: refuses AI work beyond this month's allowance or while the budget is spent (429). */
  admit?: (kind: QuotaKind, n?: number) => void;
  /** Accounts mode, the owner excepted: photo size, photo count and folder size (413). */
  limits?: StorageLimits;
  /** Accounts mode: starter work beyond its free-setup bucket, or after the setup on `free`, asks for Capsula Pro (402). */
  admitStarter?: (bucket: StarterBucket, n?: number) => void;
  /** Records starter work once it is queued (only while the free setup runs). */
  spendStarter?: (bucket: StarterBucket, n?: number) => void;
  /** A photo upload: 402 after the free setup; `starter` (a wardrobe photo) uses one of the setup's photos. */
  admitUpload?: (starter: boolean, n?: number) => void;
  /** «Перерендер» of a piece that already has a picture (402 / 429). */
  admitRerender?: () => void;
  /** The person finished the setup: a `free` account moves to the paywall. */
  completeOnboarding?: () => void;
  /** Accounts mode: 402 for a `free` account whose free setup is over (no other check). */
  paywall?: () => void;
  /** Try-ons waiting for a garment picture start again when it arrives, even where try-ons start by hand. */
  resumeTryOns?: () => boolean;
  /** Accounts mode: the ledger is told about a setup the wardrobe already closed (idempotent). */
  reconcileOnboarding?: () => void;
  /**
   * Accounts mode: whether new uploads and AI work need Capsula Pro now (no throw). Inside a write pass its `db`, so
   * the answer follows the wardrobe as it is under the lock.
   */
  paywallRequired?: (db?: DB) => boolean;
}

/** Waiting try-ons resume when their picture arrives: where try-ons start by themselves, or while the account may generate. */
const resumeOk = (ctx: Ctx) => ctx.autoTryOn !== false || Boolean(ctx.resumeTryOns?.());

/**
 * Inside a write, under the tenant's lock: the try-ons it has queued since `before` (less the waiting ones it
 * replaced) fit the free setup's bucket, else the whole write is refused with 402. The account's write counts them.
 */
function admitNewTryons(ctx: Ctx, db: DB, before: Map<string, JobState>) {
  if (!ctx.admitStarter) return;
  const tryon = (j: Pick<Job, 'kind'>) => (j.kind ?? 'tryon') === 'tryon';
  const live = new Set(db.jobs.map((j) => j.id));
  const fresh = db.jobs.filter((j) => tryon(j) && !before.has(j.id) && (j.state === 'queued' || j.state === 'needs_data')).length;
  const replaced = [...before].filter(([id, state]) => !live.has(id) && (state === 'queued' || state === 'needs_data')).length;
  if (fresh - replaced > 0) ctx.admitStarter('starterTryon', fresh - replaced);
}
const jobStates = (db: DB) => new Map(db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon').map((j) => [j.id, j.state] as const));

/** Jobs a write returned that the allowances let through (accounts drop the rest inside the write). */
const kept = (ctx: Ctx, ids: string[]) => {
  const live = new Set(ctx.store.read().jobs.map((j) => j.id));
  return ids.filter((id) => live.has(id));
};

/**
 * A job the account's write dropped although the request was admitted (the setup closed or the grant ran out in
 * between): a clear 402/429 instead of a 200 for nothing.
 */
function paywallOrQuota(_ctx: Ctx): HttpError {
  return paywallError();
}

const str = (v: unknown, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);
const SLOT_TEXT: Record<SlotKey, string> = { top: 'Верх', layer: 'Верхній шар', bottom: 'Низ', shoes: 'Взуття', accessories: 'Аксесуари' };

function pick<T extends object>(target: T, body: Body, fields: (keyof T & string)[]) {
  for (const f of fields) {
    if (!(f in body)) continue;
    const v = body[f];
    (target as Record<string, unknown>)[f] = typeof v === 'string' ? v.trim().slice(0, 2000) || undefined : v;
  }
}

function sameSlots(a: Slots, b: Slots) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function cleanSlots(raw: unknown): Slots {
  const out = { top: [], layer: [], bottom: [], shoes: [], accessories: [] } as Slots;
  const src = (raw ?? {}) as Record<string, unknown>;
  for (const k of SLOT_KEYS) {
    const list = Array.isArray(src[k]) ? (src[k] as SlotRef[]) : [];
    out[k] = list
      .filter((r) => r && ['item', 'need', 'product'].includes(r.kind) && typeof r.id === 'string')
      .map((r) => ({ kind: r.kind, id: r.id }));
  }
  return out;
}

/** A look's or a variant's composition: a new version when the pieces change. */
function setLookSlots(look: Pick<Look, 'slots' | 'version' | 'versions'>, slots: Slots, note?: string) {
  if (sameSlots(look.slots, slots)) return false;
  look.version += 1;
  look.slots = slots;
  look.versions.push({ version: look.version, slots, at: now(), note });
  return true;
}

export { needGarmentPhotos };

export type StorageHealth = { status: 200; body: { ok: true } } | { status: 503; body: { ok: false; error: 'storage_unavailable' } };
export const HEALTH_TIMEOUT_MS = 2_000;
const HEALTHY = (): StorageHealth => ({ status: 200, body: { ok: true } });
const UNAVAILABLE = (): StorageHealth => ({ status: 503, body: { ok: false, error: 'storage_unavailable' } });
/** One underlying probe per folder at a time: stays registered until its filesystem work settles. */
type InFlightHealthProbe = { work: Promise<StorageHealth>; expired: boolean };
const healthProbes = new Map<string, InFlightHealthProbe>();

/**
 * `/health`, without sign-in: the storage root is a readable directory whose listing opens; `db.json`, where present,
 * is a readable regular file and `users`, where present, a readable directory (symlinks must resolve). Nothing is
 * written and no content is read; the answer never names a path, an account or any data. After the deadline no
 * further filesystem call is made, and concurrent requests wait on the same underlying probe without starting another.
 */
export async function storageHealth(dataDir: string, timeoutMs = HEALTH_TIMEOUT_MS): Promise<StorageHealth> {
  const key = path.resolve(dataDir);
  let entry = healthProbes.get(key);
  if (!entry) {
    const state: InFlightHealthProbe = {
      expired: false,
      work: Promise.resolve(UNAVAILABLE()),
    };
    state.work = runStorageProbe(key, state)
      .then(() => HEALTHY(), () => UNAVAILABLE())
      .finally(() => {
        if (healthProbes.get(key) === state) healthProbes.delete(key);
      });
    healthProbes.set(key, state);
    entry = state;
  }
  if (entry.expired) return UNAVAILABLE();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<StorageHealth>((resolve) => {
    timer = setTimeout(() => {
      entry.expired = true;
      resolve(UNAVAILABLE());
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([entry.work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function runStorageProbe(dataDir: string, state: InFlightHealthProbe): Promise<void> {
  const step = async <T>(call: () => Promise<T>): Promise<T> => {
    if (state.expired) throw new Error('deadline');
    return call();
  };
  /** Absent is fine; anything present must resolve to the right type and be readable. */
  const optional = async (entry: string, kind: 'file' | 'dir') => {
    try {
      await step(() => fs.promises.lstat(entry));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    const st = await step(() => fs.promises.stat(entry)); // a dangling symlink fails here
    if (kind === 'file' ? !st.isFile() : !st.isDirectory()) throw new Error('wrong type');
    await step(() => fs.promises.access(entry, kind === 'file' ? fs.constants.R_OK : fs.constants.R_OK | fs.constants.X_OK));
  };
  const st = await step(() => fs.promises.stat(dataDir));
  if (!st.isDirectory()) throw new Error('not a directory');
  await step(() => fs.promises.access(dataDir, fs.constants.R_OK | fs.constants.X_OK));
  const dir = await step(() => fs.promises.opendir(dataDir)); // opens the listing without reading every entry
  try {
    await step(() => dir.read());
  } finally {
    await dir.close();
  }
  await optional(path.join(dataDir, 'db.json'), 'file');
  await optional(path.join(dataDir, 'users'), 'dir');
}

/** Freezes the exact selection, photos and texts at queue time. */
export function snapshotSlots(db: DB, slots: Slots): SnapshotSlot[] {
  const out: SnapshotSlot[] = [];
  for (const slot of SLOT_KEYS) {
    for (const ref of slots[slot]) {
      if (ref.kind === 'item') {
        const item = findOr404(db.items, ref.id, 'Річ');
        const usable = item.photoIds.map((pid) => findOr404(db.photos, pid, 'Фото'))
          .filter((p) => !p.archivedAt && !p.inspiration && p.kind !== 'label' && p.referenceRole !== 'face');
        const real = usable.filter((p) => p.source !== 'generated');
        // A bought item keeps its shop photo until the owner photographs it: the photo its product slot used.
        const photos = (real.length ? real : usable.filter((p) => p.kind === 'product')).slice(-4).map((p) => p.path);
        const details = [item.color, item.brand, item.model, item.fit, item.composition, item.observation].filter(Boolean).join(', ');
        const crop = item.tryonReference;
        // Prefer the verified crop even in profiles created before identity pinning.
        const photoPaths = crop ? [crop.path] : db.profile.identity ? [] : photos;
        out.push({ slot, kind: 'item', id: item.id, title: item.title, description: details, owned: item.status !== 'inactive', photoPaths, originalPhotoPaths: photos, photoHashes: crop ? [crop, crop.source] : undefined });
      } else if (ref.kind === 'need') {
        const need = findOr404(db.needs, ref.id, 'Потреба');
        // A planned purchase is drawn from its concept picture, else its best shop photo; a crop is made and face-checked before use.
        out.push({ slot, kind: 'need', id: need.id, title: need.title, description: need.description ?? '', owned: false, photoPaths: [], originalPhotoPaths: needGarmentPhotos(db, need).map((photo) => photo.path) });
      } else {
        const p = findOr404(db.products, ref.id, 'Товар');
        const photo = p.photoId ? findOr404(db.photos, p.photoId, 'Фото') : undefined;
        const garmentUpload = photo?.source === 'upload' && (photo.kind === 'item' || photo.kind === 'detail');
        const originals = photo && !photo.inspiration && !photo.referenceRole && !photo.archivedAt && (photo.kind === 'product' || garmentUpload) ? [photo.path] : [];
        out.push({ slot, kind: 'product', id: p.id, title: `${p.brand} ${p.model}`.trim(), description: [p.composition, p.fit].filter(Boolean).join(', '), owned: false, photoPaths: [], originalPhotoPaths: originals });
      }
    }
  }
  return out;
}

/** The person a try-on shows: the pinned identity, else the chosen base photos that are not archived. */
function personRefs(db: DB, basePhotoIds: string[]) {
  const identity = db.profile.identity;
  const selectedIds = identity ? [identity.sourcePhotoId] : basePhotoIds.filter((id) => !db.photos.find((p) => p.id === id)?.archivedAt);
  const basePaths = identity ? [identity.face.path, identity.body.path, ...(identity.hair ? [identity.hair.crop.path] : [])] : selectedIds.map((id) => findOr404(db.photos, id, 'Базове фото').path);
  return { identity, selectedIds, basePaths };
}

/** A try-on of a look's own composition, or of `variant` (one of its variants). */
export function createJob(db: DB, look: Look, basePhotoIds: string[], instructions: string, retryOf?: string, frozen?: Job['snapshot'], variant?: LookVariant): Job {
  const comp = variant ?? look;
  const { identity, selectedIds, basePaths } = personRefs(db, basePhotoIds);
  const snapshot = structuredClone(frozen ?? { lookName: comp.name, slots: snapshotSlots(db, comp.slots), basePhotoIds: selectedIds, basePhotoPaths: basePaths, identity });
  if (snapshot.identity?.noGlasses) snapshot.slots = snapshot.slots.filter((slot) => !isEyewear(slot.title));
  const job: Job = { id: newId('J'), lookId: look.id, ...(variant ? { variantId: variant.id } : {}), lookVersion: frozen ? (db.jobs.find((j) => j.id === retryOf)?.lookVersion ?? comp.version) : comp.version, snapshot, instructions, state: 'queued', origin: 'site', retryOf, createdAt: now() };
  if (identity?.disabledReason || snapshot.identity?.disabledReason) {
    job.state = 'needs_data';
    job.stateNote = identity?.disabledReason || snapshot.identity?.disabledReason;
  } else if (!sameIdentity(identity, snapshot.identity)) {
    job.state = 'needs_data';
    job.stateNote = 'Опора обличчя або статури змінилася. Створи нову примірку з поточними референсами.';
  } else if (!snapshot.basePhotoIds.length) {
    job.state = 'needs_data';
    job.stateNote = 'Немає базового фото. Додай 2–3 фото спереду в «Мій профіль» або вибери фото в Примірці.';
  } else if (!snapshot.slots.length) {
    job.state = 'needs_data';
    job.stateNote = 'В образі немає жодної речі — додай верх, низ чи взуття.';
  }
  db.jobs.push(job);
  return job;
}

/**
 * The frozen selection of a proposal's first look (one cover per card), or why it cannot be tried on yet:
 * every piece needs a garment picture, and a piece to buy needs an open purchase that has one.
 */
export function suggestionSlots(db: DB, s: Suggestion): SnapshotSlot[] | string {
  const cover = suggestionCover(db, s);
  if (cover.missing.length) return `Потрібні окремі фото речей: ${cover.missing.join(', ')}.`;
  if (cover.empty) return 'В образі немає жодної речі — додай верх, низ чи взуття.';
  let slots: SnapshotSlot[];
  try {
    slots = snapshotSlots(db, cover.slots);
  } catch {
    return 'В образі немає жодної речі — додай верх, низ чи взуття.';
  }
  if (db.profile.identity?.noGlasses) slots = slots.filter((slot) => !isEyewear(slot.title));
  const bare = slots.filter((slot) => !slot.photoPaths.length && !slot.originalPhotoPaths?.length);
  if (bare.length) return `Потрібні окремі фото речей: ${[...new Set(bare.map((slot) => slot.title))].join(', ')}.`;
  return slots.length ? slots : 'В образі немає жодної речі — додай верх, низ чи взуття.';
}

/** A try-on of a proposal's first look, frozen like any try-on; it never names a look until the proposal is added. */
export function createSuggestionTryonJob(db: DB, s: Suggestion, frozen?: SnapshotSlot[]): Job {
  const slots = frozen ?? suggestionSlots(db, s);
  if (typeof slots === 'string') throw new HttpError(409, slots);
  const { identity, selectedIds, basePaths } = personRefs(db, db.profile.basePhotoIds);
  const job: Job = { id: newId('J'), suggestionId: s.id, lookVersion: 0, snapshot: structuredClone({ lookName: s.looks[0]?.name ?? s.name, slots, basePhotoIds: selectedIds, basePhotoPaths: basePaths, identity }), instructions: '', state: 'queued', origin: 'site', createdAt: now() };
  if (identity?.disabledReason) {
    job.state = 'needs_data';
    job.stateNote = identity.disabledReason;
  } else if (!selectedIds.length) {
    job.state = 'needs_data';
    job.stateNote = 'Немає базового фото. Додай 2–3 фото спереду в «Мій профіль» або вибери фото в Примірці.';
  }
  db.jobs.push(job);
  return job;
}

const suggestionTryons = (db: DB, id: string) => db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && j.suggestionId === id);

/** What may be tried again: `retryErrors` a failed or waiting attempt, `retryWaiting` only one that waited (e.g. for a picture). */
type RetryOpts = { retryErrors?: boolean; retryWaiting?: boolean };

/**
 * Open proposals whose first look has no try-on and none on the way, with their frozen selection. Proposals that
 * cannot be tried on yet are skipped quietly; a failed or waiting attempt is retried only when asked.
 */
export function suggestionsToRender(db: DB, ids?: string[], opts: RetryOpts = {}): { s: Suggestion; slots: SnapshotSlot[] }[] {
  if (rendersPaused(db)) return [];
  const wanted = ids && new Set(ids);
  const out: { s: Suggestion; slots: SnapshotSlot[] }[] = [];
  for (const s of openSuggestions(db)) {
    if ((wanted && !wanted.has(s.id)) || suggestionRender(db, s)) continue;
    const jobs = suggestionTryons(db, s.id);
    if (jobs.some((j) => j.state === 'queued' || j.state === 'running')) continue;
    const latest = jobs.at(-1);
    if (latest && ((latest.state === 'error' && !opts.retryErrors) || (latest.state === 'needs_data' && !opts.retryErrors && !opts.retryWaiting))) continue;
    const slots = suggestionSlots(db, s);
    if (typeof slots !== 'string') out.push({ s, slots });
  }
  return out;
}

/** Queues the cover try-on of every open proposal that can be tried on (unless try-ons start by hand or cannot run). */
export function queueSuggestionRenders(db: DB, autoTryOn?: boolean, ids?: string[], opts: RetryOpts = {}): Job[] {
  if (autoTryOn === false) return [];
  return suggestionsToRender(db, ids, opts).map(({ s, slots }) => createSuggestionTryonJob(db, s, slots));
}

/**
 * A garment picture arrived (a packshot, a shop photo, a real photo): open proposals that can now be tried on get
 * their cover, and those that use `ref` and waited for a picture try again. Returns the queued try-ons.
 */
export function wakeSuggestionRenders(db: DB, autoTryOn: boolean | undefined, ...refs: SlotRef[]): Job[] {
  if (autoTryOn === false) return [];
  const fresh = queueSuggestionRenders(db, autoTryOn);
  const uses = (slots: Slots) => Object.values(slots).some((list) => list.some((r) => refs.some((x) => x.kind === r.kind && x.id === r.id)));
  const waiting = refs.length ? openSuggestions(db).filter((s) => uses(suggestionCover(db, s).slots)).map((s) => s.id) : [];
  const again = waiting.length ? queueSuggestionRenders(db, autoTryOn, waiting, { retryWaiting: true }) : [];
  return [...fresh, ...again].filter((j) => j.state === 'queued');
}

/** Try-ons of these proposals go (`onlyPending`: only those not started or waiting); a running one finishes on its own. */
export function dropSuggestionJobs(db: DB, ids: Iterable<string>, onlyPending = false) {
  const gone = new Set(ids);
  return dropJobs(db, (j) => Boolean(j.suggestionId && gone.has(j.suggestionId)) && (!onlyPending || j.state === 'queued' || j.state === 'needs_data'));
}

/** Try-ons of proposals a new advisor answer or search replaced: no job may name a proposal that is gone. */
export function dropOrphanSuggestionJobs(db: DB) {
  const live = new Set((db.suggestions ?? []).map((s) => s.id));
  return dropJobs(db, (j) => Boolean(j.suggestionId && !live.has(j.suggestionId)));
}

const ITEM_SLOT: Record<Item['category'], SlotKey> = { outerwear: 'layer', knitwear: 'top', shirts: 'top', tees: 'top', dresses: 'top', trousers: 'bottom', shorts: 'bottom', skirts: 'bottom', shoes: 'shoes', accessories: 'accessories' };

function packshotSources(db: DB, item: Item): string[] {
  const photos = item.photoIds.map((id) => findOr404(db.photos, id, 'Фото'))
    .filter((photo) => !photo.archivedAt && !photo.inspiration && photo.referenceRole !== 'face' && !['label', 'packshot', 'worn'].includes(photo.kind));
  const own = photos.filter((photo) => photo.kind !== 'product' && photo.source !== 'generated');
  return (own.length ? own : photos.filter((photo) => photo.kind === 'product')).slice(0, 3).map((photo) => photo.path);
}

export function packshotJob(db: DB, target: { itemId?: string; needId?: string }, instructions = '', retryOf?: string, frozen?: Job['snapshot']): Job {
  let snapshot = frozen;
  if (!snapshot && target.itemId) {
    const item = findOr404(db.items, target.itemId, 'Річ');
    const photos = packshotSources(db, item);
    const description = [item.color, item.brand, item.model, item.fit, item.observation].filter(Boolean).join('; ');
    snapshot = { lookName: item.title, slots: [{ slot: ITEM_SLOT[item.category], kind: 'item', id: item.id, title: item.title, description, owned: true, photoPaths: photos }], basePhotoIds: [], basePhotoPaths: [] };
  } else if (!snapshot && target.needId) {
    const need = findOr404(db.needs, target.needId, 'Потреба');
    snapshot = { lookName: need.title, slots: [{ slot: ITEM_SLOT[need.category], kind: 'need', id: need.id, title: need.title, description: need.description ?? '', owned: false, photoPaths: [] }], basePhotoIds: [], basePhotoPaths: [] };
  }
  if (!snapshot) throw new HttpError(400, 'Не вказано річ для packshot');
  const job: Job = { id: newId('J'), kind: 'packshot', itemId: target.itemId, needId: target.needId, lookVersion: 0, snapshot, instructions, state: 'queued', origin: 'site', retryOf, createdAt: now(), ...(inSetup(db) ? { starter: true } : {}) };
  db.jobs.push(job);
  return job;
}

/** New garment evidence can fill a missing cover; existing covers stay in place. */
export function queueMissingItemPackshots(db: DB, itemIds: string[]): number {
  const activeIds = new Set(db.jobs.filter((job) => job.kind === 'packshot' && (job.state === 'queued' || job.state === 'running')).map((job) => job.itemId));
  let queued = 0;
  for (const id of new Set(itemIds)) {
    const item = db.items.find((candidate) => candidate.id === id);
    if (!item || item.status === 'inactive' || item.mergedInto || item.possibleDuplicateOf || item.packshotId || activeIds.has(id) || !packshotSources(db, item).length) continue;
    packshotJob(db, { itemId: id });
    queued += 1;
  }
  return queued;
}

/** A planned purchase gets its concept picture once, so Shopping and its looks are never left without an image. */
export function queueMissingNeedPackshots(db: DB, needIds: string[]): number {
  const active = new Set(db.jobs.filter((job) => job.kind === 'packshot' && (job.state === 'queued' || job.state === 'running')).map((job) => job.needId));
  let queued = 0;
  for (const id of new Set(needIds)) {
    const need = db.needs.find((candidate) => candidate.id === id);
    if (!need || need.status !== 'open' || need.conceptPhotoId || active.has(id)) continue;
    packshotJob(db, { needId: id });
    queued += 1;
  }
  return queued;
}

/**
 * Looks and variants whose pieces changed get a fresh try-on by themselves (unless try-ons start by hand or cannot run
 * at all). A composition still missing a garment picture keeps a waiting job that resumes when the picture arrives.
 */
export function queueChangedLookRenders(db: DB, targets: TargetIn[], autoTryOn?: boolean): Job[] {
  const live = new Set(allCompositions(db).map(({ look, variant }) => targetKey(targetOf(look, variant))));
  const ids = uniqueTargets(targets).filter((t) => live.has(targetKey(t)));
  if (autoTryOn === false || !ids.length || rendersPaused(db)) return [];
  return queueNewLookRenders(db, ids);
}

/**
 * Compositions whose pieces changed: try-ons still waiting for an older version (queued or missing a picture) are
 * obsolete — even when try-ons start by hand or the composition was emptied — and the changed ones get fresh ones.
 */
export function settleChangedCompositions(db: DB, targets: TargetIn[], autoTryOn?: boolean): Job[] {
  const changed = new Set(uniqueTargets(targets).map(targetKey));
  if (!changed.size) return [];
  const versions = new Map(allCompositions(db).map(({ look, variant, comp }) => [targetKey(targetOf(look, variant)), comp.version]));
  dropJobs(db, (j) => {
    if ((j.kind ?? 'tryon') !== 'tryon' || !j.lookId || (j.state !== 'queued' && j.state !== 'needs_data')) return false;
    const key = targetKey(j.variantId ? { lookId: j.lookId, variantId: j.variantId } : j.lookId);
    return changed.has(key) && j.lookVersion !== versions.get(key);
  });
  return queueChangedLookRenders(db, targets, autoTryOn);
}

/** A piece got its picture (a concept packshot, a real photo): try-ons of the current version waiting for it start again — looks and variants alike. */
export function resumeWaitingTryonsForRef(db: DB, kind: SlotRef['kind'], id: string, autoTryOn?: boolean): Job[] {
  return resumeWaitingTryons(db, autoTryOn, (slots) => Object.values(slots).some((refs) => refs.some((r) => r.kind === kind && r.id === id)));
}

/** Capacity opened in the try-on queue: wake any try-on that stayed in `needs_data` only because the queue was full. */
export function resumeQueueDeferredTryons(db: DB, autoTryOn?: boolean): Job[] {
  return resumeWaitingTryons(db, autoTryOn, undefined, (j) => Boolean(j.stateNote?.startsWith(QUEUE_FULL_PREFIX)));
}

function resumeWaitingTryons(db: DB, autoTryOn?: boolean, match?: (slots: Slots) => boolean, jobFilter?: (j: Job) => boolean): Job[] {
  if (autoTryOn === false || rendersPaused(db)) return [];
  const tryons = (key: string, version: number) => db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && rowKey(j) === key && j.lookVersion === version);
  const targets = allCompositions(db).filter(({ look, variant, comp }) => {
    const key = rowKey({ lookId: look.id, variantId: variant?.id });
    const jobs = tryons(key, comp.version);
    return (!match || match(comp.slots)) && jobs.some((j) => j.state === 'needs_data' && (!jobFilter || jobFilter(j))) && !jobs.some((j) => j.state === 'queued' || j.state === 'running');
  });
  if (!targets.length) return [];
  const versions = new Map(targets.map(({ look, variant, comp }) => [rowKey({ lookId: look.id, variantId: variant?.id }), comp.version]));
  const created = queueNewLookRenders(db, targets.map(({ look, variant }) => targetOf(look, variant)));
  // A starter try-on stays one when it wakes: its replacement may still enter after an early exit.
  for (const j of created) {
    if (db.jobs.some((w) => w.starter && (w.kind ?? 'tryon') === 'tryon' && w.state === 'needs_data' && rowKey(w) === rowKey(j) && w.lookVersion === j.lookVersion)) j.starter = true;
  }
  const started = new Set(created.filter((j) => j.state === 'queued').map((j) => rowKey(j)));
  const fresh = new Set(created.map((j) => j.id));
  // The waiting job goes only once a queued replacement exists; a replacement that would still wait is not kept.
  dropJobs(db, (j) => fresh.has(j.id) ? j.state !== 'queued' : (j.kind ?? 'tryon') === 'tryon' && j.state === 'needs_data' && (!jobFilter || jobFilter(j)) && started.has(rowKey(j)) && j.lookVersion === versions.get(rowKey(j)));
  return created.filter((j) => j.state === 'queued');
}

/**
 * Replaces a piece in looks, their variants and capsule sets. `onlyTargets` (target keys) limits it to exactly those
 * compositions — a look's own or one variant; the sets touched are then those of the changed looks plus
 * `alsoCapsules`. Changed capsule ids are added to `capsulesOut`. Returns the changed looks (ids) and variants.
 */
function replaceRefs(db: DB, match: (r: SlotRef) => boolean, replacement: SlotRef, note: string, onlyTargets?: Set<string>, alsoCapsules?: Set<string>, capsulesOut?: string[]): TargetIn[] {
  const changedLooks: TargetIn[] = [];
  for (const { look, variant, comp } of allCompositions(db)) {
    if (onlyTargets && !onlyTargets.has(targetKey(targetOf(look, variant)))) continue;
    const next = cleanSlots(comp.slots);
    let changed = false;
    for (const k of SLOT_KEYS) {
      next[k] = next[k].map((r) => {
        if (!match(r)) return r;
        changed = true;
        return replacement;
      });
      const seen = new Set<string>();
      next[k] = next[k].filter((r) => (seen.has(`${r.kind}:${r.id}`) ? false : (seen.add(`${r.kind}:${r.id}`), true)));
    }
    if (changed && setLookSlots(comp, next, note)) {
      comp.rev += 1;
      comp.updatedAt = now();
      changedLooks.push(targetOf(look, variant));
    }
  }
  // Capsule sets follow the same replacement; a limited replacement touches only the capsules of the changed looks.
  const changedIds = new Set(changedLooks.map(targetLookId));
  // A partial undo keeps a piece another composition of the capsule still wears (the set stays closed).
  const capsules = replaceInSets(db, match, replacement, onlyTargets ? new Set([...db.capsules.filter((c) => c.lookIds.some((id) => changedIds.has(id))).map((c) => c.id), ...(alsoCapsules ?? [])]) : undefined, onlyTargets ? { keepIfUsed: true, restore: alsoCapsules } : {});
  capsulesOut?.push(...capsules);
  return changedLooks;
}

/**
 * Try-ons for looks and variants whose current composition has none and none on the way
 * (hidden looks excepted). While generation is paused a job waits with the
 * reason instead of running; once the pause is lifted the composition counts as
 * missing again, so "Оновити примірки" picks it up. A plain id means the look's own composition.
 */
function renderLooks(db: DB, targets?: TargetIn[], includeWaiting = false) {
  if (!includeWaiting && !db.profile.basePhotoIds.length) return [] as Job[];
  const wanted = targets && new Set(targets.map(targetKey));
  const versions = new Map(allCompositions(db)
    .map(({ look, variant, comp }) => [rowKey({ lookId: look.id, variantId: variant?.id }), comp.version] as const)
    .filter(([key]) => !wanted || wanted.has(key)));
  // Older attempts that never started are obsolete, even when the composition was emptied.
  dropJobs(db, (job) => {
    const current = job.lookId && versions.get(rowKey(job));
    return Boolean(current && (job.kind ?? 'tryon') === 'tryon' && job.state === 'queued' && job.lookVersion !== current);
  });
  return targetsNeedingRender(db)
    .filter((t) => versions.has(rowKey(t)))
    .map((t) => createJob(db, t.look, db.profile.basePhotoIds, '', undefined, undefined, t.variant));
}

/** New looks and variants retain a waiting job when their personal or garment references are still missing. */
export function queueNewLookRenders(db: DB, targets: TargetIn[]) {
  return renderLooks(db, targets, true).map((job) => {
    const missing = job.snapshot.slots.filter((slot) => !slot.photoPaths.length && !slot.originalPhotoPaths?.length);
    if (job.state === 'queued' && missing.length) {
      job.state = 'needs_data';
      job.stateNote = `Потрібні окремі фото речей: ${[...new Set(missing.map((slot) => slot.title))].join(', ')}.`;
    }
    return job;
  });
}

/** The capsule's + Look starts empty and its item picker saves a piece at a time. */
function assembledDraft(db: DB, look: Pick<Look, 'slots'>) {
  const { top, layer, bottom, shoes } = look.slots;
  const dress = top.some((ref) => resolveRef(db, ref).category === 'dresses');
  return shoes.length > 0 && (dress || ((top.length > 0 || layer.length > 0) && bottom.length > 0));
}

function awaitingFirstAssembly(db: DB, look: Look) {
  const first = look.versions[0];
  return first && !hasPieces(first) && !look.versions.slice(1, -1).some((version) => assembledDraft(db, version));
}

/** A changed composition gets a fresh try-on; returns waiting jobs too. */
export const queueRerenders = (db: DB, targets: TargetIn[]) => renderLooks(db, targets);

/** Marks exactly the compositions a cover or purchase changed, so its undo restores those and no others. */
function markCovered(need: Need, changed: TargetIn[]) {
  need.coveredLookIds = [...new Set(changed.filter((t): t is string => typeof t === 'string'))];
  const variants = [...new Set(changed.flatMap((t) => (typeof t === 'string' || !t.variantId ? [] : [t.variantId])))];
  if (variants.length) need.coveredVariantIds = variants;
  else delete need.coveredVariantIds;
}

/** The compositions a cover changed, as target keys: a look's own, or a variant wherever it lives now. */
function coveredTargets(db: DB, need: Need) {
  const keys = (need.coveredLookIds ?? []).map((id) => targetKey(id));
  for (const id of need.coveredVariantIds ?? []) {
    const variant = findVariant(db, id);
    if (variant) keys.push(targetKey({ lookId: variant.lookId, variantId: variant.id }));
  }
  return new Set(keys);
}

/**
 * The owner already has what a recommendation asked for: the need leaves the
 * shopping list, its stand-ins in looks become the owner's item, and those
 * looks get fresh try-ons. Undone with uncoverNeed.
 */
export function coverNeed(db: DB, needId: string, itemId: string, autoTryOn?: boolean) {
  const need = findOr404(db.needs, needId, 'Потреба');
  const item = findOr404(db.items, itemId, 'Річ');
  if (need.status !== 'open') throw new HttpError(409, `«${need.title}» уже закрито`);
  if (item.category !== need.category) throw new HttpError(400, 'Річ іншої категорії, ніж рекомендація');
  if (item.status === 'inactive' || item.mergedInto) throw new HttpError(400, 'Неактуальна річ не закриває покупку');
  if (item.id === need.replaces) throw new HttpError(409, 'Це та сама річ, яку покупка має замінити');
  const options = new Set(db.products.filter((p) => p.needId === need.id && p.status !== 'purchased').map((p) => p.id));
  const capsules: string[] = [];
  const looks = replaceRefs(db, (r) => (r.kind === 'need' && r.id === need.id) || (r.kind === 'product' && options.has(r.id)) || (r.kind === 'item' && r.id === need.replaces), { kind: 'item', id: item.id }, `Своя річ замість «${need.title}»`, undefined, undefined, capsules);
  need.status = 'covered';
  need.coveredByItem = item.id;
  markCovered(need, looks);
  // Capsule sets that took the item in its place are restored on undo too, even with no look changed.
  if (capsules.length) need.coveredCapsuleIds = [...new Set(capsules)];
  else delete need.coveredCapsuleIds;
  bump(need, undefined);
  history(item, 'covers_need', `${need.id} · ${need.title}`);
  bump(item, undefined);
  return { need, looks, renders: queueChangedLookRenders(db, looks, autoTryOn) };
}

/** Puts a recommendation back on the shopping list and its stand-in back into the looks it was replaced in. */
export function uncoverNeed(db: DB, needId: string, autoTryOn?: boolean) {
  const need = findOr404(db.needs, needId, 'Потреба');
  if (need.status !== 'covered') throw new HttpError(409, `«${need.title}» і так у покупках`);
  if (db.products.some((p) => p.needId === need.id && p.status === 'purchased')) throw new HttpError(409, 'Закрито покупкою — це запис покупки, не збіг із фото');
  const itemId = need.coveredByItem;
  restoreRetired(db, need);
  // A replacement purchase gives its looks the old item back; any other gets its stand-in back.
  const old = need.replaces ? db.items.find((i) => i.id === need.replaces && i.status !== 'inactive' && !i.mergedInto) : undefined;
  const looks = itemId ? replaceRefs(db, (r) => r.kind === 'item' && r.id === itemId, old ? { kind: 'item', id: old.id } : { kind: 'need', id: need.id }, `Повернуто в покупки: «${need.title}»`, coveredTargets(db, need), new Set(need.coveredCapsuleIds ?? [])) : [];
  need.status = 'open';
  delete need.coveredByItem;
  delete need.coveredLookIds;
  delete need.coveredVariantIds;
  delete need.coveredCapsuleIds;
  bump(need, undefined);
  const item = itemId ? db.items.find((i) => i.id === itemId) : undefined;
  if (item) {
    history(item, 'uncovers_need', `${need.id} · ${need.title}`);
    bump(item, undefined);
  }
  return { need, looks, renders: queueChangedLookRenders(db, looks, autoTryOn) };
}

/** «Прибрати стару річ»: after a replacement is bought or found, the old item may leave the wardrobe; undo brings it back. */
function retireReplaced(db: DB, need: Need, retire: unknown) {
  const old = need.replaces && retire === true ? db.items.find((i) => i.id === need.replaces) : undefined;
  if (!old || old.status === 'inactive') return;
  need.retired = { id: old.id, status: old.status };
  old.status = 'inactive';
  history(old, 'replaced', 'Замінено покупкою');
  bump(old, undefined);
}

/** Undo of «Вже маю» / «Куплено»: the old item taken out with it returns to the wardrobe. */
function restoreRetired(db: DB, need: Need) {
  const old = need.retired ? db.items.find((i) => i.id === need.retired!.id && !i.mergedInto) : undefined;
  if (old && old.status === 'inactive') {
    old.status = need.retired!.status;
    history(old, 'restored', `Скасовано заміну: ${need.title}`);
    bump(old, undefined);
  }
  delete need.retired;
}

function history(item: Item, action: string, note?: string) {
  item.history.push({ at: now(), action, note });
}

async function checkStorage(ctx: Ctx, limits: StorageLimits, bytes: number) {
  const mb = (n: number) => Math.round(n / 1024 ** 2);
  if (bytes > limits.fileBytes) throw new HttpError(413, `Фото більше за ${mb(limits.fileBytes)} МБ`);
  const uploads = ctx.store.read().photos.filter((p) => p.source === 'upload').length;
  if (uploads >= limits.photos) throw new HttpError(413, `Уже ${limits.photos} фото: більше в бета-версії не вміщається`);
  if ((await folderBytesAsync(ctx.store.dataDir)) + bytes > limits.storageBytes) throw new HttpError(413, `Місце закінчилося: ${Math.round(limits.storageBytes / 1024 ** 3)} ГБ на акаунт`);
}

function parseIntakeIntent(value: unknown): NonNullable<Job['intakeIntent']> {
  if (value === undefined || value === null || value === 'auto') return 'auto';
  if (value === 'person' || value === 'garments') return value;
  throw new HttpError(400, 'Невідомий намір розпізнавання фото');
}

function intakeJob(db: DB, photo: Photo, intakeIntent: NonNullable<Job['intakeIntent']>, instructions: string, batch = false) {
  const job: Job = { id: newId('J'), kind: 'intake', inputPhotoIds: [photo.id], intakeIntent, ...(batch ? { batch } : {}), lookVersion: 0, snapshot: { lookName: photo.originalName, slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions, state: 'queued', origin: 'site', createdAt: now(), ...(inSetup(db) ? { starter: true } : {}) };
  db.jobs.push(job);
  return job;
}

// Serialize identical uploads from the same wardrobe, including asynchronous HEIC conversion.
const pendingUploads = new Map<string, Promise<Photo>>();
/** Perceptual candidates: at most this many of 64 dHash bits differ; sameVisualPhoto then decides. */
export const DHASH_MAX_DISTANCE = 6;
/** Older photos hashed per upload at most, so one upload never reads the whole archive. */
const DHASH_BACKFILL_CAP = 40;
/** A photo whose file could not be hashed is retried after this long (or as soon as its path changes). */
const DHASH_MISS_TTL_MS = 10 * 60 * 1000;
const dhashMisses = new Map<string, number>();

/** The same upload class: a worn look's photos among themselves, every other own photo among the rest. */
const sameUploadClass = (p: Photo, worn: boolean) => (worn ? p.kind === 'worn' : p.kind !== 'worn' && p.source !== 'generated');
/** Photos a re-encoded upload may resolve to: own, visible uploads of the same class. */
const visualPool = (db: DB, worn: boolean) => db.photos.filter((p) => p.source === 'upload' && !p.inspiration && !p.archivedAt && sameUploadClass(p, worn));

/**
 * Fills in the dHash of earlier visible uploads of the class (photos uploaded before hashing existed). A hash is
 * saved only while the photo still points at the file that was read.
 */
async function backfillDhashes(ctx: Ctx, worn: boolean) {
  const at = Date.now();
  const missKey = (p: Photo) => `${ctx.store.dataDir}:${p.id}:${p.path}`;
  const todo = visualPool(ctx.store.read(), worn).filter((p) => !p.dhash && !((dhashMisses.get(missKey(p)) ?? 0) > at)).slice(0, DHASH_BACKFILL_CAP);
  if (!todo.length) return;
  const found = new Map<string, { path: string; hash: string }>();
  for (const p of todo) {
    let hash: string | undefined;
    try {
      const file = resolveAllowed(ctx.projectRoot, ctx.store.dataDir, p.path);
      hash = fs.existsSync(file) ? await computeDhash(file) : undefined;
    } catch {
      hash = undefined;
    }
    if (hash) found.set(p.id, { path: p.path, hash });
    else dhashMisses.set(missKey(p), at + DHASH_MISS_TTL_MS);
  }
  if (!found.size) return;
  await ctx.store.mutate((db) => {
    for (const p of db.photos) {
      const f = found.get(p.id);
      if (!f || p.dhash || p.path !== f.path) continue;
      try {
        if (fs.existsSync(resolveAllowed(ctx.projectRoot, ctx.store.dataDir, p.path))) p.dhash = f.hash;
      } catch {
        /* a file outside the data folder is never hashed */
      }
    }
  });
}

/**
 * The visible own upload that is the same photograph as the incoming one: a near dHash proposes it, the tight
 * visual check (aspect ratio + 16×16 RGB difference) confirms it. Undefined keeps the upload a new photo.
 */
async function visualDuplicate(ctx: Ctx, worn: boolean, dhash: string, incoming: string | Buffer): Promise<string | undefined> {
  await backfillDhashes(ctx, worn);
  const near = visualPool(ctx.store.read(), worn)
    .filter((p) => p.dhash && dhashDistance(p.dhash, dhash) <= DHASH_MAX_DISTANCE)
    .sort((a, b) => dhashDistance(a.dhash!, dhash) - dhashDistance(b.dhash!, dhash))
    .slice(0, 3);
  for (const p of near) {
    try {
      const file = resolveAllowed(ctx.projectRoot, ctx.store.dataDir, p.path);
      if (fs.existsSync(file) && (await sameVisualPhoto(incoming, file))) return p.id;
    } catch {
      /* an unreadable candidate is not a match */
    }
  }
  return undefined;
}

export async function upload(ctx: Ctx, query: URLSearchParams, buf: Buffer, filename: string): Promise<Photo> {
  const intake = query.get('kind') === 'intake';
  const kind = (intake ? 'item' : (query.get('kind') ?? 'item')) as PhotoKind;
  if (!PHOTO_KINDS.includes(kind) || kind === 'source' || kind === 'packshot') throw new HttpError(400, 'Невідомий тип фото');
  const intent = intake ? parseIntakeIntent(query.get('intent')) : 'auto';
  // A post-setup burst of garment photos («Перегляд»): one key per file-picker selection.
  const batchKey = intake && intent === 'garments' && query.get('batchKey') !== null ? parseBatchKey(query.get('batchKey')) : undefined;
  // After the free setup a `free` account uploads with Capsula Pro. During it a new wardrobe photo is a starter
  // photo, counted inside the write after the duplicate check (a repeat never uses one).
  ctx.paywall?.();
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const key = `${ctx.store.dataDir}:${kind === 'worn'}`;
  const previous = pendingUploads.get(key);
  const run = (async () => {
    await previous?.catch(() => undefined);
    const worn = kind === 'worn';
    // The same bytes first (no hashing at all), then the same picture re-encoded, confirmed visually.
    const bySha = (db: DB) => db.photos.find((p) => p.sha256 === sha256 && sameUploadClass(p, worn));
    let dhash: string | undefined;
    let visualId: string | undefined;
    if (!bySha(ctx.store.read())) {
      dhash = await computeDhash(buf);
      if (dhash) visualId = await visualDuplicate(ctx, worn, dhash, buf);
    }
    const known = (db: DB) => bySha(db) ?? (visualId ? visualPool(db, worn).find((p) => p.id === visualId) : undefined);
    const id = newId('P');
    let queued = false;
    let intakeJobId: string | undefined;
    const apply = (db: DB, saved?: Awaited<ReturnType<typeof saveUpload>>) => {
      // Rechecked under the lock: a setup closed (or left early) while this upload was on its way answers 402
      // before anything is saved, unarchived or attached.
      ctx.paywall?.();
      const burst = batchKey && !inSetup(db) ? batchKey : undefined;
      if (burst) assertBatchOpen(db, burst);
      let photo = known(db);
      if (!photo) {
        if (!saved) return;
        photo = { id, kind, ...saved, originalName: path.basename(filename || 'upload').slice(0, 200), source: 'upload', preserveAsReference: true, meetsStandard: kind === 'base' ? null : undefined, sha256, ...(dhash ? { dhash } : {}), createdAt: now() };
        db.photos.push(photo);
      } else if (dhash && !photo.dhash && photo.source === 'upload') photo.dhash = dhash;
      delete photo.archivedAt;
      if (worn) return photo;
      if (kind === 'base') {
        photo.kind = 'base';
        if (query.get('role') === 'face') photo.referenceRole = 'face';
        selectBasePhoto(db, photo.id);
      }
      const itemId = query.get('item');
      if (itemId) {
        const item = findOr404(db.items, itemId, 'Річ');
        if (attachItemPhoto(item, photo) && !intake && kind === 'item') {
          clearStaleCrop(item, photo);
          queued = queueMissingItemPackshots(db, [itemId]) > 0;
          queued = resumeWaitingTryonsForRef(db, 'item', itemId, resumeOk(ctx)).length > 0 || queued;
          queued = wakeSuggestionRenders(db, ctx.autoTryOn, { kind: 'item', id: itemId }).length > 0 || queued;
        }
      }
      const productId = query.get('product');
      if (productId) {
        const product = findOr404(db.products, productId, 'Товар');
        if (product.photoId !== photo.id) {
          product.photoId = photo.id;
          bump(product, undefined);
          // Try-ons waiting for this purchase's picture can start now.
          queued = resumeWaitingTryonsForRef(db, 'need', product.needId, resumeOk(ctx)).length > 0 || queued;
          queued = resumeWaitingTryonsForRef(db, 'product', product.id, resumeOk(ctx)).length > 0 || queued;
          queued = wakeSuggestionRenders(db, ctx.autoTryOn, { kind: 'need', id: product.needId }, { kind: 'product', id: product.id }).length > 0 || queued;
        }
      }
      if (intake && (query.get('reanalyze') === '1' || !db.jobs.some((j) =>
        j.kind === 'intake' && j.inputPhotoIds?.includes(photo.id) && ['queued', 'running', 'done'].includes(j.state)))) {
        ctx.admit?.('intake');
        ctx.admitStarter?.('starterPhotos');
        const job = intakeJob(db, photo, intent, str(query.get('note')) ?? '', query.get('batch') === '1');
        // The burst exists only once a photo was admitted and queued: a refused or repeated photo leaves none.
        if (burst) joinUploadBatch(db, burst, photo.id, job);
        intakeJobId = job.id;
        queued = true;
      }
      // The last photo of a burst seals it (the browser seals it again when it is done: both are idempotent).
      if (burst && query.get('seal') === '1' && sealBatch(db, burst).advise) queueAdvice(db, 'Нові фото речей');
      return photo;
    };

    const existing = known(ctx.store.read());
    // A worn photo already there is answered under the lock too: a setup left early (or closed) meanwhile is 402.
    if (worn && existing && !existing.archivedAt) {
      const again = await ctx.store.mutate((db) => {
        ctx.paywall?.();
        return known(db);
      });
      if (again && !again.archivedAt) return again;
    }
    let photo = existing ? await ctx.store.mutate((db) => apply(db)) : undefined;
    if (!photo) {
      if (ctx.limits) await checkStorage(ctx, ctx.limits, buf.length);
      const saved = await saveUpload(ctx.projectRoot, ctx.store.dataDir, id, buf);
      try {
        // A HEIC original sharp cannot read is hashed from its JPEG display copy.
        if (!dhash && saved.originalPath && !bySha(ctx.store.read())) {
          const display = path.join(ctx.projectRoot, saved.path);
          dhash = await computeDhash(display);
          if (dhash) visualId = await visualDuplicate(ctx, worn, dhash, display);
        }
        photo = (await ctx.store.mutate((db) => apply(db, saved)))!;
      } finally {
        // Another process may have registered the same picture while this request saved it.
        if (photo?.id !== id) for (const rel of [saved.path, saved.originalPath]) if (rel) fs.rmSync(path.join(ctx.projectRoot, rel), { force: true });
      }
      if (photo.id === id) prewarm(ctx.projectRoot, ctx.store.dataDir, [saved.path]);
    }
    // The last photo of a burst starts the runner even when it queued nothing itself (a repeat of a photo already
    // recognised): the photos sent before it with run=0 are waiting in the queue.
    if (query.get('run') !== '0' && (queued || ctx.store.read().jobs.some((j) => j.state === 'queued'))) ctx.drain();
    return photo;
  })();
  pendingUploads.set(key, run);
  try {
    return await run;
  } finally {
    if (pendingUploads.get(key) === run) pendingUploads.delete(key);
  }
}

// ── Deletion with cascades (validateDb rejects anything left dangling) ────
function busyJob(db: DB, pred: (j: Job) => boolean) {
  if (db.jobs.some((j) => pred(j) && j.state === 'running')) throw new HttpError(409, 'Зачекай, поки завершиться генерація');
}

function dropJobs(db: DB, pred: (j: Job) => boolean) {
  const gone = new Set(db.jobs.filter(pred).map((j) => j.id));
  if (!gone.size) return gone;
  const resultIds = new Set(db.results.filter((r) => gone.has(r.jobId)).map((r) => r.id));
  db.results = db.results.filter((r) => !resultIds.has(r.id));
  db.comparisons = db.comparisons.filter((c) => !resultIds.has(c.resultA) && !resultIds.has(c.resultB));
  unpinRenders(db);
  db.jobs = db.jobs.filter((j) => !gone.has(j.id));
  for (const j of db.jobs) if (j.retryOf && gone.has(j.retryOf)) delete j.retryOf;
  // A proposal's picture goes with its try-on.
  for (const sg of db.suggestions ?? []) if (sg.render && gone.has(sg.render.jobId)) delete sg.render;
  return gone;
}

/** A deleted render leaves the wears it was beside: the real photos and the review stay. */
function unpinRenders(db: DB) {
  for (const w of db.wears ?? []) {
    if (!w.resultId || db.results.some((r) => r.id === w.resultId)) continue;
    delete w.resultId;
    if (w.review) delete w.review.resultId;
  }
}

/** The look memory keeps what a deleted look or variant was, every version, so it is never proposed again (owner, 19.11). */
function rememberDeleted(db: DB, comp: Look | LookVariant) {
  const at = now();
  const seen = new Set<string>();
  for (const slots of [comp.slots, ...comp.versions.map((v) => v.slots)]) {
    const key = JSON.stringify(slots);
    if (seen.has(key) || !Object.values(slots).some((r) => r.length)) continue;
    seen.add(key);
    db.lookMemory = [...(db.lookMemory ?? []), { slots, outcome: 'deleted' as const, ref: comp.id, name: comp.name, at }];
  }
}

/** Deletes a look with its variants: their pictures, jobs and wear entries go; the real photos stay in «Мої фото». */
export function deleteLook(db: DB, id: string) {
  const look = findOr404(db.looks, id, 'Образ');
  const variants = variantsOf(db, id);
  const wears = new Set((db.wears ?? []).filter((w) => w.lookId === id).map((w) => w.id));
  busyJob(db, (j) => j.lookId === id || (j.kind === 'wearreview' && wears.has(j.wearId ?? '')));
  dropJobs(db, (j) => j.lookId === id || (j.kind === 'wearreview' && wears.has(j.wearId ?? '')));
  rememberDeleted(db, look);
  for (const v of variants) rememberDeleted(db, v);
  // The real photos stay in «Мої фото»; only their link to the deleted look goes.
  if (db.wears) db.wears = db.wears.filter((w) => !wears.has(w.id));
  db.results = db.results.filter((r) => r.lookId !== id);
  unpinRenders(db);
  db.comparisons = db.comparisons.filter((c) => db.results.some((r) => r.id === c.resultA) && db.results.some((r) => r.id === c.resultB));
  for (const c of db.capsules) c.lookIds = c.lookIds.filter((l) => l !== id);
  pruneCovered(db, { lookIds: [id], variantIds: variants.map((v) => v.id) });
  if (variants.length) db.variants = (db.variants ?? []).filter((v) => v.lookId !== id);
  db.looks = db.looks.filter((l) => l.id !== id);
}

/** Deletes one variant: its pictures, jobs and wear entries go (the real photos stay in «Мої фото»); the look stays. */
export function deleteVariant(db: DB, id: string) {
  const variant = findOr404(db.variants ?? [], id, 'Варіант');
  const mine = (row: { lookId?: string; variantId?: string }) => row.lookId === variant.lookId && row.variantId === variant.id;
  const wears = new Set((db.wears ?? []).filter(mine).map((w) => w.id));
  const ofVariant = (j: Job) => mine(j) || (j.kind === 'wearreview' && wears.has(j.wearId ?? ''));
  busyJob(db, ofVariant);
  dropJobs(db, ofVariant);
  rememberDeleted(db, variant);
  if (db.wears) db.wears = db.wears.filter((w) => !wears.has(w.id));
  db.results = db.results.filter((r) => !mine(r));
  unpinRenders(db);
  db.comparisons = db.comparisons.filter((c) => db.results.some((r) => r.id === c.resultA) && db.results.some((r) => r.id === c.resultB));
  pruneCovered(db, { variantIds: [id] });
  db.variants = (db.variants ?? []).filter((v) => v.id !== id);
  return { lookId: variant.lookId };
}

export function deleteCapsule(db: DB, id: string) {
  const c = findOr404(db.capsules, id, 'Капсула');
  for (const l of db.looks.filter((look) => look.capsuleId === id)) deleteLook(db, l.id);
  for (const other of db.capsules) {
    if (other.redirectCapsuleIds?.includes(id)) other.redirectCapsuleIds = other.redirectCapsuleIds.filter((target) => target !== id);
  }
  for (const j of db.jobs) if (j.capsuleId === id) delete j.capsuleId;
  for (const n of db.needs) {
    if (!n.coveredCapsuleIds?.includes(id)) continue;
    n.coveredCapsuleIds = n.coveredCapsuleIds.filter((c) => c !== id);
    if (!n.coveredCapsuleIds.length) delete n.coveredCapsuleIds;
  }
  if (db.onboarding?.matchDrafts) db.onboarding.matchDrafts = db.onboarding.matchDrafts.filter((m) => m.capsuleId !== id);
  db.capsules = db.capsules.filter((x) => x.id !== id);
}

function stripRefs(db: DB, kind: SlotRef['kind'], id: string) {
  stripFromSets(db, kind, id);
  const changed: TargetIn[] = [];
  for (const { look, variant, comp } of allCompositions(db)) {
    const next = cleanSlots(comp.slots);
    for (const k of SLOT_KEYS) next[k] = next[k].filter((r) => !(r.kind === kind && r.id === id));
    if (setLookSlots(comp, next, 'Видалено річ зі складу')) {
      comp.rev += 1;
      comp.updatedAt = now();
      changed.push(targetOf(look, variant));
    }
  }
  return changed;
}

/** Removes an item everywhere; returns the looks and variants whose pieces changed (the caller queues their try-ons). */
export function deleteItem(db: DB, id: string): TargetIn[] {
  const item = findOr404(db.items, id, 'Річ');
  if (db.products.some((p) => p.purchasedItemId === id)) throw new HttpError(409, 'Річ створена покупкою — скасуй покупку в «Покупках» (✎ → «Скасувати покупку»)');
  busyJob(db, (j) => j.itemId === id);
  const changed: TargetIn[] = [];
  // A deleted item no longer covers a recommendation: its looks get the stand-in back.
  for (const n of db.needs) if (n.coveredByItem === id && n.status === 'covered') changed.push(...uncoverNeed(db, n.id, false).looks);
  changed.push(...stripRefs(db, 'item', id));
  dropJobs(db, (j) => j.kind === 'packshot' && j.itemId === id);
  if (item.packshotId && !db.items.some((other) => other.id !== id && (other.packshotId === item.packshotId || other.photoIds.includes(item.packshotId!)))
    && !db.products.some((product) => product.photoId === item.packshotId)
    && !db.needs.some((need) => need.conceptPhotoId === item.packshotId)
    && !db.jobs.some((job) => job.photoId === item.packshotId)) {
    db.photos = db.photos.filter((p) => p.id !== item.packshotId);
  }
  for (const j of db.jobs) {
    if (j.createdItemIds?.includes(id)) j.createdItemIds = j.createdItemIds.filter((x) => x !== id);
    if (j.attachedItemIds?.includes(id)) j.attachedItemIds = j.attachedItemIds.filter((x) => x !== id);
    if (j.requiredItemIds?.includes(id)) j.requiredItemIds = j.requiredItemIds.filter((x) => x !== id);
  }
  for (const n of db.needs) if (n.coveredByItem === id) {
    delete n.coveredByItem;
    n.status = 'open';
  }
  if (db.onboarding?.matchDrafts) {
    for (const m of db.onboarding.matchDrafts) {
      m.ownedItemIds = m.ownedItemIds.filter((x) => x !== id);
      m.baseItemIds = m.baseItemIds.filter((x) => x !== id);
    }
  }
  if (db.onboarding?.unmatchedItemIds) db.onboarding.unmatchedItemIds = db.onboarding.unmatchedItemIds.filter((x) => x !== id);
  for (const other of db.items) if (other.possibleDuplicateOf === id) delete other.possibleDuplicateOf;
  db.items = db.items.filter((i) => i.id !== id);
  return uniqueTargets(changed);
}

const MEASURE_UK: Record<(typeof MEASURE_KEYS)[number], string> = { height: 'зріст', chest: 'груди', waist: 'талія', hips: 'стегна', shoulders: 'плечі', sleeve: 'довжина рукава', inseam: 'внутрішній шов', foot: 'довжина стопи' };

type Handler = (ctx: Ctx, params: string[], body: Body) => unknown;
const routes: [string, RegExp, Handler][] = [];
const on = (method: string, pattern: string, h: Handler) => routes.push([method, new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`), h]);

// ── Wardrobe ───────────────────────────────────────────────────────────────
function manualItem(category: Item['category'], fields: Body, photoIds: string[] = []): Item {
  const at = now();
  const item: Item = { id: newId('W'), rev: 1, category, title: str(fields.title, 200) || 'Нова річ', status: 'confirmed', photoIds, origin: 'manual', history: [{ at, action: 'created', note: 'Додано власником' }], createdAt: at, updatedAt: at };
  pick(item, fields, ['color', 'brand', 'model', 'composition', 'fit', 'size']);
  if (fields.sport === true) item.sport = true;
  return item;
}

function clearDetachedCrop(db: DB, item: Item) {
  if (item.tryonReference && !item.photoIds.some((id) => db.photos.some((p) => p.id === id && p.path === item.tryonReference!.source.path))) delete item.tryonReference;
}

function clearStaleCrop(item: Item, photo: Photo) {
  if (item.tryonReference && item.tryonReference.source.path !== photo.path && photo.source !== 'generated'
    && !photo.inspiration && !photo.referenceRole && photo.kind !== 'product' && photo.kind !== 'label') delete item.tryonReference;
}

function attachItemPhoto(item: Item, photo: Photo) {
  if (item.photoIds.includes(photo.id)) return false;
  item.photoIds.push(photo.id);
  bump(item, undefined);
  history(item, 'photo_added', `${photo.kind}: ${photo.originalName}`);
  return true;
}

function selectBasePhoto(db: DB, id: string) {
  if (db.profile.basePhotoIds.includes(id)) return;
  db.profile.basePhotoIds.push(id);
  db.profile.rev += 1;
}

function removeBasePhoto(db: DB, id: string) {
  if (!db.profile.basePhotoIds.includes(id)) return;
  db.profile.basePhotoIds = db.profile.basePhotoIds.filter((photoId) => photoId !== id);
  db.profile.rev += 1;
}

on('POST', '/api/items', async (ctx, _p, b) => {
  const out = await ctx.store.mutate((db) => {
    const category = str(b.category) as Item['category'];
    if (!CATEGORIES.includes(category)) throw new HttpError(400, 'Вибери категорію');
    const item = manualItem(category, b);
    db.items.push(item);
    queueAdvice(db, `Нова річ: ${item.title}`);
    return item;
  });
  ctx.drain();
  return out;
});

on('PATCH', '/api/items/:id', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    const item = findOr404(db.items, id, 'Річ');
    bump(item, b.rev);
    const before = item.status;
    pick(item, b, ['title', 'color', 'brand', 'model', 'composition', 'fit', 'size']);
    if (typeof b.sport === 'boolean') item.sport = b.sport;
    if (b.category && CATEGORIES.includes(b.category as never)) item.category = b.category as Item['category'];
    if (b.status && ITEM_STATUSES.includes(b.status as never)) item.status = b.status as Item['status'];
    // «Це моя річ? — Ні»: a rejected item no longer covers a recommendation; its looks get the stand-in back.
    if (item.status === 'inactive' && before !== 'inactive') for (const n of db.needs) if (n.coveredByItem === item.id && n.status === 'covered' && !db.products.some((p) => p.needId === n.id && p.status === 'purchased')) uncoverNeed(db, n.id, ctx.autoTryOn);
    if (Array.isArray(b.photoIds)) item.photoIds = (b.photoIds as string[]).filter((pid) => db.photos.some((p) => p.id === pid && p.kind !== 'worn' && !p.archivedAt));
    if (b.packshotId !== undefined) {
      const cover = itemCoverOptions(db, [item]).find((photo) => photo.id === b.packshotId);
      if (!cover) throw new HttpError(400, 'Вибери каталожне зображення цієї речі');
      item.packshotId = cover.id;
    }
    clearDetachedCrop(db, item);
    if (!item.title) throw new HttpError(400, 'Назва не може бути порожньою');
    history(item, before !== item.status ? `status:${item.status}` : 'edited');
    if (item.status === 'inactive') queueChangedLookRenders(db, dropReplacementsFor(db, item.id), ctx.autoTryOn);
    if (b.clearDuplicate === true) {
      delete item.possibleDuplicateOf;
      queueMissingItemPackshots(db, [item.id]);
    }
    queueAdvice(db, `Змінено річ: ${item.title}`);
    return item;
  });
  ctx.drain();
  return out;
});

const MERGE_FIELDS = ['brand', 'model', 'color', 'size', 'fit', 'composition'] as const;

function repointMergedItems(db: DB, ids: string[], target: Item): TargetIn[] {
  const repointed = replaceRefs(db, (r) => r.kind === 'item' && ids.includes(r.id), { kind: 'item', id: target.id }, `Обʼєднання речей → ${target.id}`);
  const changed = new Set(repointed.map(targetKey));
  // A duplicate changes the catalogue link. Its approved picture still shows the same outfit.
  for (const { look, variant, comp } of allCompositions(db)) {
    const key = rowKey({ lookId: look.id, variantId: variant?.id });
    if (!changed.has(key)) continue;
    const previousVersion = comp.version - 1;
    if (comp.keptVersion === previousVersion || db.results.some((result) =>
      rowKey(result) === key && result.lookVersion === previousVersion && result.review === 'accepted' && !result.hiddenAt)) {
      comp.keptVersion = comp.version;
    }
  }
  for (const n of db.needs) {
    if (n.coveredByItem && ids.includes(n.coveredByItem)) n.coveredByItem = target.id;
    if (n.replaces && ids.includes(n.replaces) && n.coveredByItem !== target.id) n.replaces = target.id;
  }
  for (const p of db.products) {
    if (p.purchasedItemId && ids.includes(p.purchasedItemId)) {
      p.purchasedItemId = target.id;
      bump(p, undefined);
    }
  }
  for (const item of db.items) {
    if (!item.possibleDuplicateOf || !ids.includes(item.possibleDuplicateOf)) continue;
    if (item.id === target.id) delete item.possibleDuplicateOf;
    else {
      item.possibleDuplicateOf = target.id;
      bump(item, undefined);
    }
  }
  return repointed;
}

function markMerged(source: Item, target: Item) {
  source.status = 'inactive';
  source.mergedInto = target.id;
  delete source.possibleDuplicateOf;
  bump(source, undefined);
  history(source, 'merged_into', target.id);
}

function mergedPhotoIds(db: DB, items: Item[]) {
  const worn = new Set(db.photos.filter((p) => p.kind === 'worn').map((p) => p.id));
  return [...new Set(items.flatMap((item) => item.photoIds))].filter((id) => !worn.has(id));
}

function mergedCrop(db: DB, sources: Item[], photoIds: string[]) {
  return sources.map((item) => item.tryonReference).find((crop) =>
    crop && db.photos.some((photo) => photo.path === crop.source.path && photoIds.includes(photo.id)));
}

function dropUnusedAbsorbedPackshot(db: DB, source: Item) {
  const id = source.packshotId;
  if (!id || !db.photos.some((p) => p.id === id && p.kind === 'packshot' && p.source === 'generated' && !p.preserveAsReference)) return;
  const sourceJob = (job: Job) => job.kind === 'packshot' && job.itemId === source.id;
  if (db.items.some((i) => i.photoIds.includes(id) || (i.id !== source.id && i.packshotId === id))
    || db.needs.some((n) => n.conceptPhotoId === id) || db.products.some((p) => p.photoId === id)
    || db.profile.basePhotoIds.includes(id) || db.wears?.some((wear) => wear.photoIds.includes(id))
    || db.jobs.some((j) => j.inputPhotoIds?.includes(id) || j.snapshot.basePhotoIds.includes(id) || (j.photoId === id && !sourceJob(j)))) return;
  delete source.packshotId;
  for (const job of db.jobs) if (sourceJob(job) && job.photoId === id) delete job.photoId;
  db.photos = db.photos.filter((photo) => photo.id !== id);
}

/** «Додати фото до …»: the source's photos join the target, which takes its place everywhere. Returns the looks and variants it repointed. */
function absorbItem(db: DB, target: Item, source: Item): TargetIn[] {
  if (target.id === source.id) throw new HttpError(400, 'Вибери іншу річ для обʼєднання');
  if (target.mergedInto || source.mergedInto) throw new HttpError(409, 'Ці речі вже обʼєднано');
  busyJob(db, (j) => j.itemId === source.id);
  target.photoIds = [...new Set([...target.photoIds, ...mergedPhotoIds(db, [source])])];
  for (const field of [...MERGE_FIELDS, 'confirmedFact'] as const) if (!target[field] && source[field]) target[field] = source[field];
  if (source.sport) target.sport = true;
  if (!target.packshotId && source.packshotId) target.packshotId = source.packshotId;
  if (!target.tryonReference) {
    const crop = mergedCrop(db, [source], target.photoIds);
    if (crop) target.tryonReference = crop;
  }
  target.mergedFrom = [...new Set([...(target.mergedFrom ?? []), source.id])];
  markMerged(source, target);
  const changed = repointMergedItems(db, [source.id], target);
  dropJobs(db, (j) => j.kind === 'packshot' && j.itemId === source.id && j.state === 'queued');
  dropUnusedAbsorbedPackshot(db, source);
  bump(target, undefined);
  history(target, 'merged', source.id);
  return changed;
}

on('POST', '/api/items/:id/absorb', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    const target = findOr404(db.items, id, 'Річ');
    const source = findOr404(db.items, str(b.sourceId) ?? '', 'Річ');
    absorbItem(db, target, source);
    queueAdvice(db, `Обʼєднано речі: ${target.title}`);
    return target;
  });
  ctx.drain();
  return out;
});

on('POST', '/api/items/merge', async (ctx, _p, b) => {
  const out = await ctx.store.mutate((db) => {
    const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter((id): id is string => typeof id === 'string'))] : [];
    if (ids.length < 2) throw new HttpError(400, 'Для обʼєднання потрібно щонайменше дві речі');
    const sources = ids.map((id) => findOr404(db.items, id, 'Річ'));
    if (sources.some((item) => item.mergedInto)) throw new HttpError(409, 'Ці речі вже обʼєднано');
    const keeper = sources.find((item) => item.id === b.keepId);
    if (b.keepId !== undefined && !keeper) throw new HttpError(400, 'Вибери картку з цих речей');
    const sourcePackshot = (job: Job) => job.kind === 'packshot' && Boolean(job.itemId && ids.includes(job.itemId));
    busyJob(db, sourcePackshot);
    const donor = keeper ?? sources.find((item) => item.id === b.targetId) ?? sources.find((item) => item.status === 'confirmed') ?? sources[0];
    const donors = [donor, ...sources.filter((item) => item !== donor)];
    const photoIds = mergedPhotoIds(db, sources);
    const primary = str(b.primaryPhotoId);
    if (primary && !photoIds.includes(primary)) throw new HttpError(400, 'Вибери основне фото з цих речей');
    const covers = itemCoverOptions(db, sources);
    const coverId = b.coverPhotoId ?? b.packshotId;
    const cover = coverId === undefined ? covers.find((photo) => photo.id === donor.packshotId) ?? covers[0] : covers.find((photo) => photo.id === coverId);
    if (coverId !== undefined && !cover) throw new HttpError(400, 'Вибери каталожне зображення цієї речі');
    const crop = mergedCrop(db, donors, photoIds);
    const duplicate = donors.find((item) => item.possibleDuplicateOf && !ids.includes(item.possibleDuplicateOf))?.possibleDuplicateOf;
    const at = now();
    const retired = keeper ? sources.filter((item) => item !== keeper) : sources;
    const merged: Item = {
      ...keeper,
      id: keeper?.id ?? newId('W'),
      rev: keeper ? keeper.rev + 1 : 1,
      category: keeper?.category ?? sources[0].category,
      ...(sources.some((item) => item.sport) ? { sport: true } : {}),
      title: str(b.title, 200) || keeper?.title || sources[0].title,
      // Merging items the owner already confirmed does not ask «Це моя річ?» again.
      status: sources.some((s) => s.status === 'confirmed') ? 'confirmed' : 'needs_confirmation',
      photoIds: primaryPhotoFirst(photoIds, primary),
      packshotId: cover?.id,
      tryonReference: crop,
      possibleDuplicateOf: duplicate,
      observation: sources.map((s) => `${s.id}: ${s.observation ?? ''}`).join(' · '),
      confirmedFact: sources.map((s) => s.confirmedFact).filter(Boolean).join(' ') || undefined,
      origin: 'merge',
      mergedFrom: [...new Set([...(keeper?.mergedFrom ?? []), ...retired.map((item) => item.id)])],
      history: [...(keeper?.history ?? []), { at, action: 'merged', note: `Обʼєднано з ${retired.map((item) => item.id).join(', ')}` }],
      createdAt: keeper?.createdAt ?? at,
      updatedAt: at,
    };
    for (const field of [...MERGE_FIELDS, 'purchasedFromProduct'] as const) {
      const value = donors.find((item) => item[field])?.[field];
      if (value) merged[field] = value;
    }
    // «Ні» on «варто замінити» survives a merge: the merged piece is rated again, still kept.
    const kept = sources.find((x) => x.rating?.kept)?.rating;
    if (kept) merged.rating = { ...kept, replace: undefined, replaceWith: undefined, rev: -1, kept: true };
    if (keeper) db.items[db.items.indexOf(keeper)] = merged;
    else db.items.push(merged);
    for (const source of retired) markMerged(source, merged);
    repointMergedItems(db, retired.map((item) => item.id), merged);
    dropJobs(db, (job) => job.state === 'queued' && sourcePackshot(job));
    queueMissingItemPackshots(db, [merged.id]);
    queueAdvice(db, `Обʼєднано речі: ${merged.title}`);
    return merged;
  });
  ctx.drain();
  return out;
});

on('POST', '/api/items/:id/split', (ctx, [id], b) =>
  ctx.store.mutate((db) => {
    const item = findOr404(db.items, id, 'Річ');
    const photoIds = (Array.isArray(b.photoIds) ? (b.photoIds as string[]) : []).filter((p) => item.photoIds.includes(p));
    if (!photoIds.length || photoIds.length === item.photoIds.length) throw new HttpError(400, 'Вибери частину фото для окремої речі');
    const at = now();
    const part: Item = { id: newId('W'), rev: 1, category: item.category, ...(item.sport ? { sport: true } : {}), title: str(b.title, 200) || `${item.title} (окрема)`, status: 'needs_confirmation', photoIds, observation: item.observation, origin: 'split', splitFrom: item.id, history: [{ at, action: 'split', note: `Відокремлено від ${item.id}` }], createdAt: at, updatedAt: at };
    item.photoIds = item.photoIds.filter((p) => !photoIds.includes(p));
    clearDetachedCrop(db, item);
    bump(item, b.rev);
    history(item, 'split', `Фото ${photoIds.join(', ')} → ${part.id}`);
    db.items.push(part);
    return part;
  }),
);

// Batch confirmation/removal during Step 3 wardrobe triage (without opening every item page one by one).
on('POST', '/api/items/batch-status', async (ctx, _p, b) => {
  const out = await ctx.store.mutate((db) => {
    const status = str(b.status) as Item['status'];
    if (status !== 'confirmed' && status !== 'inactive') throw new HttpError(400, 'Невідомий статус');
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).filter((x): x is string => typeof x === 'string'))];
    if (!ids.length) return { updated: 0 };
    let updated = 0;
    const changed: TargetIn[] = [];
    for (const id of ids) {
      const item = db.items.find((i) => i.id === id && !i.mergedInto);
      if (!item || item.status === status) continue;
      item.status = status;
      item.rev += 1;
      item.updatedAt = now();
      history(item, `status:${status}`);
      if (status === 'inactive') {
        // Like «Це моя річ? — Ні» on one item: it no longer covers a recommendation, and its replacement purchase goes.
        for (const n of db.needs) if (n.coveredByItem === item.id && n.status === 'covered' && !db.products.some((p) => p.needId === n.id && p.status === 'purchased')) changed.push(...uncoverNeed(db, n.id, false).looks);
        changed.push(...dropReplacementsFor(db, item.id));
      }
      updated += 1;
    }
    if (updated) {
      queueChangedLookRenders(db, changed, ctx.autoTryOn);
      queueAdvice(db, status === 'confirmed' ? `Підтверджено речей: ${updated}` : `Прибрано речей: ${updated}`);
    }
    return { updated };
  });
  ctx.drain();
  return out;
});

// ── Capsules & looks ───────────────────────────────────────────────────────
function setAccessoryLimit(capsule: Capsule, limit: unknown) {
  if (limit === undefined) return;
  if (limit === 4) capsule.accessoryLimit = 4;
  else if (limit === null || limit === 3) delete capsule.accessoryLimit;
  else throw new HttpError(400, 'Некоректний ліміт аксесуарів');
}

on('POST', '/api/capsules', (ctx, _p, b) =>
  ctx.store.mutate((db) => {
    const name = str(b.name, 80);
    if (!name) throw new HttpError(400, 'Назва не може бути порожньою');
    if (db.capsules.some((c) => !c.redirectCapsuleIds && c.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'Така капсула вже є');
    const season = SEASONS.includes(b.season as never) ? (b.season as Capsule['season']) : 'all';
    const periods = Array.isArray(b.periods) ? [...new Set((b.periods as string[]).filter((p): p is NonNullable<Capsule['periods']>[number] => PERIODS.includes(p as never)))] : [];
    const at = now();
    const capsule: Capsule = {
      id: newId('C'), rev: 1, kind: 'capsule', name, season, ...(periods.length ? { periods } : {}),
      description: str(b.description, 1200) ?? '',
      situations: Array.isArray(b.situations) ? (b.situations as string[]).map((s) => String(s).trim()).filter(Boolean).slice(0, 6) : [],
      favorite: false, lookIds: [], origin: 'owner', createdAt: at, updatedAt: at,
    };
    setAccessoryLimit(capsule, b.accessoryLimit);
    db.capsules.push(capsule);
    return capsule;
  }),
);

/** `periods` as sent: omitted keeps them, [] clears them, otherwise known weather periods (each once). */
function parsePeriods(raw: unknown): Capsule['periods'] | null {
  if (!Array.isArray(raw) || raw.some((p) => !PERIODS.includes(p as never))) throw new HttpError(400, 'Некоректний період');
  const periods = [...new Set(raw as NonNullable<Capsule['periods']>)];
  return periods.length ? periods : null;
}

const COMPOSITION_FIELDS = ['pieces', 'base', 'replacements', 'pieceOps'] as const;

on('PATCH', '/api/capsules/:id', async (ctx, [id], b) => {
  let changed: TargetIn[] = [];
  const out = await ctx.store.mutate((db) => {
    const c = findOr404(db.capsules, id, 'Капсула');
    // 1. Every precondition first, so a refused write changes nothing (metadata included).
    const composition = COMPOSITION_FIELDS.some((f) => f in b && !(f === 'replacements' && b.replacements === null));
    if ('pieceOps' in b && ['pieces', 'base', 'replacements', 'affectedTargets', 'expectedDerivedPieces'].some((f) => f in b)) throw new HttpError(400, 'Некоректна зміна набору капсули');
    if (composition) {
      if (!Number.isInteger(b.rev)) throw new HttpError(400, 'Потрібна ревізія капсули');
      if (isCapsuleHidden(db, c)) throw new HttpError(409, 'Спочатку поверни приховану капсулу');
      if (b.rev !== c.rev) throw new HttpError(409, 'Запис уже змінено в іншому місці — оновіть сторінку', c);
    }
    const replacing = b.replacements !== undefined && b.replacements !== null;
    if (!c.pieces && ((b.pieces !== undefined && b.pieces !== null) || replacing)) assertDerivedSnapshot(db, c, b.expectedDerivedPieces);
    const periods = 'periods' in b ? parsePeriods(b.periods) : undefined;
    const name = 'name' in b ? str(b.name, 80) : c.name;
    if (!name) throw new HttpError(400, 'Назва не може бути порожньою');
    if (Array.isArray(b.lookIds)) {
      const ids: unknown[] = b.lookIds;
      if (ids.length !== c.lookIds.length || new Set(ids).size !== ids.length || ids.some((id) => typeof id !== 'string' || !c.lookIds.includes(id))) {
        throw new HttpError(400, 'Переносити образ між капсулами можна зі сторінки образу');
      }
    }
    // 2. The set (all or nothing), then 3. the metadata.
    if ('pieceOps' in b) applyPieceOps(db, c, b.pieceOps);
    else if (replacing) {
      // One-click replacement across the capsule's looks: all or nothing, separate from purchases and their undo.
      changed = replaceCapsulePieces(db, c, b);
      if (changed.length) {
        settleChangedCompositions(db, changed, ctx.autoTryOn);
        queueAdvice(db, `Замінено речі в капсулі «${c.name}»`);
      }
    } else if ('pieces' in b || 'base' in b) setCapsulePieces(db, c, b.pieces, b.base);
    bump(c, b.rev);
    pick(c, b, ['name', 'description']);
    if (!c.name) throw new HttpError(400, 'Назва не може бути порожньою');
    if (typeof b.favorite === 'boolean') rate(c, b.favorite ? 'like' : null);
    if (b.season && SEASONS.includes(b.season as never)) c.season = b.season as typeof c.season;
    if (periods === null) delete c.periods;
    else if (periods) c.periods = periods;
    if (Array.isArray(b.situations)) c.situations = (b.situations as string[]).map((s) => String(s).trim()).filter(Boolean);
    if (Array.isArray(b.lookIds)) c.lookIds = b.lookIds as string[];
    // Legacy multisport flag: still accepted, it changes no limit.
    setAccessoryLimit(c, b.accessoryLimit);
    return c;
  });
  if (changed.length) ctx.drain();
  return out;
});

/** Like / dislike / clear. Dislike hides without deleting; like ranks first. */
function rate(target: { favorite: boolean; disliked?: boolean; ratedAt?: string }, value: unknown) {
  if (value !== 'like' && value !== 'dislike' && value !== null) throw new HttpError(400, 'Оцінка: like, dislike або null');
  target.favorite = value === 'like';
  if (value === 'dislike') target.disliked = true;
  else delete target.disliked;
  target.ratedAt = now();
}

on('POST', '/api/capsules/:id/rating', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    const c = findOr404(db.capsules, id, 'Капсула');
    rate(c, b.rating ?? null);
    bump(c, undefined);
    queueAdvice(db, `Оцінка капсули «${c.name}»: ${b.rating ?? 'знято'}`);
    return c;
  });
  ctx.drain();
  return out;
});

on('POST', '/api/looks/:id/rating', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    const look = findOr404(db.looks, id, 'Образ');
    rate(look, b.rating ?? null);
    bump(look, undefined);
    queueAdvice(db, `Оцінка образу «${look.name}»: ${b.rating ?? 'знято'}`);
    return look;
  });
  ctx.drain();
  return out;
});

// ── Advisor (spec 2026-11-18): proposals only — the owner adds or declines ──
on('POST', '/api/suggestions/:id/accept', async (ctx, [id]) => {
  let discarded: string[] = [];
  const out = await ctx.store.mutate((db) => {
    const s = findOr404(db.suggestions ?? [], id, 'Пропозиція');
    if (s.status !== 'open') throw new HttpError(409, 'Пропозицію вже розглянуто');
    // A look made meanwhile may already be this one (look memory, owner 19.11). Pieces to buy that an open purchase
    // already plans are compared as that purchase, the way accepting would reuse it.
    const capsule = s.kind === 'look' && s.capsuleId ? db.capsules.find((c) => c.id === s.capsuleId) : undefined;
    if (s.looks.some((l) => db.looks.some((x) => compositionSlots(db, x).some((slots) => tooClose(db, resolveSuggestionSlots(db, l.slots, l.buy, capsule), slots))))) throw new HttpError(409, 'Вже є схожий образ');
    const accepted = acceptSuggestion(db, s);
    discarded = carrySuggestionRender(db, s, accepted.leadTarget);
    // New looks and variants and the capsule's looks a purchase took a place in get their try-ons; new purchases get their picture.
    if (ctx.autoTryOn !== false) queueNewLookRenders(db, [...accepted.lookIds, ...accepted.variants]);
    queueChangedLookRenders(db, accepted.modifiedLookIds, ctx.autoTryOn);
    queueMissingNeedPackshots(db, accepted.needIds);
    queueAdvice(db, `Додано пропозицію: ${s.name}`);
    return { href: accepted.href };
  });
  cleanupUnreferencedSuggestionRenders(ctx.projectRoot, ctx.store.dataDir, ctx.store.read(), discarded);
  ctx.drain();
  return out;
});

on('POST', '/api/suggestions/:id/reject', async (ctx, [id]) => {
  const pictures: string[] = [];
  const out = await ctx.store.mutate((db) => {
    const s = findOr404(db.suggestions ?? [], id, 'Пропозиція');
    if (s.status !== 'open') throw new HttpError(409, 'Пропозицію вже розглянуто');
    s.status = 'rejected';
    s.decidedAt = now();
    // A refused proposal keeps no picture; its try-on that has not started goes.
    if (s.render) pictures.push(s.render.imagePath);
    delete s.render;
    dropSuggestionJobs(db, [s.id], true);
    return { id: s.id, status: s.status };
  });
  cleanupUnreferencedSuggestionRenders(ctx.projectRoot, ctx.store.dataDir, ctx.store.read(), pictures);
  return out;
});

// ⟳ on a proposal's card: try on its first look before deciding.
on('POST', '/api/suggestions/:id/render', async (ctx, [id]) => {
  const job = await ctx.store.mutate((db) => {
    const s = findOr404(db.suggestions ?? [], id, 'Пропозиція');
    if (s.status !== 'open') throw new HttpError(409, 'Пропозицію вже розглянуто');
    // A card that is no longer shown (a piece gone, a look made meanwhile, a hidden capsule) is not tried on.
    if (!openSuggestions(db).includes(s)) throw new HttpError(409, 'Пропозиція вже неактуальна');
    // The try-on on the way, or the picture already made, is returned without spending another one.
    const pending = suggestionJob(db, s.id);
    if (pending) return pending;
    const ready = suggestionRender(db, s);
    const readyJob = ready && db.jobs.find((j) => j.id === ready.jobId);
    if (readyJob) return readyJob;
    if (db.profile.identity?.disabledReason) throw new HttpError(409, db.profile.identity.disabledReason);
    if (rendersPaused(db)) throw new HttpError(409, 'Немає базового фото. Додай 2–3 фото спереду в «Мій профіль» або вибери фото в Примірці.');
    const slots = suggestionSlots(db, s);
    if (typeof slots === 'string') throw new HttpError(409, slots);
    ctx.admit?.('tryon');
    ctx.admitStarter?.('starterTryon');
    return createSuggestionTryonJob(db, s, slots);
  });
  ctx.drain();
  return { job: kept(ctx, [job.id]).length ? job : undefined };
});

/** A frozen selection as `slot:kind:id`; `allowed` strips eyewear the profile currently keeps out. */
const renderedKeys = (slots: SnapshotSlot[]) => slots.map((x) => `${x.slot}:${x.kind}:${x.id}`).sort();
function compositionKeys(db: DB, slots: SnapshotSlot[]) {
  const noEyewear = eyewearBlocked(db) || Boolean(db.profile.identity?.noGlasses);
  return renderedKeys(slots.filter((x) => !(noEyewear && isEyewear(x.title))));
}

/**
 * «Додати» keeps the proposal's try-on: a finished picture becomes the new look's first result (waiting for «Це я?»),
 * and one still on the way is moved to the new look, so the same picture is not made twice. Either only when it shows
 * the person the profile shows now and exactly the pieces the new look has (a purchase covered or replaced meanwhile,
 * or eyewear turned off after rendering with glasses, makes it another look). Anything else of the proposal that has
 * not started goes. `lead`: where the proposal's first look now lives (absent when it was already there).
 * Returns the cover pictures nothing kept.
 */
function carrySuggestionRender(db: DB, s: Suggestion, lead?: TargetIn): string[] {
  const target = lead && compositionOf(db, lead);
  let expected: string[] = [];
  if (target) {
    try {
      expected = compositionKeys(db, snapshotSlots(db, target.comp.slots));
    } catch {
      expected = [];
    }
  }
  const fits = (j: Job) => (j.kind ?? 'tryon') === 'tryon' && j.suggestionId === s.id && matchesProfileIdentity(db, j.snapshot)
    && expected.length > 0 && JSON.stringify(renderedKeys(j.snapshot.slots)) === JSON.stringify(expected);
  let promoted = false;
  if (target && expected.length) {
    const renderJob = s.render && db.jobs.find((j) => j.id === s.render!.jobId && j.state === 'done' && fits(j));
    const moving = renderJob || suggestionTryons(db, s.id).filter((j) => (j.state === 'running' || j.state === 'queued') && fits(j)).sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || b.createdAt.localeCompare(a.createdAt))[0];
    if (moving) {
      moving.lookId = target.look.id;
      if (target.variant) moving.variantId = target.variant.id;
      else delete moving.variantId;
      moving.lookVersion = target.comp.version;
      moving.snapshot.lookName = target.comp.name;
      delete moving.suggestionId;
    }
    if (renderJob && s.render) {
      const { render } = s;
      const resultId = newId('R');
      db.results.push({ id: resultId, jobId: renderJob.id, lookId: target.look.id, ...(target.variant ? { variantId: target.variant.id } : {}), lookVersion: target.comp.version, imagePath: render.imagePath, tool: render.tool, model: render.model, prompt: render.prompt, sources: render.sources, usedItemPhotos: render.usedItemPhotos, notes: render.notes, review: 'pending', favorite: false, createdAt: render.createdAt });
      renderJob.resultId = resultId;
      renderJob.stateNote = 'Готово — чекає твоєї перевірки';
      promoted = true;
    }
  }
  const discarded = s.render && !promoted ? [s.render.imagePath] : [];
  delete s.render;
  dropSuggestionJobs(db, [s.id], true);
  return discarded;
}

/** The look or variant a target names, with the composition its try-on shows. */
function compositionOf(db: DB, t: TargetIn) {
  const look = db.looks.find((l) => l.id === targetLookId(t));
  if (!look) return undefined;
  const variantId = typeof t === 'string' ? undefined : t.variantId;
  const variant = variantId ? variantsOf(db, look.id).find((v) => v.id === variantId) : undefined;
  if (variantId && !variant) return undefined;
  return { look, variant, comp: variant ?? look };
}

// «Порада: X → Y» on a look: «Так» swaps the piece, «Ні» never offers that swap again.
on('POST', '/api/looks/:id/advice', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    const look = findOr404(db.looks, id, 'Образ');
    const swap = look.advice?.swap;
    if (!look.advice || !swap || look.advice.version !== look.version) throw new HttpError(409, 'Порада вже неактуальна');
    if (b.accept === true) {
      const next = cleanSlots(look.slots);
      for (const k of SLOT_KEYS) next[k] = next[k].map((r) => (r.kind === 'item' && r.id === swap.from ? { kind: 'item' as const, id: swap.to } : r));
      // The new composition gets a fresh score (it stays in «Найкращі» once rated again).
      if (setLookSlots(look, next, 'Порада порадника')) {
        assertLookFits(db, look);
        if (ctx.autoTryOn !== false && (!awaitingFirstAssembly(db, look) || assembledDraft(db, look))) queueNewLookRenders(db, [id]);
        queueAdvice(db, `Порада прийнята: ${look.name}`);
      }
    } else {
      look.advice.rejected = [...(look.advice.rejected ?? []), `${swap.from}>${swap.to}`];
    }
    delete look.advice.swap;
    bump(look, undefined);
    return look;
  });
  ctx.drain();
  return out;
});

/** What a composition stored as a variant answers: the look it belongs to and, when there is one, the variant. */
type VariantReply = { lookId: string; look: Look; variant?: LookVariant; movedToLookId?: string; promotedToLookId?: string; id?: string };
const variantReply = (look: Look, variant?: LookVariant): VariantReply => ({ lookId: look.id, look, ...(variant ? { variant } : {}) });
const queuedIds = (jobs: Job[]) => jobs.filter((job) => job.state === 'queued').map((job) => job.id);

/**
 * «Створити варіант»: one piece of the look (or of one of its variants, `fromVariantId`) swapped, or a whole
 * composition within one piece of the look. The same composition again returns what already exists.
 */
function createVariant(db: DB, ctx: Ctx, look: Look, b: Body): { reply: VariantReply; queuedIds: string[] } {
  const capsule = requireParentCapsule(db, look.capsuleId ?? undefined);
  const source: Look | LookVariant = b.fromVariantId !== undefined ? findOr404(variantsOf(db, look.id), str(b.fromVariantId) ?? '', 'Варіант') : look;
  let slots: Slots;
  let name: string;
  if (b.slot !== undefined || b.from !== undefined || b.to !== undefined) {
    if (typeof b.rev !== 'number') throw new HttpError(400, 'Онови сторінку образу');
    if (b.rev !== source.rev) throw new HttpError(409, 'Запис уже змінено в іншому місці — оновіть сторінку', source);
    const slot = SLOT_KEYS.find((key) => key === b.slot);
    const refs = slot ? cleanSlots({ [slot]: [b.from, b.to] })[slot] : [];
    if (!slot || refs.length !== 2) throw new HttpError(400, 'Вибери одну річ для заміни');
    const [from, to] = refs;
    const key = (ref: SlotRef) => pieceKey(normalizePiece(db, ref));
    const replacement = resolveRef(db, to);
    const oldIndex = source.slots[slot].findIndex((ref) => ref.kind === from.kind && ref.id === from.id);
    if (oldIndex < 0 || !replacement.category || !SLOT_CATEGORIES[slot].includes(replacement.category) || replacement.inactive
      || Object.values(source.slots).flat().some((ref) => key(ref) === key(to))) {
      throw new HttpError(400, 'Вибери одну річ для заміни');
    }
    if (isBlockedEyewear(db, replacement.title)) throw new HttpError(400, 'Окуляри в образи не беру');
    slots = { ...source.slots, [slot]: source.slots[slot].map((ref, index) => index === oldIndex ? to : ref) };
    name = str(b.name, 120) || replacement.title.slice(0, 120);
  } else {
    if (typeof b.rev === 'number' && b.rev !== look.rev) throw new HttpError(409, 'Запис уже змінено в іншому місці — оновіть сторінку', look);
    slots = cleanSlots(b.slots);
    if (!hasPieces({ slots })) throw new HttpError(400, 'Вибери речі варіанта');
    if (!compositionSlots(db, look).some((other) => tooClose(db, other, slots))) throw new HttpError(409, 'Варіант відрізняється від образу більш ніж однією річчю');
    name = str(b.name, 120) || look.name;
  }
  const duplicate = exactComposition(db, capsule.id, slots);
  if (duplicate) return { reply: variantReply(duplicate.look, duplicate.variant), queuedIds: [] };
  if (typeof b.capsuleRev === 'number') addLookPieceToSet(db, { ...look, slots }, b.capsuleRev, str(b.replaceCapsulePiece));
  assertFitsCapsule(db, slots, capsule);
  const variant = addVariant(db, look, { name, note: str(b.note), slots });
  const jobs = ctx.autoTryOn !== false ? queueNewLookRenders(db, [targetOf(look, variant)]) : [];
  return { reply: variantReply(look, variant), queuedIds: queuedIds(jobs) };
}

/**
 * A new look in a capsule. The same composition returns the look or variant that has it; within one piece of a
 * visible look of the capsule it becomes that look's variant (owner, 28.11), never a second look.
 * `variant` (older clients) makes a one-piece variant of `variant.lookId`.
 */
on('POST', '/api/looks', async (ctx, _p, b) => {
  const out = await ctx.store.mutate((db): { reply: Look | VariantReply; queuedIds: string[] } => {
    const legacy = b.variant;
    if (legacy && typeof legacy === 'object') {
      const v = legacy as Body;
      const look = findOr404(db.looks, str(v.lookId) ?? '', 'Образ');
      const out = createVariant(db, ctx, look, { ...v, capsuleRev: b.capsuleRev, replaceCapsulePiece: b.replaceCapsulePiece });
      // Tabs opened before 28.11 navigate to `saved.id`: the variant's id redirects to its look.
      return { ...out, reply: { ...out.reply, id: out.reply.variant?.id ?? out.reply.look.id } };
    }
    const capsule = requireParentCapsule(db, str(b.capsuleId));
    const name = str(b.name, 120) || 'Мій образ';
    const slots = cleanSlots(b.slots);
    const duplicate = exactComposition(db, capsule.id, slots);
    if (duplicate) return { reply: duplicate.variant ? variantReply(duplicate.look, duplicate.variant) : duplicate.look, queuedIds: [] };
    const parent = closeLook(db, capsule, slots);
    if (parent) {
      assertFitsCapsule(db, slots, capsule);
      const variant = addVariant(db, parent, { name, note: str(b.note), slots });
      const jobs = ctx.autoTryOn !== false ? queueNewLookRenders(db, [targetOf(parent, variant)]) : [];
      return { reply: variantReply(parent, variant), queuedIds: queuedIds(jobs) };
    }
    const at = now();
    const look: Look = { id: newId('L'), rev: 1, capsuleId: capsule.id, name, note: str(b.note), slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'owner', createdAt: at, updatedAt: at };
    db.looks.push(look);
    placeLook(db, look, capsule);
    const jobs = ctx.autoTryOn !== false ? queueNewLookRenders(db, [look.id]) : [];
    return { reply: look, queuedIds: queuedIds(jobs) };
  });
  if (out.queuedIds.length && (!ctx.admit || kept(ctx, out.queuedIds).length)) ctx.drain();
  return out.reply;
});

on('POST', '/api/looks/:id/variants', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => createVariant(db, ctx, findOr404(db.looks, id, 'Образ'), b));
  if (out.queuedIds.length && (!ctx.admit || kept(ctx, out.queuedIds).length)) ctx.drain();
  return out.reply;
});

/**
 * A variant's name, note, «Речі змінено → Ні» or pieces. Pieces more than one piece from its look and every sibling
 * variant make it another look's variant (within one piece of it) or a look of its own; its pictures and wears follow.
 */
on('PATCH', '/api/variants/:id', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db): { reply: VariantReply; run: boolean } => {
    const variant = findOr404(db.variants ?? [], id, 'Варіант');
    const look = findOr404(db.looks, variant.lookId, 'Образ');
    bump(variant, b.rev);
    if ('name' in b) {
      const name = str(b.name, 120);
      if (!name) throw new HttpError(400, 'Назва не може бути порожньою');
      variant.name = name;
    }
    if ('note' in b) {
      const note = str(b.note);
      if (note) variant.note = note;
      else delete variant.note;
    }
    if (b.keptVersion === variant.version) variant.keptVersion = variant.version;
    const slots = b.slots ? cleanSlots(b.slots) : undefined;
    if (!slots || sameSlots(slots, variant.slots)) return { reply: variantReply(look, variant), run: false };
    if (!hasPieces({ slots })) throw new HttpError(400, 'Варіант не може бути порожнім');
    const capsule = look.capsuleId ? db.capsules.find((c) => c.id === look.capsuleId) : undefined;
    if (capsule) {
      if (exactComposition(db, capsule.id, slots, { lookId: look.id, variantId: variant.id })) throw new HttpError(409, 'Такий образ уже є в цій капсулі');
      // The set is checked with this variant's new pieces: the piece it gives up may leave the set.
      if (typeof b.capsuleRev === 'number') addLookPieceToSet(db, { ...look, slots }, b.capsuleRev, str(b.replaceCapsulePiece), { lookId: look.id, variantId: variant.id, nextSlots: slots });
      assertFitsCapsule(db, slots, capsule);
    }
    setLookSlots(variant, slots, str(b.versionNote));
    const near = (other: Slots) => tooClose(db, other, slots);
    let reply = variantReply(look, variant);
    let target = targetOf(look, variant);
    if (!near(look.slots) && !variantsOf(db, look.id).some((v) => v.id !== variant.id && near(v.slots))) {
      // A variant of a hidden look never moves under a visible one: it detaches and stays hidden (disliked parent or
      // hidden capsule).
      const other = capsule && !hiddenLookIds(db).has(look.id) ? closeLook(db, capsule, slots, { lookId: look.id, variantId: variant.id }) : undefined;
      if (other && other.id !== look.id) {
        reparentVariant(db, variant, other);
        reply = { ...variantReply(other, variant), movedToLookId: other.id };
        target = targetOf(other, variant);
      } else {
        const standalone = variantToLook(db, variant);
        reply = { ...variantReply(standalone), promotedToLookId: standalone.id };
        target = standalone.id;
      }
    }
    if (ctx.autoTryOn !== false) queueNewLookRenders(db, [target]);
    queueAdvice(db, `Змінено варіант: ${variant.name}`);
    return { reply, run: true };
  });
  if (out.run) ctx.drain();
  return out.reply;
});

/** «Зробити головним»: the variant's composition becomes the look's own, the look's becomes the variant. */
on('POST', '/api/variants/:id/primary', (ctx, [id], b) => ctx.store.mutate((db) => {
  const variant = findOr404(db.variants ?? [], id, 'Варіант');
  const look = findOr404(db.looks, variant.lookId, 'Образ');
  if (typeof b.rev === 'number' && b.rev !== variant.rev) throw new HttpError(409, 'Запис уже змінено в іншому місці — оновіть сторінку', variant);
  promoteVariant(db, look, variant);
  return variantReply(look, variant);
}));

on('DELETE', '/api/variants/:id', (ctx, [id]) => ctx.store.mutate((db) => deleteVariant(db, id)));

on('PATCH', '/api/looks/:id', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db): { reply: Look | VariantReply; run: boolean } => {
    const look = findOr404(db.looks, id, 'Образ');
    bump(look, b.rev);
    pick(look, b, ['name', 'note']);
    const changed = b.slots ? setLookSlots(look, cleanSlots(b.slots), str(b.versionNote)) : false;
    const prevCapsuleId = look.capsuleId;
    if ('capsuleId' in b) {
      const dest = requireParentCapsule(db, str(b.capsuleId));
      // placeLook checks the look and each of its variants against the destination's closed set.
      placeLook(db, look, dest);
      // A move never brings a second copy of a composition into the destination capsule.
      if (look.capsuleId !== prevCapsuleId && variantsOf(db, id).some((v) => exactComposition(db, dest.id, v.slots, { lookId: id, variantId: v.id }))) {
        throw new HttpError(409, 'Такий образ уже є в цій капсулі');
      }
    } else if (changed) {
      if (typeof b.capsuleRev === 'number') addLookPieceToSet(db, look, b.capsuleRev, str(b.replaceCapsulePiece));
      assertLookFits(db, look);
    }
    if (b.keptVersion === look.version) look.keptVersion = look.version;
    if (typeof b.favorite === 'boolean') rate(look, b.favorite ? 'like' : null);
    if (!look.name) throw new HttpError(400, 'Назва не може бути порожньою');
    const movedCapsule = 'capsuleId' in b && look.capsuleId !== prevCapsuleId;
    if (changed || movedCapsule) {
      const draft = awaitingFirstAssembly(db, look);
      const ready = !draft || assembledDraft(db, look);
      // No edit makes a second copy of a look or variant of the capsule (owner, 28.11).
      if (ready && exactComposition(db, look.capsuleId ?? '', look.slots, { lookId: id })) throw new HttpError(409, 'Такий образ уже є в цій капсулі');
      // A finished draft — or a look without variants edited — within one piece of another look of its capsule
      // becomes that look's variant. A look with variants of its own stays a look.
      const foldable = draft || (!variantsOf(db, id).length && !hiddenLookIds(db).has(id));
      if (ready && foldable) {
        const capsule = db.capsules.find((other) => other.id === look.capsuleId);
        const parent = capsule && closeLook(db, capsule, look.slots, { lookId: id });
        if (parent) {
          const variant = lookToVariant(db, look, parent);
          if (ctx.autoTryOn !== false) queueNewLookRenders(db, [targetOf(parent, variant)]);
          queueAdvice(db, `Змінено образ: ${parent.name}`);
          return { reply: variantReply(parent, variant), run: true };
        }
      }
      if (changed) {
        if (ready && ctx.autoTryOn !== false) queueNewLookRenders(db, [id]);
        queueAdvice(db, `Змінено образ: ${look.name}`);
      }
    }
    return { reply: look, run: changed };
  });
  if (out.run) ctx.drain();
  return out.reply;
});

// ── «Додати реальне фото»: references for a saved look ───────────────────────
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** The stylist may read it now: refusals (allowance, budget, AI only for the owner) leave the photos saved without a review. */
function mayReview(ctx: Ctx): string | null {
  try {
    ctx.admit?.('styling');
    return null;
  } catch (e) {
    if (e instanceof HttpError && (e.status === 429 || e.status === 403)) return e.message;
    throw e;
  }
}

/**
 * One appearance, one or more photos, one request. The same request again (the same key, or the same photos for
 * the same look version after a reload) returns the same wear and never a second review.
 */
on('POST', '/api/looks/:id/wears', async (ctx, [id], b) => {
  const key = str(b.key, 80);
  if (!key) throw new HttpError(400, 'Немає ключа запиту');
  const ids = [...new Set((Array.isArray(b.photoIds) ? b.photoIds : []).filter((x): x is string => typeof x === 'string'))];
  if (!ids.length || ids.length > MAX_WEAR_PHOTOS) throw new HttpError(400, 'Додай від 1 до 6 власних фото образу');
  const refused = mayReview(ctx);
  const out = await ctx.store.mutate((db) => {
    const look = findOr404(db.looks, id, 'Образ');
    // A variant's wear is pinned to the variant's own version and picture.
    const variantId = str(b.variantId, 80) || undefined;
    const variant = variantId ? findOr404(variantsOf(db, look.id), variantId, 'Варіант') : undefined;
    const comp = variant ?? look;
    const mine = (w: Wear) => w.lookId === look.id && rowKey(w) === rowKey({ lookId: look.id, variantId });
    if (!ids.every((pid) => db.photos.some((p) => p.id === pid && p.kind === 'worn' && p.source === 'upload'))) throw new HttpError(400, 'Додай власні фото образу');
    db.wears ??= [];
    let wear = db.wears.find((w) => w.key === key);
    if (wear && !mine(wear)) throw new HttpError(409, 'Цей запит уже належить іншому образу');
    if (!wear && b.lookVersion !== undefined && b.lookVersion !== comp.version) throw new HttpError(409, 'Склад образу змінився. Переглянь його й додай фото ще раз.');
    // «Зробити головним» swaps compositions that can share a version number; the revision tells them apart.
    if (!wear && b.compRev !== undefined && Number(b.compRev) !== comp.rev) throw new HttpError(409, 'Образ щойно оновився — спробуй ще раз');
    wear ??= db.wears.find((w) => mine(w) && w.lookVersion === comp.version && sameSet(w.photoIds, ids));
    if (!wear) {
      const render = wearRender(db, look, variant);
      wear = { id: newWearId(), lookId: look.id, ...(variant ? { variantId: variant.id } : {}), lookVersion: comp.version, photoIds: ids, ...(render ? { resultId: render.id } : {}), key, createdAt: now() } satisfies Wear;
      db.wears.push(wear);
    }
    const alreadyRequested = db.jobs.some((j) => j.kind === 'wearreview' && j.wearId === wear.id);
    const job = !wear.review && !alreadyRequested && !refused ? queueWearReview(db, wear) : undefined;
    return { wear, job: job?.id };
  });
  const queued = out.job ? kept(ctx, [out.job]).length > 0 : false;
  if (queued) ctx.drain();
  return { wear: ctx.store.read().wears?.find((w) => w.id === out.wear.id) ?? out.wear, queued, note: refused ?? undefined };
});

// «Ще раз»: a review that failed is asked once more; a finished one is never repeated.
on('POST', '/api/wears/:id/review', async (ctx, [id]) => {
  const current = findOr404(ctx.store.read().wears ?? [], id, 'Образ у житті');
  if (current.review) throw new HttpError(409, 'Розбір уже є');
  if (!reviewPending(ctx.store.read(), id)) ctx.admit?.('styling');
  const job = await ctx.store.mutate((db) => {
    const wear = findOr404(db.wears ?? [], id, 'Образ у житті');
    if (reviewPending(db, wear.id)) return db.jobs.filter((j) => j.kind === 'wearreview' && j.wearId === wear.id).at(-1)!;
    ctx.admit?.('styling');
    return queueWearReview(db, wear);
  });
  ctx.drain();
  return job;
});

// «Одягну знову?»: the person's own answer; null clears it.
on('PATCH', '/api/wears/:id', (ctx, [id], b) =>
  ctx.store.mutate((db) => {
    const wear = findOr404(db.wears ?? [], id, 'Образ у житті');
    if (b.again === null) delete wear.again;
    else if (typeof b.again === 'boolean') wear.again = b.again;
    else throw new HttpError(400, 'Відповідь: так, ні або null');
    return wear;
  }),
);

// Removes a wear entry from its look while keeping the uploaded original photos in the archive.
on('DELETE', '/api/wears/:id', (ctx, [id]) =>
  ctx.store.mutate((db) => {
    const wear = findOr404(db.wears ?? [], id, 'Образ у житті');
    busyJob(db, (j) => j.kind === 'wearreview' && j.wearId === wear.id);
    dropJobs(db, (j) => j.kind === 'wearreview' && j.wearId === wear.id);
    db.wears = (db.wears ?? []).filter((w) => w.id !== wear.id);
    return { ok: true };
  }),
);

// ── Try-on queue ───────────────────────────────────────────────────────────
on('POST', '/api/jobs', async (ctx, _p, b) => {
  let created: Job | undefined;
  const job = await ctx.store.mutate((db) => {
    const look = findOr404(db.looks, str(b.lookId) ?? '', 'Образ');
    const variantId = str(b.variantId, 80) || undefined;
    const variant = variantId ? findOr404(variantsOf(db, look.id), variantId, 'Варіант') : undefined;
    const comp = variant ?? look;
    const key = rowKey({ lookId: look.id, variantId });
    const pending = db.jobs.find((j) => (j.kind ?? 'tryon') === 'tryon' && rowKey(j) === key && j.lookVersion === comp.version && (j.state === 'queued' || j.state === 'running'));
    if (pending) return pending;
    ctx.admit?.('tryon');
    ctx.admitStarter?.('starterTryon');
    const base = Array.isArray(b.basePhotoIds) ? (b.basePhotoIds as string[]) : db.profile.basePhotoIds;
    created = createJob(db, look, base, str(b.instructions) ?? '', undefined, undefined, variant);
    return created;
  });
  if (b.run) ctx.drain();
  return job;
});

on('POST', '/api/jobs/:id/retry', async (ctx, [id], b) => {
  const job = await ctx.store.mutate((db) => {
    const prev = findOr404(db.jobs, id, 'Завдання');
    if (prev.state === 'queued' || prev.state === 'running') throw new HttpError(409, 'Завдання ще виконується');
    if (prev.kind === 'intake' || prev.kind === 'analyze') {
      // A photo of a sealed or closed burst is uploaded again instead: its review may already be decided.
      const burst = findBatch(db, prev.uploadBatchId);
      if (prev.uploadBatchClosed || (prev.uploadBatchId && (!burst || burst.sealedAt || burst.status !== 'processing'))) throw new HttpError(409, 'Партію вже закрито — завантаж фото знову');
      ctx.admit?.(quotaKind(prev));
      if (prev.kind === 'intake') ctx.admitStarter?.('starterPhotos');
      const j: Job = { id: newId('J'), kind: prev.kind, inputPhotoIds: prev.inputPhotoIds, ...(prev.intakeIntent ? { intakeIntent: prev.intakeIntent } : {}), ...(prev.batch ? { batch: prev.batch } : {}), lookVersion: 0, snapshot: prev.snapshot, instructions: [prev.instructions, str(b.instructions)].filter(Boolean).join('\n'), state: 'queued', origin: 'site', retryOf: prev.id, createdAt: now(), ...(prev.kind === 'intake' && inSetup(db) ? { starter: true } : {}) };
      db.jobs.push(j);
      if (burst) {
        j.uploadBatchId = burst.id;
        burst.intakeJobIds.push(j.id);
        burst.updatedAt = now();
      }
      return j;
    }
    if (prev.kind === 'wearreview') {
      const wear = findOr404(db.wears ?? [], prev.wearId ?? '', 'Образ у житті');
      if (reviewPending(db, wear.id)) throw new HttpError(409, 'Завдання ще виконується');
      ctx.admit?.(quotaKind(prev));
      return queueWearReview(db, wear);
    }
    if (prev.kind === 'packshot') {
      ctx.admit?.(quotaKind(prev));
      // A piece that already has a picture: another one is a picture redo of the free setup.
      if (prev.itemId && db.items.find((i) => i.id === prev.itemId)?.packshotId) ctx.admitStarter?.('triageRerender');
      return packshotJob(db, { itemId: prev.itemId, needId: prev.needId }, [prev.instructions, str(b.instructions)].filter(Boolean).join('\n'), prev.id, prev.snapshot);
    }
    if (prev.suggestionId) {
      // A proposal's cover is tried again from its current pieces, while the card is still shown.
      const s = (db.suggestions ?? []).find((x) => x.id === prev.suggestionId);
      if (!s || s.status !== 'open' || !openSuggestions(db).includes(s)) throw new HttpError(409, 'Пропозицію вже закрито');
      const pending = suggestionJob(db, s.id);
      if (pending) return pending;
      if (db.profile.identity?.disabledReason) throw new HttpError(409, db.profile.identity.disabledReason);
      if (rendersPaused(db)) throw new HttpError(409, 'Немає базового фото. Додай 2–3 фото спереду в «Мій профіль» або вибери фото в Примірці.');
      const slots = suggestionSlots(db, s);
      if (typeof slots === 'string') throw new HttpError(409, slots);
      ctx.admit?.('tryon');
      ctx.admitStarter?.('starterTryon');
      const job = createSuggestionTryonJob(db, s, slots);
      job.retryOf = prev.id;
      job.instructions = str(b.instructions) ?? '';
      return job;
    }
    const look = findOr404(db.looks, prev.lookId ?? '', 'Образ');
    const variant = prev.variantId ? findOr404(variantsOf(db, look.id), prev.variantId, 'Варіант') : undefined;
    const extra = str(b.instructions);
    const instructions = [prev.instructions, extra].filter(Boolean).join('\n');
    ctx.admit?.(quotaKind(prev));
    ctx.admitStarter?.('starterTryon');
    return createJob(db, look, prev.snapshot.basePhotoIds, instructions, prev.id, prev.origin === 'import' ? undefined : prev.snapshot, variant);
  });
  if (b.run) ctx.drain();
  return job;
});

/**
 * Catalogue pictures of pieces and purchases. `force` («Перерендер» in setup and on the item) makes a new picture of
 * a piece that already has one, with the person's note; the new picture replaces the old one when it is ready and
 * the real photos stay as they are.
 */
on('POST', '/api/packshots', async (ctx, _p, b) => {
  const force = b.force === true;
  const requested = Array.isArray(b.itemIds) ? (b.itemIds as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  if (force && requested.length !== 1) throw new HttpError(400, 'Перерендер — по одній речі');
  // Completed free accounts stay gated on any packshot request.
  ctx.paywall?.();
  const out = await ctx.store.mutate((db) => {
    ctx.paywall?.();
    const pending = new Set(db.jobs.filter((j) => j.kind === 'packshot' && (j.state === 'queued' || j.state === 'running')).map((j) => j.itemId ?? j.needId));
    const itemIds = b.all ? db.items.filter((i) => i.status !== 'inactive' && !i.packshotId).map((i) => i.id) : requested;
    const needIds = b.allNeeds ? db.needs.filter((n) => n.status === 'open' && !n.conceptPhotoId).map((n) => n.id) : Array.isArray(b.needIds) ? (b.needIds as string[]) : [];
    const newItemIds = itemIds.filter((id) => !pending.has(id));
    const newNeedIds = needIds.filter((id) => !pending.has(id));
    const hasQueued = itemIds.some((id) => db.jobs.some((j) => j.kind === 'packshot' && j.itemId === id && j.state === 'queued'))
      || needIds.some((id) => db.jobs.some((j) => j.kind === 'packshot' && j.needId === id && j.state === 'queued'));
    // Admit under the lock BEFORE source validation when creating new work (or when nothing is already queued);
    // a repeat of an already-held redraw skips admission so it drains the job that was already paid for.
    const toCreate = newItemIds.length + newNeedIds.length;
    if (toCreate) {
      const redos = newItemIds.filter((id) => Boolean(db.items.find((i) => i.id === id)?.packshotId)).length;
      if (redos) {
        ctx.admitRerender?.();
        ctx.admitStarter?.('triageRerender', redos);
      }
      ctx.admit?.('packshot', toCreate);
    } else if (!hasQueued) {
      ctx.admit?.('packshot');
    }
    const jobs: Job[] = [];
    for (const id of newItemIds) {
      if (force) {
        const item = findOr404(db.items, id, 'Річ');
        if (item.status === 'inactive' || item.mergedInto) throw new HttpError(409, 'Неактуальну річ не перерендерюю');
        if (!packshotSources(db, item).length) throw new HttpError(409, 'Немає власного фото цієї речі для нового фото');
      }
      jobs.push(packshotJob(db, { itemId: id }, str(b.instructions, 400)));
    }
    for (const id of newNeedIds) jobs.push(packshotJob(db, { needId: id }, str(b.instructions)));
    return { created: jobs.length, jobIds: jobs.map((j) => j.id), hasQueued };
  });
  if (ctx.admit) {
    out.jobIds = kept(ctx, out.jobIds);
    out.created = out.jobIds.length;
  }
  // A queued picture (new or already held) starts at once unless the caller holds the queue (`run: false`).
  if (b.run !== false && (out.jobIds.length || out.hasQueued)) ctx.drain();
  return { created: out.created, jobIds: out.jobIds };
});

on('POST', '/api/analyze', async (ctx, _p, b) => {
  ctx.admit?.('styling');
  const job = await ctx.store.mutate((db) => {
    ctx.admit?.('styling');
    if (db.jobs.some((j) => j.kind === 'analyze' && (j.state === 'queued' || j.state === 'running'))) throw new HttpError(409, 'Аналізатор уже працює — зачекай на поточну підбірку');
    const asked = str(b.prompt, 600) ?? '';
    const required = (Array.isArray(b.itemIds) ? (b.itemIds as string[]) : []).slice(0, 4);
    const picked = required.map((id) => findOr404(db.items, id, 'Річ'));
    if (picked.some((i) => i.status === 'inactive')) throw new HttpError(400, 'Неактуальну річ не можна брати в образ');
    if (picked.some((i) => isBlockedEyewear(db, i.title))) throw new HttpError(400, 'Окуляри в образи не беру');
    const instructions = asked || (picked.length ? `Доповнити: ${picked.map((i) => i.title).join(', ')}` : `Тема: ${pickTheme(db)}`);
    const j: Job = { id: newId('J'), kind: 'analyze', requiredItemIds: picked.length ? required : undefined, lookVersion: 0, snapshot: { lookName: picked.length ? 'Доповнити образ' : 'Підбірка з моїх речей', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions, state: 'queued', origin: 'site', createdAt: now() };
    db.jobs.push(j);
    return j;
  });
  ctx.drain();
  return job;
});

/** Queues a try-on for every look whose current composition has no render, so every look shows the owner in what it is now. */
export const queueMissingRenders = (db: DB, lookIds?: string[]) => renderLooks(db, lookIds).filter((j) => j.state === 'queued');

on('POST', '/api/renders/missing', async (ctx) => {
  ctx.admit?.('tryon');
  // Asked by hand: open proposals get their cover too (where try-ons start by themselves), and a failed one is tried again.
  const jobs = await ctx.store.mutate((db) => {
    ctx.admit?.('tryon');
    const before = jobStates(db);
    const out = [...queueMissingRenders(db), ...queueSuggestionRenders(db, ctx.autoTryOn, undefined, { retryErrors: true }).filter((j) => j.state === 'queued')];
    admitNewTryons(ctx, db, before);
    return out;
  });
  ctx.drain();
  return { queued: kept(ctx, jobs.map((j) => j.id)).length };
});

on('POST', '/api/runner/run', (ctx) => {
  ctx.drain();
  return { started: true };
});

const REASON_TEXT: Record<ReworkReason, string> = { face: 'обличчя не схоже', proportions: 'змінені пропорції тіла', garment: 'річ відтворена неточно', background: 'фон або кадр не за стандартом', other: 'інше' };

on('POST', '/api/results/:id/review', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    const r = findOr404(db.results, id, 'Результат');
    const decision = str(b.decision);
    if (decision === 'accepted') {
      r.review = 'accepted';
      r.reviewReason = undefined;
    } else if (decision === 'rework') {
      const reason = str(b.reason) as ReworkReason;
      if (!REWORK_REASONS.includes(reason)) throw new HttpError(400, 'Вкажи причину переробки');
      r.review = 'rework';
      r.reviewReason = reason;
      // «Це я? — Ні»: a face the owner rejected never shows on the site again; the file stays in local history.
      if (reason === 'face') r.hiddenAt = now();
    } else if (decision === 'pending') {
      r.review = 'pending';
    } else throw new HttpError(400, 'Невідоме рішення');
    r.reviewNote = str(b.note);
    r.reviewedAt = now();
    let retry: Job | undefined;
    // A rejected face is not re-run with the same references (owner rule); a new picture is the owner's call.
    if (r.review === 'rework' && r.reviewReason !== 'face') {
      // A new attempt is AI work: Capsula Pro after the free setup, one of its six try-ons during it.
      ctx.paywall?.();
      ctx.admitStarter?.('starterTryon');
      const prev = findOr404(db.jobs, r.jobId, 'Завдання');
      const look = findOr404(db.looks, prev.lookId ?? '', 'Образ');
      const variant = prev.variantId ? findOr404(variantsOf(db, look.id), prev.variantId, 'Варіант') : undefined;
      const fix = `Переробити: ${REASON_TEXT[r.reviewReason!]}${r.reviewNote ? ` — ${r.reviewNote}` : ''}.`;
      const base = prev.origin === 'import' || !prev.snapshot.basePhotoIds.length ? db.profile.basePhotoIds : prev.snapshot.basePhotoIds;
      retry = createJob(db, look, base, [prev.origin === 'import' ? '' : prev.instructions, fix].filter(Boolean).join('\n'), prev.id, prev.origin === 'import' || !prev.snapshot.slots.length ? undefined : prev.snapshot, variant);
    }
    return { result: r, retry };
  });
  // Accounts: a rework beyond the month's try-ons is recorded without a new attempt.
  if (out.retry && !kept(ctx, [out.retry.id]).length) out.retry = undefined;
  if (out.retry && b.run) ctx.drain();
  return out;
});

on('PATCH', '/api/results/:id', (ctx, [id], b) =>
  ctx.store.mutate((db) => {
    const r = findOr404(db.results, id, 'Результат');
    if (typeof b.favorite === 'boolean') r.favorite = b.favorite;
    if ('note' in b) r.note = str(b.note);
    return r;
  }),
);

on('POST', '/api/comparisons', (ctx, _p, b) =>
  ctx.store.mutate((db) => {
    const a = findOr404(db.results, str(b.resultA) ?? '', 'Результат A');
    const c = findOr404(db.results, str(b.resultB) ?? '', 'Результат B');
    if (a.id === c.id) throw new HttpError(400, 'Вибери два різні результати');
    const cmp = { id: newId('X'), resultA: a.id, resultB: c.id, note: str(b.note), favorite: Boolean(b.favorite), createdAt: now() };
    db.comparisons.push(cmp);
    return cmp;
  }),
);

on('PATCH', '/api/comparisons/:id', (ctx, [id], b) =>
  ctx.store.mutate((db) => {
    const c = findOr404(db.comparisons, id, 'Порівняння');
    if ('note' in b) c.note = str(b.note);
    if (typeof b.favorite === 'boolean') c.favorite = b.favorite;
    return c;
  }),
);

// ── Shopping ───────────────────────────────────────────────────────────────
on('POST', '/api/needs', async (ctx, _p, b) => {
  const out = await ctx.store.mutate((db) => {
    const category = str(b.category) as Item['category'];
    if (!CATEGORIES.includes(category)) throw new HttpError(400, 'Вибери категорію');
    const at = now();
    const need: Need = { id: newId('N'), rev: 1, title: str(b.title, 200) || 'Нова потреба', category, priority: b.priority === 'core' ? ('core' as const) : ('optional' as const), description: str(b.description) ?? '', why: str(b.why) ?? '', fitCheck: str(b.fitCheck) ?? '', status: 'open' as const, origin: 'owner' as const, createdAt: at, updatedAt: at };
    // A purchase can be for a capsule («Для капсули: …», owner 19.11).
    const forCapsule = str(b.forCapsule);
    if (forCapsule) need.forCapsule = requireParentCapsule(db, forCapsule).id;
    db.needs.push(need);
    queueMissingNeedPackshots(db, [need.id]);
    return need;
  });
  ctx.drain();
  return out;
});

on('PATCH', '/api/needs/:id', (ctx, [id], b) =>
  ctx.store.mutate((db) => {
    const need = findOr404(db.needs, id, 'Потреба');
    bump(need, b.rev);
    pick(need, b, ['title', 'description', 'why', 'fitCheck']);
    // Cleared texts stay empty strings: prompts and the shopping list read them as text.
    for (const f of ['description', 'why', 'fitCheck'] as const) need[f] ??= '';
    if (!need.title) throw new HttpError(400, 'Назва не може бути порожньою');
    if (b.priority === 'core' || b.priority === 'optional') need.priority = b.priority;
    if (b.status === 'open' || b.status === 'covered') need.status = b.status;
    return need;
  }),
);

// «Знайти»: search the shops (the owner's place and stores, then the owner's brands) for this recommendation.
on('POST', '/api/needs/:id/search', async (ctx, [id], b) => {
  ctx.admit?.('styling');
  const job = await ctx.store.mutate((db) => {
    const need = findOr404(db.needs, id, 'Потреба');
    if (need.status !== 'open') throw new HttpError(409, 'Ця покупка вже закрита');
    if (db.jobs.some((j) => j.kind === 'shopsearch' && j.needId === id && (j.state === 'queued' || j.state === 'running'))) throw new HttpError(409, 'Пошук уже йде');
    ctx.admit?.('styling');
    const j: Job = { id: newId('J'), kind: 'shopsearch', needId: id, lookVersion: 0, snapshot: { lookName: need.title, slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: str(b.instructions, 400) ?? '', state: 'queued', origin: 'site', createdAt: now() };
    db.jobs.push(j);
    return j;
  });
  ctx.drain();
  return job;
});

// "Вже маю": the owner's own item is what the recommendation asked for.
on('POST', '/api/needs/:id/cover', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    let itemId = str(b.itemId) ?? '';
    if (b.newItem !== undefined) {
      if (itemId || !b.newItem || typeof b.newItem !== 'object' || Array.isArray(b.newItem)) throw new HttpError(400, 'Вибери наявну або додай нову річ');
      const fields = b.newItem as Body;
      const need = findOr404(db.needs, id, 'Потреба');
      if (need.status !== 'open') throw new HttpError(409, `«${need.title}» уже закрито`);
      if (!str(fields.title, 200)) throw new HttpError(400, 'Назва не може бути порожньою');
      const photoId = str(fields.photoId);
      if (photoId) {
        const photo = findOr404(db.photos, photoId, 'Фото');
        if (photo.kind !== 'item' || photo.source !== 'upload' || photo.inspiration || photo.referenceRole) throw new HttpError(400, 'Додай власне фото речі');
      }
      const item = manualItem(need.category, fields, photoId ? [photoId] : []);
      db.items.push(item);
      itemId = item.id;
    }
    const res = coverNeed(db, id, itemId, ctx.autoTryOn);
    if (b.newItem) queueMissingItemPackshots(db, [itemId]);
    retireReplaced(db, res.need, b.retire);
    queueAdvice(db, `Вже маю: ${res.need.title}`);
    return res;
  });
  ctx.drain();
  return { looks: out.looks.length, queued: out.renders.filter((j) => j.state === 'queued').length, waiting: out.renders.filter((j) => j.state === 'needs_data').length };
});

on('POST', '/api/needs/:id/uncover', async (ctx, [id]) => {
  const out = await ctx.store.mutate((db) => {
    const res = uncoverNeed(db, id, ctx.autoTryOn);
    queueAdvice(db, `Повернуто в покупки: ${res.need.title}`);
    return res;
  });
  ctx.drain();
  return { looks: out.looks.length, queued: out.renders.filter((j) => j.state === 'queued').length, waiting: out.renders.filter((j) => j.state === 'needs_data').length };
});

const PRODUCT_FIELDS = ['store', 'brand', 'model', 'sku', 'url', 'composition', 'fit', 'currency', 'recommendedSize', 'sizeBasis', 'checkedAt', 'sources'] as const;

function productNumbers(target: Record<string, unknown>, b: Body) {
  if ('price' in b) target.price = b.price === '' || b.price === null ? null : Number(String(b.price).replace(',', '.'));
  if (typeof target.price === 'number' && !Number.isFinite(target.price)) throw new HttpError(400, 'Ціна має бути числом');
  for (const k of ['onlineAvailability', 'towerAvailability'] as const) if (typeof b[k] === 'string') target[k] = b[k];
  if (target.url && !/^https?:\/\//.test(String(target.url))) throw new HttpError(400, 'URL має починатися з http(s)://');
}

on('POST', '/api/products', (ctx, _p, b) =>
  ctx.store.mutate((db) => {
    const need = findOr404(db.needs, str(b.needId) ?? '', 'Потреба');
    const at = now();
    const p = { id: newId('S'), rev: 1, needId: need.id, store: '', brand: '', model: '', onlineAvailability: 'unknown' as const, towerAvailability: 'unknown' as const, status: 'option' as const, createdAt: at, updatedAt: at };
    pick(p, b, [...PRODUCT_FIELDS] as never);
    productNumbers(p as unknown as Record<string, unknown>, b);
    if (!p.store || !p.model) throw new HttpError(400, 'Потрібні магазин і модель');
    db.products.push(p);
    return p;
  }),
);

on('PATCH', '/api/products/:id', (ctx, [id], b) =>
  ctx.store.mutate((db) => {
    const p = findOr404(db.products, id, 'Товар');
    bump(p, b.rev);
    pick(p, b, [...PRODUCT_FIELDS] as never);
    productNumbers(p as unknown as Record<string, unknown>, b);
    if (b.status === 'option' || b.status === 'chosen') p.status = b.status;
    return p;
  }),
);

on('POST', '/api/products/:id/purchase', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    const p = findOr404(db.products, id, 'Товар');
    if (p.status === 'purchased') throw new HttpError(409, 'Товар уже позначено купленим');
    const need = findOr404(db.needs, p.needId, 'Потреба');
    if (need.status !== 'open') throw new HttpError(409, `«${need.title}» уже закрито`);
    const at = now();
    const ownPhoto = str(b.photoId);
    const photos = [p.photoId, ownPhoto].filter((x): x is string => Boolean(x) && db.photos.some((ph) => ph.id === x && ph.kind !== 'worn'));
    const item: Item = {
      id: newId('W'),
      rev: 1,
      category: need.category,
      title: `${p.brand} ${p.model}`.trim() || need.title,
      brand: p.brand || undefined,
      model: p.model || undefined,
      composition: p.composition,
      fit: p.fit,
      size: str(b.size, 40),
      status: 'confirmed',
      photoIds: photos,
      origin: 'purchase',
      purchasedFromProduct: p.id,
      confirmedFact: 'Куплено власником; фізична посадка не перевірена сайтом.',
      history: [{ at, action: 'purchased', note: `${p.store}${p.sku ? ` · ${p.sku}` : ''}` }],
      createdAt: at,
      updatedAt: at,
    };
    db.items.push(item);
    p.status = 'purchased';
    p.purchasedItemId = item.id;
    bump(p, undefined);
    need.status = 'covered';
    need.coveredByItem = item.id;
    // Every shop option of the bought need leaves the looks too, not only the one bought.
    const options = new Set(db.products.filter((x) => x.needId === need.id && (x.status !== 'purchased' || x.id === p.id)).map((x) => x.id));
    const capsules: string[] = [];
    const looks = replaceRefs(db, (r) => (r.kind === 'need' && r.id === need.id) || (r.kind === 'product' && options.has(r.id)) || (r.kind === 'item' && r.id === need.replaces), { kind: 'item', id: item.id }, `Куплено: ${item.title}`, undefined, undefined, capsules);
    markCovered(need, looks);
    if (capsules.length) need.coveredCapsuleIds = [...new Set(capsules)];
    else delete need.coveredCapsuleIds;
    bump(need, undefined);
    retireReplaced(db, need, b.retire);
    queueMissingItemPackshots(db, [item.id]);
    const renders = queueChangedLookRenders(db, looks, ctx.autoTryOn);
    queueAdvice(db, `Куплено: ${item.title}`);
    return { item, renders };
  });
  ctx.drain();
  return out.item;
});

// ── Profile & settings ─────────────────────────────────────────────────────
on('PATCH', '/api/profile', (ctx, _p, b) =>
  ctx.store.mutate((db) => {
    const prof = db.profile;
    bump(prof, b.rev);
    if (b.measurements && typeof b.measurements === 'object') {
      for (const k of MEASURE_KEYS) {
        const m = (b.measurements as Record<string, { value: unknown; date?: string }>)[k];
        if (!m) continue;
        const v = m.value === '' || m.value === null || m.value === undefined ? null : Number(String(m.value).replace(',', '.'));
        if (v !== null && (!Number.isFinite(v) || v <= 0 || v > 300)) throw new HttpError(400, `Неправильне значення: ${MEASURE_UK[k]}`);
        // The date says when it was measured: an unchanged value keeps its date.
        const prev = prof.measurements[k];
        prof.measurements[k] = { value: v, date: v === null ? undefined : prev.value === v && prev.date ? prev.date : (str(m.date, 10) ?? now().slice(0, 10)) };
      }
    }
    if (Array.isArray(b.knownSizes)) {
      prof.knownSizes = (b.knownSizes as Record<string, unknown>[])
        .filter((s) => s && str(s.brand) && str(s.size) && CATEGORIES.includes(s.category as never))
        .map((s) => ({ id: str(s.id) || newId('K'), brand: str(s.brand, 80)!, category: s.category as Item['category'], size: str(s.size, 40)!, note: str(s.note) }));
    }
    if ('shoeSizeEu' in b) {
      const size = str(b.shoeSizeEu, 16);
      if (size && !/^\d{2}(?:[.,]\d{1,2}| ?[½⅓⅔]| [12]\/3)?$/.test(size)) throw new HttpError(400, 'Вкажи розмір взуття у форматі EU');
      if (size) prof.shoeSizeEu = size;
      else delete prof.shoeSizeEu;
    }
    // «Магазини» (Profile): the place to search, my stores and my brands — short, de-duplicated lists.
    const list = (v: unknown[]) => [...new Set(v.map((x) => str(x, 60)).filter((x): x is string => Boolean(x)))].slice(0, 30);
    if (Array.isArray(b.brands)) prof.brands = list(b.brands);
    if (Array.isArray(b.stores)) prof.stores = list(b.stores);
    if (typeof b.location === 'string') prof.location = str(b.location, 120) ?? '';
    // «Моє місце»: only a rounded position (≈ 1 km) is kept; null forgets it.
    if (b.coords === null) delete prof.coords;
    else if (b.coords && typeof b.coords === 'object') {
      const c = b.coords as { lat?: unknown; lon?: unknown };
      const lat = Number(c.lat);
      const lon = Number(c.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new HttpError(400, 'Неправильне місце');
      prof.coords = { lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100, at: now() };
    }
    if (b.radiusKm === null) delete prof.radiusKm;
    else if (b.radiusKm !== undefined) {
      const r = Number(b.radiusKm);
      if (!Number.isFinite(r) || r < 0 || r > 1000) throw new HttpError(400, 'Неправильна відстань');
      prof.radiusKm = Math.round(r);
    }
    if (b.preferences && typeof b.preferences === 'object') {
      const pr = b.preferences as Record<string, unknown>;
      for (const k of ['comfort', 'materials', 'fit', 'branding'] as const) if (typeof pr[k] === 'string') prof.preferences[k] = str(pr[k])!;
    }
    if (Array.isArray(b.basePhotoIds)) prof.basePhotoIds = (b.basePhotoIds as string[]).filter((id) => db.photos.some((p) => p.id === id && p.kind !== 'worn' && !p.archivedAt));
    // First sign-in and «Побажання»: language, what to dress the person in, the consent, the hemisphere.
    if (b.language !== undefined) {
      if (!LANGUAGES.includes(b.language as never)) throw new HttpError(400, 'Невідома мова');
      prof.language = b.language as Language;
    }
    if (b.wardrobeFocus !== undefined) {
      if (!WARDROBE_FOCUS.includes(b.wardrobeFocus as never)) throw new HttpError(400, 'Невідомий гардероб');
      prof.wardrobeFocus = b.wardrobeFocus as WardrobeFocus;
    }
    if (b.consent === true && !prof.consentAt) prof.consentAt = now();
    if (b.hemisphere === 'north' || b.hemisphere === 'south') prof.hemisphere = b.hemisphere;
    if (typeof b.allowEyewear === 'boolean') {
      prof.allowEyewear = b.allowEyewear;
      if (prof.identity) prof.identity.noGlasses = !b.allowEyewear;
    }
    // «Крій» / «Уникати крою»: the owner's own choice; null forgets it.
    if (b.fitProfile === null) delete prof.fitProfile;
    else if (b.fitProfile !== undefined) {
      if (typeof b.fitProfile !== 'object' || Array.isArray(b.fitProfile)) throw new HttpError(400, 'Невідомий крій');
      const raw = b.fitProfile as Body;
      // A malformed list is refused, never silently read as «no cuts».
      const cuts = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string' && FIT_TYPES.includes(x as FitType)));
      if (!cuts(raw.preferred) || !cuts(raw.avoid) || (raw.bodySummary !== undefined && typeof raw.bodySummary !== 'string')) throw new HttpError(400, 'Некоректний формат крою');
      const fit = cleanFit(raw.preferred ?? prof.fitProfile?.preferred, raw.avoid ?? prof.fitProfile?.avoid);
      const bodySummary = raw.bodySummary !== undefined ? String(raw.bodySummary).trim().slice(0, 240) : prof.fitProfile?.bodySummary;
      prof.fitProfile = { ...fit, ...(bodySummary ? { bodySummary } : {}), source: 'owner', updatedAt: now() };
    }
    return prof;
  }),
);

// «Визначити по фігурі»: the figure on a full-length photo (or the body crop) decides the cuts; without one, the measurements do.
on('POST', '/api/profile/analyze-fit', async (ctx) => {
  if (fitPhotoPath(ctx.store.read())) {
    ctx.admit?.('styling');
    const job = await ctx.store.mutate((db) => {
      ctx.admit?.('styling');
      return queueFitAnalysis(db);
    });
    ctx.drain();
    return { job };
  }
  const profile = await ctx.store.mutate((db) => {
    const fit = suggestFitFromMeasurements(db.profile);
    if (!fit) throw new HttpError(400, 'Додай фото на повний зріст або мірки грудей і талії');
    db.profile.fitProfile = fit;
    db.profile.rev += 1;
    return db.profile;
  });
  return { profile };
});

function isProtectedIdentityPhoto(db: DB, photo: Photo) {
  const identity = db.profile.identity;
  return Boolean(identity && (identity.sourcePhotoId === photo.id || identity.original.path === photo.path
    || identity.bodyOriginal?.path === photo.path || identity.hair?.sourcePhotoId === photo.id || identity.hair?.original.path === photo.path));
}

function assertEditablePhoto(photo: Photo) {
  if (photo.kind === 'worn' || photo.source === 'generated' || photo.inspiration) throw new HttpError(409, 'Цю дію можна виконати лише з власним оригіналом поза фото образу');
}

on('PATCH', '/api/photos/:id', async (ctx, [id], b) => {
  let queued = false;
  const photo = await ctx.store.mutate((db) => {
    const p = findOr404(db.photos, id, 'Фото');
    if ('meetsStandard' in b) p.meetsStandard = b.meetsStandard === null ? null : Boolean(b.meetsStandard);
    if ('note' in b) p.note = str(b.note);
    if (b.role !== undefined) {
      assertEditablePhoto(p);
      const role = b.role;
      if (role !== 'face' && role !== 'base' && role !== 'item' && role !== 'label') throw new HttpError(400, 'Невідома роль фото');
      if ((role === 'item' || role === 'label') && isProtectedIdentityPhoto(db, p)) throw new HttpError(409, 'Фото використовується як опора зовнішності');
      p.kind = role === 'face' ? 'base' : role;
      if (role === 'face') p.referenceRole = 'face';
      else delete p.referenceRole;
      if (p.kind === 'base') {
        delete p.archivedAt;
        selectBasePhoto(db, id);
      } else {
        removeBasePhoto(db, id);
      }
    }
    if (typeof b.detachItemId === 'string') {
      const item = findOr404(db.items, b.detachItemId, 'Річ');
      if (item.photoIds.includes(id)) {
        item.photoIds = item.photoIds.filter((photoId) => photoId !== id);
        clearDetachedCrop(db, item);
        bump(item, undefined);
        history(item, 'photo_removed', p.originalName);
      }
    }
    if (typeof b.attachItemId === 'string') {
      assertEditablePhoto(p);
      const item = findOr404(db.items, b.attachItemId, 'Річ');
      delete p.archivedAt;
      const attached = attachItemPhoto(item, p);
      if (attached) clearStaleCrop(item, p);
      // Behind the paywall (a setup closed or left early) the attachment saves with no AI work behind it: no
      // picture, no woken or replacement try-on, no proposal cover.
      const noAI = Boolean(ctx.paywallRequired?.(db));
      if (!noAI) queued = queueMissingItemPackshots(db, [item.id]) > 0;
      if (!noAI && attached && p.source !== 'generated') {
        queued = resumeWaitingTryonsForRef(db, 'item', item.id, resumeOk(ctx)).length > 0 || queued;
        queued = wakeSuggestionRenders(db, ctx.autoTryOn, { kind: 'item', id: item.id }).length > 0 || queued;
      }
    }
    if (b.archived === true) {
      if (isProtectedIdentityPhoto(db, p)) throw new HttpError(409, 'Фото використовується як опора зовнішності');
      if (db.wears?.some((wear) => wear.photoIds.includes(id))
        || db.items.some((item) => item.status !== 'inactive' && !item.mergedInto && (item.photoIds.includes(id) || item.packshotId === id))) {
        throw new HttpError(409, 'Фото використовується в гардеробі або в образі');
      }
      p.archivedAt ??= now();
      removeBasePhoto(db, id);
    }
    if (b.archived === false) delete p.archivedAt;
    return p;
  });
  if (queued) ctx.drain();
  return photo;
});

on('POST', '/api/photos/:id/reanalyze', async (ctx, [id], b) => {
  const job = await ctx.store.mutate((db) => {
    const photo = findOr404(db.photos, id, 'Фото');
    assertEditablePhoto(photo);
    if (db.jobs.some((j) => j.kind === 'intake' && j.inputPhotoIds?.includes(id) && (j.state === 'queued' || j.state === 'running'))) {
      throw new HttpError(409, 'Фото ще в обробці');
    }
    const intent = parseIntakeIntent(b.intent);
    // Checked before anything changes: behind the paywall, or with the setup's photos used up, the photo stays
    // archived and no recognition is queued (402).
    ctx.admitUpload?.(inSetup(db));
    ctx.admit?.('intake');
    delete photo.archivedAt;
    return intakeJob(db, photo, intent, str(b.note) ?? '');
  });
  if (ctx.admit && !kept(ctx, [job.id]).length) throw paywallOrQuota(ctx);
  ctx.drain();
  return job;
});

on('PATCH', '/api/settings', (ctx, _p, b) =>
  ctx.store.mutate((db) => {
    const s = db.settings;
    if (str(b.codexModel)) s.codexModel = str(b.codexModel, 80)!;
    if (['low', 'medium', 'high', 'xhigh'].includes(b.reasoningEffort as string)) s.reasoningEffort = b.reasoningEffort as typeof s.reasoningEffort;
    if ('tailscaleLogin' in b) s.tailscaleLogin = str(b.tailscaleLogin, 200) ?? '';
    return s;
  }),
);

// ── Delete endpoints ───────────────────────────────────────────────────────
on('DELETE', '/api/capsules/:id', (ctx, [id]) => ctx.store.mutate((db) => deleteCapsule(db, id)));

// «Капсули для тебе»: a capsule started from a catalogue style, its brief in the person's language and wardrobe.
on('POST', '/api/capsules/from-style', (ctx, _p, b) =>
  ctx.store.mutate((db) => {
    const style = STYLE_CATALOGUE.find((s) => s.id === str(b.styleId));
    if (!style) throw new HttpError(404, 'Стиль не знайдено');
    if (db.capsules.some((c) => c.name === style.name && !c.redirectCapsuleIds)) throw new HttpError(409, 'Така капсула вже є');
    const at = now();
    const capsule: Capsule = {
      id: newId('C'), rev: 1, kind: 'capsule', name: style.name, season: style.season, periods: [...style.periods],
      description: styleBrief(style, db.profile.wardrobeFocus, db.profile.language === 'en' ? 'en' : 'uk'),
      situations: [], favorite: false, lookIds: [], origin: 'owner', sourceNote: `Каталог стилів: ${style.id}`, createdAt: at, updatedAt: at,
    };
    db.capsules.push(capsule);
    return capsule;
  }),
);
on('DELETE', '/api/looks/:id', (ctx, [id]) => ctx.store.mutate((db) => deleteLook(db, id)));
on('DELETE', '/api/items/:id', async (ctx, [id]) => {
  await ctx.store.mutate((db) => {
    const changed = dropReplacementsFor(db, id);
    changed.push(...deleteItem(db, id));
    queueChangedLookRenders(db, changed, ctx.autoTryOn);
    queueAdvice(db, 'Видалено річ');
  });
  ctx.drain();
});

// «Ні» on «варто замінити»: the owner keeps and likes the item.
on('POST', '/api/items/:id/keep', async (ctx, [id]) => {
  const out = await ctx.store.mutate((db) => {
    const item = findOr404(db.items, id, 'Річ');
    queueChangedLookRenders(db, keepItem(db, item), ctx.autoTryOn);
    queueAdvice(db, `Власник залишає річ: ${item.title}`);
    return item;
  });
  ctx.drain();
  return out;
});

on('DELETE', '/api/results/:id', (ctx, [id]) =>
  ctx.store.mutate((db) => {
    const r = findOr404(db.results, id, 'Результат');
    db.comparisons = db.comparisons.filter((c) => c.resultA !== id && c.resultB !== id);
    for (const j of db.jobs) if (j.resultId === id) delete j.resultId;
    db.results = db.results.filter((x) => x.id !== r.id);
    unpinRenders(db);
  }),
);

on('DELETE', '/api/photos/:id', (ctx, [id]) =>
  ctx.store.mutate((db) => {
    const p = findOr404(db.photos, id, 'Фото');
    if (p.kind === 'source') throw new HttpError(409, 'Оригінали з чату не видаляються');
    if (p.preserveAsReference) throw new HttpError(409, 'Оригінал збережено як референс. Його можна прибрати з базових фото або речі, але не видалити з архіву.');
    if (db.jobs.some((j) => j.inputPhotoIds?.includes(id) && (j.state === 'queued' || j.state === 'running'))) throw new HttpError(409, 'Фото ще в обробці');
    for (const i of db.items) {
      if (i.photoIds.includes(id)) i.photoIds = i.photoIds.filter((x) => x !== id);
      clearDetachedCrop(db, i);
      if (i.packshotId === id) delete i.packshotId;
    }
    for (const n of db.needs) if (n.conceptPhotoId === id) delete n.conceptPhotoId;
    for (const pr of db.products) if (pr.photoId === id) delete pr.photoId;
    db.profile.basePhotoIds = db.profile.basePhotoIds.filter((x) => x !== id);
    dropJobs(db, (j) => Boolean(j.inputPhotoIds?.includes(id)) || j.photoId === id || j.snapshot.basePhotoIds.includes(id));
    db.photos = db.photos.filter((x) => x.id !== id);
  }),
);

// «Скасувати покупку»: a wrong «Куплено» tap is undone — the variant returns, the item leaves, the looks get the purchase back.
on('POST', '/api/products/:id/unpurchase', async (ctx, [id]) => {
  const out = await ctx.store.mutate((db) => {
    const p = findOr404(db.products, id, 'Товар');
    if (p.status !== 'purchased') throw new HttpError(409, 'Товар не позначено купленим');
    const item = db.items.find((i) => i.id === p.purchasedItemId);
    p.status = 'option';
    delete p.purchasedItemId;
    bump(p, undefined);
    const changed: TargetIn[] = [];
    if (item?.mergedFrom?.length) {
      // A merged item can also represent an independently owned piece or another purchase.
      const need = db.needs.find((n) => n.id === p.needId && n.coveredByItem === item.id && n.status === 'covered');
      if (need && !db.products.some((other) => other.needId === need.id && other.status === 'purchased')) changed.push(...uncoverNeed(db, need.id, false).looks);
      if (item.purchasedFromProduct === p.id) {
        const remaining = db.products.find((other) => other.purchasedItemId === item.id && other.status === 'purchased');
        if (remaining) item.purchasedFromProduct = remaining.id;
        else delete item.purchasedFromProduct;
        bump(item, undefined);
      }
    } else if (item) changed.push(...deleteItem(db, item.id));
    queueChangedLookRenders(db, changed, ctx.autoTryOn);
    queueAdvice(db, `Скасовано покупку: ${p.model}`);
    return p;
  });
  ctx.drain();
  return out;
});

// ── Identity setup & step-by-step onboarding (human-in-the-loop) ───────────
on('POST', '/api/identity/prepare', async (ctx, _p, b) => {
  ctx.admit?.('tryon');
  ctx.admitStarter?.('identity');
  const job = await ctx.store.mutate((db) => {
    // Rechecked under the lock; the account's write charges the attempt (first or redo) with a receipt.
    ctx.admit?.('tryon');
    ctx.admitStarter?.('identity');
    return queueIdentityPrep(db, {
      facePhotoId: str(b.facePhotoId) ?? '',
      bodyPhotoId: str(b.bodyPhotoId) ?? '',
      noGlasses: typeof b.noGlasses === 'boolean' ? b.noGlasses : undefined,
      hairstyle: str(b.hairstyle, 200),
      instructions: str(b.instructions, 400),
    });
  });
  if (!kept(ctx, [job.id]).length) throw paywallOrQuota(ctx);
  ctx.drain();
  return job;
});

on('POST', '/api/identity/approve', (ctx) =>
  ctx.store.mutate((db) => approveIdentityDraft(db, ctx.projectRoot, ctx.store.dataDir)),
);

on('DELETE', '/api/identity/draft', (ctx) =>
  ctx.store.mutate((db) => {
    if (db.onboarding) delete db.onboarding.identityDraft;
    return { ok: true };
  }),
);

on('POST', '/api/onboarding/plan-capsules', async (ctx, _p, b) => {
  ctx.admit?.('styling');
  const job = await ctx.store.mutate((db) => {
    ctx.admit?.('styling');
    return queueCapsulePlan(db, str(b.prompt, 800) ?? '');
  });
  ctx.drain();
  return job;
});

on('POST', '/api/onboarding/approve-capsules', (ctx, _p, b) =>
  ctx.store.mutate((db) => approveCapsules(db, Array.isArray(b.capsules) ? (b.capsules as never) : [])),
);

on('POST', '/api/onboarding/match-capsules', async (ctx, _p, b) => {
  ctx.admit?.('styling');
  const capsuleIds = Array.isArray(b.capsuleIds) ? (b.capsuleIds as string[]).filter((x) => typeof x === 'string') : undefined;
  const job = await ctx.store.mutate((db) => {
    ctx.admit?.('styling');
    return queueCapsuleMatch(db, capsuleIds);
  });
  ctx.drain();
  return job;
});

on('POST', '/api/onboarding/approve-sets', async (ctx, _p, b) => {
  // The purchases get pictures (AI work): after the free setup a `free` account needs Capsula Pro.
  ctx.paywall?.();
  const out = await ctx.store.mutate((db) => {
    ctx.paywall?.();
    const res = approveSets(db, Array.isArray(b.sets) ? (b.sets as ApprovedSetInput[]) : []);
    queueMissingNeedPackshots(db, res.needIds);
    return res;
  });
  ctx.drain();
  return out;
});

// Step 4 (29.11): 2–3 capsules proposed from the person's own confirmed pieces, with an optional short style note.
on('POST', '/api/onboarding/bootstrap-capsules', async (ctx, _p, b) => {
  ctx.admit?.('styling');
  ctx.admitStarter?.('capsuleBootstrap');
  const job = await ctx.store.mutate((db) => {
    // Rechecked under the lock; the account's write charges the proposal with a receipt.
    ctx.admit?.('styling');
    ctx.admitStarter?.('capsuleBootstrap');
    return queueCapsuleBootstrap(db, str(b.note, 300));
  });
  if (!kept(ctx, [job.id]).length) throw paywallOrQuota(ctx);
  ctx.drain();
  return job;
});

// «Затвердити капсули»: capsules, closed sets and purchases at once; the purchases get pictures and the starter
// activation (first looks, their try-ons and ratings) starts by itself.
on('POST', '/api/onboarding/approve-bootstrap', async (ctx, _p, b) => {
  // The starter activation is AI work: after the free setup a `free` account needs Capsula Pro for it too.
  ctx.admit?.('styling');
  const out = await ctx.store.mutate((db) => {
    ctx.admit?.('styling');
    const res = approveBootstrapCapsules(db, Array.isArray(b.capsules) ? (b.capsules as BootstrapApproval[]) : []);
    queueMissingNeedPackshots(db, res.needIds);
    return { capsuleIds: res.capsuleIds, needIds: res.needIds, needsCreated: res.needsCreated, jobId: res.job.id };
  });
  ctx.drain();
  return out;
});

on('PATCH', '/api/onboarding', async (ctx, _p, b) => {
  const out = await ctx.store.mutate((db) => {
    db.onboarding ??= {};
    // Four steps since 29.11; a step 5 from the older five-step setup is its last step.
    if (typeof b.step === 'number' && [1, 2, 3, 4, 5].includes(b.step)) db.onboarding.step = Math.min(b.step, 4) as 1 | 2 | 3 | 4;
    let closed = false;
    if (b.complete === true && !db.onboarding.completedAt && starterActivationPending(db)) {
      // The starter activation finishes first: its try-ons belong to the free setup. Once the first looks are
      // composed and one try-on is in, the person may go in early; the runner closes the setup when the rest settles.
      // Already in early (a repeat, even after a «Ні» hid the only ready try-on): the same answer again, never a 409.
      if (!db.onboarding.earlyExitedAt && !canEnterWardrobeEarly(db)) throw new HttpError(409, 'Перші образи ще готуються — зачекай');
      db.onboarding.earlyExitedAt ??= now();
      return { state: { ...publicOnboarding(db.onboarding), backgroundFinishing: true }, closed };
    }
    if (b.complete === true) {
      db.onboarding.completedAt ??= now();
      closed = true;
    }
    if (b.complete === false) {
      // A `free` account's free setup closes for good: once the wardrobe or the ledger says it closed or was left
      // early, a reset is refused (402), so it never erases the only record of the close (a failed ledger write).
      if (ctx.paywallRequired?.(db)) throw paywallError();
      delete db.onboarding.completedAt;
    }
    return { state: db.onboarding, closed };
  });
  // A `free` account's free setup ends here: new uploads and AI work ask for Capsula Pro from now on. The wardrobe
  // already holds completedAt, so a failure here still answers 402 (fail-closed) and the next read heals the ledger.
  if (out.closed) ctx.completeOnboarding?.();
  else if (out.state.completedAt) ctx.reconcileOnboarding?.();
  return publicOnboarding(out.state);
});

// «Нові» (owner, 19.11): one search for new looks — the owner's words, a capsule and picked pieces are optional.
on('POST', '/api/discover', async (ctx, _p, b) => {
  ctx.admit?.('styling');
  const job = await ctx.store.mutate((db) => {
    ctx.admit?.('styling');
    return queueDiscover(db, { prompt: str(b.prompt, 400), capsuleId: str(b.capsuleId), itemIds: Array.isArray(b.itemIds) ? (b.itemIds as string[]) : [] });
  });
  if (ctx.admit && !kept(ctx, [job.id]).length) throw paywallOrQuota(ctx);
  ctx.drain();
  return job;
});

// «Магазини» (owner, 19.11): one web search for the shops whose nearest store is not known yet.
on('POST', '/api/stores/find', async (ctx) => {
  ctx.admit?.('styling');
  const job = await ctx.store.mutate((db) => {
    ctx.admit?.('styling');
    return queueStoreFind(db);
  });
  ctx.drain();
  return { queued: Boolean(job && kept(ctx, [job.id]).length) };
});

on('DELETE', '/api/products/:id', async (ctx, [id]) => {
  await ctx.store.mutate((db) => {
    const p = findOr404(db.products, id, 'Товар');
    if (p.status === 'purchased') throw new HttpError(409, 'Куплений товар уже в гардеробі — скасуй покупку (✎ → «Скасувати покупку»)');
    const need = db.needs.find((n) => n.id === p.needId);
    if (need && p.url) need.droppedUrls = [...new Set([...(need.droppedUrls ?? []), p.url])].slice(-30);
    if (need) need.droppedModels = [...new Set([...(need.droppedModels ?? []), productKey(p.store, `${p.brand ?? ''} ${p.model}`)])].slice(-30);
    // Looks and variants that wore the shop option get a new version and a fresh try-on.
    const changed = stripRefs(db, 'product', id);
    db.products = db.products.filter((x) => x.id !== id);
    settleChangedCompositions(db, changed, ctx.autoTryOn);
  });
  ctx.drain();
});

on('DELETE', '/api/needs/:id', async (ctx, [id]) => {
  await ctx.store.mutate((db) => {
    const need = findOr404(db.needs, id, 'Потреба');
    if (db.products.some((p) => p.needId === id && p.status === 'purchased')) throw new HttpError(409, 'За цією потребою вже є покупка');
    // Declining a replacement keeps the item: the advisor does not suggest replacing it again.
    const kept = need.replaces ? db.items.find((i) => i.id === need.replaces) : undefined;
    if (kept?.rating) kept.rating.kept = true;
    rememberDeclined(db, need);
    busyJob(db, (j) => j.needId === id);
    const changed: TargetIn[] = [];
    for (const p of db.products.filter((x) => x.needId === id)) changed.push(...stripRefs(db, 'product', p.id));
    db.products = db.products.filter((p) => p.needId !== id);
    changed.push(...stripRefs(db, 'need', id));
    dropJobs(db, (j) => j.needId === id);
    db.needs = db.needs.filter((n) => n.id !== id);
    // The looks and variants that planned the purchase get a new version and a fresh try-on.
    settleChangedCompositions(db, changed, ctx.autoTryOn);
  });
  ctx.drain();
});

on('DELETE', '/api/jobs/:id', async (ctx, [id]) => {
  let pictures: string[] = [];
  let woken: string[] = [];
  let placed = false;
  const closed = await ctx.store.mutate((db) => {
    const j = findOr404(db.jobs, id, 'Завдання');
    if (j.state === 'running') throw new HttpError(409, 'Завдання виконується');
    pictures = suggestionPictures(db);
    dropJobs(db, (x) => x.id === id);
    // The last photo of a sealed burst cancelled: its placement (or its review) comes now, not never.
    if (j.kind === 'intake' && j.uploadBatchId) {
      const next = maybeEnqueueBatchPlacement(db, j.uploadBatchId);
      if (next.advise) queueAdvice(db, 'Нові фото речей');
      placed = Boolean(next.job || next.advise);
    }
    // Queue room may have opened: a try-on parked only because the queue was full wakes first, so the setup is not
    // closed while its starter try-on still had a place to run (one that still finds no room keeps waiting).
    if (resumeOk(ctx)) woken = resumeQueueDeferredTryons(db, true).map((x) => x.id);
    // Cancelling the last starter job of an early-exited setup closes it here, even with the runner idle.
    if (db.onboarding?.earlyExitedAt && !db.onboarding.completedAt && !starterActivationPending(db)) {
      db.onboarding.completedAt = now();
      return true;
    }
    return false;
  }, { starterWake: true });
  if (closed) ctx.completeOnboarding?.();
  if ((woken.length && ctx.store.read().jobs.some((x) => woken.includes(x.id) && x.state === 'queued')) || placed) ctx.drain();
  // A proposal's picture goes with its try-on, unless a look's result still shows it.
  cleanupUnreferencedSuggestionRenders(ctx.projectRoot, ctx.store.dataDir, ctx.store.read(), pictures);
});

// ── Post-setup upload bursts («Перегляд») ─────────────────────────────────
/** Ends a burst (the browser's last upload, or a partial one): idempotent; no burst means every photo was already known. */
on('POST', '/api/upload-batches/seal', async (ctx, _p, b) => {
  const key = parseBatchKey(b.batchKey);
  const out = await ctx.store.mutate((db) => {
    const sealed = sealBatch(db, key);
    if (sealed.advise) queueAdvice(db, 'Нові фото речей');
    return { sealed: sealed.sealed, ...(sealed.batchId ? { batchId: sealed.batchId } : {}) };
  });
  ctx.drain();
  return out;
});

type ItemAction = 'confirm' | 'merge' | 'inactive' | 'delete';
interface ItemDecision { itemId: string; action: ItemAction; mergeIntoId?: string; capsuleIds: string[] }
interface CoverDecision { itemId: string; needId: string; accept: boolean }

const badReview = (m = 'Некоректне рішення в перегляді') => new HttpError(400, m);

function itemDecisions(raw: unknown): ItemDecision[] {
  if (!Array.isArray(raw)) throw badReview();
  return raw.map((x) => {
    const { itemId, action, mergeIntoId, capsuleIds } = (x ?? {}) as Record<string, unknown>;
    if (typeof itemId !== 'string' || !['confirm', 'merge', 'inactive', 'delete'].includes(action as string)) throw badReview();
    if ((action === 'merge') !== (typeof mergeIntoId === 'string' && Boolean(mergeIntoId))) throw badReview();
    if (capsuleIds !== undefined && (!Array.isArray(capsuleIds) || capsuleIds.some((id) => typeof id !== 'string') || (action !== 'confirm' && capsuleIds.length))) throw badReview();
    return { itemId, action: action as ItemAction, ...(action === 'merge' ? { mergeIntoId: mergeIntoId as string } : {}), capsuleIds: [...new Set((capsuleIds as string[] | undefined) ?? [])] };
  });
}

function coverDecisions(raw: unknown): CoverDecision[] {
  if (!Array.isArray(raw)) throw badReview();
  return raw.map((x) => {
    const { itemId, needId, accept } = (x ?? {}) as Record<string, unknown>;
    if (typeof itemId !== 'string' || typeof needId !== 'string' || typeof accept !== 'boolean') throw badReview();
    return { itemId, needId, accept };
  });
}

/** Replaces every field of the wardrobe being written with the validated projection. */
function commitProjection(db: DB, proj: DB) {
  for (const key of new Set([...Object.keys(db), ...Object.keys(proj)]) as Set<keyof DB>) {
    if (key in proj) (db as unknown as Record<string, unknown>)[key] = proj[key];
    else delete db[key];
  }
}

/**
 * «Застосувати»: every decision of the review in one write, projected on a copy first. Merges, then pieces taken out,
 * confirmations and declined covers, then accepted covers (every changed look checked against the composition rules),
 * then capsule additions and the chosen first looks against the cumulative set of each capsule. Only a projection
 * that passes everything replaces the wardrobe; nothing else changes on a refusal.
 */
on('POST', '/api/upload-batches/:id/apply', async (ctx, [id], b) => {
  const out = await ctx.store.mutate((db) => {
    const batch = findOr404(db.uploadBatches ?? [], id, 'Партію фото');
    if (batch.status !== 'ready') throw new HttpError(409, 'Цю партію вже закрито');
    if (!Number.isInteger(b.rev)) throw badReview('Потрібна ревізія перегляду');
    if (b.rev !== batch.rev) throw new HttpError(409, 'Перегляд уже змінився — онови сторінку');
    const items = itemDecisions(b.items);
    const covers = coverDecisions(b.covers);
    if (!Array.isArray(b.lookDraftIds) || b.lookDraftIds.some((x) => typeof x !== 'string')) throw badReview();
    const lookDraftIds = b.lookDraftIds as string[];
    // Exact coverage: each waiting piece once, each staged cover once, each chosen look once.
    const outstanding = outstandingItems(db, batch);
    if (items.length !== outstanding.length || new Set(items.map((x) => x.itemId)).size !== items.length || items.some((x) => !outstanding.includes(x.itemId))) throw badReview('Потрібне рішення для кожної нової речі');
    const decided = new Map(items.map((x) => [x.itemId, x] as const));
    const fashion = new Set(fashionCapsules(db).map((c) => c.id));
    for (const x of items) {
      if (x.action === 'merge') {
        const target = db.items.find((i) => i.id === x.mergeIntoId);
        if (!target || target.mergedInto || target.status === 'inactive' || target.id === x.itemId || batch.createdItemIds.includes(target.id)) throw new HttpError(409, 'Обʼєднати можна лише з чинною річчю гардероба');
      }
      if (x.capsuleIds.some((cid) => !fashion.has(cid))) throw new HttpError(409, 'Капсулу вже приховано або видалено');
    }
    const staged = batch.stagedCovers ?? [];
    const pairKey = (c: { itemId: string; needId: string }) => `${c.itemId}|${c.needId}`;
    const sent = new Set(covers.map(pairKey));
    if (sent.size !== covers.length || covers.length !== staged.length || staged.some((c) => !sent.has(pairKey(c)))) throw badReview('Потрібне рішення для кожної покупки');
    const discarded = (itemId: string) => ['merge', 'inactive', 'delete'].includes(decided.get(itemId)?.action ?? '');
    if (covers.some((c) => c.accept && discarded(c.itemId))) throw new HttpError(409, 'Річ, яку прибрано, не закриває покупку');
    if (new Set(lookDraftIds).size !== lookDraftIds.length || lookDraftIds.some((x) => !(batch.lookDrafts ?? []).some((d) => d.id === x))) throw badReview('Некоректний вибір образів');
    const drafts = lookDraftIds.map((x) => batch.lookDrafts!.find((d) => d.id === x)!);
    if (drafts.some((d) => Object.values(d.slots).flat().some((r) => discarded(r.id)))) throw new HttpError(409, 'Образ має річ, яку прибрано');

    const proj = structuredClone(db);
    const at = now();
    const projItem = (itemId: string) => proj.items.find((i) => i.id === itemId)!;
    // 1. Merges, 2. pieces taken out — with the same clean-up as in the wardrobe; every look or variant they change
    // settles its try-ons after the commit.
    const changed: TargetIn[] = [];
    for (const x of items) if (x.action === 'merge') changed.push(...absorbItem(proj, projItem(x.mergeIntoId!), projItem(x.itemId)));
    for (const x of items) {
      if (x.action === 'inactive') {
        const item = projItem(x.itemId);
        item.status = 'inactive';
        history(item, 'status:inactive', 'Перегляд фото');
        bump(item, undefined);
        for (const n of proj.needs) if (n.coveredByItem === item.id && n.status === 'covered' && !proj.products.some((p) => p.needId === n.id && p.status === 'purchased')) changed.push(...uncoverNeed(proj, n.id, false).looks);
        changed.push(...dropReplacementsFor(proj, item.id));
      } else if (x.action === 'delete') {
        changed.push(...dropReplacementsFor(proj, x.itemId));
        changed.push(...deleteItem(proj, x.itemId));
      }
    }
    // 3. Confirmations and declined covers.
    const confirmed = items.filter((x) => x.action === 'confirm').map((x) => x.itemId);
    for (const itemId of confirmed) {
      const item = projItem(itemId);
      item.status = 'confirmed';
      delete item.possibleDuplicateOf;
      history(item, 'status:confirmed', 'Перегляд фото');
      bump(item, undefined);
    }
    for (const c of covers) {
      if (c.accept || !proj.items.some((i) => i.id === c.itemId)) continue;
      (proj.declinedCovers ??= []).push({ itemId: c.itemId, needId: c.needId, at });
    }
    // 4. Accepted covers, then validate EVERY composition changed directly or indirectly (e.g. coveredByItem moving on merge) against the pre-merge wardrobe.
    for (const c of covers) if (c.accept) changed.push(...coverNeed(proj, c.needId, c.itemId, false).looks);
    const resolvedSig = (d: DB, s: Slots) => SLOT_KEYS.map((k) => (s[k] ?? []).map((r) => resolvedKey(d, r)).join(',')).join('|');
    const indirectTargets: TargetIn[] = [];
    for (const look of db.looks) {
      const nextLook = proj.looks.find((l) => l.id === look.id);
      if (nextLook && resolvedSig(db, look.slots) !== resolvedSig(proj, nextLook.slots)) indirectTargets.push(look.id);
      for (const v of variantsOf(db, look.id)) {
        const nextV = findVariant(proj, v.id);
        if (nextV && resolvedSig(db, v.slots) !== resolvedSig(proj, nextV.slots)) indirectTargets.push({ lookId: look.id, variantId: v.id });
      }
    }
    const byCapsule = new Map<string, Map<string, PlannedComposition>>();
    const allPlanned = new Map<string, PlannedComposition>();
    const resolvedCat = (d: DB, r: SlotRef) => {
      const n = normalizePiece(d, r);
      if (n.kind === 'need') {
        const cov = d.needs.find((x) => x.id === n.id)?.coveredByItem;
        if (cov) return d.items.find((i) => i.id === cov)?.category;
      }
      return pieceCategory(d, n);
    };
    for (const t of uniqueTargets([...changed, ...indirectTargets])) {
      const lookId = targetLookId(t);
      const variantId = typeof t === 'string' ? undefined : t.variantId;
      const look = db.looks.find((l) => l.id === lookId);
      const comp = variantId ? findVariant(proj, variantId) : proj.looks.find((l) => l.id === lookId);
      if (!look || !comp) continue;
      // Every changed composition must keep valid slot categories (following coveredByItem), cardinality, and physical-piece uniqueness across all slots.
      const seenPieces = new Set<string>();
      for (const slot of SLOT_KEYS) {
        const list = comp.slots[slot] ?? [];
        if (list.length > (slot === 'accessories' ? 2 : 1)) throw new HttpError(409, `Заміна порушить склад образу «${look.name}»`);
        for (const r of list) {
          const idKey = resolvedKey(proj, r);
          if (seenPieces.has(idKey)) throw new HttpError(409, `Заміна порушить склад образу «${look.name}»`);
          seenPieces.add(idKey);
          const cat = resolvedCat(proj, r);
          if (!cat || !SLOT_CATEGORIES[slot].includes(cat)) throw new HttpError(409, `Заміна порушить склад образу «${look.name}»`);
        }
      }
      if (comp.slots.bottom.length && comp.slots.top.some((r) => resolvedCat(proj, r) === 'dresses')) {
        throw new HttpError(409, `Заміна порушить склад образу «${look.name}»`);
      }
      const variant = variantId ? findVariant(db, variantId) : undefined;
      const plan: PlannedComposition = { c: { look, variant, comp: variant ?? look }, slots: comp.slots };
      allPlanned.set(compositionKey({ look, variant }), plan);
      if (!look.capsuleId) continue;
      if (!byCapsule.has(look.capsuleId)) byCapsule.set(look.capsuleId, new Map());
      byCapsule.get(look.capsuleId)!.set(compositionKey({ look, variant }), plan);
    }
    // Each capsule is checked against the whole projected wardrobe (`proj`), with `db` as baseline: merges or covers across capsules can never make looks/variants alike or hide another capsule's look.
    for (const [capsuleId, planned] of byCapsule) {
      const capsule = db.capsules.find((c) => c.id === capsuleId);
      const invalid = capsule && validateProjectedCompositions(db, capsule, planned, allPlanned, proj);
      if (invalid) throw new HttpError(409, invalid.error);
    }
    if (allPlanned.size && !byCapsule.size) {
      const hiddenBefore = hiddenLookIds({ ...db, looks: [...db.looks] });
      const hiddenAfter = hiddenLookIds({ ...proj, looks: db.looks.map((l) => { const p = allPlanned.get(compositionKey({ look: l })); return p ? { ...l, slots: p.slots } : l; }) });
      if (db.looks.some((l) => !hiddenBefore.has(l.id) && hiddenAfter.has(l.id))) throw new HttpError(409, 'Заміна зробить образ надто схожим на прихований');
    }
    // 5. Capsule additions and chosen first looks, against each capsule's cumulative set.
    const additions = new Map<string, SlotRef[]>();
    const add = (capsuleId: string, refs: SlotRef[]) => additions.set(capsuleId, [...(additions.get(capsuleId) ?? []), ...refs]);
    for (const x of items) for (const cid of x.capsuleIds) add(cid, [{ kind: 'item', id: x.itemId }]);
    const explicit = new Set(additions.keys());
    for (const d of drafts) add(d.capsuleId, Object.values(d.slots).flat());
    for (const [capsuleId, refs] of additions) {
      const c = proj.capsules.find((x) => x.id === capsuleId);
      if (!c || !fashionCapsules(proj).some((x) => x.id === capsuleId)) throw new HttpError(409, 'Капсулу вже приховано або видалено');
      const current = capsulePieceRefs(proj, c);
      const held = new Set(current.map(pieceKey));
      const union = [...current];
      for (const r of refs) {
        if (held.has(pieceKey(r))) continue;
        const unavailable = unavailablePiece(proj, r);
        if (unavailable) throw unavailable;
        held.add(pieceKey(r));
        union.push(r);
      }
      const err = pieceSetError(proj, union, c.base ?? [], c);
      if (err) throw new HttpError(422, err);
      if (c.pieces || explicit.has(capsuleId)) {
        if (union.length !== (c.pieces ?? []).length || !c.pieces) {
          c.pieces = union;
          bump(c, undefined);
        }
      }
    }
    const newLooks: Look[] = [];
    for (const d of drafts) {
      const c = proj.capsules.find((x) => x.id === d.capsuleId)!;
      const problem = lookDraftProblem(proj, batch, d, newLooks.map((l) => l.slots));
      if (problem) throw new HttpError(409, problem);
      assertFitsCapsule(proj, d.slots, c);
      const look: Look = { id: newId('L'), rev: 1, capsuleId: c.id, name: d.name, ...(d.why ? { note: d.why } : {}), slots: d.slots, version: 1, versions: [{ version: 1, slots: d.slots, at, note: 'Перегляд фото' }], favorite: false, origin: 'agent', sourceNote: 'Перегляд фото', createdAt: at, updatedAt: at };
      proj.looks.push(look);
      c.lookIds.push(look.id);
      bump(c, undefined);
      newLooks.push(look);
    }
    // 6. The whole projection must be a valid wardrobe before it replaces the one being written.
    const projBatch = proj.uploadBatches!.find((x) => x.id === batch.id)!;
    projBatch.status = 'applied';
    projBatch.appliedAt = at;
    projBatch.updatedAt = at;
    projBatch.rev += 1;
    delete projBatch.stagedCovers;
    delete projBatch.lookDrafts;
    reconcileUploadBatches(proj);
    const err = validateDb(proj);
    if (err) throw new HttpError(422, err);
    commitProjection(db, proj);

    // After the commit: try-ons of changed compositions settle (even where try-ons start by hand), new ones queue.
    settleChangedCompositions(db, changed, ctx.autoTryOn);
    if (ctx.autoTryOn !== false && newLooks.length) queueNewLookRenders(db, newLooks.map((l) => l.id));
    const applied = db.uploadBatches!.find((x) => x.id === batch.id)!;
    const targets: NonNullable<UploadBatch['appliedTargets']> = [
      ...newLooks.map((l) => ({ lookId: l.id, lookVersion: 1 })),
      ...uniqueTargets(changed).flatMap((tg) => {
        const lookId = targetLookId(tg);
        const variantId = typeof tg === 'string' ? undefined : tg.variantId;
        const comp = variantId ? findVariant(db, variantId) : db.looks.find((l) => l.id === lookId);
        return comp ? [{ lookId, ...(variantId ? { variantId } : {}), lookVersion: comp.version }] : [];
      }),
    ];
    if (targets.length) applied.appliedTargets = targets;
    const tryons = db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && (j.state === 'queued' || j.state === 'needs_data')
      && targets.some((tg) => tg.lookId === j.lookId && (tg.variantId ?? undefined) === (j.variantId ?? undefined) && tg.lookVersion === j.lookVersion)).map((j) => j.id);
    if (tryons.length) applied.appliedTryonJobIds = tryons;
    queueMissingItemPackshots(db, confirmed);
    queueAdvice(db, `Перегляд фото: нових речей ${confirmed.length}`);
    return { batch: applied, lookIds: newLooks.map((l) => l.id) };
  });
  ctx.drain();
  return out;
});

/** «Пізніше»: the review closes; unconfirmed pieces stay in the wardrobe under «Звірити», no cover is declined. */
on('POST', '/api/upload-batches/:id/dismiss', (ctx, [id]) =>
  ctx.store.mutate((db) => {
    const batch = findOr404(db.uploadBatches ?? [], id, 'Партію фото');
    if (batch.status !== 'ready') throw new HttpError(409, 'Цю партію вже закрито');
    const at = now();
    batch.status = 'dismissed';
    batch.dismissedAt = at;
    batch.updatedAt = at;
    batch.rev += 1;
    delete batch.stagedCovers;
    delete batch.lookDrafts;
    delete batch.itemDrafts;
    return batch;
  }),
);

/** The «Це я?» line after applying: dismissed without touching the burst's state. */
on('POST', '/api/upload-batches/:id/dismiss-tryon-notif', (ctx, [id]) =>
  ctx.store.mutate((db) => {
    const batch = findOr404(db.uploadBatches ?? [], id, 'Партію фото');
    if (batch.status !== 'applied') throw new HttpError(409, 'Партію ще не застосовано');
    batch.tryonNotifDismissedAt = now();
    batch.updatedAt = batch.tryonNotifDismissedAt;
    return batch;
  }),
);

export function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (error) {
    if (error instanceof URIError) throw new HttpError(400, 'Некоректний запит');
    throw error;
  }
}

export async function dispatch(ctx: Ctx, method: string, pathname: string, body: Body) {
  for (const [m, re, h] of routes) {
    if (m !== method) continue;
    const match = pathname.match(re);
    if (match) return h(ctx, match.slice(1).map(decodeParam), body);
  }
  throw new HttpError(404, 'Маршрут не знайдено');
}

export { SLOT_TEXT };
