import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Info } from 'lucide-react';
import { t } from '../i18n.ts';

// Five-part legend: what it is, how to recognise
// it, why it is proposed, what fit to check, what to reject in a store.
interface Term {
  id: string;
  name: string;
  what: string;
  recognise: string;
  why: string;
  fit: string;
  reject: string;
}

export const TERMS: Term[] = [
  { id: 'chinos', name: 'Chinos (чіноси)', what: 'Штани з щільного бавовняного твілу, легші й мʼякші за джинси.', recognise: 'Косі бічні кишені, гладка тканина без потертостей, часто без заклепок.', why: 'Розумніші за джинси й комфортніші за класичні штани — основа багатьох капсул.', fit: 'Вільно в стегнах при присіданні, пояс без зазору ззаду, мінімальний залом над взуттям.', reject: 'Блиск синтетики, перекручені шви, тканина просвічує, кишені відстовбурчуються.' },
  { id: 'overshirt', name: 'Overshirt', what: 'Щільна сорочка-куртка, яку носять поверх футболки чи светра.', recognise: 'Щільніша за сорочку тканина, дві накладні кишені, прямий низ, часто кнопки.', why: 'Легкий верхній шар замість піджака чи худі.', fit: 'Relaxed без зайвого обʼєму: вільно поверх светра, рукав до зап’ястя, довжина до середини сідниць.', reject: 'Тонка тканина як у сорочки, крива планка, плечі звисають або тиснуть.' },
  { id: 'oxford', name: 'Oxford (Oxford cloth button-down)', what: 'Casual-сорочка з тканини оксфорд — фактурного плетіння «рогожка».', recognise: 'Помітна фактура в клітинку при наближенні, часто комір на ґудзиках.', why: 'Універсальний верх: із закоченими рукавами, під светр чи піджак.', fit: 'Шов плеча на плечі, ґудзики не тягнуть на грудях, рукав до кісточки.', reject: 'Глянцева «офісна» тканина, вузький приталений крій, що тягне на ґудзиках.' },
  { id: 'knit-polo', name: 'Трикотажне поло (knit polo)', what: 'Поло з вʼязаного трикотажу замість звичайного піке.', recognise: 'Видно петлі вʼязки, мʼякий комір, часто без ґудзиків чи з 2–3 ґудзиками.', why: 'Виглядає дорожче за звичайне поло й лишається невимушеним.', fit: 'Мʼяко облягає без натягу на животі; рукав до середини біцепса.', reject: 'Тонкий синтетичний трикотаж, що скочується; комір без форми.' },
  { id: 'chore', name: 'Chore jacket', what: 'Робоча куртка-піджак із цупкої бавовни.', recognise: 'Три накладні кишені, пряма форма, без підкладки.', why: 'Невимушений верхній шар на міжсезоння.', fit: 'Вільно поверх светра, не обмежує руки.', reject: 'Жорстка тканина, що ламається на згинах; рукава закороткі.' },
  { id: 'suede', name: 'Замша (suede)', what: 'Шкіра з ворсистою поверхнею.', recognise: 'Матова оксамитова поверхня, змінює відтінок, якщо провести пальцем.', why: 'Теплішає образ і пасує до багатьох кольорів.', fit: 'Запас ~1 см перед пальцями, пʼята не вискакує.', reject: 'Плями, нерівний ворс, клей на швах.' },
  { id: 'desert', name: 'Desert boots', what: 'Низькі замшеві черевики до щиколотки на легкій підошві.', recognise: '2–3 пари люверсів, гладкий верх, часто креп-підошва.', why: 'Легша й охайніша альтернатива кедам.', fit: 'Щиколотка не тисне, пальці вільні.', reject: 'Тверда пластикова підошва, зморшки на носку з коробки.' },
  { id: 'slim', name: 'Slim', what: 'Вузький крій по всій довжині.', recognise: 'Тканина близько до тіла в стегнах і литках.', why: 'Пропонується рідко: комфорт важливіший.', fit: 'Якщо slim — має бути вільно при присіданні.', reject: 'Тягне в паху чи на стегнах.' },
  { id: 'regular', name: 'Regular', what: 'Стандартний крій без звуження і без зайвого обʼєму.', recognise: 'Тканина рівно спадає від стегна.', why: 'Безпечна база для комфорту.', fit: 'Вільно в стегнах, рівна лінія вниз.', reject: 'Мішкуватість у сидінні.' },
  { id: 'tapered', name: 'Tapered', what: 'Звуження від коліна до низу.', recognise: 'Ширше в стегні, вужче біля щиколотки.', why: '«Regular tapered» — охайно з кедами без skinny-ефекту.', fit: 'Низ не обтягує литку; щиколотка вільна.', reject: 'Звуження обтягує литку.' },
  { id: 'relaxed', name: 'Relaxed', what: 'Навмисно вільний крій.', recognise: 'Помітний обʼєм у стегнах і по всій довжині.', why: 'Для overshirt і верхнього шару — комфорт.', fit: 'Обʼєм без провисання плечей.', reject: 'Тканина збирається складками.' },
  { id: 'straight', name: 'Straight', what: 'Прямий крій однакової ширини від коліна до низу.', recognise: 'Штанина рівна, без звуження.', why: 'Альтернатива tapered для чінос і джинсів.', fit: 'Низ лягає на взуття без великого залому.', reject: 'Задовгі, утворюють гармошку.' },
  { id: 'tailored', name: 'Tailored', what: 'Скроєно під фігуру, ближче до класики.', recognise: 'Чіткі лінії, стрілки чи виточки.', why: 'Для зібраніших образів; більшість капсул — casual.', fit: 'Чітко по фігурі без натягу.', reject: 'Тягне при русі.' },
];

