import type { Capsule, DB, Look, LookVariant, SlotRef, Slots } from './schema.ts';
import { SLOT_KEYS } from './schema.ts';
import { bump, findOr404, HttpError, now } from './store.ts';
import { capsulePieceRefs, freePlaces, inSavedSet, normalizePiece, pieceCategory, pieceGroup, pieceKey, pieceSetError, piecesOutsideSet, visibleCapsuleLooks } from '../src/capsule-pieces.ts';
import { compositionKey, normalizedSetKey, parseRefs, pieceTitle as sharedTitle, pieceUnavailable, projectCapsuleReplacements, replaceInSlots, uniquePieces, validateProjectedCompositions, wearsPiece, withVariants, type PlannedComposition, type Refusal } from '../src/capsule-replace.ts';
import { targetOf, variantsOf, type TargetIn } from '../src/look-variation.ts';

export function requireParentCapsule(db: DB, id: string | undefined): Capsule {
  if (!id) throw new HttpError(400, 'Вибери капсулу для образу');
  const capsule = findOr404(db.capsules, id, 'Капсула');
  if (capsule.redirectCapsuleIds) throw new HttpError(409, 'Капсулу вже перенесено. Вибери чинну капсулу');
  return capsule;
}

const pieceTitle = (db: DB, r: SlotRef) => sharedTitle(db, r);
const fail = (r: Refusal) => new HttpError(r.status, r.error);

/** A capsule with a saved set takes only looks made of its pieces (owner, 20.11). */
export function assertFitsCapsule(db: DB, slots: Slots, capsule: Capsule) {
  const outside = piecesOutsideSet(db, capsule, slots);
  if (!outside.length) return;
  throw new HttpError(409, `Поза набором капсули «${capsule.name}»: ${outside.map((r) => pieceTitle(db, r)).join(', ')}. Додай у набір або заміни`);
}

export function assertLookFits(db: DB, look: Look) {
  const capsule = look.capsuleId ? db.capsules.find((c) => c.id === look.capsuleId) : undefined;
  if (capsule) assertFitsCapsule(db, look.slots, capsule);
}

/** The composition being edited, with the pieces it is about to have: the set is checked against those. */
export interface Replacing { lookId: string; variantId?: string; nextSlots: Slots }

/** Saves the explicitly chosen outside piece in the same mutation as the look. */
export function addLookPieceToSet(db: DB, look: Look, revision: number, replaceKey?: string, replacing?: Replacing) {
  const capsule = requireParentCapsule(db, look.capsuleId ?? undefined);
  const outside = piecesOutsideSet(db, capsule, look.slots);
  if (!capsule.pieces || outside.length !== 1) throw new HttpError(409, 'Вибери одну річ поза набором капсули');
  const [piece] = outside;
  const category = pieceCategory(db, piece);
  if (!category) throw new HttpError(400, 'Річ не знайдено');
  const replacement = replaceKey ? capsule.pieces.find((ref) => pieceKey(normalizePiece(db, ref)) === replaceKey) : undefined;
  const replacementCategory = replacement && pieceCategory(db, replacement);
  if (replaceKey && (!replacementCategory || pieceGroup(replacementCategory) !== pieceGroup(category))) {
    throw new HttpError(409, 'Вибери заміну з тієї самої групи речей');
  }
  bump(capsule, revision);
  setCapsulePieces(db, capsule, [...capsule.pieces.filter((ref) => ref !== replacement), piece], undefined, replacing);
}

/** Update membership in both directions without changing the look's composition; its variants move with it. */
export function placeLook(db: DB, look: Look, capsule: Capsule) {
  assertFitsCapsule(db, look.slots, capsule);
  for (const v of variantsOf(db, look.id)) assertFitsCapsule(db, v.slots, capsule);
  for (const other of db.capsules) {
    if (other.id === capsule.id || !other.lookIds.includes(look.id)) continue;
    other.lookIds = other.lookIds.filter((id) => id !== look.id);
    bump(other, undefined);
  }
  if (!capsule.lookIds.includes(look.id)) {
    capsule.lookIds.push(look.id);
    bump(capsule, undefined);
  }
  look.capsuleId = capsule.id;
}

function refList(raw: unknown): SlotRef[] {
  const refs = parseRefs(raw);
  if (!refs) throw new HttpError(400, 'Набір капсули — список речей');
  return refs;
}

const unique = (db: DB, refs: SlotRef[]) => uniquePieces(db, refs);

