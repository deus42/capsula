import { Fragment, useMemo, useRef, useState } from 'react';
import { Check, Pencil, Plus } from 'lucide-react';
import type { Capsule, Category, SlotRef, Slots } from '../api.ts';
import { api, thumb } from '../api.ts';
import { useApp, useDb } from '../store.tsx';
import { CATEGORY_LABEL, isBlockedEyewear, resolveRef } from '../lib.ts';
import { MAX_BASE_PIECES, capsuleGuide, capsuleLimits, capsuleSet, pieceCategory, pieceGroup, pieceKey, visibleCapsuleLooks, type CapsulePiece, type PieceGroup } from '../capsule-pieces.ts';
import { replaceInSlots, wearsPiece } from '../capsule-replace.ts';
import { Badge, CategoryIcon, Modal } from './ui.tsx';
import { LOOKS, t, plural as pluralize } from '../i18n.ts';

const looksText = (n: number) => (n ? pluralize(n, LOOKS) : t('без образів'));
const combosText = (n: number) => pluralize(n, { one: '{n} поєднання', few: '{n} поєднання', many: '{n} поєднань' });
const IN_LOOKS = { one: 'в {n} образі', few: 'в {n} образах', many: 'в {n} образах' };
const UPDATES = { one: 'оновиться в {n} образі', few: 'оновиться в {n} образах', many: 'оновиться в {n} образах' };
const GROUP_TEXT: Record<PieceGroup, string> = { garments: 'Одяг', shoes: 'Взуття', accessories: 'Аксесуари' };
const CATEGORIES = Object.keys(CATEGORY_LABEL) as Category[];
type PieceFilter = Category | 'all' | 'sport' | 'new' | 'needs_confirmation' | 'confirmed';
const SPORT = /(?:^|[^\p{L}])(?:спорт(?:ивн\p{L}*)?|зал|біг|вело|плавання|тріатлон|фітнес|gym|sport|sports|running|cycling|swimming|triathlon|fitness)(?=$|[^\p{L}])/iu;
// A legacy multisport flag (accessoryLimit 4) still reads as a sport capsule.
const sportCapsule = (capsule: Capsule) => capsule.accessoryLimit === 4 || SPORT.test([capsule.name, ...capsule.situations].join(' '));
const ROLE_ORDER = ['layer', 'top', 'bottom', 'shoes', 'accessories'];
const byRole = (a: CapsulePiece, b: CapsulePiece) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || Number(b.base) - Number(a.base) || b.looks - a.looks;
const pieceHref = (r: SlotRef) => (r.kind === 'item' ? `/wardrobe/${r.id}` : `/shopping?need=${r.id}`);

/**
 * «Речі» under a capsule's looks (owner, 20.11): its garments in the order they are worn,
 * then — after a fine line — shoes and accessories, each with how many looks it makes.
 */
export function CapsuleSetSection({ capsule }: { capsule: Capsule }) {
  const db = useDb();
  const [editing, setEditing] = useState(false);
  const set = useMemo(() => capsuleSet(db, capsule), [db, capsule]);
  const garments = set.pieces.filter((p) => p.group === 'garments').sort(byRole);
  const extras = set.pieces.filter((p) => p.group !== 'garments').sort(byRole);
  // The count stays calm: red only past the hard ceiling; a capsule past its soft guide is only «велика».
  const over = set.over.includes('garments');
  const big = !over && set.aboveGuide.includes('garments');
  const note = [set.combinations > 0 && combosText(set.combinations), big && t('велика капсула')].filter(Boolean).join(' · ');
  const tile = (p: CapsulePiece) => {
    const r = resolveRef(db, p.ref);
    const art = r.art ?? r.photo;
    return (
      <a key={pieceKey(p.ref)} className="wtile" href={pieceHref(p.ref)}>
        <div className="img">
          {art ? <img src={thumb(art, 480)} alt={r.title} loading="lazy" /> : <span className="render-ph"><CategoryIcon category={r.category} size={22} /></span>}
          {r.inactive && <span className="tl"><Badge tone="glass">{t('неактуальна')}</Badge></span>}
        </div>
        <span className="nm">{r.title}</span>
        <span className="set-meta">
          {!p.owned && <span className="buy-label">{t('докупити')}</span>}
          <span>{[p.base && t('база'), looksText(p.looks)].filter(Boolean).join(' · ')}</span>
        </span>
      </a>
    );
  };
  return (
    <section className="capsule-set" aria-label={t('Речі капсули')}>
      <div className="section-head">
        <h2 className="h2">{t('Речі')} <span className={`count${over ? ' over' : ''}`}>{set.counts.garments}</span></h2>
        <div className="row">
          {note && <span className="set-combos">{note}</span>}
          <button type="button" className="btn sm" onClick={() => setEditing(true)}>
            {set.pieces.length ? <><Pencil size={14} /> {t('Редагувати речі')}</> : <><Plus size={14} /> {t('Додати річ')}</>}
          </button>
        </div>
      </div>
      {garments.length > 0 && <div className="ward-grid">{garments.map(tile)}</div>}
      {extras.length > 0 && <div className="ward-grid small set-extras">{extras.map(tile)}</div>}
      {editing && <CapsuleSetDialog capsule={capsule} onClose={() => setEditing(false)} />}
    </section>
  );
}

