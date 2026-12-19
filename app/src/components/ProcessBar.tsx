import { useLayoutEffect, useRef } from 'react';
import { X } from 'lucide-react';
import type { DB, Job, UploadBatch } from '../api.ts';
import { api } from '../api.ts';
import { useApp, useDb } from '../store.tsx';
import { resultsForLook } from '../lib.ts';
import { inSetup } from '../starter-activation.ts';
import { SpanBar } from './ui.tsx';
import { t } from '../i18n.ts';

const pending = (j?: Job) => Boolean(j && (j.state === 'queued' || j.state === 'running'));

/** The first look or variant the review changed whose current picture waits for «Це я?». */
function tryonToReview(db: DB, b: UploadBatch): string | null {
  for (const target of b.appliedTargets ?? []) {
    const look = db.looks.find((l) => l.id === target.lookId);
    const comp = target.variantId ? db.variants?.find((v) => v.id === target.variantId && v.lookId === target.lookId) : look;
    if (!look || !comp || comp.version !== target.lookVersion) continue;
    const waiting = resultsForLook(db, look.id, target.variantId).some((r) => r.lookVersion === target.lookVersion && r.review === 'pending' && !r.hiddenAt);
    if (waiting) return target.variantId ? `/looks/${look.id}?v=${target.variantId}` : `/looks/${look.id}`;
  }
  return null;
}

/**
 * One quiet line under the top bar while new photos turn into pieces: a fine progress line while they are read and
 * placed, a link to their review when it is ready, and after applying a link to the first try-on that asks «Це я?».
 */
export function ProcessBar({ parts }: { parts: string[] }) {
  const db = useDb();
  const { act } = useApp();
  const ref = useRef<HTMLDivElement>(null);
  const batches = db.uploadBatches ?? [];
  const hiddenHere = parts[0] === 'setup' || inSetup(db) || Boolean(db.onboarding?.earlyExitedAt && !db.onboarding.completedAt);
  const ready = batches.filter((b) => b.status === 'ready').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const processing = batches.filter((b) => b.status === 'processing').sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const applied = batches.filter((b) => b.status === 'applied' && !b.tryonNotifDismissedAt).sort((a, b) => (b.appliedAt ?? '').localeCompare(a.appliedAt ?? ''));
  const notice = applied.map((b) => ({ b, href: tryonToReview(db, b) })).find((x) => x.href);
  const onReview = (id: string) => parts[0] === 'review' && (parts[1] === id || (!parts[1] && (ready[0] ?? processing[0])?.id === id));

  let line: { text: string; href?: string; link?: string; jobs?: Job[]; dismiss?: string } | null = null;
  // The open review of the only ready burst is the page itself: no line repeating its title.
  const reviewingOnly = ready.length === 1 && onReview(ready[0].id);
  if (!hiddenHere && ready.length && !reviewingOnly) {
    const b = ready[0];
    line = { text: ready.length > 1 ? t('Нові речі готові до перегляду: {n}', { n: ready.length }) : t('Нові речі готові до перегляду'), ...(onReview(b.id) ? {} : { href: `/review/${b.id}`, link: t('Переглянути') }) };
  } else if (!hiddenHere && processing.length) {
    const b = processing[0];
    const intake = b.intakeJobIds.map((id) => db.jobs.find((j) => j.id === id));
    const place = db.jobs.find((j) => j.id === b.placeJobId);
    const running = [...intake, place].filter((j): j is Job => Boolean(j && j.state === 'running' && j.startedAt));
    const done = intake.filter((j) => !pending(j)).length;
    line = {
      text: pending(place) ? t('Розкладаю нові речі по капсулах…') : t('Розпізнаю фото: {done} з {total}', { done, total: Math.max(intake.length, b.photoIds.length) }),
      jobs: running,
      ...(onReview(b.id) ? {} : { href: `/review/${b.id}`, link: t('Деталі') }),
    };
  } else if (!hiddenHere && notice) {
    line = { text: t('Примірка готова — це ти?'), href: notice.href!, link: t('Подивитись'), dismiss: notice.b.id };
  }

  // The page's own sticky bars sit right under this one.
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (!line || !ref.current) {
      root.style.removeProperty('--process-bar-h');
      return;
    }
    root.style.setProperty('--process-bar-h', `${ref.current.offsetHeight}px`);
    return () => {
      root.style.removeProperty('--process-bar-h');
    };
  });

  if (!line) return null;
  return (
    <div className="process-bar" ref={ref} role="status">
      {line.jobs !== undefined && (line.jobs.length ? <SpanBar jobs={line.jobs} /> : <span className="busy-bar" aria-hidden="true" />)}
      <span className="process-text">{line.text}</span>
      {line.href && <a className="process-link" href={line.href}>{line.link}</a>}
      {line.dismiss && (
        <button type="button" className="icon-btn process-close" aria-label={t('Закрити')} onClick={() => void act(() => api('POST', `/api/upload-batches/${line!.dismiss}/dismiss-tryon-notif`))}>
          <X size={15} />
        </button>
      )}
    </div>
  );
}
