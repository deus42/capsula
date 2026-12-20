import { useEffect, useState, type ReactNode } from 'react';
import { Check, ImageOff, Plus } from 'lucide-react';
import type { DB, Slots, UploadBatch } from '../api.ts';
import { api, thumb } from '../api.ts';
import { go, useApp, useDb } from '../store.tsx';
import { resolveRef } from '../lib.ts';
import { fashionCapsules } from '../capsule-pieces.ts';
import { CategoryIcon, Empty, LookCollage } from '../components/ui.tsx';
import { InfoMark } from './Glossary.tsx';
import { LOOKS, plural, t } from '../i18n.ts';

type Action = 'confirm' | 'merge' | 'inactive' | 'delete';
interface ItemChoice { action: Action; capsuleIds: string[] }
interface Choices { rev: number; items: Record<string, ItemChoice>; covers: Record<string, boolean>; looks: Record<string, boolean> }

const coverKey = (c: { itemId: string; needId: string }) => `${c.itemId}|${c.needId}`;
const liveItem = (db: DB, id: string) => db.items.find((i) => i.id === id && !i.mergedInto && i.status !== 'inactive');

/** New pieces of a burst that still need a decision: unconfirmed, or flagged as a possible repeat (as the server counts them). */
const outstanding = (db: DB, b: UploadBatch) => b.createdItemIds.filter((id) => {
  if (b.invalidatedItemIds?.includes(id)) return false;
  const item = liveItem(db, id);
  return Boolean(item && (item.status === 'needs_confirmation' || item.possibleDuplicateOf));
});

function initialChoices(db: DB, b: UploadBatch): Choices {
  const visible = new Set(fashionCapsules(db).map((c) => c.id));
  const items: Record<string, ItemChoice> = {};
  for (const id of outstanding(db, b)) {
    const draft = b.itemDrafts?.find((d) => d.itemId === id);
    items[id] = { action: 'confirm', capsuleIds: (draft?.suggestedCapsuleIds ?? []).filter((c) => visible.has(c)) };
  }
  return {
    rev: b.rev,
    items,
    covers: Object.fromEntries((b.stagedCovers ?? []).map((c) => [coverKey(c), true])),
    looks: Object.fromEntries((b.lookDrafts ?? []).map((d) => [d.id, true])),
  };
}

/** The bursts the review can open: ready ones oldest first, then those still being read, newest first. */
export function openBatches(db: DB) {
  const all = db.uploadBatches ?? [];
  return [
    ...all.filter((b) => b.status === 'ready').sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    ...all.filter((b) => b.status === 'processing').sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  ];
}

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** «Перегляд»: what a burst of photos became, decided in one place and applied at once. */
export function ReviewBatchPage({ batchId }: { batchId?: string }) {
  const db = useDb();
  const open = openBatches(db);
  const batch = batchId ? db.uploadBatches?.find((b) => b.id === batchId) : open[0];
  // «/review» opens the first burst and pins it: another burst getting ready later never replaces the open review.
  const pin = !batchId ? batch?.id : undefined;
  useEffect(() => {
    if (pin) go(`/review/${pin}`, true, true);
  }, [pin]);
  if (!batch) return <div className="page narrow"><Empty icon={<ImageOff />} title={t('Немає фото для перегляду')} /></div>;
  const switcher = open.length > 1 && (
    <div className="filters review-switch" role="group" aria-label={t('Партії фото')}>
      {open.map((b) => <a key={b.id} href={`/review/${b.id}`} className={b.id === batch.id ? 'on' : undefined} aria-current={b.id === batch.id ? 'page' : undefined}>{timeOf(b.createdAt)} · {b.photoIds.length}</a>)}
    </div>
  );
  return (
    <div className="page narrow review-page">
      {batch.status === 'ready' ? <ReadyReview key={batch.id} batch={batch} switcher={switcher} /> : <>
        <div className="page-head"><h1>{t('Нові речі')}</h1></div>
        {switcher}
        <BatchState batch={batch} />
      </>}
    </div>
  );
}

