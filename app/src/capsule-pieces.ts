import type { Capsule, Category, DB, Look, SlotKey, SlotRef, Slots } from '../server/schema.ts';
import { hiddenLookIds, isCapsuleArchived, isCapsuleHidden } from './rating.ts';

/**
 * A capsule is a fashion style plus a closed set of pieces (owner, 20.11; spec
 * 2026-11-20-capsule-system-design.md): garments (top, layer, bottom), shoes and accessories,
 * owned items and purchases still to buy. Until a capsule's set is saved, it is read from the
 * pieces its visible looks use. Shared by the server and the site.
 *
 * Sizes are soft: a seasonal guide says what a compact capsule holds, and new purchases stop there unless the owner
 * asks for more; the hard ceiling only keeps a set technically sane. Onboarding starts capsules at the starter size.
 */
export const CAPSULE_LIMITS = { garments: 24, shoes: 8, accessories: 8 } as const;
export const STARTER_CAPSULE_LIMITS = { garments: 12, shoes: 4, accessories: 4 } as const;
export const MAX_BASE_PIECES = 2;

export type PieceGroup = keyof typeof CAPSULE_LIMITS;
export type PieceRole = 'top' | 'layer' | 'bottom' | 'shoes' | 'accessories';
type Limits = Record<PieceGroup, number>;
/** Legacy `accessoryLimit: 4` is still read from old wardrobes, but no longer changes any limit. */
type LimitOptions = Partial<Pick<Capsule, 'accessoryLimit'>>;

/** The hard technical ceiling of every set. */
export const capsuleLimits = (_capsule?: LimitOptions): Limits => ({ ...CAPSULE_LIMITS });

/** The seasonal soft guide: a capsule for three or more weather periods (or all year) holds a little more. */
export function capsuleGuide(capsule: Pick<Capsule, 'periods' | 'season'>): Record<PieceGroup, number> {
  const periods = capsule.periods?.length ?? 0;
  return periods >= 3 || (!periods && capsule.season === 'all') ? { garments: 16, shoes: 5, accessories: 5 } : { garments: 12, shoes: 4, accessories: 4 };
}

type PieceDb = Pick<DB, 'items' | 'needs' | 'products'>;

const SLOT_ORDER: SlotKey[] = ['layer', 'top', 'bottom', 'shoes', 'accessories'];
const GARMENT_ROLES = ['top', 'layer', 'bottom'] as const;
export const DEFAULT_ROLE: Record<Category, PieceRole> = {
  outerwear: 'layer', knitwear: 'top', shirts: 'top', tees: 'top', dresses: 'top', trousers: 'bottom', shorts: 'bottom', skirts: 'bottom', shoes: 'shoes', accessories: 'accessories',
};

export const pieceGroup = (category: Category): PieceGroup =>
  category === 'shoes' ? 'shoes' : category === 'accessories' ? 'accessories' : 'garments';

export const pieceKey = (r: SlotRef) => `${r.kind}:${r.id}`;

/** A shop product stands for its purchase: the set keeps the purchase, a look may show the chosen product. */
export function normalizePiece(db: Pick<DB, 'products'>, ref: SlotRef): SlotRef {
  if (ref.kind !== 'product') return { kind: ref.kind, id: ref.id };
  const product = db.products.find((p) => p.id === ref.id);
  return product ? { kind: 'need', id: product.needId } : { kind: ref.kind, id: ref.id };
}

export function pieceCategory(db: PieceDb, ref: SlotRef): Category | undefined {
  const r = normalizePiece(db, ref);
  if (r.kind === 'item') return db.items.find((i) => i.id === r.id)?.category;
  if (r.kind === 'need') return db.needs.find((n) => n.id === r.id)?.category;
  return undefined;
}

/** The looks a capsule shows: hidden ones are history, not part of its set. */
export function visibleCapsuleLooks(db: DB, c: Pick<Capsule, 'lookIds'>): Look[] {
  const hidden = hiddenLookIds(db);
  return c.lookIds
    .map((id) => db.looks.find((l) => l.id === id))
    .filter((l): l is Look => l !== undefined && !hidden.has(l.id));
}

