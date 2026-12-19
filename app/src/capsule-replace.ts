import type { Capsule, DB, Look, LookVariant, SlotKey, SlotRef, Slots } from '../server/schema.ts';
import { DEFAULT_ROLE, capsulePieceRefs, fashionCapsules, normalizePiece, pieceCategory, pieceGroup, pieceKey, pieceSetError, piecesOutsideSet, visibleCapsuleLooks } from './capsule-pieces.ts';
import { SLOT_CATEGORIES, hasPieces, isBlockedEyewear } from './lib.ts';
import { sameComposition, tooClose } from './look-memory.ts';
import { targetKey, targetOf, variantsOf } from './look-variation.ts';
import { hiddenLookIds } from './rating.ts';

/**
 * One-click replacement of a capsule piece across its looks (shared by the server and the set editor, so the editor
 * offers exactly the replacements the server accepts). A pair names a set piece and the piece taking its place.
 */
export interface ReplacePair { from: SlotRef; to: SlotRef }

type PieceDb = Pick<DB, 'items' | 'needs' | 'products'>;

const SLOTS: SlotKey[] = ['top', 'layer', 'bottom', 'shoes', 'accessories'];
const keyOf = (db: PieceDb, r: SlotRef) => pieceKey(normalizePiece(db, r));
/** Physical piece identity: follows shop products to their purchase and covered purchases to their covering item. */
export function resolvedKey(db: PieceDb, r: SlotRef): string {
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

/** A refusal: the HTTP status and the message the server answers with (the editor only needs `ok`). */
export interface Refusal { ok: false; status: number; error: string }
const refuse = (status: number, error: string): Refusal => ({ ok: false, status, error });

export const pieceTitle = (db: PieceDb, r: SlotRef) =>
  (r.kind === 'item' ? db.items.find((i) => i.id === r.id)?.title : db.needs.find((n) => n.id === r.id)?.title) ?? r.id;

/** Why a piece cannot newly join a set (or take another's place): gone, inactive or merged, a closed purchase, eyewear the profile keeps out. */
export function pieceUnavailable(db: DB, r: SlotRef): Refusal | null {
  if (r.kind === 'item') {
    const item = db.items.find((i) => i.id === r.id);
    if (!item) return refuse(422, `Набір капсули: немає речі ${r.id}`);
    if (item.status === 'inactive' || item.mergedInto) return refuse(422, `«${item.title}» уже неактуальна`);
    if (isBlockedEyewear(db, item.title)) return refuse(422, 'Окуляри в образи не беру');
    return null;
  }
  if (r.kind === 'need') {
    const need = db.needs.find((n) => n.id === r.id);
    if (!need) return refuse(422, `Набір капсули: немає покупки ${r.id}`);
    if (need.status !== 'open') return refuse(422, `Покупка «${need.title}» уже закрита`);
    if (isBlockedEyewear(db, need.title)) return refuse(422, 'Окуляри в образи не беру');
    return null;
  }
  return refuse(422, 'У наборі капсули можуть бути лише речі й покупки');
}

/** The most pairs one request may replace. */
export const MAX_REPLACEMENTS = 40;

const PAIRS_TEXT = 'Заміни в наборі — список пар речей';
const SET_TEXT = 'Набір капсули — список речей';

/** A well-formed list of refs, or null. */
export function parseRefs(raw: unknown): SlotRef[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SlotRef[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object' || !['item', 'need', 'product'].includes((r as SlotRef).kind) || typeof (r as SlotRef).id !== 'string' || !(r as SlotRef).id) return null;
    out.push({ kind: (r as SlotRef).kind, id: (r as SlotRef).id });
  }
  return out;
}

/** Refs normalized to items and purchases, each once, in their first order. */
export function uniquePieces(db: Pick<DB, 'products'>, refs: SlotRef[]): SlotRef[] {
  const seen = new Set<string>();
  return refs.map((r) => normalizePiece(db, r)).filter((r) => (seen.has(pieceKey(r)) ? false : (seen.add(pieceKey(r)), true)));
}

/** One order-free key of a set as normalized pieces (what the owner saw compared with what the server holds). */
export const normalizedSetKey = (db: Pick<DB, 'products'>, refs: SlotRef[]) => uniquePieces(db, refs).map(pieceKey).sort().join('|');

/** Pairs as sent: well formed, normalized to items and purchases, each piece in at most one pair (no chains, cycles or fan-in). */
function replacementPairs(db: DB, raw: unknown): ReplacePair[] | Refusal {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return refuse(400, PAIRS_TEXT);
  if (raw.length > MAX_REPLACEMENTS) return refuse(400, 'Забагато замін за раз');
  const pairs: ReplacePair[] = [];
  for (const p of raw) {
    if (!p || typeof p !== 'object') return refuse(400, PAIRS_TEXT);
    const [from, to] = [parseRefs([(p as ReplacePair).from]), parseRefs([(p as ReplacePair).to])].map((x) => (x ? normalizePiece(db, x[0]) : null));
    if (!from || !to || from.kind === 'product' || to.kind === 'product') return refuse(400, PAIRS_TEXT);
    if (pieceKey(from) === pieceKey(to)) return refuse(400, 'Річ не можна замінити нею самою');
    pairs.push({ from, to });
  }
  const keys = pairs.flatMap((p) => [pieceKey(p.from), pieceKey(p.to)]);
  if (new Set(keys).size !== keys.length) return refuse(400, 'Заміни в наборі не можуть перетинатися');
  return pairs;
}

export interface CompositionRef { look: Look; variant?: LookVariant; comp: Look | LookVariant }
export const compositionKey = (c: { look: Look; variant?: LookVariant }) => targetKey(targetOf(c.look, c.variant));
export const withVariants = (db: Pick<DB, 'variants'>, looks: Look[]): CompositionRef[] =>
  looks.flatMap((look) => [{ look, comp: look }, ...variantsOf(db, look.id).map((variant) => ({ look, variant, comp: variant }))]);

/** Variants reachable from `look` through `tooClose` edges within the look's family. */
export function connectedVariants(db: DB, look: Look, family: LookVariant[], slots: (c: { look: Look; variant?: LookVariant }) => Slots): Set<string> {
  const reached = new Set<string>(['']);
  let grew = true;
  while (grew) {
    grew = false;
    for (const v of family) {
      if (reached.has(v.id)) continue;
      const vs = slots({ look, variant: v });
      const near = (reached.has('') && tooClose(db, slots({ look }), vs))
        || family.some((o) => reached.has(o.id) && tooClose(db, slots({ look, variant: o }), vs));
      if (near) {
        reached.add(v.id);
        grew = true;
      }
    }
  }
  return reached;
}

/** A planned composition edit: the look (and variant) and its next pieces. */
export interface PlannedComposition { c: CompositionRef; slots: Slots; notes?: string[] }

/**
 * The full resulting wardrobe invariants for planned composition edits of one capsule, before anything changes:
 * 1. no two outfits of the capsule alike (hidden looks and variants count: they are never made again);
 * 2. no copy of a look another visible fashion capsule shows;
 * 3. no visible look drifts close to a disliked look and becomes hidden;
 * 4. separate visible families stay separate (no composition of one becomes ≤ 1 core piece from another's);
 * 5. every variant connected to its look stays connected.
 * `db` is the wardrobe as it is now; nothing in it is changed. `all` holds every composition edit planned in the same
 * write across capsules (default: this capsule's): rules 2 and 3 compare against the whole projected wardrobe, so two
 * simultaneous edits in two capsules can never make their looks alike. Returns null or the refusal.
 */
export function validateProjectedCompositions(db: DB, capsule: Capsule, planned: Map<string, PlannedComposition>, all: Map<string, PlannedComposition> = planned, postDb: DB = db): Refusal | null {
  if (!planned.size) return null;
  // A fresh array: the hidden-look cache is keyed on the array, so nothing computed earlier answers here.
  const fresh: DB = { ...db, looks: [...db.looks] };
  const visible = visibleCapsuleLooks(fresh, capsule);
  const slotsOf = (c: { look: Look; variant?: LookVariant }) => planned.get(compositionKey(c))?.slots ?? all.get(compositionKey(c))?.slots ?? (c.variant ?? c.look).slots;
  const own = withVariants(db, db.looks.filter((l) => l.capsuleId === capsule.id || capsule.lookIds.includes(l.id)));
  for (const [key, p] of planned) {
    if (own.some((o) => compositionKey(o) !== key && sameComposition(postDb, slotsOf(o), p.slots))) return refuse(409, 'Заміна зробить два образи в капсулі однаковими');
  }
  const elsewhere = fashionCapsules(fresh).filter((c) => c.id !== capsule.id).flatMap((c) => withVariants(db, visibleCapsuleLooks(fresh, c)));
  for (const p of planned.values()) {
    if (elsewhere.some((o) => sameComposition(postDb, slotsOf(o), p.slots))) return refuse(409, 'Такий образ уже є в іншій капсулі');
  }
  const projectedLooks = db.looks.map((l) => {
    const p = planned.get(compositionKey({ look: l })) ?? all.get(compositionKey({ look: l }));
    return p ? { ...l, slots: p.slots } : l;
  });
  // Rule 3 spans every capsule: covering or editing a disliked look must never hide a visible look in another capsule.
  const hiddenBefore = hiddenLookIds(fresh);
  const hiddenAfter = hiddenLookIds({ ...postDb, looks: projectedLooks });
  for (const l of db.looks) {
    if (!hiddenBefore.has(l.id) && hiddenAfter.has(l.id)) return refuse(409, 'Заміна зробить образ надто схожим на прихований');
  }
  const families = visible.filter((l) => hasPieces(l)).map((look) => withVariants(db, [look]));
  for (let i = 0; i < families.length; i++) {
    for (let j = i + 1; j < families.length; j++) {
      for (const a of families[i]) for (const b of families[j]) {
        if (!planned.has(compositionKey(a)) && !planned.has(compositionKey(b))) continue;
        if (tooClose(postDb, slotsOf(a), slotsOf(b)) && !tooClose(db, a.comp.slots, b.comp.slots)) return refuse(409, 'Заміна зробить два образи в капсулі надто схожими');
      }
    }
  }
  for (const look of visible) {
    const family = variantsOf(db, look.id);
    if (!family.length) continue;
    if (!planned.has(compositionKey({ look })) && !family.some((variant) => planned.has(compositionKey({ look, variant })))) continue;
    const beforeConn = connectedVariants(db, look, family, (c) => (c.variant ?? c.look).slots);
    const afterConn = connectedVariants(postDb, look, family, slotsOf);
    if (family.some((v) => beforeConn.has(v.id) && !afterConn.has(v.id))) return refuse(409, 'Заміна віддалить варіант від його образу');
  }
  return null;
}

export interface AffectedTargetIn { lookId: string; variantId?: string; rev: number }

function affectedTargetKeys(raw: unknown): string[] | Refusal {
  const bad = refuse(400, 'Некоректний список образів для заміни');
  if (!Array.isArray(raw)) return bad;
  const out: string[] = [];
  for (const t of raw) {
    const { lookId, variantId, rev } = (t ?? {}) as { lookId?: unknown; variantId?: unknown; rev?: unknown };
    if (typeof lookId !== 'string' || (variantId !== undefined && variantId !== null && typeof variantId !== 'string') || !Number.isInteger(rev)) return bad;
    out.push(`${lookId}|${variantId ?? ''}|${rev}`);
  }
  return out;
}

/** The capsule's visible compositions (looks and their variants) that wear any piece. */
export function compositionsWearing(db: DB, capsule: Capsule, refs: SlotRef[]): CompositionRef[] {
  const fresh: DB = { ...db, looks: [...db.looks] };
  return withVariants(db, visibleCapsuleLooks(fresh, capsule)).filter((c) => refs.some((r) => wearsPiece(db, c.comp.slots, r)));
}

/** What a set change sends: the set as the owner leaves it, its base, the pairs and the compositions they change. */
export interface ReplacementInput { pieces?: unknown; base?: unknown; replacements?: unknown; affectedTargets?: unknown }

export interface ReplacementPlan {
  ok: true;
  pairs: ReplacePair[];
  /** The resulting normalized set and base. */
  pieces: SlotRef[];
  base: SlotRef[];
  planned: PlannedComposition[];
}

/**
 * The complete server contract of a capsule set change with replacements, run on a snapshot without changing it:
 * pairs well formed and disjoint; each `from` in the set, each `to` wearable and of the same group; the compositions
 * it changes exactly those the owner saw (`affectedTargets`, with revisions); every changed outfit whole; the five
 * projected composition invariants; and the resulting set: within the hard ceiling in every group, new pieces
 * wearable, every visible composition (as planned) made of it. The server commits the returned plan; the set editor
 * asks the same question of its frozen snapshot, so it offers exactly what the server accepts.
 */
export function projectCapsuleReplacements(db: DB, capsule: Capsule, input: ReplacementInput): ReplacementPlan | Refusal {
  const pairs = replacementPairs(db, input.replacements);
  if (!Array.isArray(pairs)) return pairs;
  if (!pairs.length) return refuse(400, PAIRS_TEXT);
  const currentRefs = capsulePieceRefs(db, capsule);
  const current = new Set(currentRefs.map(pieceKey));
  for (const { from, to } of pairs) {
    if (!current.has(pieceKey(from))) return refuse(409, `«${pieceTitle(db, from)}» уже не в наборі капсули`);
    const unavailable = pieceUnavailable(db, to);
    if (unavailable) return unavailable;
    const fromCategory = pieceCategory(db, from);
    const toCategory = pieceCategory(db, to);
    if (!fromCategory || !toCategory || pieceGroup(fromCategory) !== pieceGroup(toCategory)) return refuse(409, 'Вибери заміну з тієї самої групи речей');
  }
  const swap = (refs: SlotRef[]) => uniquePieces(db, refs.map((r) => pairs.find((p) => pieceKey(p.from) === pieceKey(normalizePiece(db, r)))?.to ?? r));
  let pieces: SlotRef[];
  if (input.pieces === null) return refuse(400, 'Заміни потребують набору капсули');
  if (input.pieces !== undefined) {
    const parsed = parseRefs(input.pieces);
    if (!parsed) return refuse(400, SET_TEXT);
    pieces = uniquePieces(db, parsed);
    const keys = new Set(pieces.map(pieceKey));
    if (pairs.some((p) => !keys.has(pieceKey(p.to)) || keys.has(pieceKey(p.from)))) return refuse(409, 'Набір капсули не збігається із замінами');
  } else pieces = swap(currentRefs);
  const keys = new Set(pieces.map(pieceKey));
  let base: SlotRef[];
  if (input.base === undefined) base = swap(capsule.base ?? []).filter((r) => keys.has(pieceKey(r)));
  else if (input.base === null) base = [];
  else {
    const parsed = parseRefs(input.base);
    if (!parsed) return refuse(400, SET_TEXT);
    base = uniquePieces(db, parsed);
  }

  // Always require the exact affected-target snapshot so concurrent look and variant edits cannot be clobbered.
  const affected = compositionsWearing(db, capsule, pairs.map((p) => p.from));
  const sent = affectedTargetKeys(input.affectedTargets);
  if (!Array.isArray(sent)) return sent;
  const live = new Set(affected.map((c) => `${c.look.id}|${c.variant?.id ?? ''}|${c.comp.rev}`));
  if (new Set(sent).size !== sent.length || sent.length !== live.size || sent.some((k) => !live.has(k))) return refuse(409, 'Образи в капсулі вже змінились — онови сторінку');

  const planned = new Map<string, PlannedComposition>();
  for (const c of affected) {
    const next = replaceInSlots(db, c.comp.slots, pairs);
    if (!next) return refuse(409, `Заміна порушить склад образу «${c.look.name}»`);
    planned.set(compositionKey(c), { c, slots: next.slots, notes: next.hit.map((p) => `«${pieceTitle(db, p.to)}» замість «${pieceTitle(db, p.from)}»`) });
  }
  const invariant = validateProjectedCompositions(db, capsule, planned);
  if (invariant) return invariant;

  // The resulting set: the ceiling in all three groups, new pieces wearable, no visible composition outside it.
  const err = pieceSetError(db, pieces, base, capsule);
  if (err) return refuse(422, err);
  for (const r of pieces) {
    if (current.has(pieceKey(r))) continue;
    const unavailable = pieceUnavailable(db, r);
    if (unavailable) return unavailable;
  }
  const candidate = { ...capsule, pieces };
  const fresh: DB = { ...db, looks: [...db.looks] };
  const compositions = withVariants(db, visibleCapsuleLooks(fresh, capsule)).map((c) => planned.get(compositionKey(c))?.slots ?? c.comp.slots);
  const misfits = compositions.filter((slots) => piecesOutsideSet(db, candidate, slots).length);
  if (misfits.length) {
    const outside = uniquePieces(db, misfits.flatMap((slots) => piecesOutsideSet(db, candidate, slots)));
    return refuse(409, `Образів поза набором: ${misfits.length} (${outside.map((r) => pieceTitle(db, r)).join(', ')}). Спершу зміни ці образи`);
  }
  return { ok: true, pairs, pieces, base, planned: [...planned.values()] };
}