/** A burst still being read, or already decided. */
function BatchState({ batch }: { batch: UploadBatch }) {
  const db = useDb();
  if (batch.status === 'applied') {
    const looks = (batch.appliedTargets ?? []).map((x) => db.looks.find((l) => l.id === x.lookId)).filter((l, i, all) => l && all.indexOf(l) === i);
    return (
      <div className="review-done">
        <p>{t('Застосовано')}</p>
        {looks.map((l) => <a key={l!.id} className="review-link" href={`/looks/${l!.id}`}>{l!.name}</a>)}
      </div>
    );
  }
  if (batch.status === 'dismissed') return <p className="muted">{t('Відкладено — нові речі чекають у гардеробі в «Звірити»')}</p>;
  const reading = batch.intakeJobIds.some((id) => ['queued', 'running'].includes(db.jobs.find((j) => j.id === id)?.state ?? ''));
  const step = !batch.sealedAt || reading ? 0 : 1;
  const steps = ['Розпізнаю речі на фото', 'Розкладаю по капсулах', 'Готово до перегляду'];
  return (
    <ol className="review-steps">
      {steps.map((s, i) => <li key={s} className={i < step ? 'done' : i === step ? 'now' : undefined} aria-current={i === step ? 'step' : undefined}>{t(s)}</li>)}
    </ol>
  );
}

/** One look card of the review: what the new pieces make, the picture first. */
interface LookCard { key: string; name: string; capsuleId?: string; slots: Slots; marked: Set<string>; why?: string; kind: 'new' | 'updated'; on: boolean; usable: boolean; toggle: () => void }

const NEW_PIECES = { one: '{n} річ', few: '{n} речі', many: '{n} речей' };
const withCover = (slots: Slots, needId: string, itemId: string): Slots =>
  Object.fromEntries(Object.entries(slots).map(([slot, refs]) => [slot, (refs ?? []).map((r) => (r.kind === 'need' && r.id === needId ? { kind: 'item' as const, id: itemId } : r))])) as Slots;

