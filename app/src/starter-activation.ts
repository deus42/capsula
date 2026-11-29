import type { DB, Job } from '../server/schema.ts';

const working = (j: Job) => j.state === 'queued' || j.state === 'running';

/**
 * Setup work is still at work (identity, wardrobe recognition/packshots, capsule proposal, or starter activation
 * after «Затвердити капсули»). The setup finishes only once active setup work settles, so an early completion
 * never closes the free grant while in-flight jobs still need to enqueue their follow-ups.
 */
export function starterActivationPending(db: Pick<DB, 'jobs' | 'onboarding'>): boolean {
  if (db.onboarding?.completedAt) return false;
  return db.jobs.some((j) => working(j) && (
    j.kind === 'identity_prep'
    || j.kind === 'intake'
    || j.kind === 'capsule_bootstrap'
    || j.kind === 'starter_looks'
    || (j.kind === 'packshot' && Boolean(j.itemId || j.needId))
    || (Boolean(db.onboarding?.starterActivatedAt) && ((j.kind ?? 'tryon') === 'tryon' || j.kind === 'advise'))
  ));
}