function CapsuleSetDialog({ capsule, onClose }: { capsule: Capsule; onClose: () => void }) {
  const db = useDb();
  const { act } = useApp();
  const [{ initial, rev }] = useState(() => ({ initial: initialSetDraft(db, capsule), rev: capsule.rev }));
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    const result = await act(() => api('PATCH', `/api/capsules/${capsule.id}`, { rev, ...setDraftPayload(draft) }), t('Збережено'));
    setSaving(false);
    if (result) onClose();
  };
  return <Modal title={initial.pieces.length ? t('Редагувати речі') : t('Додати річ')} wide onClose={() => { if (!saving) onClose(); }} footer={<>
    <button type="button" className="btn" disabled={saving} onClick={onClose}>{t('Скасувати')}</button>
    <button type="button" className="btn primary" disabled={saving || Boolean(draft.pending || draft.replacing) || sameSetDraft(draft, initial)} onClick={() => void save()}>{t('Зберегти')}</button>
  </>}>
    <CapsuleSetEditor capsule={capsule} draft={draft} onChange={setDraft} bare />
  </Modal>;
}

/** A composition a replacement changes, with the revision the owner saw (the server refuses if it moved on). */
export interface AffectedTarget { lookId: string; variantId?: string; rev: number }

/** One piece of the set replaced by another across the capsule's looks, waiting for «Зберегти». */
export interface DraftReplacement {
  from: SlotRef;
  to: SlotRef;
  /** `to` was already in the set: undoing keeps it there. */
  toWasInSet: boolean;
  /** `from` was a base piece, and `to` took its base place. */
  fromWasBase: boolean;
  toBase: boolean;
  targets: AffectedTarget[];
}

export interface SetDraft {
  pieces: SlotRef[];
  base: string[];
  /** A piece waiting for the owner to pick which piece of its full group it replaces. */
  pending: SlotRef | null;
  /** True when `pending` came from undoing a replacement of a base piece at the ceiling. */
  pendingWasBase?: boolean;
  /** Pre-undo state saved when undoing at ceiling: restored verbatim if the owner cancels `pending`. */
  pendingRollback?: { pieces: SlotRef[]; base: string[]; replacements: DraftReplacement[] };
  /** A piece worn in looks, waiting for the owner to pick the piece that takes its place in them. */
  replacing: SlotRef | null;
  replacements: DraftReplacement[];
}

export const initialSetDraft = (db: Parameters<typeof capsuleSet>[0], capsule: Capsule): SetDraft => ({
  pieces: capsuleSet(db, capsule).pieces.map((p) => p.ref),
  base: (capsule.base ?? []).map(pieceKey),
  pending: null,
  replacing: null,
  replacements: [],
});

/**
 * The set editor (owner, 24.11: «зручніше»): one scroll. The capsule's pieces come first as cards, the rest of the wardrobe
 * and the purchases follow as the same cards. A click ticks or unticks a card in place, so nothing jumps or disappears.
 * The counts stay in sight. A piece worn in looks is replaced in one click: the same cards below offer what can take
 * its place in every look, and the rest fade. A full group asks, right there, which piece the new one replaces.
 */
