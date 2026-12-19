// «Варіант образу» (owner, 28.11): a look with one piece changed is a LookVariant under its look, never a second
// look in the capsule. This module moves pictures, wears and jobs between a look and its variants, migrates older
// databases (explicit `variantOf` links and near-copies the site used to fold at render time) and finds the look a
// new composition belongs to.
import type { Capsule, DB, Look, LookVariant, Slots } from './schema.ts';
import { newId, now } from './store.ts';
import { hiddenLookIds } from '../src/rating.ts';
import { sameComposition, tooClose } from '../src/look-memory.ts';
import { groupLookVariations, rowKey, sameVariantId, variantsOf } from '../src/look-variation.ts';
import { hasPieces, isComplete } from '../src/lib.ts';

type LegacyLook = Look & { variantOf?: string };

/** A database from before 28.11 still names variants with `variantOf`. */
export const hasLegacyVariants = (db: unknown) =>
  Boolean(db && typeof db === 'object' && Array.isArray((db as DB).looks) && (db as DB).looks.some((l) => l && typeof l === 'object' && 'variantOf' in l));

/** Moves every job, picture and wear of one composition to another (a look's own composition has no variantId). */
export function moveRows(db: DB, from: { lookId: string; variantId?: string }, to: { lookId: string; variantId?: string }) {
  const key = rowKey(from);
  const move = (row: { lookId?: string; variantId?: string }) => {
    if (!row.lookId || rowKey(row) !== key) return;
    row.lookId = to.lookId;
    if (to.variantId) row.variantId = to.variantId;
    else delete row.variantId;
  };
  for (const j of db.jobs) move(j);
  for (const r of db.results) move(r);
  for (const w of db.wears ?? []) move(w);
}

const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/**
 * A purchase undo restores exactly the compositions it changed: a look's own in `coveredLookIds`, a variant's in
 * `coveredVariantIds`. When a composition changes hands (folded, detached, promoted), its mark follows it.
 */
function moveCovered(db: DB, from: { lookId?: string; variantId?: string }, to: { lookId?: string; variantId?: string }) {
  for (const n of db.needs) {
    const had = from.variantId ? n.coveredVariantIds?.includes(from.variantId) : from.lookId ? n.coveredLookIds?.includes(from.lookId) : false;
    if (!had) continue;
    if (from.variantId) n.coveredVariantIds = n.coveredVariantIds!.filter((id) => id !== from.variantId);
    else n.coveredLookIds = n.coveredLookIds!.filter((id) => id !== from.lookId);
    if (to.variantId) n.coveredVariantIds = [...new Set([...(n.coveredVariantIds ?? []), to.variantId])];
    else if (to.lookId) n.coveredLookIds = [...new Set([...(n.coveredLookIds ?? []), to.lookId])];
    if (n.coveredVariantIds && !n.coveredVariantIds.length) delete n.coveredVariantIds;
  }
}

/** Forgets the undo marks of compositions that no longer exist. */
export function pruneCovered(db: DB, gone: { lookIds?: string[]; variantIds?: string[] }) {
  const looks = new Set(gone.lookIds ?? []);
  const variants = new Set(gone.variantIds ?? []);
  for (const n of db.needs) {
    if (n.coveredLookIds?.some((id) => looks.has(id))) n.coveredLookIds = n.coveredLookIds.filter((id) => !looks.has(id));
    if (n.coveredVariantIds?.some((id) => variants.has(id))) {
      n.coveredVariantIds = n.coveredVariantIds.filter((id) => !variants.has(id));
      if (!n.coveredVariantIds.length) delete n.coveredVariantIds;
    }
  }
}

/** One entry per version (the last wins) and a kept version that exists: older looks become variants cleanly. */
function cleanHistory(comp: { version: number; versions: Look['versions']; keptVersion?: number }) {
  const byVersion = new Map(comp.versions.map((v) => [v.version, v]));
  const versions = [...byVersion.values()].sort((a, b) => a.version - b.version);
  return { versions, keptVersion: comp.keptVersion !== undefined && byVersion.has(comp.keptVersion) ? comp.keptVersion : undefined };
}

/** Adds old ids a look or variant answers to (never its own current ids); no field when there are none. */
const addLegacyIds = (comp: Look | LookVariant, ids: (string | undefined)[]) => {
  const own = new Set([comp.id, ...('legacyLookId' in comp && comp.legacyLookId ? [comp.legacyLookId] : [])]);
  const next = [...new Set([...(comp.legacyIds ?? []), ...ids.filter((id): id is string => Boolean(id) && !own.has(id!))])];
  if (next.length) comp.legacyIds = next;
  else delete comp.legacyIds;
};

