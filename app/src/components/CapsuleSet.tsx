import { useMemo, useState } from 'react';
import { Check, Pencil, Plus, RefreshCw, X } from 'lucide-react';
import type { Capsule, SlotRef } from '../api.ts';
import { api, thumb } from '../api.ts';
import { useApp, useDb, useLeaveGuard } from '../store.tsx';
import { CATEGORY_LABEL, SLOT_CATEGORIES, isBlockedEyewear, resolveRef } from '../lib.ts';
import { CAPSULE_LIMITS, DEFAULT_ROLE, MAX_BASE_PIECES, capsuleGuide, capsuleSet, pieceCategory, pieceGroup, pieceKey, type CapsulePiece, type PieceGroup, type PieceRole } from '../capsule-pieces.ts';
import { isCapsuleHidden } from '../rating.ts';
import { applyReplace, canReplace, draftPayload, freeze, groupOf, initialDraft, rebaseDraft, reservedKeys, sameDraft, setSignature, wornLooks, type DB, type DraftReplacement, type Frozen, type SetDraft } from '../capsule-set-draft.ts';
import { Badge, CategoryIcon, Modal } from './ui.tsx';
import { LOOKS, t, plural as pluralize } from '../i18n.ts';


const looksText = (n: number) => (n ? pluralize(n, LOOKS) : t('без образів'));
const combosText = (n: number) => pluralize(n, { one: '{n} поєднання', few: '{n} поєднання', many: '{n} поєднань' });
const UPDATES = { one: 'Оновиться в {n} образі', few: 'Оновиться в {n} образах', many: 'Оновиться в {n} образах' };
const GROUP_TEXT: Record<PieceGroup, string> = { garments: 'Одяг', shoes: 'Взуття', accessories: 'Аксесуари' };
const GROUPS = Object.keys(CAPSULE_LIMITS) as PieceGroup[];
const ROLES: PieceRole[] = ['layer', 'top', 'bottom', 'shoes', 'accessories'];
const ROLE_TEXT: Record<PieceRole, string> = { layer: 'Шари', top: 'Верхи', bottom: 'Низи', shoes: 'Взуття', accessories: 'Аксесуари' };
const SPORT = /(?:^|[^\p{L}])(?:спорт(?:ивн\p{L}*)?|зал|біг|вело|плавання|тріатлон|фітнес|gym|sport|sports|running|cycling|swimming|triathlon|fitness)(?=$|[^\p{L}])/iu;
// A legacy multisport flag (accessoryLimit 4) still reads as a sport capsule.
const sportCapsule = (capsule: Capsule) => capsule.accessoryLimit === 4 || SPORT.test([capsule.name, ...capsule.situations].join(' '));
const pieceHref = (r: SlotRef) => (r.kind === 'item' ? `/wardrobe/${r.id}` : `/shopping?need=${r.id}`);
type AddFilter = 'all' | 'own' | 'buy' | 'sport';
const ADD_FILTERS: { key: AddFilter; label: string }[] = [{ key: 'all', label: 'Усі' }, { key: 'own', label: 'Мої речі' }, { key: 'buy', label: 'Покупки' }, { key: 'sport', label: 'Спорт' }];

function Thumb({ db, r, w = 240 }: { db: DB; r: SlotRef; w?: number }) {
  const piece = resolveRef(db, r);
  const art = piece.art ?? piece.photo;
  return art ? <img src={thumb(art, w)} alt="" loading="lazy" /> : <span className="render-ph"><CategoryIcon category={piece.category} size={20} /></span>;
}

/** A group count against its guide: red only past the hard ceiling. */
function GroupCounts({ counts, guide }: { counts: Record<PieceGroup, number>; guide: Record<PieceGroup, number> }) {
  return (
    <span className="set-counts">
      {GROUPS.map((g) => <span key={g} className={counts[g] > CAPSULE_LIMITS[g] ? 'over' : undefined}>{t(GROUP_TEXT[g])} {counts[g]}/{guide[g]}</span>)}
    </span>
  );
}

/**
 * «Речі» under a capsule's looks: its pieces in rows by where they are worn (layers, tops, bottoms, shoes,
 * accessories). «Редагувати склад» turns the same rows into the editor, in place, with one save for the whole change.
 */
