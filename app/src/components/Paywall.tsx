// Capsula Pro (a stub until billing exists): the calm prompt a `free` account sees when it asks for new uploads or AI
// work after its free setup, or when one part of the free setup is used up. Everything it already has stays open.
import { useEffect } from 'react';
import { X } from 'lucide-react';
import type { StarterBucket } from '../api.ts';
import { t } from '../i18n.ts';

/** What ran out during the free setup, in the person's words. */
const BUCKET_TEXT: Record<StarterBucket, string> = {
  identity: 'Безкоштовні спроби опори вичерпано',
  identityRedo: 'Безкоштовні спроби опори вичерпано',
  starterPhotos: 'Безкоштовні стартові фото вичерпано',
  triageRerender: 'Безкоштовні перерендери вичерпано',
  capsuleBootstrap: 'Безкоштовні підбори капсул вичерпано',
  starterTryon: 'Безкоштовні стартові примірки вичерпано',
};

export function PaywallModal({ bucket, finished, onClose, onWardrobe }: { bucket?: StarterBucket; finished: boolean; onClose: () => void; onWardrobe: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const title = bucket && !finished ? BUCKET_TEXT[bucket] : 'Стартовий безкоштовний онбордінг завершено';
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal paywall" role="dialog" aria-modal="true" aria-labelledby="paywall-title" data-testid="paywall-modal">
        <button type="button" className="icon-btn paywall-close" onClick={onClose} aria-label={t('Закрити')}><X size={16} /></button>
        <span className="eyebrow-sm">Capsula Pro</span>
        <h2 id="paywall-title">{t(title)}</h2>
        <p>{t('Хочеш дозавантажувати нові речі та збирати більше образів?')}</p>
        <p className="muted">{t('Твій гардероб, капсули й образи лишаються відкритими назавжди: їх можна переглядати й редагувати без підписки.')}</p>
        <div className="paywall-actions">
          <button type="button" className="btn primary" disabled data-testid="paywall-subscribe">{t('Оформити підписку (скоро)')}</button>
          <button type="button" className="quiet-toggle" onClick={onWardrobe} data-testid="paywall-back">{t('Повернутись у гардероб')}</button>
        </div>
      </div>
    </div>
  );
}

/** One quiet line where new work would start: the free setup is over, Capsula Pro continues it. */
export function PaywallBanner({ onOpen }: { onOpen: () => void }) {
  return (
    <p className="paywall-banner" role="status" data-testid="paywall-banner">
      <span>{t('Безкоштовний старт завершено. Нові фото й образи — з Capsula Pro.')}</span>
      <button type="button" className="quiet-toggle on" onClick={onOpen}>{t('Детальніше')}</button>
    </p>
  );
}