/** A new variant of a look; the caller checks closeness and the capsule's set. */
export function addVariant(db: DB, look: Look, fields: { name: string; note?: string; slots: Slots; origin?: LookVariant['origin']; sourceNote?: string }): LookVariant {
  const at = now();
  const variant: LookVariant = defined({
    id: newId('V'), rev: 1, lookId: look.id, name: fields.name, note: fields.note || undefined, slots: fields.slots, version: 1, versions: [{ version: 1, slots: fields.slots, at }],
    origin: fields.origin ?? 'owner', sourceNote: fields.sourceNote, createdAt: at, updatedAt: at,
  });
  db.variants = [...(db.variants ?? []), variant];
  return variant;
}

/**
 * A separate look becomes a variant of `primary` (migration, a finished draft): its versions, pictures, wears and
 * jobs go along, its own variants join `primary`, and its old id stays as `legacyLookId` so old links still open it.
 */
export function lookToVariant(db: DB, old: Look, primary: Look): LookVariant {
  const at = now();
  // Derived from the old id, so the same database migrates to the same ids in every process until it is written.
  const base = `V-${old.id.replace(/^L-/, '')}`;
  let id = base;
  for (let n = 2; (db.variants ?? []).some((v) => v.id === id); n += 1) id = `${base}-${n}`;
  const history = cleanHistory(old);
  const variant: LookVariant = defined({
    id, rev: 1, lookId: primary.id, name: old.name, note: old.note || undefined, slots: old.slots, version: old.version, versions: history.versions,
    keptVersion: history.keptVersion, legacyLookId: old.id, origin: old.origin, sourceNote: old.sourceNote, createdAt: old.createdAt, updatedAt: at,
  });
  // Ids the old look was known by before (a variant it once was) still open this composition, not the main one.
  addLegacyIds(variant, old.legacyIds ?? []);
  // Rows of the old look's own variants keep their variantId and follow it to the new look.
  for (const row of [...db.jobs, ...db.results, ...(db.wears ?? [])]) if (row.lookId === old.id && row.variantId) row.lookId = primary.id;
  for (const v of db.variants ?? []) {
    if (v.lookId !== old.id) continue;
    v.lookId = primary.id;
    v.updatedAt = at;
  }
  moveRows(db, { lookId: old.id }, { lookId: primary.id, variantId: variant.id });
  db.variants = [...(db.variants ?? []), variant];
  moveCovered(db, { lookId: old.id }, { variantId: variant.id });
  for (const c of db.capsules) if (c.lookIds.includes(old.id)) c.lookIds = c.lookIds.filter((id) => id !== old.id);
  // One look, one rating: a liked variant makes its look liked; a score only the variant had stays shown for the look.
  if (old.favorite && !primary.favorite && !primary.disliked) primary.favorite = true;
  const current = (l: Look) => Boolean(l.advice && l.advice.version === l.version);
  if (!current(primary) && current(old)) primary.advice = { ...old.advice!, version: primary.version, swap: undefined };
  primary.updatedAt = at;
  db.looks = db.looks.filter((l) => l.id !== old.id);
  return variant;
}

/** A variant that is no longer one piece from its look becomes a look of its own in the same capsule, with its pictures and wears. */
export function variantToLook(db: DB, variant: LookVariant): Look {
  const parent = db.looks.find((l) => l.id === variant.lookId)!;
  const at = now();
  const look: Look = defined({
    id: newId('L'), rev: 1, capsuleId: parent.capsuleId, name: variant.name, note: variant.note, slots: variant.slots, version: variant.version, versions: variant.versions,
    favorite: false, keptVersion: variant.keptVersion, origin: variant.origin, sourceNote: variant.sourceNote, createdAt: variant.createdAt, updatedAt: at,
    // A variant of a disliked look stays hidden on its own: detaching never brings it back into view.
    disliked: parent.disliked ? true : undefined,
    // Saved links to the variant (and every id it was known by before) open the new look.
    legacyIds: [...new Set([variant.id, ...(variant.legacyLookId ? [variant.legacyLookId] : []), ...(variant.legacyIds ?? [])])],
  });
  db.looks.push(look);
  const capsule = parent.capsuleId ? db.capsules.find((c) => c.id === parent.capsuleId) : undefined;
  if (capsule && !capsule.lookIds.includes(look.id)) {
    capsule.lookIds.push(look.id);
    capsule.rev += 1;
    capsule.updatedAt = at;
  }
  moveRows(db, { lookId: parent.id, variantId: variant.id }, { lookId: look.id });
  moveCovered(db, { variantId: variant.id }, { lookId: look.id });
  db.variants = (db.variants ?? []).filter((v) => v.id !== variant.id);
  return look;
}

/** A variant moves under another look of the same capsule, with its pictures and wears. */
export function reparentVariant(db: DB, variant: LookVariant, to: Look) {
  const from = variant.lookId;
  for (const row of [...db.jobs, ...db.results, ...(db.wears ?? [])]) if (row.lookId === from && row.variantId === variant.id) row.lookId = to.id;
  variant.lookId = to.id;
}

