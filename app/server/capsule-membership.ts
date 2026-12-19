import type { Capsule, DB, Look, LookVariant, SlotRef, Slots } from './schema.ts';
import { SLOT_KEYS } from './schema.ts';
import { bump, findOr404, HttpError, now } from './store.ts';
import { capsulePieceRefs, fashionCapsules, freePlaces, inSavedSet, normalizePiece, pieceCategory, pieceGroup, pieceKey, pieceSetError, piecesOutsideSet, visibleCapsuleLooks } from '../src/capsule-pieces.ts';
import { replaceInSlots, wearsPiece, type ReplacePair } from '../src/capsule-replace.ts';
import { hasPieces, isBlockedEyewear } from '../src/lib.ts';
import { sameComposition, tooClose } from '../src/look-memory.ts';
import { targetKey, targetOf, variantsOf, type TargetIn } from '../src/look-variation.ts';
import { hiddenLookIds } from '../src/rating.ts';

export function requireParentCapsule(db: DB, id: string | undefined): Capsule {
  if (!id) throw new HttpError(400, 'Вибери капсулу для образу');
  const capsule = findOr404(db.capsules, id, 'Капсула');
  if (capsule.redirectCapsuleIds) throw new HttpError(409, 'Капсулу вже перенесено. Вибери чинну капсулу');
  return capsule;
}

const pieceTitle = (db: DB, r: SlotRef) =>
  (r.kind === 'item' ? db.items.find((i) => i.id === r.id)?.title : db.needs.find((n) => n.id === r.id)?.title) ?? r.id;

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
  if (!Array.isArray(raw)) throw new HttpError(400, 'Набір капсули — список речей');
  return raw.map((r) => {
    if (!r || typeof r !== 'object' || !['item', 'need', 'product'].includes((r as SlotRef).kind) || typeof (r as SlotRef).id !== 'string') {
      throw new HttpError(400, 'Набір капсули — список речей');
    }
    return { kind: (r as SlotRef).kind, id: (r as SlotRef).id };
  });
}

function unique(db: DB, refs: SlotRef[]): SlotRef[] {
  const seen = new Set<string>();
  return refs.map((r) => normalizePiece(db, r)).filter((r) => (seen.has(pieceKey(r)) ? false : (seen.add(pieceKey(r)), true)));
}

/** Why a piece cannot newly join a set (or take another's place): gone, inactive or merged, a closed purchase, eyewear the profile keeps out. */
function unavailablePiece(db: DB, r: SlotRef): HttpError | null {
  if (r.kind === 'item') {
    const item = db.items.find((i) => i.id === r.id);
    if (!item) return new HttpError(422, `Набір капсули: немає речі ${r.id}`);
    if (item.status === 'inactive' || item.mergedInto) return new HttpError(422, `«${item.title}» уже неактуальна`);
    if (isBlockedEyewear(db, item.title)) return new HttpError(422, 'Окуляри в образи не беру');
    return null;
  }
  if (r.kind === 'need') {
    const need = db.needs.find((n) => n.id === r.id);
    if (!need) return new HttpError(422, `Набір капсули: немає покупки ${r.id}`);
    if (need.status !== 'open') return new HttpError(422, `Покупка «${need.title}» уже закрита`);
    if (isBlockedEyewear(db, need.title)) return new HttpError(422, 'Окуляри в образи не беру');
    return null;
  }
  return new HttpError(422, 'У наборі капсули можуть бути лише речі й покупки');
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
    const planned = new Map<string, { c: Composition; slots: Slots }>();
    for (const c of withVariants(db, visible)) {
      if (!wearsPiece(db, c.comp.slots, from)) continue;
      const next = replaceInSlots(db, c.comp.slots, [{ from, to: purchase }]);
      if (!next) throw new HttpError(409, `Заміна порушить склад образу «${c.look.name}»`);
      planned.set(compositionKey(c), { c, slots: next.slots });
    }
    if (planned.size) assertProjectedCompositionsValid(db, fresh, capsule, visible, planned);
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

/** The most pairs one request may replace. */
const MAX_REPLACEMENTS = 40;

const badPairs = () => new HttpError(400, 'Заміни в наборі — список пар речей');

function oneRef(raw: unknown): SlotRef {
  if (!raw || typeof raw !== 'object' || !['item', 'need', 'product'].includes((raw as SlotRef).kind) || typeof (raw as SlotRef).id !== 'string' || !(raw as SlotRef).id) throw badPairs();
  return { kind: (raw as SlotRef).kind, id: (raw as SlotRef).id };
}

/** Pairs as sent: well formed, normalized to items and purchases, each piece in at most one pair (no chains, cycles or fan-in). */
function replacementPairs(db: DB, raw: unknown): ReplacePair[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badPairs();
  if (raw.length > MAX_REPLACEMENTS) throw new HttpError(400, 'Забагато замін за раз');
  const pairs = raw.map((p): ReplacePair => {
    if (!p || typeof p !== 'object') throw badPairs();
    const from = normalizePiece(db, oneRef((p as ReplacePair).from));
    const to = normalizePiece(db, oneRef((p as ReplacePair).to));
    if (from.kind === 'product' || to.kind === 'product') throw badPairs();
    if (pieceKey(from) === pieceKey(to)) throw new HttpError(400, 'Річ не можна замінити нею самою');
    return { from, to };
  });
  const keys = pairs.flatMap((p) => [pieceKey(p.from), pieceKey(p.to)]);
  if (new Set(keys).size !== keys.length) throw new HttpError(400, 'Заміни в наборі не можуть перетинатися');
  return pairs;
}

interface Composition { look: Look; variant?: LookVariant; comp: Look | LookVariant }
const compositionKey = (c: { look: Look; variant?: LookVariant }) => targetKey(targetOf(c.look, c.variant));
const withVariants = (db: DB, looks: Look[]): Composition[] =>
  looks.flatMap((look) => [{ look, comp: look }, ...variantsOf(db, look.id).map((variant) => ({ look, variant, comp: variant }))]);

const staleLooks = () => new HttpError(409, 'Образи в капсулі вже змінились — онови сторінку');

function affectedTargetKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new HttpError(400, 'Некоректний список образів для заміни');
  return raw.map((t) => {
    const { lookId, variantId, rev } = (t ?? {}) as { lookId?: unknown; variantId?: unknown; rev?: unknown };
    if (typeof lookId !== 'string' || (variantId !== undefined && variantId !== null && typeof variantId !== 'string') || !Number.isInteger(rev)) {
      throw new HttpError(400, 'Некоректний список образів для заміни');
    }
    return `${lookId}|${variantId ?? ''}|${rev}`;
  });
}