/** Why a piece cannot newly join a set (or take another's place), as the HTTP error. */
export function unavailablePiece(db: DB, r: SlotRef): HttpError | null {
  const refusal = pieceUnavailable(db, r);
  return refusal ? fail(refusal) : null;
}

/**
 * Saves (or clears with null) a capsule's set and base. Every visible look of the
 * capsule must already be made of the new set; nothing is changed if one is not.
 * `replacing`: compositions about to change in the same mutation, checked with their next pieces.
 */
export function setCapsulePieces(db: DB, capsule: Capsule, rawPieces: unknown, rawBase: unknown, replacing?: Replacing | Replacing[]) {
  if (rawPieces === null) {
    delete capsule.pieces;
    delete capsule.base;
    return;
  }
  const pieces = rawPieces === undefined ? capsule.pieces : unique(db, refList(rawPieces));
  if (!pieces) throw new HttpError(400, 'Спершу збережи набір капсули');
  const keys = new Set(pieces.map(pieceKey));
  const base = rawBase === undefined
    ? (capsule.base ?? []).filter((r) => keys.has(pieceKey(r)))
    : rawBase === null ? [] : unique(db, refList(rawBase));
  const err = pieceSetError(db, pieces, base, capsule);
  if (err) throw new HttpError(422, err);
  // A piece new to the set must be one the owner can still wear or buy.
  const held = new Set(capsulePieceRefs(db, capsule).map(pieceKey));
  for (const r of pieces) {
    if (held.has(pieceKey(r))) continue;
    const unavailable = unavailablePiece(db, r);
    if (unavailable) throw unavailable;
  }
  const candidate = { ...capsule, pieces };
  // A look's variants are made of the set too (owner, 28.11). The compositions being edited count with their new pieces.
  const edits = replacing === undefined ? [] : Array.isArray(replacing) ? replacing : [replacing];
  const edited = (lookId: string, variantId?: string) => edits.find((e) => e.lookId === lookId && (e.variantId ?? undefined) === variantId)?.nextSlots;
  const compositions = visibleCapsuleLooks(db, capsule).flatMap((l) => [
    edited(l.id) ?? l.slots,
    ...variantsOf(db, l.id).map((v) => edited(l.id, v.id) ?? v.slots),
  ]);
  const misfits = compositions.filter((slots) => piecesOutsideSet(db, candidate, slots).length);
  if (misfits.length) {
    const outside = unique(db, misfits.flatMap((slots) => piecesOutsideSet(db, candidate, slots)));
    throw new HttpError(409, `Образів поза набором: ${misfits.length} (${outside.map((r) => pieceTitle(db, r)).join(', ')}). Спершу зміни ці образи`);
  }
  capsule.pieces = pieces;
  if (base.length) capsule.base = base;
  else delete capsule.base;
}

/** Options of a limited (undo) replacement in capsule sets. */
export interface SetReplaceOptions {
  /**
   * A partial undo: a set keeps the replaced piece while a visible look or variant of the capsule still wears it, and
   * takes the returning piece alongside it when a composition wears that (or the cover had changed this set).
   */
  keepIfUsed?: boolean;
  /** Capsules whose sets the cover changed: they get the returning piece back even when no composition wears it. */
  restore?: Set<string>;
}

/** A piece replaced across looks (merge, purchase, undo) is replaced in capsule sets too. Returns the changed capsules. */
export function replaceInSets(db: DB, match: (r: SlotRef) => boolean, replacement: SlotRef, capsuleIds?: Set<string>, options: SetReplaceOptions = {}): string[] {
  const next = normalizePiece(db, replacement);
  const nextKey = pieceKey(next);
  const changed: string[] = [];
  for (const c of db.capsules) {
    if (!c.pieces || (capsuleIds && !capsuleIds.has(c.id))) continue;
    if (!c.pieces.some(match) && !(c.base ?? []).some(match)) continue;
    if (options.keepIfUsed) {
      const compositions = visibleCapsuleLooks(db, c).flatMap((l) => [l.slots, ...variantsOf(db, l.id).map((v) => v.slots)]);
      const wears = (test: (r: SlotRef) => boolean) => compositions.some((slots) => SLOT_KEYS.some((k) => slots[k].some((r) => test(r) || test(normalizePiece(db, r)))));
      if (wears(match)) {
        // Another composition still wears the replaced piece: it stays in the set (closed set stays valid).
        const needed = wears((r) => pieceKey(r) === nextKey) || Boolean(options.restore?.has(c.id));
        if (!needed || inSavedSet(db, c, next)) continue;
        const nextPieces = unique(db, [...c.pieces, next]);
        if (pieceSetError(db, nextPieces, c.base ?? [], c)) throw new HttpError(409, `У капсулі «${c.name}» немає вільного місця, щоб повернути «${pieceTitle(db, next)}» у набір`);
        c.pieces = nextPieces;
        bump(c, undefined);
        changed.push(c.id);
        continue;
      }
    }
    c.pieces = unique(db, c.pieces.map((r) => (match(r) ? next : r)));
    if (c.base) c.base = unique(db, c.base.map((r) => (match(r) ? next : r)));
    bump(c, undefined);
    changed.push(c.id);
  }
  return changed;
}