/**
 * «Зробити головним»: the variant's composition becomes the look's own and the look's becomes the variant. The look
 * keeps its id, capsule, rating and score; pictures, wears and jobs follow their composition.
 */
export function promoteVariant(db: DB, look: Look, variant: LookVariant): LookVariant {
  const at = now();
  const scoreWasCurrent = Boolean(look.advice && look.advice.version === look.version);
  // Each history is cleaned on the way: one entry per version and a kept version that exists.
  const incoming = cleanHistory(variant);
  const outgoing = cleanHistory(look);
  const mine = { name: look.name, note: look.note, slots: look.slots, version: look.version };
  look.name = variant.name;
  look.slots = variant.slots;
  look.version = variant.version;
  look.versions = incoming.versions;
  if (variant.note) look.note = variant.note;
  else delete look.note;
  if (incoming.keptVersion !== undefined) look.keptVersion = incoming.keptVersion;
  else delete look.keptVersion;
  variant.name = mine.name;
  variant.slots = mine.slots;
  variant.version = mine.version;
  variant.versions = outgoing.versions;
  if (mine.note) variant.note = mine.note;
  else delete variant.note;
  if (outgoing.keptVersion !== undefined) variant.keptVersion = outgoing.keptVersion;
  else delete variant.keptVersion;
  // The shared score stays with the look; the advisor's one-piece swap was for the other composition. A score that
  // was already stale never comes back as current just because the incoming composition has the same version number.
  if (look.advice) {
    if (scoreWasCurrent) {
      look.advice.version = look.version;
      delete look.advice.swap;
    } else delete look.advice;
  }
  // Every saved link to the promoted composition (its variant id, the legacy look it was) now opens the look itself;
  // the demoted composition gets a fresh id, so an old `?v=` link never shows the outfit that was swapped out.
  const oldVariantId = variant.id;
  const demotedId = newId('V');
  addLegacyIds(look, [oldVariantId, variant.legacyLookId, ...(variant.legacyIds ?? [])]);
  delete variant.legacyLookId;
  delete variant.legacyIds;
  variant.id = demotedId;
  // Whichever composition a purchase changed stays marked after the swap: the look's mark goes to the demoted id,
  // the old variant's mark to the look; both marked stay both marked.
  for (const n of db.needs) {
    const lookMarked = Boolean(n.coveredLookIds?.includes(look.id));
    const variantMarked = Boolean(n.coveredVariantIds?.includes(oldVariantId));
    if (!lookMarked && !variantMarked) continue;
    const variants = (n.coveredVariantIds ?? []).filter((id) => id !== oldVariantId);
    if (lookMarked) variants.push(demotedId);
    if (variants.length) n.coveredVariantIds = [...new Set(variants)];
    else delete n.coveredVariantIds;
    const looks = (n.coveredLookIds ?? []).filter((id) => id !== look.id);
    if (variantMarked) looks.push(look.id);
    n.coveredLookIds = [...new Set(looks)];
  }
  // Upload reviews point at the compositions they changed (their try-on jobs move with the rows above).
  const appliedTargets = (db.uploadBatches ?? []).flatMap((b) => b.appliedTargets ?? []);
  for (const row of [...db.jobs, ...db.results, ...(db.wears ?? []), ...appliedTargets]) {
    if (row.lookId !== look.id) continue;
    if (row.variantId === oldVariantId) delete row.variantId;
    else if (!row.variantId) row.variantId = demotedId;
  }
  look.rev += 1;
  look.updatedAt = at;
  variant.rev += 1;
  variant.updatedAt = at;
  return variant;
}

/** Stable order of a capsule's looks: liked first, then complete, then as listed. */
const lookScore = (db: DB, l: Look) => (l.favorite ? 8 : 0) + (isComplete(db, l) ? 4 : 0);
const ranked = (db: DB, looks: Look[]) => looks.map((l, i) => ({ l, i, s: lookScore(db, l) })).sort((a, b) => b.s - a.s || a.i - b.i).map((e) => e.l);

/** Visible looks of a capsule, liked and complete first. */
function capsuleMains(db: DB, capsule: Pick<Capsule, 'id' | 'lookIds'>) {
  const hidden = hiddenLookIds(db);
  return ranked(db, capsule.lookIds.map((id) => db.looks.find((l) => l.id === id)).filter((l): l is Look => Boolean(l) && l!.capsuleId === capsule.id && !hidden.has(l!.id)));
}

/**
 * The visible look of the capsule a composition is a variant of: at most one piece from the look itself or from one
 * of its variants (the owner's closeness rule). `except` is the composition being placed; a look being finished is
 * never its own parent. An empty composition belongs to no look.
 */