function uniquePieces(db: Pick<DB, 'products'>, refs: SlotRef[]): SlotRef[] {
  const seen = new Set<string>();
  const out: SlotRef[] = [];
  for (const r of refs) {
    const n = normalizePiece(db, r);
    if (seen.has(pieceKey(n))) continue;
    seen.add(pieceKey(n));
    out.push(n);
  }
  return out;
}

const slotPieces = (slots: Slots) => SLOT_ORDER.flatMap((k) => slots[k]);

/** A look's own composition and its variants' (owner, 28.11): both are made of the capsule's set. */
export const lookSlotsWithVariants = (db: Pick<DB, 'variants'>, look: Pick<Look, 'id' | 'slots'>): Slots[] =>
  [look.slots, ...(db.variants ?? []).filter((v) => v.lookId === look.id).map((v) => v.slots)];

/** The capsule's set: saved pieces, or — until it is saved — every piece its visible looks use. */
export function capsulePieceRefs(db: DB, c: Capsule): SlotRef[] {
  if (c.pieces) return uniquePieces(db, c.pieces);
  return uniquePieces(db, visibleCapsuleLooks(db, c).flatMap((l) => lookSlotsWithVariants(db, l).flatMap(slotPieces)));
}

/** The combinations formula: (tops × bottoms + dresses) × (layers + 1) × shoes. */
export function capsuleCombinations(r: { top: number; layer: number; bottom: number; shoes: number; dresses?: number }): number {
  return (r.top * r.bottom + (r.dresses ?? 0)) * (r.layer + 1) * r.shoes;
}

export interface CapsulePiece {
  ref: SlotRef;
  category?: Category;
  group: PieceGroup;
  /** Where the piece is worn: the slot it fills most often in the capsule's looks, else its category's usual one. */
  role: PieceRole;
  /** Visible looks of this capsule that use it, in their own composition or a variant (each look once). */
  looks: number;
  owned: boolean;
  base: boolean;
}

export interface CapsuleSet {
  /** False while the set is still read from the looks. */
  saved: boolean;
  pieces: CapsulePiece[];
  counts: Record<PieceGroup, number>;
  roles: Record<PieceRole, number>;
  combinations: number;
  /** Groups above the hard ceiling (a set read from the looks may be). */
  over: PieceGroup[];
  /** The seasonal soft guide. */
  guide: Record<PieceGroup, number>;
  /** Groups above their soft guide: a big capsule, never an error. */
  aboveGuide: PieceGroup[];
}

export function capsuleSet(db: DB, c: Capsule): CapsuleSet {
  const looks = visibleCapsuleLooks(db, c);
  const baseKeys = new Set((c.base ?? []).map((r) => pieceKey(normalizePiece(db, r))));
  const pieces = capsulePieceRefs(db, c).map((ref): CapsulePiece => {
    const key = pieceKey(ref);
    const category = pieceCategory(db, ref);
    const group = category ? pieceGroup(category) : 'garments';
    const slotUse = new Map<SlotKey, number>();
    let used = 0;
    for (const l of looks) {
      let inLook = false;
      const compositions = lookSlotsWithVariants(db, l);
      for (const k of SLOT_ORDER) {
        if (!compositions.some((slots) => slots[k].some((r) => pieceKey(normalizePiece(db, r)) === key))) continue;
        slotUse.set(k, (slotUse.get(k) ?? 0) + 1);
        inLook = true;
      }
      if (inLook) used += 1;
    }
    let role: PieceRole = category ? DEFAULT_ROLE[category] : 'top';
    if (group === 'garments') {
      const worn = GARMENT_ROLES.filter((k) => slotUse.has(k)).sort((a, b) => slotUse.get(b)! - slotUse.get(a)!);
      if (worn.length) role = worn[0];
    }
    return { ref, category, group, role, looks: used, owned: ref.kind === 'item', base: baseKeys.has(key) };
  });
  const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
  const roles: Record<PieceRole, number> = { top: 0, layer: 0, bottom: 0, shoes: 0, accessories: 0 };
  for (const p of pieces) {
    counts[p.group] += 1;
    roles[p.role] += 1;
  }
  const groups = Object.keys(CAPSULE_LIMITS) as PieceGroup[];
  const over = groups.filter((g) => counts[g] > CAPSULE_LIMITS[g]);
  const guide = capsuleGuide(c);
  const aboveGuide = groups.filter((g) => counts[g] > guide[g]);
  // A dress worn as the top is a whole outfit on its own: it counts as a dress, not as a top to pair with bottoms.
  const dresses = pieces.filter((p) => p.category === 'dresses' && p.role === 'top').length;
  return { saved: Boolean(c.pieces), pieces, counts, roles, combinations: capsuleCombinations({ ...roles, top: roles.top - dresses, dresses }), over, guide, aboveGuide };
}

