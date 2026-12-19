import { useEffect, useMemo, useRef, useState } from 'react';
import { Camera, Check, CheckCheck, RefreshCw, Sparkles, Star, Upload, X } from 'lucide-react';
import type { BootstrapCapsuleDraft, Category, Item, Job, Period } from '../api.ts';
import { api, media, quotaNote, starterLeft, thumb, uploadFile } from '../api.ts';
import { go, useApp, useDb } from '../store.tsx';
import { Badge, CategoryIcon, ConfirmButton, Empty, JobBar, LookArt } from '../components/ui.tsx';
import { PaywallBanner } from '../components/Paywall.tsx';
import { CATEGORY_LABEL, PERIOD_LABEL, capsuleLooks, capsuleRating, currentCover, distinctLooks, isBlockedEyewear, scoreLabel } from '../lib.ts';
import { canEnterWardrobeEarly, starterActivationPending, starterPendingStage } from '../starter-activation.ts';
import { MAX_BASE_PIECES, STARTER_CAPSULE_LIMITS, capsuleCombinations, pieceGroup, type PieceGroup } from '../capsule-pieces.ts';
import { LOOKS, plural, t } from '../i18n.ts';

type Step = 1 | 2 | 3 | 4;
const PERIODS: Period[] = ['spring', 'summer', 'early-autumn', 'late-autumn', 'winter'];
const STEPS: { n: Step; label: string }[] = [
  { n: 1, label: 'Опора' },
  { n: 2, label: 'Завантаження' },
  { n: 3, label: 'Тріаж' },
  { n: 4, label: 'Капсули й образи' },
];
const pending = (j?: Job) => j?.state === 'queued' || j?.state === 'running';

/** The picture a piece is shown with: its catalogue picture, else its first photo. */
function itemPicture(db: ReturnType<typeof useDb>, item: Item) {
  return ((item.packshotId && db.photos.find((p) => p.id === item.packshotId)) || item.photoIds.map((id) => db.photos.find((p) => p.id === id)).find(Boolean))?.path;
}

/** Quiet photo uploader box for Step 1 (face or full-body original). */
function PhotoSlot({
  title,
  hint,
  role,
  photoId,
  onPick,
}: {
  title: string;
  hint: string;
  role: 'face' | 'body';
  photoId: string;
  onPick: (id: string) => void;
}) {
  const db = useDb();
  const { act } = useApp();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const photo = db.photos.find((p) => p.id === photoId && !p.archivedAt);
  const candidates = db.photos.filter((p) => !p.archivedAt && p.source !== 'generated' && !p.inspiration && p.kind !== 'worn' && p.kind !== 'label');

  const handleFile = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setBusy(true);
    const params: Record<string, string> = role === 'face' ? { kind: 'base', role: 'face' } : { kind: 'base' };
    const saved = await act(() => uploadFile(file, params), t('Фото завантажено'));
    if (saved) onPick(saved.id);
    setBusy(false);
    if (input.current) input.current.value = '';
  };

  return (
    <div className="setup-slot">
      <div className="setup-slot-head">
        <b>{t(title)}</b>
        {photo && (
          <button type="button" className="link-quiet small" onClick={() => input.current?.click()} disabled={busy}>
            {t('Замінити')}
          </button>
        )}
      </div>
      <p className="small muted">{t(hint)}</p>
      {photo ? (
        <div className="setup-slot-preview">
          <img src={thumb(photo.path, 480)} alt={t(title)} />
          {photo.meetsStandard === false && (
            <span className="setup-slot-warn">{photo.note || t('Не за стандартом — краще рівне світло без дзеркала')}</span>
          )}
        </div>
      ) : (
        <button type="button" className="dropzone setup-drop" onClick={() => input.current?.click()} disabled={busy}>
          <Camera size={20} style={{ margin: '0 auto 6px' }} />
          <span>{busy ? t('Завантажую…') : t('Вибрати фото')}</span>
        </button>
      )}
      {candidates.length > 0 && !photo && (
        <select className="select setup-pick-existing" value="" onChange={(e) => e.target.value && onPick(e.target.value)} aria-label={t('Вибрати з наявних')}>
          <option value="">{t('Або вибрати з наявних…')}</option>
          {candidates.slice(-15).reverse().map((p) => (
            <option key={p.id} value={p.id}>{p.originalName}</option>
          ))}
        </select>
      )}
      <input ref={input} type="file" accept="image/*,.heic,.heif" hidden onChange={(e) => void handleFile(e.target.files)} />
    </div>
  );
}