const MATCHERS: Record<string, RegExp> = {
  chinos: /chinos|чінос/i,
  overshirt: /overshirt/i,
  oxford: /oxford/i,
  'knit-polo': /трикотажне поло|knit polo/i,
  chore: /chore/i,
  suede: /замш|suede/i,
  desert: /desert/i,
  slim: /\bslim\b/i,
  regular: /\bregular\b/i,
  tapered: /tapered/i,
  relaxed: /relaxed/i,
  straight: /straight/i,
  tailored: /tailored/i,
};

/** Terms mentioned in a text, for contextual legend links. */
export function termsIn(...texts: (string | undefined)[]) {
  const text = texts.filter(Boolean).join(' ');
  return TERMS.filter((t) => MATCHERS[t.id]?.test(text));
}

/**
 * Help lives next to the word, not on its own page (owner, 17.11): a small
 * info mark; hovering shows the explanation, a tap opens it on phones. It
 * never triggers the tile it sits on.
 */
function InfoPop({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLSpanElement>(null);
  const [at, setAt] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  useEffect(() => {
    if (!at) return;
    const close = () => setAt(null);
    window.addEventListener('scroll', close, true);
    window.addEventListener('click', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('click', close);
    };
  }, [at]);
  const open = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    // Phones: the note takes the page's own width instead of hanging off to one side.
    const phone = window.innerWidth <= 640;
    const left = phone ? 16 : Math.max(12, Math.min(r.left - 12, window.innerWidth - 312));
    setAt({ left, top: r.bottom + 6 });
  };
  // Below the mark while it fits above the phone's bottom bar; otherwise above the whole name, never over the words it explains.
  useLayoutEffect(() => {
    const mark = ref.current;
    const pop = popRef.current?.getBoundingClientRect();
    if (!at || at.top === undefined || !mark || !pop) return;
    const name = (mark.closest('.nm') ?? mark).getBoundingClientRect();
    const rail = document.querySelector('.rail')?.getBoundingClientRect();
    const floor = rail && rail.top > window.innerHeight / 2 ? rail.top : window.innerHeight;
    const below = floor - 8 - pop.top;
    const above = name.top - 14;
    if (pop.height > below && above > below) setAt({ left: at.left, bottom: window.innerHeight - name.top + 2 });
  }, [at]);
  return (
    <span
      ref={ref}
      className="term-i"
      role="button"
      tabIndex={0}
      aria-label={label}
      // Hover opens it only for a mouse; on a phone the tap toggles it (no open-then-close on one tap).
      onPointerEnter={(e) => e.pointerType === 'mouse' && open()}
      onPointerLeave={(e) => e.pointerType === 'mouse' && setAt(null)}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        if (at) setAt(null);
        else open();
      }}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (at && e.nativeEvent instanceof PointerEvent && e.nativeEvent.pointerType === 'mouse') return;
        if (at) setAt(null);
        else open();
      }}
    >
      <Info size={13} />
      {at && <span ref={popRef} className="term-pop" style={at} role="tooltip">{children}</span>}
    </span>
  );
}

/** Info mark for fashion terms in a piece's name: the five-part legend. */
export function TermInfo({ texts, notes = [] }: { texts: (string | undefined)[]; notes?: { title: string; text?: string }[] }) {
  const found = termsIn(...texts);
  // Short notes (e.g. a purchase's «Навіщо») share the one mark instead of filling the card.
  const shown = notes.filter((n) => n.text);
  if (!found.length && !shown.length) return null;
  return (
    <InfoPop label={found.length ? `${t('Що таке')} ${found.map((term) => t(term.name)).join(', ')}` : shown[0].title}>
      {shown.map((n) => <span key={n.title} className="term-card"><b>{n.title}</b><span>{n.text}</span></span>)}
      {found.map((term) => (
        <span key={term.id} className="term-card">
          <b>{t(term.name)}</b>
          <span>{t(term.what)}</span>
          <span><i>{t('Упізнати:')}</i> {t(term.recognise)}</span>
          <span><i>{t('Чому тобі:')}</i> {t(term.why)}</span>
          <span><i>{t('Посадка:')}</i> {t(term.fit)}</span>
          <span><i>{t('Не брати:')}</i> {t(term.reject)}</span>
        </span>
      ))}
    </InfoPop>
  );
}

/** Info mark with one short explanation (e.g. how to take a measurement). */
export function InfoMark({ title, text }: { title: string; text: string }) {
  return (
    <InfoPop label={title}>
      <span className="term-card"><b>{title}</b><span>{text}</span></span>
    </InfoPop>
  );
}