/**
 * Room for NEW pieces to buy per group, for a saved set or one read from the looks: up to the soft guide, or — when
 * the owner asked for it in words — up to the hard ceiling. Planned purchases of the set and replacements need none.
 */
export function newPieceRoom(db: DB, c: Capsule, explicit = false): Record<PieceGroup, number> {
  const set = capsuleSet(db, c);
  const room = { garments: 0, shoes: 0, accessories: 0 };
  for (const g of Object.keys(room) as PieceGroup[]) {
    room[g] = Math.max(0, Math.min(CAPSULE_LIMITS[g], explicit ? CAPSULE_LIMITS[g] : set.guide[g]) - set.counts[g]);
  }
  return room;
}

const GROUP_LIMIT_TEXT: Record<PieceGroup, string> = {
  garments: `до ${CAPSULE_LIMITS.garments} речей одягу`,
  shoes: `до ${CAPSULE_LIMITS.shoes} пар взуття`,
  accessories: `до ${CAPSULE_LIMITS.accessories} аксесуарів`,
};

/** Why a set cannot be saved, or null. Products must already be normalized to their purchase. */
export function pieceSetError(db: PieceDb, pieces: SlotRef[], base: SlotRef[] = [], _capsule: LimitOptions = {}): string | null {
  const keys = new Set<string>();
  const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
  for (const r of pieces) {
    if (r.kind !== 'item' && r.kind !== 'need') return 'У наборі капсули можуть бути лише речі й покупки';
    const category = pieceCategory(db, r);
    if (!category) return `Набір капсули: немає ${r.kind === 'item' ? 'речі' : 'покупки'} ${r.id}`;
    if (keys.has(pieceKey(r))) return 'Набір капсули: річ повторюється';
    keys.add(pieceKey(r));
    counts[pieceGroup(category)] += 1;
  }
  for (const g of Object.keys(CAPSULE_LIMITS) as PieceGroup[]) {
    if (counts[g] > CAPSULE_LIMITS[g]) return `У капсулі ${GROUP_LIMIT_TEXT[g]}. Що замінити?`;
  }
  if (base.length > MAX_BASE_PIECES) return `База капсули — до ${MAX_BASE_PIECES} речей`;
  for (const r of base) if (!keys.has(pieceKey(r))) return 'База капсули має бути з її набору';
  return null;
}

/** Pieces of a look that are outside the capsule's saved set (none while the set is not saved). */
export function piecesOutsideSet(db: DB, c: Capsule, slots: Slots): SlotRef[] {
  if (!c.pieces) return [];
  const inSet = new Set(c.pieces.map((r) => pieceKey(normalizePiece(db, r))));
  return uniquePieces(db, slotPieces(slots)).filter((r) => !inSet.has(pieceKey(r)));
}

/** The fashion capsules shown on the site (selections, hidden and moved capsules are not). */
export const fashionCapsules = (db: DB) => db.capsules.filter((c) => c.kind !== 'selection' && !isCapsuleArchived(c) && !isCapsuleHidden(db, c));