/** Step 1: Identity reference preparation + side-by-side «Це я?» review. */
function StepIdentity({ onNext }: { onNext: () => void }) {
  const db = useDb();
  const { act, session } = useApp();
  const draft = db.onboarding?.identityDraft;
  const approved = db.profile.identity;
  const activePhotos = db.photos.filter((p) => !p.archivedAt);
  const isActive = (id?: string) => activePhotos.some((p) => p.id === id);
  const defaultFace = [draft?.sourcePhotoId, approved?.sourcePhotoId, activePhotos.find((p) => p.referenceRole === 'face')?.id, ...db.profile.basePhotoIds].find(isActive) ?? '';
  const defaultBody = [draft?.bodyPhotoId, activePhotos.find((p) => p.path === approved?.bodyOriginal?.path)?.id, ...db.profile.basePhotoIds.filter((id) => id !== defaultFace)].find(isActive) ?? '';
  const [pickedFaceId, setFaceId] = useState(defaultFace);
  const [pickedBodyId, setBodyId] = useState(defaultBody);
  const faceId = isActive(pickedFaceId) ? pickedFaceId : defaultFace;
  const bodyId = isActive(pickedBodyId) ? pickedBodyId : defaultBody;
  const [noGlasses, setNoGlasses] = useState(draft ? draft.noGlasses : !db.profile.allowEyewear);
  const [hairstyle, setHairstyle] = useState(draft?.hairstyle ?? approved?.hairstyle ?? '');
  const [redoNote, setRedoNote] = useState('');
  const [editing, setEditing] = useState(!approved);

  const job = db.jobs.filter((j) => j.kind === 'identity_prep').at(-1);
  const busy = pending(job);
  const limit = quotaNote(session, 'tryon');
  // The free setup: one identity and two redos.
  const firstLeft = starterLeft(session, 'identity');
  const redosLeft = starterLeft(session, 'identityRedo');

  const prepare = (instructions = '') =>
    act(
      () => api<Job>('POST', '/api/identity/prepare', { facePhotoId: faceId, bodyPhotoId: bodyId || faceId, noGlasses, hairstyle, instructions }),
      t('Готую базову опору'),
    );

  const approve = async () => {
    const ok = await act(() => api('POST', '/api/identity/approve'), t('Опору збережено'));
    if (ok) {
      setEditing(false);
      onNext();
    }
  };

  return (
    <section className="setup-section">
      <div className="setup-head">
        <h2>{t('Опора для примірок')}</h2>
        <p className="muted">{t('Обличчя і статура беруться лише з твоїх фото. Ми підготуємо чистий студійний портрет і перевіримо його разом із тобою.')}</p>
      </div>

      {approved && !draft && !editing && (
        <div className="setup-approved-box">
          <div className="setup-compare">
            <figure>
              <a className="cover" href={media(approved.face.path)} target="_blank" rel="noreferrer">
                <img src={thumb(approved.face.path, 600)} alt={t('Схвалений портрет')} />
              </a>
              <figcaption>{t('Схвалений портрет')}</figcaption>
            </figure>
            <figure>
              <a className="cover" href={media(approved.body.path)} target="_blank" rel="noreferrer">
                <img src={thumb(approved.body.path, 600)} alt={t('Опора статури')} />
              </a>
              <figcaption>{t('Опора статури')}</figcaption>
            </figure>
          </div>
          <div className="setup-actions">
            <button type="button" className="btn" onClick={() => setEditing(true)}>{t('Оновити опору')}</button>
            <button type="button" className="btn primary" onClick={onNext}>{t('Далі: завантаження')}</button>
          </div>
        </div>
      )}

      {draft && (
        <div className="setup-review-box">
          <div className="setup-compare three">
            <figure>
              <a className="cover" href={media(draft.original.path)} target="_blank" rel="noreferrer">
                <img src={thumb(draft.original.path, 600)} alt={t('Оригінал')} />
              </a>
              <figcaption>{t('Твоє фото')}</figcaption>
            </figure>
            <figure>
              <a className="cover" href={media(draft.face.path)} target="_blank" rel="noreferrer">
                <img src={thumb(draft.face.path, 600)} alt={t('Базовий портрет')} />
              </a>
              <figcaption>{t('Базовий портрет')}</figcaption>
            </figure>
            <figure>
              <a className="cover" href={media(draft.body.path)} target="_blank" rel="noreferrer">
                <img src={thumb(draft.body.path, 600)} alt={t('Опора статури')} />
              </a>
              <figcaption>{t('Статура (без обличчя)')}</figcaption>
            </figure>
          </div>
          {draft.bodyFullLength === false && (
            <p className="small muted" role="note" data-testid="identity-fullbody-hint">{t('На фото не видно ніг у повний зріст — для точніших пропорцій краще фото від голови до взуття.')}</p>
          )}
          <div className="setup-review-bar">
            <span className="setup-ask">{t('Це я?')}</span>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void approve()} data-testid="identity-approve-btn">
              <Check size={14} /> {t('Так, зберегти опору')}
            </button>
            <button type="button" className="btn" disabled={busy || Boolean(limit)} onClick={() => void prepare(redoNote)} data-testid="identity-redo-btn">
              <RefreshCw size={14} /> {t('Переробити')}
            </button>
            <button type="button" className="btn ghost" disabled={busy} onClick={() => void act(() => api('DELETE', '/api/identity/draft'))}>
              {t('Замінити фото')}
            </button>
            {redosLeft !== null && <span className="small muted">{t('Безкоштовних переробок: {n}', { n: redosLeft + (firstLeft ?? 0) })}</span>}
          </div>
          <input
            className="input"
            value={redoNote}
            onChange={(e) => setRedoNote(e.target.value)}
            placeholder={t('Що підправити при переробці (необовʼязково): напр. риси обличчя, зачіска')}
          />
          {busy && job && <JobBar job={job} label />}
          {job?.state === 'error' && !busy && <p className="miss" role="status">{t(job.stateNote ?? 'Не вдалося підготувати опору')}</p>}
          {limit && <p className="miss" role="status">{limit}</p>}
        </div>
      )}

      {!draft && (editing || !approved) && (
        <>
          <div className="setup-slots">
            <PhotoSlot
              title="Фото обличчя"
              hint="Спереду, рівне денне світло, без темних окулярів і тіней."
              role="face"
              photoId={faceId}
              onPick={setFaceId}
            />
            <PhotoSlot
              title="Фото в повний зріст"
              hint="Камера на рівні грудей, не дзеркальне селфі, видно від голови до взуття."
              role="body"
              photoId={bodyId}
              onPick={setBodyId}
            />
          </div>

          <div className="setup-opts">
            <div className="pref-row">
              <span>{t('Окуляри на примірках')}</span>
              <div className="filters start">
                <button type="button" className={noGlasses ? 'on' : ''} aria-pressed={noGlasses} onClick={() => setNoGlasses(true)}>{t('Ні')}</button>
                <button type="button" className={!noGlasses ? 'on' : ''} aria-pressed={!noGlasses} onClick={() => setNoGlasses(false)}>{t('Так')}</button>
              </div>
            </div>
            <label className="field">
              <span>{t('Зачіска (необовʼязково)')}</span>
              <input className="input" value={hairstyle} onChange={(e) => setHairstyle(e.target.value)} placeholder={t('напр. як на фото, волосся прибране назад')} />
            </label>
          </div>

          {busy && job && <JobBar job={job} label />}
          {job?.state === 'error' && !busy && <p className="miss" role="status">{t(job.stateNote ?? 'Не вдалося підготувати опору')}</p>}
          {limit && <p className="miss" role="status">{limit}</p>}

          <div className="setup-actions">
            <button type="button" className="btn primary" disabled={!faceId || !bodyId || busy || Boolean(limit)} onClick={() => void prepare()} data-testid="identity-prepare-btn">
              <Sparkles size={14} /> {t('Зібрати опору')}
            </button>
            <button type="button" className="btn ghost" onClick={onNext}>{t('Пропустити поки що')}</button>
          </div>
        </>
      )}
    </section>
  );
}