/**
 * One-click replacement of capsule pieces across its looks, all or nothing. Each pair takes a piece of the set out and
 * puts another of the same group in its place: in the set, its base, and every visible look and variant of the capsule
 * that wears it (each gets a new version). Before anything changes it checks that the pieces are still wearable, that
 * the looks it would change are exactly those the owner saw (`affectedTargets`, with their revisions), that every changed
 * outfit stays whole, and that no two outfits become the same, a copy of a look of another capsule, or too close —
 * and that no variant drifts away from its look. Returns the changed looks and variants; [] when there were no pairs.
 */
/** Variants reachable from `look` through `tooClose` edges within the look's family. */
function connectedVariants(db: DB, look: Look, family: LookVariant[], slots: (c: { look: Look; variant?: LookVariant }) => Slots): Set<string> {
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

/** Validates complete resulting wardrobe invariants for planned composition edits before mutating anything. */
function assertProjectedCompositionsValid(db: DB, fresh: DB, capsule: Capsule, visible: Look[], planned: Map<string, { c: Composition; slots: Slots }>) {
  const slotsOf = (c: { look: Look; variant?: LookVariant }) => planned.get(compositionKey(c))?.slots ?? (c.variant ?? c.look).slots;
  // 1. No two outfits of the capsule alike — hidden ones count, they are never made again.
  const own = withVariants(db, db.looks.filter((l) => l.capsuleId === capsule.id || capsule.lookIds.includes(l.id)));
  for (const [key, p] of planned) {
    if (own.some((o) => compositionKey(o) !== key && sameComposition(db, slotsOf(o), p.slots))) throw new HttpError(409, 'Заміна зробить два образи в капсулі однаковими');
  }
  // 2. Nor a copy of a look another capsule shows.
  const elsewhere = fashionCapsules(fresh).filter((c) => c.id !== capsule.id).flatMap((c) => withVariants(db, visibleCapsuleLooks(fresh, c)));
  for (const p of planned.values()) {
    if (elsewhere.some((o) => sameComposition(db, o.comp.slots, p.slots))) throw new HttpError(409, 'Такий образ уже є в іншій капсулі');
  }
  // 3. Projected visibility: no previously visible look may become hidden by drifting close to a disliked look.
  const projectedLooks = db.looks.map((l) => {
    const p = planned.get(compositionKey({ look: l }));
    return p ? { ...l, slots: p.slots } : l;
  });
  const hiddenAfter = hiddenLookIds({ ...db, looks: projectedLooks });
  for (const l of visible) {
    if (hiddenAfter.has(l.id)) throw new HttpError(409, 'Заміна зробить образ надто схожим на прихований');
  }
  // 4. Separate visible families stay separate: no composition of one family becomes ≤1 core piece from another family's look or variant.
  const mains = visible.filter((l) => hasPieces(l));
  const families = mains.map((look) => [{ look, comp: look as Look | LookVariant }, ...variantsOf(db, look.id).map((variant) => ({ look, variant, comp: variant as Look | LookVariant }))]);
  for (let i = 0; i < families.length; i++) {
    for (let j = i + 1; j < families.length; j++) {
      for (const a of families[i]) for (const b of families[j]) {
        if (!planned.has(compositionKey(a)) && !planned.has(compositionKey(b))) continue;
        if (tooClose(db, slotsOf(a), slotsOf(b)) && !tooClose(db, a.comp.slots, b.comp.slots)) throw new HttpError(409, 'Заміна зробить два образи в капсулі надто схожими');
      }
    }
  }
  // 5. Variant family connectivity: every variant previously connected to its parent look stays connected to it.
  for (const look of visible) {
    const family = variantsOf(db, look.id);
    if (!family.length) continue;
    if (!planned.has(compositionKey({ look })) && !family.some((variant) => planned.has(compositionKey({ look, variant })))) continue;
    const beforeConn = connectedVariants(db, look, family, (c) => (c.variant ?? c.look).slots);
    const afterConn = connectedVariants(db, look, family, slotsOf);
    if (family.some((v) => beforeConn.has(v.id) && !afterConn.has(v.id))) throw new HttpError(409, 'Заміна віддалить варіант від його образу');
  }
}

export function replaceCapsulePieces(db: DB, capsule: Capsule, body: { pieces?: unknown; base?: unknown; replacements?: unknown; affectedTargets?: unknown }): TargetIn[] {
  const pairs = replacementPairs(db, body.replacements);
  if (!pairs.length) {
    if (body.pieces !== undefined || body.base !== undefined) setCapsulePieces(db, capsule, body.pieces, body.base);
    return [];
  }
  const current = new Set(capsulePieceRefs(db, capsule).map(pieceKey));
  for (const { from, to } of pairs) {
    if (!current.has(pieceKey(from))) throw new HttpError(409, `«${pieceTitle(db, from)}» уже не в наборі капсули`);
    const unavailable = unavailablePiece(db, to);
    if (unavailable) throw unavailable;
    const fromCategory = pieceCategory(db, from);
    const toCategory = pieceCategory(db, to);
    if (!fromCategory || !toCategory || pieceGroup(fromCategory) !== pieceGroup(toCategory)) throw new HttpError(409, 'Вибери заміну з тієї самої групи речей');
  }
  const swap = (refs: SlotRef[]) => unique(db, refs.map((r) => pairs.find((p) => pieceKey(p.from) === pieceKey(normalizePiece(db, r)))?.to ?? r));
  let pieces: SlotRef[];
  if (body.pieces === null) throw new HttpError(400, 'Заміни потребують набору капсули');
  if (body.pieces !== undefined) {
    pieces = unique(db, refList(body.pieces));
    const keys = new Set(pieces.map(pieceKey));
    if (pairs.some((p) => !keys.has(pieceKey(p.to)) || keys.has(pieceKey(p.from)))) throw new HttpError(409, 'Набір капсули не збігається із замінами');
  } else pieces = swap(capsulePieceRefs(db, capsule));
  const keys = new Set(pieces.map(pieceKey));
  const base = body.base !== undefined ? body.base : swap(capsule.base ?? []).filter((r) => keys.has(pieceKey(r)));

  // A fresh array: the hidden-look cache is keyed on the array, so nothing computed earlier answers here.
  const fresh: DB = { ...db, looks: [...db.looks] };
  const visible = visibleCapsuleLooks(fresh, capsule);
  const affected = withVariants(db, visible).filter((c) => pairs.some((p) => wearsPiece(db, c.comp.slots, p.from)));
  // Always require the exact affected-target snapshot for replacements so concurrent look/variant edits cannot be clobbered.
  const sent = affectedTargetKeys(body.affectedTargets);
  const live = new Set(affected.map((c) => `${c.look.id}|${c.variant?.id ?? ''}|${c.comp.rev}`));
  if (new Set(sent).size !== sent.length || sent.length !== live.size || sent.some((k) => !live.has(k))) throw staleLooks();

  const planned = new Map<string, { c: Composition; slots: Slots; notes: string[] }>();
  for (const c of affected) {
    const next = replaceInSlots(db, c.comp.slots, pairs);
    if (!next) throw new HttpError(409, `Заміна порушить склад образу «${c.look.name}»`);
    planned.set(compositionKey(c), { c, slots: next.slots, notes: next.hit.map((p) => `«${pieceTitle(db, p.to)}» замість «${pieceTitle(db, p.from)}»`) });
  }
  assertProjectedCompositionsValid(db, fresh, capsule, visible, planned);

  // The set, its base and the misfit check see the planned compositions; nothing has changed yet.
  setCapsulePieces(db, capsule, pieces, base, [...planned.values()].map(({ c, slots }) => ({ lookId: c.look.id, variantId: c.variant?.id, nextSlots: slots })));
  const at = now();
  const changed: TargetIn[] = [];
  for (const { c, slots, notes } of planned.values()) {
    c.comp.version += 1;
    c.comp.slots = slots;
    c.comp.versions.push({ version: c.comp.version, slots, at, note: `Набір капсули: ${notes.join('; ')}` });
    c.comp.rev += 1;
    c.comp.updatedAt = at;
    changed.push(targetOf(c.look, c.variant));
  }
  // Compositions changed: later checks in this mutation must not reuse the hidden-look list computed for the old ones.
  if (changed.length) db.looks = [...db.looks];
  return changed;
}