/** Free places of a saved set per group under the hard ceiling; null while the set is still read from the looks. */
export function freePlaces(db: PieceDb, c: Capsule): Record<PieceGroup, number> | null {
  if (!c.pieces) return null;
  const free = capsuleLimits();
  for (const r of c.pieces) {
    const category = pieceCategory(db, r);
    if (category) free[pieceGroup(category)] -= 1;
  }
  return free;
}

export const inSavedSet = (db: Pick<DB, 'products'>, c: Capsule, ref: SlotRef) =>
  Boolean(c.pieces?.some((r) => pieceKey(normalizePiece(db, r)) === pieceKey(normalizePiece(db, ref))));

/**
 * How many new combinations each purchase adds to what can be worn today (owner, 20.11: the next purchase is the
 * one that completes the most looks, then the one that adds the most combinations), summed over the capsules
 * whose set holds it. Pieces already owned count; purchases still to buy do not.
 */
export function combinationGains(db: DB, capsules = fashionCapsules(db)): Map<string, number> {
  const gains = new Map<string, number>();
  for (const c of capsules) {
    const set = capsuleSet(db, c);
    const owned: Record<PieceRole, number> = { top: 0, layer: 0, bottom: 0, shoes: 0, accessories: 0 };
    for (const p of set.pieces) if (p.owned) owned[p.role] += 1;
    const before = capsuleCombinations(owned);
    for (const p of set.pieces) {
      if (p.ref.kind !== 'need') continue;
      const after = capsuleCombinations({ ...owned, [p.role]: owned[p.role] + 1 });
      gains.set(p.ref.id, (gains.get(p.ref.id) ?? 0) + after - before);
    }
  }
  return gains;
}

const normTitle = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** Two purchase names for the same piece: equal, or sharing most of their words. */
export function sameTitle(a: string, b: string) {
  const wa = new Set(normTitle(a).split(' ').filter((w) => w.length > 2));
  const wb = new Set(normTitle(b).split(' ').filter((w) => w.length > 2));
  const shared = [...wa].filter((w) => wb.has(w)).length;
  return normTitle(a) === normTitle(b) || (shared >= 2 && shared / Math.min(wa.size, wb.size) >= 0.75);
}

/**
 * The open purchase a proposed piece to buy would become on accepting (the same rule as accepting): a planned
 * purchase of the capsule's set (saved or derived) first, then any open purchase of the same kind and name.
 */
export function matchingNeed(db: Pick<DB, 'needs'>, buy: { title: string; category: Category }, capsule?: Pick<Capsule, 'pieces'> | Capsule) {
  const same = (n: DB['needs'][number]) => n.status === 'open' && n.category === buy.category && sameTitle(n.title, buy.title);
  const refs = capsule && 'lookIds' in capsule && 'looks' in db && 'products' in db
    ? capsulePieceRefs(db as DB, capsule as Capsule)
    : capsule?.pieces;
  return db.needs.find((n) => same(n) && refs?.some((r) => r.kind === 'need' && r.id === n.id)) ?? db.needs.find(same);
}

/**
 * A proposed look as it would be saved: each piece to buy is the open purchase it would reuse, or stands in by its
 * name as a purchase still to make. Duplicate and closeness checks compare this, never the raw names.
 */
export function resolveSuggestionSlots(db: Pick<DB, 'needs'>, slots: Slots, buy: { slot: SlotKey; title: string; category: Category }[] = [], capsule?: Pick<Capsule, 'pieces'> | Capsule): Slots {
  const out = JSON.parse(JSON.stringify(slots)) as Slots;
  for (const b of buy) {
    const need = matchingNeed(db, b, capsule);
    out[b.slot] = [...(out[b.slot] ?? []), { kind: 'need', id: need ? need.id : `new:${normTitle(b.title)}` }];
  }
  return out;
}

