import type { DB, Job } from '../server/schema.ts';
import { matchesProfileIdentity } from './identity-match.ts';
import { hiddenLookIds } from './rating.ts';

const working = (j: Job) => j.state === 'queued' || j.state === 'running';
const tryonJob = (j: Pick<Job, 'kind'>) => (j.kind ?? 'tryon') === 'tryon';
/** A try-on parked only because the try-on queue was full (its note starts with server quota.QUEUE_FULL_PREFIX). */
export const queueFullNote = (note?: string) => Boolean(note?.startsWith('У черзі вже '));

/** The free setup still runs and the person has not opened the wardrobe early: what it queues now is starter work. */
export const inSetup = (db: { onboarding?: DB['onboarding'] }) => !db.onboarding?.completedAt && !db.onboarding?.earlyExitedAt;

type Compositions = Partial<Pick<DB, 'looks' | 'variants' | 'capsules'>>;

/** The pieces of the composition a try-on is for (its look's own, or its variant's). */
function compositionRefs(db: Compositions, j: Job): Set<string> {
  const comp = j.variantId ? db.variants?.find((v) => v.id === j.variantId) : db.looks?.find((l) => l.id === j.lookId);
  return new Set(comp ? Object.values(comp.slots).flat().map((r) => `${r.kind}:${r.id}`) : []);
}

/** Whether a try-on's look is hidden/disliked (never woken by queue-capacity or picture wakeups). */
function lookIsHidden(db: Compositions, lookId?: string): boolean {
  if (!lookId || !db.looks) return false;
  if (db.capsules) return hiddenLookIds({ looks: db.looks, capsules: db.capsules }).has(lookId);
  return Boolean(db.looks.find((l) => l.id === lookId)?.disliked);
}

/**
 * A starter try-on waiting at «needs_data» for something that is still coming: queue room, or the catalogue picture of
 * one of its pieces (a concept picture of a purchase, a piece's packshot) that is queued or running. A try-on stopped
 * for good (identity changed, a hidden/disliked look that will never wake, a piece with no picture coming) is not waiting.
 */
export function starterTryonParked(db: Pick<DB, 'jobs' | 'onboarding'> & Compositions, j: Job): boolean {
  if (!j.starter || !tryonJob(j) || j.state !== 'needs_data' || !db.onboarding?.starterActivatedAt) return false;
  if (lookIsHidden(db, j.lookId)) return false;
  if (queueFullNote(j.stateNote)) return true;
  const refs = compositionRefs(db, j);
  if (!refs.size) return false;
  return db.jobs.some((x) => x.kind === 'packshot' && working(x) && ((x.itemId && refs.has(`item:${x.itemId}`)) || (x.needId && refs.has(`need:${x.needId}`))));
}

/**
 * Setup work is still at work (identity, wardrobe recognition/packshots, capsule proposal, or starter activation
 * after «Затвердити капсули», a starter try-on parked until its picture or queue room arrives included). The setup
 * finishes only once active setup work settles, so an early completion never closes the free grant while in-flight
 * jobs still need to enqueue their follow-ups.
 */
export function starterActivationPending(db: Pick<DB, 'jobs' | 'onboarding'> & Compositions): boolean {
  if (db.onboarding?.completedAt) return false;
  return db.jobs.some((j) => (working(j) && (
    j.kind === 'identity_prep'
    || j.kind === 'intake'
    || j.kind === 'capsule_bootstrap'
    || j.kind === 'starter_looks'
    || (j.kind === 'packshot' && Boolean(j.itemId || j.needId))
    || (Boolean(db.onboarding?.starterActivatedAt) && (tryonJob(j) || j.kind === 'advise'))
  )) || starterTryonParked(db, j));
}

type StarterState = Pick<DB, 'jobs' | 'onboarding' | 'capsules' | 'looks' | 'results' | 'profile' | 'photos'> & { variants?: DB['variants'] };