function ReadyReview({ batch, switcher }: { batch: UploadBatch; switcher: ReactNode }) {
  const db = useDb();
  const { actResult } = useApp();
  const [choices, setChoices] = useState(() => initialChoices(db, batch));
  const [sending, setSending] = useState(false);
  const stale = batch.rev !== choices.rev;
  const capsules = fashionCapsules(db);
  const ids = Object.keys(choices.items);
  const kept = (id: string) => !choices.items[id] || choices.items[id].action === 'confirm';
  const setItem = (id: string, next: Partial<ItemChoice>) => setChoices((c) => ({ ...c, items: { ...c.items, [id]: { ...c.items[id], ...next } } }));
  const covers = batch.stagedCovers ?? [];
  const drafts = batch.lookDrafts ?? [];
  const draftUsable = (d: (typeof drafts)[number]) => Object.values(d.slots).flat().every((r) => r.kind !== 'item' || kept(r.id));
  /** The piece's possible original, while it is still in the wardrobe. */
  const dupOf = (id: string) => {
    const target = db.items.find((i) => i.id === id)?.possibleDuplicateOf;
    return target ? liveItem(db, target) : undefined;
  };
  // «Це дубль» chosen, but the original has gone: never turned into another choice silently.
  const lostDup = ids.filter((id) => choices.items[id]?.action === 'merge' && !dupOf(id));
  const coverOn = (cv: (typeof covers)[number]) => kept(cv.itemId) && choices.covers[coverKey(cv)] !== false;
  const flipCover = (cv: (typeof covers)[number]) => setChoices((c) => ({ ...c, covers: { ...c.covers, [coverKey(cv)]: !coverOn(cv) } }));
  const lookUses = (needId: string) => db.looks.filter((l) => Object.values(l.slots).flat().some((r) => r?.kind === 'need' && r.id === needId));

  // New looks first, then the existing looks a new piece completes in place of a purchase.
  const cards: LookCard[] = [
    ...drafts.map((d): LookCard => {
      const usable = draftUsable(d);
      const on = usable && choices.looks[d.id] !== false;
      return {
        key: d.id, name: d.name, capsuleId: d.capsuleId, slots: d.slots, why: d.why, kind: 'new', on, usable,
        marked: new Set((d.featuredItemIds ?? []).map((id) => `item-${id}`)),
        toggle: () => setChoices((c) => ({ ...c, looks: { ...c.looks, [d.id]: !on } })),
      };
    }),
    ...covers.flatMap((cv) => lookUses(cv.needId).map((l): LookCard => ({
      key: `${coverKey(cv)}|${l.id}`, name: l.name, capsuleId: l.capsuleId ?? undefined, slots: withCover(l.slots, cv.needId, cv.itemId), kind: 'updated',
      on: coverOn(cv), usable: kept(cv.itemId), marked: new Set([`item-${cv.itemId}`]), toggle: () => flipCover(cv),
    }))),
  ];
  // A purchase no look uses yet still needs its yes or no: asked on the piece itself.
  const looseCovers = covers.filter((cv) => !lookUses(cv.needId).length);

  const apply = async () => {
    if (lostDup.length) return;
    setSending(true);
    const body = {
      rev: choices.rev,
      items: ids.map((id) => {
        const c = choices.items[id];
        return c.action === 'merge' ? { itemId: id, action: 'merge', mergeIntoId: dupOf(id)!.id } : { itemId: id, action: c.action, capsuleIds: c.action === 'confirm' ? c.capsuleIds : [] };
      }),
      covers: covers.map((c) => ({ itemId: c.itemId, needId: c.needId, accept: coverOn(c) })),
      lookDraftIds: drafts.filter((d) => choices.looks[d.id] && draftUsable(d)).map((d) => d.id),
    };
    await actResult(() => api('POST', `/api/upload-batches/${batch.id}/apply`, body), t('Застосовано'));
    setSending(false);
  };
  const dismiss = () => void actResult(() => api('POST', `/api/upload-batches/${batch.id}/dismiss`));
  // What «Застосувати» will take: the pieces kept and the looks still chosen.
  const keptCount = ids.filter(kept).length;
  const lookCount = cards.filter((c) => c.on).length;
  const counts = [ids.length && plural(keptCount, NEW_PIECES), cards.length && plural(lookCount, LOOKS)].filter(Boolean).join(' · ');

  return (
    <>
      <div className="review-top">
        <div className="page-head review-head">
          <div>
            <h1>{t('Нові речі')}</h1>
            {counts && <p className="review-counts">{counts}</p>}
          </div>
        </div>
        <div className="review-actions">
          {/* Phones keep the counts beside the actions while the page scrolls; wide screens show them under the title. */}
          {counts && <span className="review-counts">{counts}</span>}
          <button type="button" className="review-later" disabled={sending} onClick={dismiss}>{t('Пізніше')}</button>
          <button type="button" className="btn primary review-apply" disabled={sending || stale || lostDup.length > 0} onClick={() => void apply()}>
            <span className="review-apply-pill"><Check size={15} strokeWidth={2.4} aria-hidden="true" />{t('Застосувати')}</span>
          </button>
        </div>
      </div>
      {switcher}
      <div className="review-body">
        {stale && (
          <p className="set-note" role="status">
            <span>{t('Перегляд оновився')}</span>
            <button type="button" className="quiet-toggle" onClick={() => setChoices(initialChoices(db, batch))}>{t('Оновити')}</button>
          </p>
        )}
        {batch.placementNote && <p className="muted small">{t(batch.placementNote)}</p>}
        {cards.length > 0 && (
          <section className="review-section first" aria-label={t('Образи')}>
            <h2 className="review-eyebrow ink">{t('Образи')}</h2>
            <div className="review-looks">
              {cards.map((card) => (
                <div key={card.key} className={`review-look${card.on ? '' : ' off'}`}>
                  <button type="button" className="review-pick cover" aria-pressed={card.on} disabled={!card.usable} aria-label={card.kind === 'new' ? t('Додати образ «{name}»', { name: card.name }) : t('Оновити «{name}»', { name: card.name })} onClick={card.toggle}>
                    <LookCollage slots={card.slots} marked={card.marked} />
                    <PickMark on={card.on} />
                  </button>
                  <span className="review-eyebrow">{[db.capsules.find((c) => c.id === card.capsuleId)?.name, t(card.kind === 'new' ? 'новий' : 'оновлений')].filter(Boolean).join(' · ')}</span>
                  <span className="nm"><WithMark text={card.name} mark={card.why && <InfoMark title={card.name} text={card.why} />} /></span>
                </div>
              ))}
            </div>
          </section>
        )}
        {ids.length > 0 && (
          <section className="review-section" aria-label={t('Нові речі')}>
            <h2 className="review-eyebrow ink">{t('Речі')}</h2>
            <div className="review-items">
              {ids.map((id) => {
                const item = db.items.find((i) => i.id === id);
                if (!item) return null;
                const r = resolveRef(db, { kind: 'item', id });
                const art = r.art ?? r.photo;
                const c = choices.items[id];
                const dup = dupOf(id);
                // The possible original is named on its own toggle, so the note keeps only the reason.
                const note = batch.itemDrafts?.find((d) => d.itemId === id)?.why ?? '';
                const keep = c.action === 'confirm';
                return (
                  <div key={id} className={`review-item${keep ? '' : ' off'}`}>
                    <button type="button" className="review-pick img" aria-pressed={keep} aria-label={t('Залишити «{title}»', { title: item.title })} onClick={() => setItem(id, { action: keep ? 'inactive' : 'confirm' })}>
                      {art ? <img src={thumb(art, 480)} alt="" loading="lazy" /> : <CategoryIcon category={item.category} size={26} />}
                      <PickMark on={keep} />
                    </button>
                    <div className="review-item-text">
                      <span className="nm"><WithMark text={item.title} mark={note && <InfoMark title={item.title} text={note} />} /></span>
                      {capsules.length > 0 && (
                        <div className="filters review-toggles" role="group" aria-label={t('Капсули')}>
                          {capsules.map((cap) => {
                            const on = c.capsuleIds.includes(cap.id);
                            return <button key={cap.id} type="button" className={on ? 'on' : undefined} aria-pressed={on} disabled={!keep} onClick={() => setItem(id, { capsuleIds: on ? c.capsuleIds.filter((x) => x !== cap.id) : [...c.capsuleIds, cap.id] })}><ToggleMark on={on} />{cap.name}</button>;
                          })}
                        </div>
                      )}
                      {looseCovers.filter((cv) => cv.itemId === id).map((cv) => {
                        const need = db.needs.find((n) => n.id === cv.needId);
                        return need && (
                          <div key={coverKey(cv)} className="filters review-toggles" role="group" aria-label={t('Покупка «{title}»', { title: need.title })}>
                            <button type="button" className={coverOn(cv) ? 'on' : undefined} aria-pressed={coverOn(cv)} disabled={!keep} onClick={() => flipCover(cv)}><ToggleMark on={coverOn(cv)} />{t('Закриває «{title}»', { title: need.title })}</button>
                          </div>
                        );
                      })}
                      {dup && (
                        <div className="filters review-toggles review-dup" role="group" aria-label={t('Що з річчю «{title}»', { title: item.title })}>
                          <button type="button" className={c.action === 'merge' ? 'on' : undefined} aria-pressed={c.action === 'merge'} onClick={() => setItem(id, { action: c.action === 'merge' ? 'confirm' : 'merge' })}><ToggleMark on={c.action === 'merge'} />{t(c.action === 'merge' ? 'Це дубль «{title}»' : 'Це дубль «{title}»?', { title: dup.title })}</button>
                        </div>
                      )}
                      {lostDup.includes(id) && <span className="review-warn small" role="alert">{t('Оригінал дубля вже недоступний — обери іншу дію')}</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </>
  );
}

/** A title whose info mark never wraps alone: the mark stays with the last word. */
function WithMark({ text, mark }: { text: string; mark?: ReactNode }) {
  if (!mark) return <>{text}</>;
  const cut = text.lastIndexOf(' ');
  return <>{cut > 0 ? text.slice(0, cut + 1) : ''}<span className="nowrap">{text.slice(cut + 1)}{mark}</span></>;
}

/** The small mark before a capsule word: in (✓) or not yet (+). */
function ToggleMark({ on }: { on: boolean }) {
  return <span className="toggle-mark" aria-hidden="true">{on ? <Check size={11} strokeWidth={2.6} /> : <Plus size={11} strokeWidth={2.2} />}</span>;
}

/** The quiet round mark on a picture that is chosen (filled) or left out (empty ring). */
function PickMark({ on }: { on: boolean }) {
  return <span className={`pick-mark${on ? ' on' : ''}`} aria-hidden="true">{on && <Check size={13} strokeWidth={2.6} />}</span>;
}