export function CapsuleSetSection({ capsule, editing, onEditing }: { capsule: Capsule; editing: boolean; onEditing: (on: boolean) => void }) {
  const db = useDb();
  const { actResult } = useApp();
  const set = useMemo(() => capsuleSet(db, capsule), [db, capsule]);
  const hidden = isCapsuleHidden(db, capsule);
  const [frozen, setFrozen] = useState<Frozen | null>(null);
  const [draft, setDraft] = useState<SetDraft | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState<PieceRole | null>(null);
  const [replacing, setReplacing] = useState<SlotRef | null>(null);
  const active = editing && frozen && draft ? { f: frozen, draft } : null;
  const dirty = Boolean(active && !sameDraft(active.draft, initialDraft(active.f)));
  useLeaveGuard(dirty);
  const drifted = Boolean(active && (conflict || setSignature(db, capsule) !== active.f.signature));

  const start = () => {
    const f = freeze(db, capsule);
    setFrozen(f);
    setDraft(initialDraft(f));
    setConflict(false);
    onEditing(true);
  };
  const stop = () => {
    setFrozen(null);
    setDraft(null);
    setAdding(null);
    setReplacing(null);
    setConflict(false);
    onEditing(false);
  };
  const rebase = () => {
    if (!active) return;
    const f = freeze(db, capsule);
    setDraft(rebaseDraft(active.f, active.draft, f));
    setFrozen(f);
    setConflict(false);
  };
  const save = async () => {
    if (!active) return;
    setSaving(true);
    const result = await actResult(() => api('PATCH', `/api/capsules/${capsule.id}`, draftPayload(active.f, active.draft)), t('Збережено'));
    setSaving(false);
    if (result.ok) stop();
    // The draft stays as it was: the owner rebases it on the fresh capsule or cancels.
    else if (result.status === 409) setConflict(true);
  };

  const guide = capsuleGuide(capsule);
  const note = [set.combinations > 0 && combosText(set.combinations), set.aboveGuide.length > 0 && t('велика капсула')].filter(Boolean).join(' · ');

  if (!active) {
    const byRole = (role: PieceRole) => set.pieces.filter((p) => p.role === role).sort((a, b) => Number(b.base) - Number(a.base) || b.looks - a.looks);
    const tile = (p: CapsulePiece) => {
      const r = resolveRef(db, p.ref);
      return (
        <a key={pieceKey(p.ref)} className="wtile" href={pieceHref(p.ref)}>
          <div className="img">
            <Thumb db={db} r={p.ref} w={480} />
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
          <h2 className="h2">{t('Речі')}</h2>
          {!hidden && (
            <button type="button" className="btn sm" onClick={start}>
              <Pencil size={14} /> {t('Редагувати склад')}
            </button>
          )}
        </div>
        <p className="set-summary"><GroupCounts counts={set.counts} guide={guide} />{note && <span className="set-combos">{note}</span>}</p>
        {ROLES.map((role) => {
          const pieces = byRole(role);
          if (!pieces.length) return null;
          return (
            <div key={role} className="set-row" role="group" aria-label={t(ROLE_TEXT[role])}>
              <h3>{t(ROLE_TEXT[role])} <span className="count">{pieces.length}</span></h3>
              <div className={`ward-grid${role === 'shoes' || role === 'accessories' ? ' small' : ''}`}>{pieces.map(tile)}</div>
            </div>
          );
        })}
      </section>
    );
  }

  const { f } = active;
  const d = active.draft;
  const commit = (next: SetDraft) => setDraft(next);
  const reserved = reservedKeys(d);
  const inSet = new Set(d.pieces.map(pieceKey));
  const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
  for (const r of d.pieces) counts[groupOf(f.db, r)] += 1;
  const title = (r: SlotRef) => resolveRef(f.db, r).title;
  const roleOf = (r: SlotRef): PieceRole => {
    const replaced = d.replacements.find((x) => pieceKey(x.to) === pieceKey(r));
    const known = f.roles.get(pieceKey(replaced ? replaced.from : r));
    if (known) return known;
    const c = pieceCategory(f.db, r);
    return c ? DEFAULT_ROLE[c] : 'top';
  };

  const add = (r: SlotRef) => {
    const g = groupOf(f.db, r);
    if (counts[g] >= CAPSULE_LIMITS[g]) commit({ ...d, pending: r, pendingWasBase: undefined, pendingRollback: undefined });
    else commit({ ...d, pieces: [...d.pieces, r], pending: null });
  };
  const remove = (r: SlotRef) => {
    const key = pieceKey(r);
    commit({ ...d, pieces: d.pieces.filter((p) => pieceKey(p) !== key), base: d.base.filter((k) => k !== key) });
  };
  const toggleBase = (r: SlotRef) => {
    const k = pieceKey(r);
    if (d.base.includes(k)) commit({ ...d, base: d.base.filter((x) => x !== k) });
    else if (d.base.length < MAX_BASE_PIECES) commit({ ...d, base: [...d.base, k] });
  };
  const undo = (x: DraftReplacement) => {
    const toKey = pieceKey(x.to);
    const fromKey = pieceKey(x.from);
    const keepTo = x.toWasInSet;
    const at = d.pieces.findIndex((r) => pieceKey(r) === toKey);
    let pieces = keepTo ? d.pieces : d.pieces.filter((r) => pieceKey(r) !== toKey);
    let base = x.toBase ? d.base.filter((k) => k !== toKey) : d.base;
    const replacements = d.replacements.filter((r) => r !== x);
    const g = groupOf(f.db, x.from);
    // A full group asks which piece makes room instead of going past the ceiling; cancelling restores the draft as it was.
    if (pieces.filter((r) => groupOf(f.db, r) === g).length >= CAPSULE_LIMITS[g]) {
      return commit({ pieces, base, replacements, pending: x.from, pendingWasBase: x.fromWasBase, pendingRollback: { pieces: d.pieces, base: d.base, replacements: d.replacements } });
    }
    pieces = [...pieces];
    pieces.splice(!keepTo && at >= 0 ? at : pieces.length, 0, x.from);
    if (x.fromWasBase && !base.includes(fromKey) && base.length < MAX_BASE_PIECES) base = [...base, fromKey];
    commit({ pieces, base, replacements, pending: null });
  };
  const cancelPending = () => {
    if (d.pendingRollback) commit({ ...d.pendingRollback, pending: null });
    else commit({ ...d, pending: null, pendingWasBase: undefined, pendingRollback: undefined });
  };
  /** A piece of the full group gives its place to the waiting one: unworn it leaves, worn it is replaced in its looks. */
  const canMakeRoom = (r: SlotRef) => Boolean(d.pending) && !reserved.has(pieceKey(r)) && groupOf(f.db, r) === groupOf(f.db, d.pending!) && canReplace(f, { ...d, pending: null }, r, d.pending!);

  const editTile = (r: SlotRef) => {
    const key = pieceKey(r);
    const worn = wornLooks(f, r);
    const isReserved = reserved.has(key);
    const replaced = d.replacements.find((x) => pieceKey(x.to) === key);
    const garment = groupOf(f.db, r) === 'garments';
    const isBase = d.base.includes(key);
    const name = title(r);
    return (
      <div key={key} className="set-tile">
        <span className="img"><Thumb db={f.db} r={r} /></span>
        <span className="set-tile-text">
          <span className="nm">{name}</span>
          <span className="set-meta">
            {r.kind === 'need' && <span className="buy-label">{t('докупити')}</span>}
            <span>{replaced ? t('замість «{title}»', { title: title(replaced.from) }) : looksText(worn)}</span>
          </span>
        </span>
        <span className="set-tile-actions">
          <button type="button" className="icon-btn" disabled={isReserved} aria-label={t('Замінити «{title}»', { title: name })} title={t('Замінити')} onClick={() => setReplacing(r)}><RefreshCw size={15} /></button>
          {garment && (
            <button type="button" className={`quiet-toggle${isBase ? ' on' : ''}`} aria-pressed={isBase} disabled={!isBase && d.base.length >= MAX_BASE_PIECES} aria-label={t('База: «{title}»', { title: name })} onClick={() => toggleBase(r)}>{t('база')}</button>
          )}
          <button type="button" className="icon-btn" disabled={isReserved || worn > 0} aria-label={t('Прибрати «{title}»', { title: name })} title={worn > 0 ? t('Є в образах — заміни') : t('Прибрати')} onClick={() => remove(r)}><X size={15} /></button>
        </span>
      </div>
    );
  };

  return (
    <section className="capsule-set editing" aria-label={t('Речі капсули')}>
      <div className="set-savebar" role="group" aria-label={t('Редагувати склад')}>
        <GroupCounts counts={counts} guide={guide} />
        <span className="grow" />
        <button type="button" className="btn sm ghost" disabled={saving} onClick={stop}>{t('Скасувати')}</button>
        <button type="button" className="btn sm primary" disabled={saving || drifted || Boolean(d.pending) || !dirty} onClick={() => void save()}>{t('Зберегти')}</button>
      </div>
      {drifted && (
        <p className="set-note" role="status">
          <span>{t('Склад або образи капсули змінились в іншій вкладці')}</span>
          <button type="button" className="quiet-toggle" onClick={rebase}>{t('Оновити склад')}</button>
        </p>
      )}
      {d.replacements.map((x) => (
        <p key={pieceKey(x.from)} className="set-note" role="status">
          <span>«{title(x.from)}» → «{title(x.to)}» · {pluralize(wornLooks(f, x.from), UPDATES).toLocaleLowerCase()}</span>
          <button type="button" className="quiet-toggle" onClick={() => undo(x)}>{t('Скасувати')}</button>
        </p>
      ))}
      {ROLES.map((role) => {
        const pieces = d.pieces.filter((r) => roleOf(r) === role);
        return (
          <div key={role} className="set-row" role="group" aria-label={t(ROLE_TEXT[role])}>
            <h3>{t(ROLE_TEXT[role])} <span className="count">{pieces.length}</span></h3>
            <div className="set-tiles">
              {pieces.map(editTile)}
              <button type="button" className="set-tile add" aria-label={t('Додати в «{role}»', { role: t(ROLE_TEXT[role]) })} onClick={() => setAdding(role)}>
                <Plus size={16} /> <span>{t('Додати')}</span>
              </button>
            </div>
          </div>
        );
      })}
      {adding && <AddPicker f={f} draft={d} role={adding} onPick={(r) => { setAdding(null); add(r); }} onClose={() => setAdding(null)} />}
      {replacing && <ReplacePicker f={f} draft={d} from={replacing} onPick={(to) => { setReplacing(null); commit(applyReplace(f, d, replacing, to)); }} onClose={() => setReplacing(null)} />}
      {d.pending && (
        <Modal title={t('{group} уже {n}: вибери нижче, що замінить «{title}»', { group: t(GROUP_TEXT[groupOf(f.db, d.pending)]), n: counts[groupOf(f.db, d.pending)], title: title(d.pending) })} onClose={cancelPending}>
          <PickList db={f.db} groups={[{ label: t('У цій капсулі'), refs: d.pieces.filter(canMakeRoom) }]} onPick={(r) => commit(applyReplace(f, { ...d, pending: null }, r, d.pending!, Boolean(d.pendingWasBase)))} />
        </Modal>
      )}
    </section>
  );
}

/** Pieces to choose from, in groups, as quiet cards; an empty list says so. */
function PickList({ db, groups, onPick, marked }: { db: DB; groups: { label: string; refs: SlotRef[] }[]; onPick: (r: SlotRef) => void; marked?: Set<string> }) {
  const shown = groups.filter((g) => g.refs.length);
  if (!shown.length) return <p className="muted small" role="status">{t('Нічого відповідного не знайдено')}</p>;
  return (
    <div className="set-choices">
      {shown.map((g) => (
        <div key={g.label} className="set-choice-group" role="group" aria-label={g.label}>
          <h3>{g.label}</h3>
          <div className="own-picks">
            {g.refs.map((r) => {
              const piece = resolveRef(db, r);
              const on = marked?.has(pieceKey(r));
              return (
                <button key={pieceKey(r)} type="button" className="own-pick" onClick={() => onPick(r)}>
                  <span className="img">
                    <Thumb db={db} r={r} />
                    {on && <span className="tick" aria-hidden="true"><Check size={12} strokeWidth={2.5} /></span>}
                  </span>
                  <span>{piece.title}{r.kind === 'need' && <span className="buy"> · {t('докупити')}</span>}{on && <span className="buy"> · {t('вже в капсулі')}</span>}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Wardrobe pieces and purchases that fit one row of the set, with search and quiet filters. */
function AddPicker({ f, draft, role, onPick, onClose }: { f: Frozen; draft: SetDraft; role: PieceRole; onPick: (r: SlotRef) => void; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<AddFilter>(() => (sportCapsule(f.capsule) ? 'sport' : 'all'));
  const db = f.db;
  const fits = new Set(SLOT_CATEGORIES[role]);
  const taken = new Set([...draft.pieces.map(pieceKey), ...reservedKeys(draft)]);
  const search = query.trim().toLocaleLowerCase();
  const matches = (...values: Array<string | undefined>) => values.join(' ').toLocaleLowerCase().includes(search);
  const items = filter === 'buy' ? [] : db.items.filter((i) => i.status !== 'inactive' && !i.mergedInto && fits.has(i.category) && !taken.has(`item:${i.id}`) && !isBlockedEyewear(db, i.title)
    && (filter !== 'sport' || i.sport) && matches(i.title, t(CATEGORY_LABEL[i.category]), i.brand, i.model));
  const needs = filter === 'own' ? [] : db.needs.filter((n) => n.status === 'open' && fits.has(n.category) && !taken.has(`need:${n.id}`) && !isBlockedEyewear(db, n.title)
    && (filter !== 'sport' || n.forCapsule === f.capsule.id) && matches(n.title, t(CATEGORY_LABEL[n.category])));
  return (
    <Modal title={t('Додати · {role}', { role: t(ROLE_TEXT[role]) })} onClose={onClose}>
      <div className="set-picker">
        <input type="search" className="input" aria-label={t('Пошук речі')} placeholder={t('Пошук речі')} value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="filters set-filters" role="group" aria-label={t('Фільтр')}>
          {ADD_FILTERS.map(({ key, label }) => <button key={key} type="button" className={key === filter ? 'on' : undefined} aria-pressed={key === filter} onClick={() => setFilter(key)}>{t(label)}</button>)}
        </div>
        <PickList db={db} groups={[{ label: t('Мої речі'), refs: items.map((i) => ({ kind: 'item' as const, id: i.id })) }, { label: t('Покупки'), refs: needs.map((n) => ({ kind: 'need' as const, id: n.id })) }]} onPick={onPick} />
      </div>
    </Modal>
  );
}

/** What can take a piece's place in every look that wears it: only candidates the save would accept. */
function ReplacePicker({ f, draft, from, onPick, onClose }: { f: Frozen; draft: SetDraft; from: SlotRef; onPick: (r: SlotRef) => void; onClose: () => void }) {
  const db = f.db;
  const fromKey = pieceKey(from);
  const looks = wornLooks(f, from);
  const groups = useMemo(() => {
    const g = groupOf(db, from);
    const ok = (r: SlotRef) => canReplace(f, draft, from, r);
    const inSet = draft.pieces.filter((r) => pieceKey(r) !== fromKey && groupOf(db, r) === g && ok(r));
    const own = new Set(draft.pieces.map(pieceKey));
    const items = db.items.filter((i) => !own.has(`item:${i.id}`) && pieceGroup(i.category) === g).map((i) => ({ kind: 'item' as const, id: i.id })).filter(ok);
    const needs = db.needs.filter((n) => !own.has(`need:${n.id}`) && n.status === 'open' && pieceGroup(n.category) === g).map((n) => ({ kind: 'need' as const, id: n.id })).filter(ok);
    return { inSet, items, needs };
  }, [db, draft, f, from, fromKey]);
  return (
    <Modal title={t('Замінити «{title}»', { title: resolveRef(db, from).title })} onClose={onClose}>
      <div className="set-picker">
        {looks > 0 && <p className="set-hint">{pluralize(looks, UPDATES)}</p>}
        <PickList
          db={db}
          marked={new Set(groups.inSet.map(pieceKey))}
          groups={[{ label: t('У цій капсулі'), refs: groups.inSet }, { label: t('Інші речі'), refs: groups.items }, { label: t('Покупки'), refs: groups.needs }]}
          onPick={onPick}
        />
      </div>
    </Modal>
  );
}