interface Staged { key: string; file: File; url: string }

/** Step 2: chosen photos wait in a preview grid; only the approved batch is uploaded and recognised. */
function StepUpload({ onNext }: { onNext: () => void }) {
  const db = useDb();
  const { act, refresh, session, showPaywall } = useApp();
  const input = useRef<HTMLInputElement>(null);
  const [staged, setStaged] = useState<Staged[]>([]);
  const [sending, setSending] = useState<{ sent: number; total: number } | null>(null);
  const urls = useRef(new Set<string>());
  useEffect(() => () => { for (const u of urls.current) URL.revokeObjectURL(u); }, []);

  const left = starterLeft(session, 'starterPhotos');
  const over = left !== null && staged.length > left;
  const intake = db.jobs.filter((j) => j.kind === 'intake');
  const packshots = db.jobs.filter((j) => j.kind === 'packshot' && j.itemId);
  const running = [...intake, ...packshots].filter(pending);
  const items = db.items.filter((i) => !i.mergedInto && i.status !== 'inactive');

  const add = (files: FileList | null) => {
    const next = [...staged];
    for (const file of Array.from(files ?? [])) {
      const key = `${file.name}:${file.size}:${file.lastModified}`;
      if (next.some((s) => s.key === key)) continue;
      const url = URL.createObjectURL(file);
      urls.current.add(url);
      next.push({ key, file, url });
    }
    setStaged(next);
    if (input.current) input.current.value = '';
  };
  const remove = (key: string) => {
    const gone = staged.find((s) => s.key === key);
    if (gone) {
      URL.revokeObjectURL(gone.url);
      urls.current.delete(gone.url);
    }
    setStaged(staged.filter((s) => s.key !== key));
  };

  const approve = async () => {
    const list = [...staged];
    if (!list.length) return;
    setSending({ sent: 0, total: list.length });
    const done = new Set<string>();
    await act(async () => {
      // Every photo is queued before the runner starts, so the batch ends with one advisor run.
      try {
        for (const [i, s] of list.entries()) {
          await uploadFile(s.file, { kind: 'intake', batch: '1', intent: 'garments', ...(i < list.length - 1 ? { run: '0' } : {}) });
          done.add(s.key);
          setSending({ sent: done.size, total: list.length });
        }
      } finally {
        // Stopped partway: start recognition for photos already queued and refresh state BEFORE clearing `sending`,
        // so the bar never jumps to 100 % against stale completed jobs while the new intake is pending.
        if (done.size > 0 && done.size < list.length) {
          await api('POST', '/api/runner/run').catch(() => undefined);
          await refresh();
        }
      }
    }, t('Додано фото: {n}', { n: list.length }));
    for (const s of list) if (done.has(s.key)) URL.revokeObjectURL(s.url);
    setStaged((cur) => cur.filter((s) => !done.has(s.key)));
    setSending(null);
  };

  const counted = (jobs: Job[]) => ({ done: jobs.filter((j) => j.state === 'done').length, total: jobs.length });
  const recognised = counted(intake);
  const pictured = counted(packshots);
  // One steady bar from the first photo sent to the last catalogue picture, never running backwards: sending 0–15 %,
  // recognition 15–55 % (a fixed count once sent), pictures 55–100 % (only all known once every photo is recognised).
  const settled = (jobs: Job[]) => jobs.filter((j) => !pending(j)).length;
  const intakeShare = intake.length ? settled(intake) / intake.length : 1;
  const pictureShare = intakeShare < 1 ? 0 : packshots.length ? settled(packshots) / packshots.length : running.length ? 0 : 1;
  const raw = sending ? 0.15 * (sending.sent / Math.max(1, sending.total)) : 0.15 + 0.4 * intakeShare + 0.45 * pictureShare;
  const peak = useRef(0);
  // A new batch starts the bar again; otherwise it only moves forward.
  if (sending && sending.sent === 0) peak.current = 0;
  else peak.current = Math.max(peak.current, raw);
  const progress = peak.current;
  // The newest pieces as they are recognised; a piece whose catalogue picture is still drawing shows a quiet placeholder.
  const newest = [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 10);

  return (
    <section className="setup-section">
      <div className="setup-head">
        <h2>{t('Завантаж свій гардероб')}</h2>
        <p className="muted">{t('Вибери фото речей: на собі, на вішалці, розкладені чи скріншоти замовлень. Перед завантаженням прибери зайві.')}</p>
      </div>

      {session?.paywallRequired && <PaywallBanner onOpen={() => showPaywall()} />}

      <button type="button" className="dropzone setup-batch-drop" onClick={() => input.current?.click()} disabled={Boolean(sending)}>
        <Upload size={22} style={{ margin: '0 auto 8px' }} />
        <b>{t('Вибрати фото речей')}</b>
        {left !== null && <span className="small muted">{t('Безкоштовно ще {n} фото', { n: left })}</span>}
      </button>
      <input ref={input} type="file" accept="image/*,.heic,.heif" multiple hidden onChange={(e) => add(e.target.files)} data-testid="upload-input" />

      {staged.length > 0 && (
        <div className="setup-block">
          <div className="upload-stage-grid" data-testid="upload-stage-grid">
            {staged.map((s) => (
              <figure key={s.key} className="upload-stage-tile">
                <img src={s.url} alt={s.file.name} />
                <button type="button" className="upload-stage-remove" onClick={() => remove(s.key)} disabled={Boolean(sending)} aria-label={t('Прибрати')}><X size={13} /></button>
              </figure>
            ))}
          </div>
          {over && <p className="miss" role="status">{t('Безкоштовно ще {n} фото — прибери зайві', { n: left! })}</p>}
          <div className="setup-actions">
            <button type="button" className="btn primary" disabled={Boolean(sending)} onClick={() => void approve()} data-testid="upload-approve-btn">
              <Check size={14} /> {t('Підтвердити й розпізнати ({n})', { n: staged.length })}
            </button>
          </div>
        </div>
      )}

      {(sending || running.length > 0 || recognised.total > 0 || pictured.total > 0) && (
        <div className="setup-progress">
          <span className="busy-bar det setup-bar" data-testid="upload-progress"><i style={{ width: `${progress * 100}%` }} /></span>
          <p className="setup-status" role="status" aria-live="polite">
            {[
              sending && t('Завантажую {n} з {total}', { n: sending.sent, total: sending.total }),
              recognised.total > 0 && t('Розпізнано фото: {n} з {total}', { n: recognised.done, total: recognised.total }),
              pictured.total > 0 && t('Каталожні фото: {n} з {total}', { n: pictured.done, total: pictured.total }),
              items.length > 0 && t('Речей: {n}', { n: items.length }),
            ].filter(Boolean).join(' · ')}
          </p>
        </div>
      )}

      <div className="setup-actions">
        {items.length > 0
          ? <button type="button" className="btn primary" onClick={onNext} data-testid="setup-next-triage">{t('Далі: перевірити речі →')}</button>
          : <button type="button" className="btn ghost" onClick={onNext}>{t('Пропустити поки що')}</button>}
      </div>
      {/* Below the action: arriving pieces never move the button. */}
      {newest.length > 0 && (
        <ul className="setup-live" data-testid="upload-live-strip">
          {newest.map((item) => {
            const drawing = packshots.some((j) => j.itemId === item.id && pending(j));
            const img = drawing ? undefined : itemPicture(db, item);
            return (
              <li key={item.id} className="setup-live-item">
                <span className="img">
                  {img ? <img src={thumb(img, 240)} alt="" loading="lazy" /> : <span className={`setup-live-ph${drawing ? ' drawing' : ''}`}><CategoryIcon category={item.category} size={16} /></span>}
                </span>
                <span className="nm">{item.title}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** One piece in triage: keep, «Не ношу», «Не моя», duplicate resolution and an inline «Перерендер». */
function TriageCard({ item }: { item: Item }) {
  const db = useDb();
  const { act, session } = useApp();
  const [rerender, setRerender] = useState(false);
  const [note, setNote] = useState('');
  const img = itemPicture(db, item);
  const dupTarget = item.possibleDuplicateOf ? db.items.find((x) => x.id === item.possibleDuplicateOf && !x.mergedInto && x.status !== 'inactive') : undefined;
  const job = db.jobs.filter((j) => j.kind === 'packshot' && j.itemId === item.id).at(-1);
  const drawing = pending(job);
  const redrawsLeft = starterLeft(session, 'triageRerender');
  const confirmed = item.status === 'confirmed';

  const confirm = () => item.possibleDuplicateOf
    ? act(() => api('PATCH', `/api/items/${item.id}`, { rev: item.rev, status: 'confirmed', clearDuplicate: true }), t('Підтверджено'))
    : act(() => api('POST', '/api/items/batch-status', { ids: [item.id], status: 'confirmed' }), t('Підтверджено'));
  const redraw = async () => {
    const ok = await act(() => api('POST', '/api/packshots', { itemIds: [item.id], force: true, run: true, instructions: note.trim() }), t('Оновлюю фото речі'));
    if (ok) {
      setRerender(false);
      setNote('');
    }
  };

  return (
    <div className="triage-card" data-testid="triage-card" data-item-id={item.id} data-status={item.status}>
      <a className="img" href={`/wardrobe/${item.id}`}>
        {img ? <img src={thumb(img, 360)} alt={item.title} loading="lazy" /> : <span className="render-ph"><CategoryIcon category={item.category} size={22} /></span>}
        {drawing && job && <JobBar job={job} />}
      </a>
      <div className="triage-meta">
        <a className="nm" href={`/wardrobe/${item.id}`}>{item.title}</a>
        <span className="small muted">{t(CATEGORY_LABEL[item.category])}{item.color ? ` · ${item.color}` : ''}</span>
      </div>
      {dupTarget && (
        <div className="triage-duplicate">
          <Badge>{t('дублікат?')}</Badge>
          <a className="small muted" href={`/wardrobe/${dupTarget.id}`}>{t('Можливо, це «{title}»', { title: dupTarget.title })}</a>
        </div>
      )}
      <div className="triage-actions triage-review-actions">
        {dupTarget ? (
          <>
            <button type="button" className="btn sm primary" onClick={() => void act(() => api('POST', `/api/items/${dupTarget.id}/absorb`, { sourceId: item.id }), t('Фото прикріплено'))} data-testid="triage-merge">
              {t('Обʼєднати')}
            </button>
            <button type="button" className="quiet-toggle" onClick={() => void confirm()} data-testid="triage-separate">{t('Окрема')}</button>
          </>
        ) : confirmed ? (
          <span className="triage-kept small"><Check size={13} /> {t('Актуальна')}</span>
        ) : (
          <button type="button" className="btn sm primary" onClick={() => void confirm()} data-testid="triage-confirm"><Check size={13} /> {t('Актуальна')}</button>
        )}
        <button type="button" className="quiet-toggle" onClick={() => void act(() => api('POST', '/api/items/batch-status', { ids: [item.id], status: 'inactive' }), t('Прибрано в «Неактуальні»'))} data-testid="triage-inactive">{t('Не ношу')}</button>
        <ConfirmButton
          className="quiet-toggle"
          title={t('Видалити річ')}
          message={t('Видалити «{title}» з гардероба? Фото-оригінали лишаться в архіві.', { title: item.title })}
          onConfirm={() => act(() => api('DELETE', `/api/items/${item.id}`), t('Річ видалено'))}
        >
          {t('Не моя')}
        </ConfirmButton>
        <button type="button" className={`quiet-toggle${rerender ? ' on' : ''}`} onClick={() => setRerender(!rerender)} disabled={drawing} aria-expanded={rerender} data-testid="triage-rerender-toggle">
          {drawing ? t('Оновлюю…') : t('Перерендер')}
        </button>
      </div>
      {rerender && !drawing && (
        <div className="triage-rerender">
          <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('Що підправити…')} maxLength={400} data-testid="triage-rerender-input"
            onKeyDown={(e) => { if (e.key === 'Enter') void redraw(); }} />
          <button type="button" className="btn sm" onClick={() => void redraw()} data-testid="triage-rerender-submit">{t('Оновити')}</button>
          {redrawsLeft !== null && <span className="small muted">{redrawsLeft} / {session!.onboardingGrant!.caps.triageRerender}</span>}
        </div>
      )}
      {job?.state === 'error' && !drawing && <span className="miss">{t(job.stateNote ?? 'Не вдалося оновити фото речі')}</span>}
    </div>
  );
}

/** Step 3: every recognised piece as a card; bulk confirm for the clean ones. */
function StepTriage({ onNext }: { onNext: () => void }) {
  const db = useDb();
  const { act } = useApp();
  const items = db.items.filter((i) => !i.mergedInto && i.status !== 'inactive' && !isBlockedEyewear(db, i.title));
  const waiting = items.filter((i) => i.status === 'needs_confirmation');
  const rest = waiting.filter((i) => !i.possibleDuplicateOf).map((i) => i.id);
  const confirmed = items.filter((i) => i.status === 'confirmed');
  const intakeRunning = db.jobs.some((j) => j.kind === 'intake' && pending(j));

  return (
    <section className="setup-section">
      <div className="setup-head">
        <h2>{t('Перевір розпізнані речі')}</h2>
        <p className="muted">{t('Залиш ті, що носиш. Якщо фото речі вийшло неточним — «Перерендер» з короткою підказкою.')}</p>
      </div>
      {!items.length ? (
        <Empty icon={<Sparkles />} title={intakeRunning ? t('Розпізнаю фото…') : t('Спершу завантаж фото речей на кроці 2')} />
      ) : (
        <div className="setup-block">
          <div className="section-head" style={{ marginTop: 0 }}>
            <h3 className="h2">{t('Речі')} <span className="count">{confirmed.length}/{items.length}</span></h3>
            {rest.length > 0 && (
              <button type="button" className="btn sm" onClick={() => void act(() => api('POST', '/api/items/batch-status', { ids: rest, status: 'confirmed' }), t('Підтверджено'))} data-testid="triage-confirm-rest">
                <CheckCheck size={14} /> {t('Підтвердити решту')}
              </button>
            )}
          </div>
          <div className="setup-triage-grid">
            {[...waiting, ...confirmed].map((item) => <TriageCard key={item.id} item={item} />)}
          </div>
        </div>
      )}
      <div className="setup-actions">
        <button type="button" className="btn primary" disabled={!confirmed.length} onClick={onNext} data-testid="setup-next-capsules">{t('Далі: капсули й образи →')}</button>
      </div>
    </section>
  );
}

/** A proposal as the person edits it: pieces switched off stay visible, faded, until approval. */
interface DraftEdit extends BootstrapCapsuleDraft { off: string[] }

/** One proposed capsule: name, periods, own pieces (tap to leave out, star for an anchor) and its purchases. */
function BootstrapCard({ d, onChange }: { d: DraftEdit; onChange: (next: DraftEdit) => void }) {
  const db = useDb();
  // A proposed capsule starts compact: the starter size, well under the hard ceiling.
  const limits = STARTER_CAPSULE_LIMITS;
  const kept = d.ownedItemIds.filter((id) => !d.off.includes(id));
  const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
  const roles = { top: 0, layer: 0, bottom: 0, shoes: 0, dresses: 0 };
  const count = (c: Category) => {
    counts[pieceGroup(c)] += 1;
    if (c === 'outerwear') roles.layer += 1;
    else if (c === 'dresses') roles.dresses += 1;
    else if (c === 'trousers' || c === 'shorts' || c === 'skirts') roles.bottom += 1;
    else if (c === 'shoes') roles.shoes += 1;
    else if (c !== 'accessories') roles.top += 1;
  };
  for (const id of kept) {
    const it = db.items.find((x) => x.id === id);
    if (it) count(it.category);
  }
  for (const m of d.missing) if (m.selected) count(m.category);
  const combos = capsuleCombinations(roles);

  const togglePiece = (id: string) => {
    if (d.off.includes(id)) {
      const it = db.items.find((x) => x.id === id);
      if (it && counts[pieceGroup(it.category)] >= limits[pieceGroup(it.category)]) return;
      onChange({ ...d, off: d.off.filter((x) => x !== id) });
    } else onChange({ ...d, off: [...d.off, id], baseItemIds: d.baseItemIds.filter((x) => x !== id) });
  };
  const toggleBase = (id: string) => {
    if (d.baseItemIds.includes(id)) onChange({ ...d, baseItemIds: d.baseItemIds.filter((x) => x !== id) });
    else if (d.baseItemIds.length < MAX_BASE_PIECES && !d.off.includes(id)) onChange({ ...d, baseItemIds: [...d.baseItemIds, id] });
  };
  const toggleMissing = (mid: string) => {
    const m = d.missing.find((x) => x.id === mid);
    if (!m) return;
    if (!m.selected && counts[pieceGroup(m.category)] >= limits[pieceGroup(m.category)]) return;
    onChange({ ...d, missing: d.missing.map((x) => (x.id === mid ? { ...x, selected: !x.selected } : x)) });
  };
  const togglePeriod = (p: Period) => {
    const next = d.periods.includes(p) ? d.periods.filter((x) => x !== p) : [...d.periods, p];
    if (next.length) onChange({ ...d, periods: next });
  };

  return (
    <article className={`setup-match-card${d.selected ? '' : ' off'}`} data-testid="bootstrap-card">
      <div className="setup-draft-top">
        <input className="setup-draft-name" value={d.name} onChange={(e) => onChange({ ...d, name: e.target.value })} aria-label={t('Назва')} />
        <button type="button" className={`quiet-toggle${d.selected ? ' on' : ''}`} onClick={() => onChange({ ...d, selected: !d.selected })} aria-pressed={d.selected}>
          {d.selected ? t('Беру') : t('Прибрано')}
        </button>
      </div>
      <div className="filters start">
        {PERIODS.map((p) => (
          <button key={p} type="button" className={d.periods.includes(p) ? 'on' : ''} onClick={() => togglePeriod(p)}>{t(PERIOD_LABEL[p])}</button>
        ))}
      </div>
      {d.description && <p className="small muted">{d.description}</p>}
      <span className="small muted">
        {t('Одяг')} {counts.garments}/{limits.garments} · {t('Взуття')} {counts.shoes}/{limits.shoes} · {t('Аксесуари')} {counts.accessories}/{limits.accessories}
        {combos > 0 ? ` · ~${combos} ${t('поєднань')}` : ''}
      </span>
      <div className="bootstrap-pieces">
        {d.ownedItemIds.map((id) => {
          const it = db.items.find((x) => x.id === id);
          if (!it) return null;
          const img = itemPicture(db, it);
          const off = d.off.includes(id);
          const anchor = d.baseItemIds.includes(id);
          return (
            <div key={id} className={`bootstrap-piece${off ? ' off' : ''}`}>
              <button type="button" className="img" onClick={() => togglePiece(id)} aria-pressed={!off} title={off ? t('Повернути') : t('Прибрати')}>
                {img ? <img src={thumb(img, 240)} alt={it.title} loading="lazy" /> : <CategoryIcon category={it.category} size={18} />}
              </button>
              <span className="nm">{it.title}</span>
              <button type="button" className={`bootstrap-anchor${anchor ? ' on' : ''}`} onClick={() => toggleBase(id)} disabled={off} aria-pressed={anchor} aria-label={t('База')} title={t('База')}>
                <Star size={12} />
              </button>
            </div>
          );
        })}
      </div>
      {d.missing.length > 0 && (
        <div className="setup-missing-list">
          <span className="eyebrow-sm">{t('докупити')}</span>
          {d.missing.map((m) => (
            <label key={m.id} className={`setup-miss-row${m.selected ? '' : ' off'}`}>
              <input type="checkbox" checked={m.selected} onChange={() => toggleMissing(m.id)} />
              <span className="setup-miss-body">
                <span className="setup-miss-head"><b>{m.title}</b><span className="small muted">{t(CATEGORY_LABEL[m.category])}</span></span>
                {m.why && <span className="small muted">{m.why}</span>}
              </span>
            </label>
          ))}
        </div>
      )}
      {d.note && <p className="small muted">{d.note}</p>}
    </article>
  );
}

/** Step 4: 2–3 capsules from the person's own pieces, then the first looks, try-ons and ratings, all inline. */
function StepCapsules({ onFinish }: { onFinish: () => void }) {
  const db = useDb();
  const { act, session } = useApp();
  const [note, setNote] = useState(db.onboarding?.bootstrapNote ?? '');
  const source = db.onboarding?.bootstrapDrafts ?? [];
  const sourceKey = source.map((d) => d.id).join(',');
  const [drafts, setDrafts] = useState<DraftEdit[]>(() => source.map((d) => ({ ...d, off: [] })));
  useEffect(() => {
    setDrafts((db.onboarding?.bootstrapDrafts ?? []).map((d) => ({ ...d, off: [] })));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey]);

  const job = db.jobs.filter((j) => j.kind === 'capsule_bootstrap').at(-1);
  const busy = pending(job);
  const starterJob = db.jobs.filter((j) => j.kind === 'starter_looks').at(-1);
  const starting = pending(starterJob);
  const activated = Boolean(db.onboarding?.starterActivatedAt);
  const proposalsLeft = starterLeft(session, 'capsuleBootstrap');
  const items = db.items.filter((i) => i.status === 'confirmed' && !i.mergedInto);
  const caps = (db.onboarding?.starterCapsuleIds ?? []).map((id) => db.capsules.find((c) => c.id === id)).filter((c): c is NonNullable<typeof c> => Boolean(c));
  const looks = distinctLooks(db, capsuleLooks(db, caps.flatMap((c) => c.lookIds)));
  const tryons = db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && looks.some((l) => l.id === j.lookId));
  const advise = db.jobs.filter((j) => j.kind === 'advise').at(-1);
  const rating = pending(advise);
  // «Відкрити гардероб» finishes the free setup once the first looks, try-ons and ratings are in; it opens early once
  // the looks are composed and one try-on is ready, and the rest finishes in the background.
  const settling = starterActivationPending(db);
  const canEnterEarly = canEnterWardrobeEarly(db);
  // What still finishes in the background, by the same rule as Home's status line.
  const stage = starterPendingStage(db);
  const finishingLine = stage === 'identity'
    ? t('Опора зовнішності добіжить у фоні')
    : stage === 'photos'
      ? t('Фото речей добіжать у фоні')
      : stage === 'ratings' ? t('Стартові оцінки добіжать у фоні') : t('Решта стартових примірок добіжать у фоні');

  const propose = () => act(() => api('POST', '/api/onboarding/bootstrap-capsules', { note }), t('Підбираю капсули з твоїх речей'));
  const selected = drafts.filter((d) => d.selected);
  const approve = () => act(() => api('POST', '/api/onboarding/approve-bootstrap', {
    capsules: selected.map((d) => ({
      name: d.name.trim() || d.name,
      season: d.season,
      periods: d.periods,
      description: d.description,
      situations: d.situations,
      ownedItemIds: d.ownedItemIds.filter((id) => !d.off.includes(id)),
      baseItemIds: d.baseItemIds.filter((id) => !d.off.includes(id)),
      missing: d.missing.filter((m) => m.selected).map(({ title, category, priority, why }) => ({ title, category, priority, why })),
    })),
  }), t('Капсули затверджено'));
  const review = (resultId: string, ok: boolean) =>
    act(() => api('POST', `/api/results/${resultId}/review`, ok ? { decision: 'accepted' } : { decision: 'rework', reason: 'face' }), ok ? t('Прийнято') : t('Прибрано'));

  if (activated && !drafts.length) {
    return (
      <section className="setup-section">
        <div className="setup-head">
          <h2>{t('Перші образи')}</h2>
          <p className="muted">{t('Стиліст складає образи з твоїх капсул, приміряє їх на тобі й оцінює гардероб.')}</p>
        </div>
        {starting && starterJob && <JobBar job={starterJob} label />}
        {starterJob?.state === 'error' && !starting && <p className="miss" role="status">{t(starterJob.stateNote ?? 'Не вдалося скласти перші образи')}</p>}
        {caps.map((c) => {
          const mine = looks.filter((l) => c.lookIds.includes(l.id));
          const variants = (db.variants ?? []).filter((v) => mine.some((l) => l.id === v.lookId)).length;
          const score = capsuleRating(db, c);
          return (
            <div key={c.id} className="setup-block" data-testid="starter-capsule">
              <div className="section-head" style={{ marginTop: 0 }}>
                <h3 className="h2">{c.name} <span className="count">{plural(mine.length, LOOKS)}{variants ? ` · ${t('варіантів: {n}', { n: variants })}` : ''}</span></h3>
                {score !== null ? <span className="small muted">{scoreLabel(score)}</span> : rating && <span className="small muted">{t('Оцінюю…')}</span>}
              </div>
              <div className="look-grid">
                {mine.map((l) => {
                  const cover = currentCover(db, l, true);
                  const tj = tryons.filter((j) => j.lookId === l.id && !j.variantId).at(-1);
                  const drawing = pending(tj);
                  return (
                    <div key={l.id} className="look-card">
                      <a className="cover" style={{ aspectRatio: '2 / 3' }} href={`/looks/${l.id}`}><LookArt look={l} busy={drawing} label reviewLatest /></a>
                      <a href={`/looks/${l.id}`}><h4>{l.name}</h4></a>
                      {cover && cover.review === 'pending' && !drawing && (
                        <div className="update-ask">
                          <span>{t('Це я?')}</span>
                          <button type="button" className="btn sm" onClick={() => void review(cover.id, false)}>{t('Ні')}</button>
                          <button type="button" className="btn sm primary" onClick={() => void review(cover.id, true)}>{t('Так')}</button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
        <div className="setup-actions">
          <button type="button" className="btn primary" onClick={onFinish} disabled={!canEnterEarly} data-testid="setup-finish-btn"><Check size={14} /> {t('Відкрити гардероб')}</button>
          {settling && (
            <span className="small muted" role="status" data-testid="setup-finish-wait">
              {canEnterEarly ? finishingLine : t('Готуємо перші образи, примірки й рейтинги…')}
            </span>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="setup-section">
      <div className="setup-head">
        <h2>{t('Капсули з твоїх речей')}</h2>
        <p className="muted">{t('Стиліст запропонує 2–3 окремі стилі з того, що в тебе вже є, і 1–3 речі, які варто докупити.')}</p>
      </div>
      {!items.length ? (
        <Empty icon={<Sparkles />} title={t('Спершу підтверди речі на кроці 3')} />
      ) : (
        <>
          <div className="bootstrap-ask">
            <input className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder={t('Побажання до стилю (необовʼязково)')} />
            <button type="button" className={`btn ${drafts.length ? '' : 'primary'}`} disabled={busy} onClick={() => void propose()} data-testid="bootstrap-start-btn">
              <Sparkles size={14} /> {drafts.length ? t('Інші капсули') : t('Підібрати 2–3 капсули з моїх речей')}
            </button>
            {drafts.length > 0 && proposalsLeft !== null && <span className="small muted">{t('Безкоштовно ще: {n}', { n: proposalsLeft })}</span>}
          </div>
          {busy && job && <JobBar job={job} label />}
          {job?.state === 'error' && !busy && <p className="miss" role="status">{t(job.stateNote ?? 'Не вдалося підібрати капсули')}</p>}
          {drafts.map((d) => <BootstrapCard key={d.id} d={d} onChange={(next) => setDrafts((list) => list.map((x) => (x.id === d.id ? next : x)))} />)}
          {drafts.length > 0 && (
            <div className="setup-actions">
              <button type="button" className="btn primary" disabled={!selected.length || busy} onClick={() => void approve()} data-testid="bootstrap-approve-btn">
                <Check size={14} /> {t('Затвердити капсули')} ({selected.length})
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function SetupPage() {
  const db = useDb();
  const { act, session } = useApp();
  // The older five-step setup's step 5 is the last of the four steps.
  const saved = db.onboarding?.step;
  const savedStep: Step = saved ? (Math.min(saved, 4) as Step) : db.profile.identity ? (db.items.length ? 3 : 2) : 1;
  const [step, setStep] = useState<Step>(savedStep);

  const gotoStep = (n: Step) => {
    setStep(n);
    void api('PATCH', '/api/onboarding', { step: n }).catch(() => undefined);
  };

  const done: Record<Step, boolean> = useMemo(() => ({
    1: Boolean(db.profile.identity),
    2: db.items.some((i) => !i.mergedInto),
    3: db.items.some((i) => i.status === 'confirmed' && !i.mergedInto),
    4: Boolean(db.onboarding?.starterActivatedAt),
  }), [db]);

  const finish = async () => {
    const ok = await act(() => api('PATCH', '/api/onboarding', { complete: true }));
    if (ok) go('/home');
  };
  const free = session?.plan === 'free' && session.onboardingGrant?.active;
  // Leaving early keeps a free account's free setup for later; only «Відкрити гардероб» finishes it.
  const leave = () => (free ? go('/wardrobe') : void finish());

  return (
    <div className="page setup-page">
      <div className="page-head">
        <div>
          <span className="eyebrow-sm">{free ? t('Безкоштовний старт') : t('Налаштування гардероба')}</span>
          <h1>{t('Крок {n} з 4', { n: step })}</h1>
        </div>
        <div className="actions">
          <button type="button" className="quiet-toggle" onClick={leave}>{t('Вийти в гардероб')}</button>
        </div>
      </div>

      <nav className="filters start setup-stepper" aria-label={t('Кроки налаштування')}>
        {STEPS.map((s) => (
          <button
            key={s.n}
            type="button"
            className={step === s.n ? 'on' : ''}
            aria-current={step === s.n ? 'step' : undefined}
            onClick={() => gotoStep(s.n)}
            data-testid={`setup-step-${s.n}`}
          >
            {done[s.n] ? '✓ ' : `${s.n}. `}{t(s.label)}
          </button>
        ))}
      </nav>

      {step === 1 && <StepIdentity onNext={() => gotoStep(2)} />}
      {step === 2 && <StepUpload onNext={() => gotoStep(3)} />}
      {step === 3 && <StepTriage onNext={() => gotoStep(4)} />}
      {step === 4 && <StepCapsules onFinish={() => void finish()} />}
    </div>
  );
}