export function CapsuleSetEditor({ capsule, draft, onChange, bare }: { capsule: Capsule; draft: SetDraft; onChange: (next: SetDraft) => void; bare?: boolean }) {
  const db = useDb();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<PieceFilter>(() => sportCapsule(capsule) ? 'sport' : 'all');
  // The pieces the editor opened with keep their place at the top; everything else stays in the catalogue, ticked or not.
  const [opened] = useState(() => draft.pieces);
  const searchInput = useRef<HTMLInputElement>(null);
  const limits = capsuleLimits();
  const guide = capsuleGuide(capsule);
  const groupOf = (r: SlotRef): PieceGroup => {
    const c = pieceCategory(db, r);
    return c ? pieceGroup(c) : 'garments';
  };
  const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
  for (const r of draft.pieces) counts[groupOf(r)] += 1;
  const groups = Object.keys(limits) as PieceGroup[];
  const aboveGuide = groups.filter((g) => counts[g] > guide[g] && counts[g] <= limits[g]);
  const inSet = new Set(draft.pieces.map(pieceKey));
  const openedKeys = new Set(opened.map(pieceKey));
  const pendingKey = draft.pending ? pieceKey(draft.pending) : null;
  const pendingGroup = draft.pending ? groupOf(draft.pending) : null;
  const replacingKey = draft.replacing ? pieceKey(draft.replacing) : null;
  const search = query.trim().toLocaleLowerCase();
  const matches = (...values: Array<string | undefined>) => values.join(' ').toLocaleLowerCase().includes(search);
  const availableItems = db.items.filter((i) => i.status !== 'inactive' && !i.mergedInto && !openedKeys.has(`item:${i.id}`));
  const availableNeeds = db.needs.filter((n) => n.status === 'open' && !openedKeys.has(`need:${n.id}`));
  const availableCategories = new Set([...availableItems, ...availableNeeds].map((piece) => piece.category));
  const isNew = (item: typeof availableItems[number]) => item.origin === 'intake' && item.status === 'needs_confirmation';
  const filters: { key: PieceFilter; label: string; available?: boolean }[] = [
    { key: 'all', label: 'Усі речі' },
    { key: 'sport', label: 'Спорт' },
    { key: 'new', label: 'Нові з фото', available: availableItems.some(isNew) },
    ...CATEGORIES.map((category) => ({ key: category, label: CATEGORY_LABEL[category], available: availableCategories.has(category) })),
    { key: 'needs_confirmation', label: 'Звірити', available: availableItems.some((item) => item.status === 'needs_confirmation') },
    { key: 'confirmed', label: 'Мої речі', available: availableItems.some((item) => item.status === 'confirmed') },
  ];
  const items = availableItems.filter((item) => {
    const inFilter = filter === 'sport' ? item.sport : filter === 'new' ? isNew(item) : filter === 'all' || filter === item.category || filter === item.status;
    return inFilter && matches(item.title, t(CATEGORY_LABEL[item.category]), item.brand, item.model);
  });
  const needs = availableNeeds.filter((need) => (
    (filter === 'all' || filter === need.category || (filter === 'sport' && need.forCapsule === capsule.id))
    && matches(need.title, t(CATEGORY_LABEL[need.category]))
  ));
  const roleOf = (r: SlotRef) => {
    const c = pieceCategory(db, r);
    return c === 'outerwear' ? 'layer' : c === 'trousers' || c === 'shorts' || c === 'skirts' ? 'bottom' : c === 'shoes' || c === 'accessories' ? c : 'top';
  };
  const byWear = (a: SlotRef, b: SlotRef) => ROLE_ORDER.indexOf(roleOf(a)) - ROLE_ORDER.indexOf(roleOf(b));
  const own = [...opened].sort(byWear);
  const looks = visibleCapsuleLooks(db, capsule);
  // Every visible composition of the capsule: its looks and their variants, with the revision the owner sees.
  const compositions: { look: (typeof looks)[number]; variantId?: string; slots: Slots; rev: number }[] = looks.flatMap((look) => [
    { look, slots: look.slots, rev: look.rev },
    ...(db.variants ?? []).filter((v) => v.lookId === look.id).map((v) => ({ look, variantId: v.id, slots: v.slots, rev: v.rev })),
  ]);
  const wearing = (ref: SlotRef) => compositions.filter((c) => wearsPiece(db, c.slots, ref));
  // A piece worn only in a variant still holds its look's place in the set.
  const usedIn = (ref: SlotRef) => looks.filter((look) => wearing(ref).some((c) => c.look.id === look.id));

  /** Drops replacements made obsolete by their piece coming back into the set. */
  const commit = (next: SetDraft) => onChange({ ...next, replacements: next.replacements.filter((x) => !next.pieces.some((r) => pieceKey(r) === pieceKey(x.from))) });

  /** Whether `to` can take `from`'s place: wearable, the same group, in no other pending replacement, and fitting every look that wears `from`. */
  const canReplace = (from: SlotRef, to: SlotRef) => {
    const toKey = pieceKey(to);
    if (toKey === pieceKey(from)) return false;
    const active = draft.replacements.filter((x) => pieceKey(x.from) !== toKey);
    if (active.some((x) => [pieceKey(x.from), pieceKey(x.to)].includes(toKey) || [pieceKey(x.from), pieceKey(x.to)].includes(pieceKey(from)))) return false;
    const item = to.kind === 'item' ? db.items.find((i) => i.id === to.id) : undefined;
    const need = to.kind === 'need' ? db.needs.find((n) => n.id === to.id) : undefined;
    if (item ? item.status === 'inactive' || item.mergedInto : need?.status !== 'open') return false;
    if (isBlockedEyewear(db, (item ?? need)!.title)) return false;
    if (groupOf(to) !== groupOf(from)) return false;
    const pairs = [...active.map(({ from: f, to: t2 }) => ({ from: f, to: t2 })), { from, to }];
    return wearing(from).every((c) => replaceInSlots(db, c.slots, pairs) !== null);
  };

  /** `to` takes `from`'s place in the set, its base and — on saving — every look that wears it. */
  const replace = (from: SlotRef, to: SlotRef, restorePendingBase = false) => {
    const fromKey = pieceKey(from);
    const toKey = pieceKey(to);
    const toWasInSet = inSet.has(toKey);
    const at = draft.pieces.findIndex((r) => pieceKey(r) === fromKey);
    const pieces = draft.pieces.filter((r) => pieceKey(r) !== fromKey);
    if (!toWasInSet) pieces.splice(at < 0 ? pieces.length : at, 0, to);
    const fromWasBase = draft.base.includes(fromKey);
    const baseWithoutFrom = draft.base.filter((k) => k !== fromKey);
    const toBase = (fromWasBase || restorePendingBase) && groupOf(to) === 'garments' && !baseWithoutFrom.includes(toKey) && baseWithoutFrom.length < MAX_BASE_PIECES;
    const base = [...baseWithoutFrom, ...(toBase ? [toKey] : [])];
    const worn = wearing(from);
    const replacements = worn.length
      ? [...draft.replacements, { from, to, toWasInSet, fromWasBase, toBase: fromWasBase && toBase, targets: worn.map((c) => ({ lookId: c.look.id, ...(c.variantId ? { variantId: c.variantId } : {}), rev: c.rev })) }]
      : draft.replacements;
    commit({ pieces, base, pending: null, pendingWasBase: undefined, pendingRollback: undefined, replacing: null, replacements });
  };

  const cancelPending = () => {
    if (draft.pendingRollback) {
      commit({ ...draft.pendingRollback, pending: null, pendingWasBase: undefined, pendingRollback: undefined, replacing: null });
      return;
    }
    commit({ ...draft, pending: null, pendingWasBase: undefined, pendingRollback: undefined });
  };

  const undoReplacement = (x: DraftReplacement) => {
    const toKey = pieceKey(x.to);
    const fromKey = pieceKey(x.from);
    const keepTo = x.toWasInSet || openedKeys.has(toKey);
    const at = draft.pieces.findIndex((r) => pieceKey(r) === toKey);
    let pieces = keepTo ? draft.pieces : draft.pieces.filter((r) => pieceKey(r) !== toKey);
    let base = x.toBase ? draft.base.filter((k) => k !== toKey) : draft.base;
    const replacements = draft.replacements.filter((r) => r !== x);
    const g = groupOf(x.from);
    if (!pieces.some((r) => pieceKey(r) === fromKey)) {
      // A full group asks which piece makes room, instead of going past the ceiling (preserving base + rollback on cancel).
      if (pieces.filter((r) => groupOf(r) === g).length >= limits[g]) {
        return commit({
          pieces,
          base,
          pending: x.from,
          pendingWasBase: x.fromWasBase,
          pendingRollback: { pieces: draft.pieces, base: draft.base, replacements: draft.replacements },
          replacing: null,
          replacements,
        });
      }
      pieces = [...pieces];
      pieces.splice(!keepTo && at >= 0 ? at : pieces.length, 0, x.from);
      if (x.fromWasBase && !base.includes(fromKey) && base.length < MAX_BASE_PIECES) base = [...base, fromKey];
    }
    commit({ pieces, base, pending: null, pendingWasBase: undefined, pendingRollback: undefined, replacing: null, replacements });
  };

  const add = (ref: SlotRef) => {
    const g = groupOf(ref);
    const atLimit = counts[g] >= limits[g];
    commit(atLimit ? { ...draft, pending: ref, pendingWasBase: undefined, pendingRollback: undefined, replacing: null } : { ...draft, pieces: [...draft.pieces, ref], pending: null, pendingWasBase: undefined, pendingRollback: undefined, replacing: null });
    return !atLimit;
  };
  const remove = (r: SlotRef) => {
    const key = pieceKey(r);
    commit({ ...draft, pieces: draft.pieces.filter((ref) => pieceKey(ref) !== key), base: draft.base.filter((k) => k !== key), replacing: null });
  };
  /** Whether an in-set piece can make room for `draft.pending` without colliding with an existing replacement. */
  const canMakeRoomForPending = (ref: SlotRef) => {
    if (!draft.pending) return false;
    const key = pieceKey(ref);
    if (!inSet.has(key) || groupOf(ref) !== pendingGroup) return false;
    // Never replace a piece already serving as a replacement destination (would create a chain or drop its source).
    if (draft.replacements.some((x) => pieceKey(x.to) === key)) return false;
    return usedIn(ref).length ? canReplace(ref, draft.pending) : true;
  };
  /** Which cards answer a click while a piece waits for its replacement or for room. */
  const selectable = (ref: SlotRef) => {
    const key = pieceKey(ref);
    if (draft.replacing) return key === replacingKey || canReplace(draft.replacing, ref);
    if (draft.pending) return key === pendingKey || canMakeRoomForPending(ref);
    return true;
  };
  const toggle = (ref: SlotRef) => {
    const key = pieceKey(ref);
    if (draft.replacing) {
      if (key === replacingKey) return commit({ ...draft, replacing: null });
      if (canReplace(draft.replacing, ref)) replace(draft.replacing, ref);
      return;
    }
    if (draft.pending) {
      if (key === pendingKey) return cancelPending();
      if (canMakeRoomForPending(ref)) replace(ref, draft.pending, Boolean(draft.pendingWasBase));
      return;
    }
    const made = draft.replacements.find((x) => pieceKey(x.to) === key);
    if (made && inSet.has(key)) return undoReplacement(made);
    if (inSet.has(key)) {
      if (usedIn(ref).length) return commit({ ...draft, replacing: ref, pending: null, pendingWasBase: undefined });
      return remove(ref);
    }
    return add(ref);
  };
  const toggleBase = (r: SlotRef) => {
    const k = pieceKey(r);
    if (draft.base.includes(k)) commit({ ...draft, base: draft.base.filter((x) => x !== k) });
    else if (draft.base.length < MAX_BASE_PIECES) commit({ ...draft, base: [...draft.base, k] });
  };
  const title = (r: SlotRef) => resolveRef(db, r).title;
  const card = (ref: SlotRef) => {
    const piece = resolveRef(db, ref);
    const art = piece.art ?? piece.photo;
    const key = pieceKey(ref);
    const on = inSet.has(key);
    const isBase = draft.base.includes(key);
    const dim = !selectable(ref);
    const state = [on && 'on', (key === pendingKey || key === replacingKey) && 'pending', dim && 'dim'].filter(Boolean).join(' ');
    return (
      <div className="set-card" key={key}>
        <button className={`own-pick${state ? ` ${state}` : ''}`} type="button" aria-pressed={on} disabled={dim} onClick={(event) => {
          if (toggle(ref) === true && event.detail === 0) searchInput.current?.focus();
        }}>
          <span className="img">
            {art ? <img src={thumb(art, 240)} alt="" loading="lazy" /> : <CategoryIcon category={piece.category} size={22} />}
            {on && <span className="tick" aria-hidden="true"><Check size={12} strokeWidth={2.5} /></span>}
          </span>
          <span>{piece.title}{ref.kind === 'need' && <span className="buy"> · {t('докупити')}</span>}</span>
        </button>
        {on && groupOf(ref) === 'garments' && (
          <button type="button" className={`quiet-toggle${isBase ? ' on' : ''}`} aria-pressed={isBase} disabled={!isBase && draft.base.length >= MAX_BASE_PIECES} onClick={() => toggleBase(ref)}>{t('база')}</button>
        )}
      </div>
    );
  };
  const choices = (label: string, refs: SlotRef[], className = '') => refs.length > 0 && (
    <div className={`set-choice-group${className}`} role="group" aria-label={label}>
      <h3>{label}</h3>
      <div className="own-picks">{refs.map(card)}</div>
    </div>
  );
  const replacingLooks = draft.replacing ? usedIn(draft.replacing) : [];
  const lookLinks = (list: typeof looks) => list.map((look, i) => <Fragment key={look.id}>{i ? ', ' : ''}<a href={`/looks/${look.id}`}>{look.name}</a></Fragment>);

  return (
    <div className="field full set-edit">
      {!bare && <span>{t('Речі')}</span>}
      <div className="set-bar">
        <p className="set-counts">
          {groups.map((g) => (
            <span key={g} className={counts[g] > limits[g] ? 'over' : ''}>{t(GROUP_TEXT[g])} {counts[g]}</span>
          ))}
        </p>
        {aboveGuide.length > 0 && (
          <p className="set-hint">{t('Велика капсула · орієнтир {list}', { list: aboveGuide.map((g) => `${t(GROUP_TEXT[g]).toLocaleLowerCase()} ${guide[g]}`).join(', ') })}</p>
        )}
        {draft.replacements.map((x) => (
          <p key={pieceKey(x.from)} className="set-note" role="status">
            <span>«{title(x.from)}» → «{title(x.to)}» · {pluralize(new Set(x.targets.map((target) => target.lookId)).size, UPDATES)}</span>
            <button type="button" className="quiet-toggle" onClick={() => undoReplacement(x)}>{t('Скасувати')}</button>
          </p>
        ))}
        {draft.replacing && (
          <p className="set-note" role="status">
            <span>«{title(draft.replacing)}» {pluralize(replacingLooks.length, IN_LOOKS)} ({lookLinks(replacingLooks)}) — {t('вибери заміну нижче')}</span>
            <button type="button" className="quiet-toggle" onClick={() => commit({ ...draft, replacing: null })}>{t('Скасувати')}</button>
          </p>
        )}
        {draft.pending && pendingGroup && (
          <p className="set-note" role="status">
            <span>{t('{group} уже {n}: вибери нижче, що замінить «{title}»', { group: t(GROUP_TEXT[pendingGroup]), n: counts[pendingGroup], title: title(draft.pending) })}</span>
            <button type="button" className="quiet-toggle" onClick={cancelPending}>{t('Скасувати')}</button>
          </p>
        )}
      </div>
      {choices(t('Речі капсули'), own, ' set-own')}
      <div className="filters set-filters" role="group" aria-label={t('Категорії')}>
        {filters.filter(({ key, available }) => available !== false || key === filter).map(({ key, label }) => (
          <button key={key} type="button" className={key === filter ? 'on' : undefined} aria-pressed={key === filter} onClick={() => setFilter(key)}>{t(label)}</button>
        ))}
      </div>
      <input ref={searchInput} type="search" className="input" aria-label={t('Пошук речі')} placeholder={t('Пошук речі')} value={query} onChange={(event) => setQuery(event.target.value)} />
      {items.length + needs.length > 0 ? (
        <div className="set-choices">
          {choices(t('Мої речі'), items.map(({ id }) => ({ kind: 'item', id })))}
          {choices(t('Докупити'), needs.map(({ id }) => ({ kind: 'need', id })))}
        </div>
      ) : <p className="muted small" role="status">{t('Нічого відповідного не знайдено')}</p>}
    </div>
  );
}

/** What the modal sends when the set changed: refs, the base as refs of the set, and the replacements with the looks they change. */
export function setDraftPayload(draft: SetDraft) {
  const byKey = new Map(draft.pieces.map((r) => [pieceKey(r), r]));
  const payload = { pieces: draft.pieces, base: draft.base.map((k) => byKey.get(k)).filter((r): r is SlotRef => Boolean(r)) };
  if (!draft.replacements.length) return payload;
  const targets = new Map<string, AffectedTarget>();
  for (const x of draft.replacements) for (const target of x.targets) {
    const key = `${target.lookId}|${target.variantId ?? ''}`;
    const prev = targets.get(key);
    if (!prev || target.rev < prev.rev) targets.set(key, target);
  }
  return { ...payload, replacements: draft.replacements.map(({ from, to }) => ({ from, to })), affectedTargets: [...targets.values()] };
}

export const sameSetDraft = (a: SetDraft, b: SetDraft) =>
  a.pieces.map(pieceKey).join('|') === b.pieces.map(pieceKey).join('|') && [...a.base].sort().join('|') === [...b.base].sort().join('|')
  && a.replacements.length === b.replacements.length;
