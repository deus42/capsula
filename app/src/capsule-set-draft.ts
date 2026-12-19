// The capsule set editor's draft: a frozen snapshot of the capsule and its looks, the owner's pending changes and
// their rebase on a fresh snapshot. Plain logic (no React) so the server tests run it.
import type { AppState, Capsule, SlotRef } from './api.ts';
import { CAPSULE_LIMITS, MAX_BASE_PIECES, capsulePieceRefs, capsuleSet, pieceCategory, pieceGroup, pieceKey, visibleCapsuleLooks, type PieceGroup, type PieceRole } from './capsule-pieces.ts';
import { compositionKey, compositionsWearing, normalizedSetKey, pieceUnavailable, projectCapsuleReplacements, withVariants } from './capsule-replace.ts';

export type DB = AppState['db'];

/** One piece of the set replaced by another across the capsule's looks, waiting for «Зберегти». */
export interface DraftReplacement {
  from: SlotRef;
  to: SlotRef;
  /** `to` was already in the set: undoing keeps it there. */
  toWasInSet: boolean;
  /** `from` was a base piece. */
  fromWasBase: boolean;
  /** `to` took `from`'s base place. */
  toBase: boolean;
}

export interface SetDraft {
  pieces: SlotRef[];
  base: string[];
  replacements: DraftReplacement[];
  /** A piece waiting for the owner to pick which piece of its full group makes room for it. */
  pending: SlotRef | null;
  /** True when `pending` came from undoing a replacement of a base piece at the ceiling. */
  pendingWasBase?: boolean;
  /** The draft before that undo: restored verbatim if the owner cancels the room choice. */
  pendingRollback?: { pieces: SlotRef[]; base: string[]; replacements: DraftReplacement[] };
}

/**
 * The capsule and its looks as the owner saw them when the edit began: every check of the draft and the looks a
 * replacement updates come from here, so a refresh mid-edit never changes what the draft means.
 */
export interface Frozen {
  db: DB;
  capsule: Capsule;
  /** The set read from the looks, for a capsule without a saved one (the server checks it has not moved). */
  derived?: SlotRef[];
  signature: string;
  roles: Map<string, PieceRole>;
}

/** What a concurrent change would move: the capsule's revision, its set read from the looks, its looks and variants. */
export function setSignature(db: DB, capsule: Capsule) {
  const fresh: DB = { ...db, looks: [...db.looks] };
  const compositions = withVariants(db, visibleCapsuleLooks(fresh, capsule)).map((c) => `${compositionKey(c)}:${c.comp.rev}`).sort();
  return JSON.stringify([capsule.rev, capsule.pieces ? null : normalizedSetKey(db, capsulePieceRefs(db, capsule)), compositions]);
}

export function freeze(db: DB, capsule: Capsule): Frozen {
  return {
    db,
    capsule,
    ...(capsule.pieces ? {} : { derived: capsulePieceRefs(db, capsule) }),
    signature: setSignature(db, capsule),
    roles: new Map(capsuleSet(db, capsule).pieces.map((p) => [pieceKey(p.ref), p.role])),
  };
}

export const initialDraft = (f: Frozen): SetDraft => ({
  pieces: capsulePieceRefs(f.db, f.capsule),
  base: (f.capsule.base ?? []).map(pieceKey),
  replacements: [],
  pending: null,
});

export const sameDraft = (a: SetDraft, b: SetDraft) =>
  a.pieces.map(pieceKey).sort().join('|') === b.pieces.map(pieceKey).sort().join('|') && [...a.base].sort().join('|') === [...b.base].sort().join('|')
  && a.replacements.length === b.replacements.length;

export const groupOf = (db: DB, r: SlotRef): PieceGroup => {
  const c = pieceCategory(db, r);
  return c ? pieceGroup(c) : 'garments';
};

/** Distinct looks of the capsule (with their variants) that wear a piece in the frozen snapshot. */
export const wornLooks = (f: Frozen, r: SlotRef) => new Set(compositionsWearing(f.db, f.capsule, [r]).map((c) => c.look.id)).size;

/** The PATCH body: the set as the owner leaves it, its base, the pairs and the compositions they change (from the snapshot). */
export function draftPayload(f: Frozen, draft: SetDraft) {
  const byKey = new Map(draft.pieces.map((r) => [pieceKey(r), r]));
  const body: Record<string, unknown> = {
    rev: f.capsule.rev,
    pieces: draft.pieces,
    base: draft.base.map((k) => byKey.get(k)).filter((r): r is SlotRef => Boolean(r)),
  };
  if (f.derived) body.expectedDerivedPieces = f.derived;
  if (draft.replacements.length) {
    body.replacements = draft.replacements.map(({ from, to }) => ({ from, to }));
    body.affectedTargets = compositionsWearing(f.db, f.capsule, draft.replacements.map((x) => x.from)).map((c) => ({ lookId: c.look.id, ...(c.variant ? { variantId: c.variant.id } : {}), rev: c.comp.rev }));
  }
  return body;
}

