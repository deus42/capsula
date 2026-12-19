import type { DB, SlotKey, SlotRef, Slots } from '../server/schema.ts';
import { DEFAULT_ROLE, normalizePiece, pieceCategory, pieceKey } from './capsule-pieces.ts';
import { SLOT_CATEGORIES } from './lib.ts';

/**
 * One-click replacement of a capsule piece across its looks (shared by the server and the set editor, so the editor
 * offers exactly the replacements the server accepts). A pair names a set piece and the piece taking its place.
 */
export interface ReplacePair { from: SlotRef; to: SlotRef }

type PieceDb = Pick<DB, 'items' | 'needs' | 'products'>;

const SLOTS: SlotKey[] = ['top', 'layer', 'bottom', 'shoes', 'accessories'];
const keyOf = (db: PieceDb, r: SlotRef) => pieceKey(normalizePiece(db, r));
/** Physical piece identity: follows shop products to their purchase and covered purchases to their covering item. */
function resolvedKey(db: PieceDb, r: SlotRef): string {
  const n = normalizePiece(db, r);
  if (n.kind === 'need') {
    const coveredBy = db.needs.find((x) => x.id === n.id)?.coveredByItem;
    if (coveredBy) return `item:${coveredBy}`;
  }
  return pieceKey(n);
}

/** What an outfit has: any piece, something on top (top or layer), a bottom (or a dress as the top), shoes. */
function assembly(db: PieceDb, slots: Slots) {
  return {
    pieces: SLOTS.some((k) => slots[k].length > 0),
    top: slots.top.length > 0 || slots.layer.length > 0,
    bottom: slots.bottom.length > 0 || slots.top.some((r) => pieceCategory(db, r) === 'dresses'),
    shoes: slots.shoes.length > 0,
  };
}

/**
 * The composition with every pair applied: only refs that resolve to `from` change, every other raw ref stays as it
 * was (a chosen shop product is never turned into its purchase). When the composition already wears `to`, `from` is
 * simply dropped; otherwise `to` takes `from`'s place in its slot when it fits there, else its usual slot.
 * Returns null when the result breaks the outfit: a piece in a slot it does not fit, the same physical piece twice
 * (including a covered purchase beside its covering item), more than one piece in a non-accessory slot (two accessories),
 * or a part of the outfit the composition had before.
 */
export function replaceInSlots(db: PieceDb, slots: Slots, pairs: ReplacePair[]): { slots: Slots; hit: ReplacePair[] } | null {
  const next = Object.fromEntries(SLOTS.map((k) => [k, [...(slots[k] ?? [])]])) as Slots;
  const hit: ReplacePair[] = [];
  for (const pair of pairs) {
    const fromKey = keyOf(db, pair.from);
    const to = normalizePiece(db, pair.to);
    const toIdentity = resolvedKey(db, to);
    if (!SLOTS.some((k) => next[k].some((r) => keyOf(db, r) === fromKey))) continue;
    const category = pieceCategory(db, to);
    if (!category) return null;
    let placed = SLOTS.some((k) => next[k].some((r) => resolvedKey(db, r) === toIdentity));
    for (const k of SLOTS) {
      const at = next[k].findIndex((r) => keyOf(db, r) === fromKey);
      if (at < 0) continue;
      next[k] = next[k].filter((r) => keyOf(db, r) !== fromKey);
      if (!placed && SLOT_CATEGORIES[k].includes(category)) {
        next[k].splice(at, 0, to);
        placed = true;
      }
    }
    if (!placed) {
      const slot = DEFAULT_ROLE[category] as SlotKey;
      next[slot] = [...next[slot], to];
    }
    hit.push(pair);
  }
  if (!hit.length) return { slots: next, hit };
  const seen = new Set<string>();
  for (const k of SLOTS) {
    const limit = k === 'accessories' ? 2 : 1;
    if (next[k].length > limit) return null;
    for (const r of next[k]) {
      const idKey = resolvedKey(db, r);
      if (seen.has(idKey)) return null;
      seen.add(idKey);
      const category = pieceCategory(db, r);
      if (category && !SLOT_CATEGORIES[k].includes(category)) return null;
    }
  }
  const before = assembly(db, slots);
  const after = assembly(db, next);
  if ((Object.keys(before) as (keyof typeof before)[]).some((part) => before[part] && !after[part])) return null;
  return { slots: next, hit };
}

/** Whether a composition wears the piece (compared as resolved pieces). */
export const wearsPiece = (db: PieceDb, slots: Slots, ref: SlotRef) => {
  const key = keyOf(db, ref);
  return SLOTS.some((k) => (slots[k] ?? []).some((r) => keyOf(db, r) === key));
};