export function closeLook(db: DB, capsule: Pick<Capsule, 'id' | 'lookIds'>, slots: Slots, except?: { lookId: string; variantId?: string }): Look | undefined {
  if (!hasPieces({ slots })) return undefined;
  const self = (lookId: string, variantId?: string) => Boolean(except && except.lookId === lookId && sameVariantId(except.variantId, variantId));
  return capsuleMains(db, capsule).find((look) => !(except && !except.variantId && look.id === except.lookId) && (
    (!self(look.id) && hasPieces(look) && tooClose(db, look.slots, slots))
    || variantsOf(db, look.id).some((v) => !self(look.id, v.id) && tooClose(db, v.slots, slots))));
}

/** The look or variant of the capsule with exactly these pieces (hidden ones count: they are not made again). */
export function exactComposition(db: DB, capsuleId: string, slots: Slots, except?: { lookId: string; variantId?: string }): { look: Look; variant?: LookVariant } | undefined {
  if (!hasPieces({ slots })) return undefined;
  const skip = (lookId: string, variantId?: string) => Boolean(except && except.lookId === lookId && sameVariantId(except.variantId, variantId));
  for (const look of db.looks) {
    if (look.capsuleId !== capsuleId) continue;
    if (!skip(look.id) && sameComposition(db, look.slots, slots)) return { look };
    const variant = variantsOf(db, look.id).find((v) => !skip(look.id, v.id) && sameComposition(db, v.slots, slots));
    if (variant) return { look, variant };
  }
  return undefined;
}

export interface VariantMigration {
  migrated: number;
  pairs: { from: string; toLookId: string; variantId: string }[];
}

/**
 * Turns every legacy variant into a LookVariant (idempotent): looks with `variantOf` in the same capsule, then every
 * visible look the site used to fold under another (at most one piece, or one core piece, apart). Liked and complete
 * looks stay the main ones. Disliked and hidden looks stay in db.looks as history.
 */
export function migrateLookVariants(db: DB): VariantMigration {
  const pairs: VariantMigration['pairs'] = [];
  db.variants ??= [];
  const looks = db.looks as LegacyLook[];
  const byId = new Map(looks.map((l) => [l.id, l]));
  const hidden = hiddenLookIds(db);
  const index = new Map(looks.map((l, i) => [l.id, i]));
  // 1. Explicit families: each variant goes under the root of its chain. A cycle has one root whatever look the walk
  //    starts from: the first of its looks in the stable order (liked, complete, listed).
  const rootOf = (l: LegacyLook) => {
    const path: LegacyLook[] = [l];
    let cur = l;
    for (;;) {
      const parent = cur.variantOf !== undefined ? byId.get(String(cur.variantOf)) : undefined;
      if (!parent || parent.capsuleId !== l.capsuleId) return cur;
      const at = path.indexOf(parent);
      if (at >= 0) return ranked(db, path.slice(at).sort((a, b) => index.get(a.id)! - index.get(b.id)!))[0];
      path.push(parent);
      cur = parent;
    }
  };
  const explicit: [LegacyLook, LegacyLook][] = [];
  for (const l of looks) {
    if (l.variantOf === undefined) continue;
    const root = rootOf(l);
    // A disliked look stays a look («never again»). A family never crosses the visibility line: a hidden look is not
    // revealed under a visible one, and a visible look never disappears under a hidden one — it stays a look of its own.
    if (root !== l && !l.disliked && hidden.has(root.id) === hidden.has(l.id)) explicit.push([l, root]);
  }
  for (const l of looks) delete l.variantOf;
  for (const [old, root] of explicit) {
    if (!db.looks.includes(old) || !db.looks.includes(root)) continue;
    const variant = lookToVariant(db, old, root);
    pairs.push({ from: old.id, toLookId: root.id, variantId: variant.id });
  }
  // 2. Near-copies in the same capsule, as the site folded them: compared with each group's representative only.
  const hiddenNow = hiddenLookIds(db);
  for (const capsule of db.capsules) {
    const members = capsule.lookIds.map((id) => db.looks.find((l) => l.id === id)).filter((l): l is Look => Boolean(l) && l!.capsuleId === capsule.id && !hiddenNow.has(l!.id));
    for (const group of groupLookVariations(db, ranked(db, members))) {
      for (const old of group.variants) {
        if (!db.looks.includes(old) || !db.looks.includes(group.primary)) continue;
        const variant = lookToVariant(db, old, group.primary);
        pairs.push({ from: old.id, toLookId: group.primary.id, variantId: variant.id });
      }
    }
  }
  // A family folded again in pass 2 moved its variants on: every pair names the look its variant finally lives under.
  const final = new Map((db.variants ?? []).map((v) => [v.id, v.lookId]));
  for (const pair of pairs) pair.toLookId = final.get(pair.variantId) ?? pair.toLookId;
  return { migrated: pairs.length, pairs };
}