const targetKey = (lookId: string, variantId?: string) => `${lookId}|${variantId ?? ''}`;

/**
 * The starter try-ons as the person sees them, by the same rules as the look cards: of every visible starter capsule
 * look or variant (a disliked or hidden look is not shown, so it never counts) whose CURRENT composition has a try-on
 * (asked or made), how many already show a visible picture of it: not hidden, not answered «Ні» (rework), and made of
 * the person the profile shows now (an accepted picture of an earlier identity is stale too).
 */
export function starterTryonProgress(db: StarterState): { ready: number; total: number } {
  const hidden = hiddenLookIds(db);
  const lookIds = new Set((db.onboarding?.starterCapsuleIds ?? []).flatMap((id) => db.capsules.find((c) => c.id === id)?.lookIds ?? []).filter((id) => !hidden.has(id)));
  if (!lookIds.size) return { ready: 0, total: 0 };
  const version = new Map<string, number>();
  for (const l of db.looks) if (lookIds.has(l.id)) version.set(targetKey(l.id), l.version);
  for (const v of db.variants ?? []) if (lookIds.has(v.lookId)) version.set(targetKey(v.lookId, v.id), v.version);
  const jobs = new Map(db.jobs.map((j) => [j.id, j] as const));
  const asked = new Set<string>();
  for (const j of db.jobs) {
    if (!tryonJob(j) || !j.lookId) continue;
    const key = targetKey(j.lookId, j.variantId);
    if (version.has(key) && j.lookVersion === version.get(key)) asked.add(key);
  }
  const ready = new Set<string>();
  for (const r of db.results) {
    const key = targetKey(r.lookId, r.variantId);
    if (!version.has(key) || r.lookVersion !== version.get(key) || r.hiddenAt || r.review === 'rework') continue;
    const job = jobs.get(r.jobId);
    if (!job || !matchesProfileIdentity(db, job.snapshot)) continue;
    ready.add(key);
    asked.add(key);
  }
  return { ready: ready.size, total: asked.size };
}

/**
 * «Відкрити гардероб» is open once the setup has settled, or early: the capsules are approved, the first looks are
 * composed (no starter_looks job waits or runs) and at least one starter look already shows its try-on. The rest of
 * the starter try-ons and ratings then finish in the background.
 */
export function canEnterWardrobeEarly(db: StarterState): boolean {
  if (!starterActivationPending(db)) return true;
  if (!db.onboarding?.starterActivatedAt) return false;
  if (db.jobs.some((j) => j.kind === 'starter_looks' && working(j))) return false;
  return starterTryonProgress(db).ready >= 1;
}

/**
 * What of the setup's work still runs, by one rule for Step 4 and Home: the identity portrait, then the wardrobe's
 * photos and pictures, then the capsules and starter try-ons (parked ones included), and last only the ratings.
 * null once nothing of the setup is at work.
 */
export type StarterStage = 'identity' | 'photos' | 'tryons' | 'ratings';
export function starterPendingStage(db: StarterState): StarterStage | null {
  if (db.onboarding?.completedAt || !starterActivationPending(db)) return null;
  const busy = (pred: (j: Job) => boolean) => db.jobs.some((j) => working(j) && pred(j));
  if (busy((j) => j.kind === 'identity_prep')) return 'identity';
  if (busy((j) => j.kind === 'intake' || (j.kind === 'packshot' && Boolean(j.itemId || j.needId)))) return 'photos';
  if (busy((j) => tryonJob(j) || j.kind === 'starter_looks' || j.kind === 'capsule_bootstrap') || db.jobs.some((j) => starterTryonParked(db, j))) return 'tryons';
  return 'ratings';
}

/** What of the starter work still runs after an early exit, for the one quiet status line on Home. */
export function starterStage(db: StarterState): StarterStage | null {
  return db.onboarding?.earlyExitedAt ? starterPendingStage(db) : null;
}