/** A deleted item or purchase leaves every capsule set. */
export function stripFromSets(db: DB, kind: SlotRef['kind'], id: string) {
  const hit = (r: SlotRef) => r.kind === kind && r.id === id;
  for (const c of db.capsules) {
    if (!c.pieces || (!c.pieces.some(hit) && !(c.base ?? []).some(hit))) continue;
    c.pieces = c.pieces.filter((r) => !hit(r));
    if (c.base) {
      c.base = c.base.filter((r) => !hit(r));
      if (!c.base.length) delete c.base;
    }
    bump(c, undefined);
  }
}

/**
 * A purchase accepted with a proposed look (owner, 20.11): it fills a free place of the capsule's set, or takes the
 * place of the set piece it replaces — in the set, its base and the capsule's visible looks and their variants (each
 * gets a new version). Returns the looks (ids) and variants whose pieces changed.
 */
export function placePurchaseInSet(db: DB, capsule: Capsule, purchase: SlotRef, replaces?: string): TargetIn[] {
  const changed: TargetIn[] = [];
  if (!capsule.pieces || inSavedSet(db, capsule, purchase)) return changed;
  if (replaces) {
    const from = capsule.pieces.find((r) => pieceKey(r) === replaces);
    if (!from) throw new HttpError(409, 'Річ, яку замінює покупка, уже не в наборі капсули');
    const swap = (r: SlotRef) => (pieceKey(normalizePiece(db, r)) === replaces ? purchase : r);
    const title = pieceTitle(db, from);
    // Plan every composition first and validate full wardrobe invariants before mutating anything.
    const fresh: DB = { ...db, looks: [...db.looks] };
    const visible = visibleCapsuleLooks(fresh, capsule);
    const planned = new Map<string, PlannedComposition>();
    for (const c of withVariants(db, visible)) {
      if (!wearsPiece(db, c.comp.slots, from)) continue;
      const next = replaceInSlots(db, c.comp.slots, [{ from, to: purchase }]);
      if (!next) throw new HttpError(409, `Заміна порушить склад образу «${c.look.name}»`);
      planned.set(compositionKey(c), { c, slots: next.slots });
    }
    const invalid = validateProjectedCompositions(db, capsule, planned);
    if (invalid) throw fail(invalid);
    capsule.pieces = unique(db, capsule.pieces.map(swap));
    if (capsule.base) capsule.base = unique(db, capsule.base.map(swap));
    const at = now();
    for (const { c, slots } of planned.values()) {
      c.comp.version += 1;
      c.comp.slots = slots;
      c.comp.versions.push({ version: c.comp.version, slots, at, note: `Набір капсули: покупка замість «${title}»` });
      c.comp.rev += 1;
      c.comp.updatedAt = at;
      changed.push(targetOf(c.look, c.variant));
    }
    if (planned.size) db.looks = [...db.looks];
  } else {
    const category = pieceCategory(db, purchase);
    const free = freePlaces(db, capsule)!;
    if (!category || free[pieceGroup(category)] <= 0) throw new HttpError(409, `У наборі капсули «${capsule.name}» немає місця для «${pieceTitle(db, purchase)}». Що замінити?`);
    capsule.pieces = [...capsule.pieces, normalizePiece(db, purchase)];
  }
  bump(capsule, undefined);
  return changed;
}

/**
 * One-click replacement of capsule pieces across its looks, all or nothing. The shared projection
 * (projectCapsuleReplacements) checks the whole contract on the wardrobe as it is; this commits its plan: the set, its
 * base and every visible look and variant of the capsule that wears a replaced piece (each gets a new version).
 * Returns the changed looks and variants; [] when there were no pairs (a plain set save).
 */