/** Keys a pending replacement holds: neither end can be added, removed or replaced again until it is undone. */
export const reservedKeys = (draft: SetDraft) => new Set(draft.replacements.flatMap((x) => [pieceKey(x.from), pieceKey(x.to)]));

/** `to` takes `from`'s place in the draft and its base; a worn `from` also records the replacement for its looks. */
export function applyReplace(f: Frozen, draft: SetDraft, from: SlotRef, to: SlotRef, restorePendingBase = false): SetDraft {
  const fromKey = pieceKey(from);
  const toKey = pieceKey(to);
  const toWasInSet = draft.pieces.some((r) => pieceKey(r) === toKey);
  const at = draft.pieces.findIndex((r) => pieceKey(r) === fromKey);
  const pieces = draft.pieces.filter((r) => pieceKey(r) !== fromKey);
  if (!toWasInSet) pieces.splice(at < 0 ? pieces.length : at, 0, to);
  const fromWasBase = draft.base.includes(fromKey);
  const rest = draft.base.filter((k) => k !== fromKey);
  const toBase = (fromWasBase || restorePendingBase) && groupOf(f.db, to) === 'garments' && !rest.includes(toKey) && rest.length < MAX_BASE_PIECES;
  const base = [...rest, ...(toBase ? [toKey] : [])];
  const replacements = wornLooks(f, from) ? [...draft.replacements, { from, to, toWasInSet, fromWasBase, toBase: fromWasBase && toBase }] : draft.replacements;
  return { pieces, base, replacements, pending: null };
}

/** Whether `to` can take `from`'s place: the exact check the server runs on saving, against the frozen snapshot. */
export function canReplace(f: Frozen, draft: SetDraft, from: SlotRef, to: SlotRef): boolean {
  const fromKey = pieceKey(from);
  const toKey = pieceKey(to);
  if (fromKey === toKey) return false;
  const reserved = reservedKeys(draft);
  if (reserved.has(fromKey) || reserved.has(toKey)) return false;
  if (!draft.pieces.some((r) => pieceKey(r) === fromKey)) return false;
  if (groupOf(f.db, from) !== groupOf(f.db, to) || pieceUnavailable(f.db, to)) return false;
  const next = applyReplace(f, draft, from, to);
  // An unworn piece only swaps places in the set, which never grows; a worn one runs the save's full check.
  if (next.replacements.length === draft.replacements.length) return true;
  return projectCapsuleReplacements(f.db, f.capsule, draftPayload(f, next)).ok;
}

/**
 * Re-applies the owner's changes on a fresh snapshot: additions, removals, replacements and base choices that still
 * hold are kept, the rest fall away; nothing another tab changed is overwritten.
 */
export function rebaseDraft(old: Frozen, draft: SetDraft, next: Frozen): SetDraft {
  const before = new Set(capsulePieceRefs(old.db, old.capsule).map(pieceKey));
  const reserved = reservedKeys(draft);
  const kept = new Set(draft.pieces.map(pieceKey));
  let out = initialDraft(next);
  for (const x of draft.replacements) {
    if (out.pieces.some((r) => pieceKey(r) === pieceKey(x.from)) && canReplace(next, out, x.from, x.to)) out = applyReplace(next, out, x.from, x.to);
  }
  for (const key of before) {
    if (kept.has(key) || reserved.has(key)) continue;
    const r = out.pieces.find((p) => pieceKey(p) === key);
    if (r && !wornLooks(next, r)) out = { ...out, pieces: out.pieces.filter((p) => pieceKey(p) !== key), base: out.base.filter((k) => k !== key) };
  }
  for (const r of draft.pieces) {
    const key = pieceKey(r);
    if (before.has(key) || reserved.has(key) || out.pieces.some((p) => pieceKey(p) === key) || pieceUnavailable(next.db, r)) continue;
    const g = groupOf(next.db, r);
    if (out.pieces.filter((p) => groupOf(next.db, p) === g).length < CAPSULE_LIMITS[g]) out = { ...out, pieces: [...out.pieces, r] };
  }
  // The owner's own base choices (against the old snapshot) are kept: a piece unchecked stays unchecked.
  const oldBase = new Set(initialDraft(old).base);
  const removedBase = new Set([...oldBase].filter((k) => !draft.base.includes(k)));
  const addedBase = draft.base.filter((k) => !oldBase.has(k));
  const inSet = new Set(out.pieces.map(pieceKey));
  const base = [...new Set([...out.base.filter((k) => !removedBase.has(k)), ...addedBase])].filter((k) => inSet.has(k)).slice(0, MAX_BASE_PIECES);
  return { ...out, base };
}