/** Whether a planned purchase resolves to the exact open need already inside `refs`. */
export function isPlannedSetBuy(db: DB, c: Capsule, refs: SlotRef[], b: { title: string; category: Category }): boolean {
  const matched = matchingNeed(db, b, c);
  return Boolean(matched && refs.some((r) => r.kind === 'need' && r.id === matched.id));
}

/** Combined owned + buy slot cardinality check: max 1 per non-accessory slot, max 2 accessories. */
export function buysFitSlots(slots: Slots, buys: { slot?: SlotKey }[] = []): boolean {
  const counts: Record<SlotKey, number> = {
    top: slots.top.length,
    layer: slots.layer.length,
    bottom: slots.bottom.length,
    shoes: slots.shoes.length,
    accessories: slots.accessories.length,
  };
  for (const b of buys) {
    if (!b.slot) continue;
    counts[b.slot] += 1;
    if (counts[b.slot] > (b.slot === 'accessories' ? 2 : 1)) return false;
  }
  return true;
}

/**
 * Whether a proposed look's purchases fit a capsule's set (saved, or read from its looks): each replaces an existing
 * piece of a saved set of the same kind, resolves to a planned purchase already in the set, or is a new piece within
 * the room left — the soft guide, or the hard ceiling when the owner asked for it (`explicit`).
 */
export function buysFitSet(db: DB, c: Capsule, buys: { slot?: SlotKey; title: string; category: Category; replaces?: string }[] = [], explicit = false): boolean {
  if (!buys.length) return true;
  const refs = capsulePieceRefs(db, c);
  const room = newPieceRoom(db, c, explicit);
  for (const b of buys) {
    const group = pieceGroup(b.category);
    if (b.replaces) {
      const target = c.pieces ? c.pieces.find((r) => pieceKey(r) === b.replaces) : undefined;
      const targetCategory = target ? pieceCategory(db, target) : undefined;
      if (targetCategory && pieceGroup(targetCategory) === group) continue;
      return false;
    }
    if (isPlannedSetBuy(db, c, refs, b)) continue;
    if (room[group] <= 0) return false;
    room[group] -= 1;
  }
  return true;
}

/**
 * Whether a proposed look (owned slots + purchases) fits a capsule's set: checks combined slot cardinality, then for a
 * saved set every owned slot must be in `c.pieces` and purchases must fit; for a derived (unsaved) set the projected
 * union of existing derived pieces, newly introduced owned pieces (capped by the hard ceiling), and new purchases
 * (capped by the guide or ceiling when explicit) must stay within limits.
 */
export function lookFitsSet(db: DB, c: Capsule, slots: Slots, buys: { slot?: SlotKey; title: string; category: Category; replaces?: string }[] = [], explicit = false): boolean {
  if (!buysFitSlots(slots, buys)) return false;
  if (c.pieces) {
    return Object.values(slots).flat().every((r) => inSavedSet(db, c, r)) && buysFitSet(db, c, buys, explicit);
  }
  const refs = capsulePieceRefs(db, c);
  const known = new Set(refs.map(pieceKey));
  const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
  for (const r of refs) {
    const cat = pieceCategory(db, r);
    if (cat) counts[pieceGroup(cat)] += 1;
  }
  // Newly introduced owned pieces count toward the hard ceiling AND reduce remaining guide room for purchases.
  for (const r of uniquePieces(db, slotPieces(slots))) {
    const key = pieceKey(r);
    if (known.has(key)) continue;
    known.add(key);
    const cat = pieceCategory(db, r);
    if (!cat) return false;
    const g = pieceGroup(cat);
    if (counts[g] >= CAPSULE_LIMITS[g]) return false;
    counts[g] += 1;
  }
  const cap = explicit ? capsuleLimits(c) : capsuleGuide(c);
  for (const b of buys) {
    if (b.replaces) return false;
    const g = pieceGroup(b.category);
    if (isPlannedSetBuy(db, c, refs, b)) continue;
    if (counts[g] >= Math.min(CAPSULE_LIMITS[g], cap[g])) return false;
    counts[g] += 1;
  }
  return true;
}