export function replaceCapsulePieces(db: DB, capsule: Capsule, body: { pieces?: unknown; base?: unknown; replacements?: unknown; affectedTargets?: unknown }): TargetIn[] {
  if (body.replacements === undefined || body.replacements === null) {
    if (body.pieces !== undefined || body.base !== undefined) setCapsulePieces(db, capsule, body.pieces, body.base);
    return [];
  }
  const plan = projectCapsuleReplacements(db, capsule, body);
  if (!plan.ok) throw fail(plan);
  capsule.pieces = plan.pieces;
  if (plan.base.length) capsule.base = plan.base;
  else delete capsule.base;
  const at = now();
  const changed: TargetIn[] = [];
  for (const { c, slots, notes } of plan.planned) {
    c.comp.version += 1;
    c.comp.slots = slots;
    c.comp.versions.push({ version: c.comp.version, slots, at, note: `Набір капсули: ${(notes ?? []).join('; ')}` });
    c.comp.rev += 1;
    c.comp.updatedAt = at;
    changed.push(targetOf(c.look, c.variant));
  }
  // Compositions changed: later checks in this mutation must not reuse the hidden-look list computed for the old ones.
  if (changed.length) db.looks = [...db.looks];
  return changed;
}

/**
 * A set read from the looks is saved only against the set the owner saw: the union of pieces its visible looks use
 * may have changed meanwhile (another tab, the advisor), and saving over it would silently drop or add pieces.
 */
export function assertDerivedSnapshot(db: DB, capsule: Capsule, raw: unknown) {
  const expected = parseRefs(raw);
  if (!expected) throw new HttpError(400, 'Потрібен склад капсули, який ти бачив');
  if (normalizedSetKey(db, capsulePieceRefs(db, capsule)) !== normalizedSetKey(db, expected)) throw new HttpError(409, 'Склад капсули вже змінився — онови сторінку');
}

const badOps = () => new HttpError(400, 'Некоректна зміна набору капсули');

/**
 * Quick membership toggles (the item page): adds and removes computed against the set as it is now, inside the write,
 * so nothing the owner did not see is dropped. A piece worn in a visible look or variant of the capsule never leaves
 * (it is replaced from the capsule page); a new piece must be wearable; all three groups stay within the hard ceiling.
 * An item waiting for confirmation joins as it is: its status is never changed here.
 */
export function applyPieceOps(db: DB, capsule: Capsule, raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw badOps();
  const { add: rawAdd, remove: rawRemove, ...rest } = raw as { add?: unknown; remove?: unknown };
  if (Object.keys(rest).length) throw badOps();
  const add = rawAdd === undefined ? [] : parseRefs(rawAdd);
  const remove = rawRemove === undefined ? [] : parseRefs(rawRemove);
  if (!add || !remove || !(add.length + remove.length)) throw badOps();
  const addN = unique(db, add);
  const removeN = unique(db, remove);
  if (addN.length !== add.length || removeN.length !== remove.length) throw badOps();
  const removeKeys = new Set(removeN.map(pieceKey));
  if (addN.some((r) => removeKeys.has(pieceKey(r)) || r.kind === 'product')) throw badOps();
  const current = unique(db, capsule.pieces ?? capsulePieceRefs(db, capsule));
  const held = new Set(current.map(pieceKey));
  const fresh: DB = { ...db, looks: [...db.looks] };
  const compositions = withVariants(db, visibleCapsuleLooks(fresh, capsule));
  for (const r of removeN) {
    if (!held.has(pieceKey(r))) throw new HttpError(409, `«${pieceTitle(db, r)}» уже не в наборі капсули`);
    if (compositions.some((c) => wearsPiece(db, c.comp.slots, r))) throw new HttpError(409, `«${pieceTitle(db, r)}» є в образах капсули — заміни її на сторінці капсули`);
  }
  for (const r of addN) {
    if (held.has(pieceKey(r))) throw new HttpError(409, `«${pieceTitle(db, r)}» уже в наборі капсули`);
    const unavailable = unavailablePiece(db, r);
    if (unavailable) throw unavailable;
  }
  const pieces = [...current.filter((r) => !removeKeys.has(pieceKey(r))), ...addN];
  const base = (capsule.base ?? []).map((r) => normalizePiece(db, r)).filter((r) => !removeKeys.has(pieceKey(r)));
  const err = pieceSetError(db, pieces, base, capsule);
  if (err) throw new HttpError(422, err);
  capsule.pieces = pieces;
  if (base.length) capsule.base = base;
  else delete capsule.base;
}
