import type { DB, Look, LookVariant, Slots } from '../server/schema.ts';
import { hiddenLookIds } from './rating.ts';
import { allCompositions, rowKey, type LookView } from './look-variation.ts';
import { matchesProfileIdentity } from './identity-match.ts';

/**
 * Which looks and variants need a try-on of their current composition. Shared by the
 * server (render queue, catch-up after a pause) and the site, so a swapped
 * or covered piece is re-rendered by itself once generation can run.
 */

type RenderDb = Pick<DB, 'looks' | 'capsules' | 'jobs' | 'results' | 'profile' | 'photos'> & Pick<DB, 'variants'>;

/** A look's own composition, or one of its variants. */
export interface RenderTarget {
  lookId: string;
  variantId?: string;
  look: Look;
  variant?: LookVariant;
  slots: Slots;
  version: number;
  name: string;
}

/** Generation cannot run: a rejected identity is paused, or there is no base photo. */
export const rendersPaused = (db: Pick<DB, 'profile'>) => Boolean(db.profile.identity?.disabledReason) || !db.profile.basePhotoIds.length;

const tryonFor = (db: RenderDb, key: string, version: number) => db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon' && rowKey(j) === key && j.lookVersion === version);

/** A try-on of the current composition is queued or running, or waits on a pause that still holds. A variant view counts as its variant. */
export function renderPending(db: RenderDb, look: LookView) {
  const paused = rendersPaused(db);
  return tryonFor(db, rowKey({ lookId: look.id, variantId: look.variantId }), look.version)
    .some((j) => j.state === 'queued' || j.state === 'running' || (j.state === 'needs_data' && paused));
}

/** Visible looks and their variants whose current composition has no try-on and none on the way; a failed one is not retried by itself. */
export function targetsNeedingRender(db: RenderDb): RenderTarget[] {
  const hidden = hiddenLookIds(db);
  // A picture of someone the profile no longer shows does not count (one the person accepted stays theirs).
  const jobs = new Map(db.jobs.map((j) => [j.id, j] as const));
  const current = (r: DB['results'][number]) => {
    const job = jobs.get(r.jobId);
    return r.review === 'accepted' || !job || matchesProfileIdentity(db, job.snapshot);
  };
  const rendered = new Set(db.results.filter(current).map((r) => `${rowKey(r)}:${r.lookVersion}`));
  const paused = rendersPaused(db);
  return allCompositions(db)
    .filter(({ look, comp }) => !hidden.has(look.id) && Object.values(comp.slots).some((refs) => refs.length))
    .filter(({ look, variant, comp }) => {
      const key = rowKey({ lookId: look.id, variantId: variant?.id });
      if (rendered.has(`${key}:${comp.version}`)) return false;
      return !tryonFor(db, key, comp.version).some((j) => j.state === 'error' || j.state === 'queued' || j.state === 'running' || (j.state === 'needs_data' && paused));
    })
    .map(({ look, variant, comp }) => ({ lookId: look.id, ...(variant ? { variantId: variant.id, variant } : {}), look, slots: comp.slots, version: comp.version, name: comp.name }));
}

/** Visible looks (their own composition) that need a try-on. */
export const looksNeedingRender = (db: RenderDb): Look[] => targetsNeedingRender(db).filter((t) => !t.variantId).map((t) => t.look);
