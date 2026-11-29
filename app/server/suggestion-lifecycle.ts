// What happens to proposals («Нові» and advisor cards) that a newer answer replaces, and to their cover pictures.
import fs from 'node:fs';
import path from 'node:path';
import type { DB, Job, Suggestion } from './schema.ts';
import { now } from './store.ts';
import { dropThumbnails } from './media.ts';

const isTryon = (j: Job) => (j.kind ?? 'tryon') === 'tryon';
const runningTryon = (db: DB, id: string) => db.jobs.some((j) => isTryon(j) && j.suggestionId === id && j.state === 'running');

/** Jobs of these proposals go (`keep`: those to leave), with any retry link or cover that named them. */
function dropProposalJobs(db: DB, ids: Set<string>, keep: (j: Job) => boolean = () => false) {
  const gone = new Set(db.jobs.filter((j) => Boolean(j.suggestionId && ids.has(j.suggestionId)) && !keep(j)).map((j) => j.id));
  if (!gone.size) return;
  db.jobs = db.jobs.filter((j) => !gone.has(j.id));
  for (const j of db.jobs) if (j.retryOf && gone.has(j.retryOf)) delete j.retryOf;
  for (const s of db.suggestions ?? []) if (s.render && gone.has(s.render.jobId)) delete s.render;
}

/**
 * Proposals a new advisor answer or search replaced. One whose try-on is running stays as «superseded» (hidden, not
 * refused) until that try-on settles, so the picture already paid for is counted; the rest go with their jobs.
 * Superseded proposals whose try-on has settled go too. Returns the cover pictures that lost their proposal.
 */
export function retireSuggestions(db: DB, removed: Suggestion[]): string[] {
  db.suggestions ??= [];
  const pictures: string[] = [];
  const at = now();
  const gone = new Set<string>();
  for (const s of removed) {
    if (s.render) pictures.push(s.render.imagePath);
    delete s.render;
    if (runningTryon(db, s.id)) {
      s.status = 'superseded';
      s.decidedAt = at;
      if (!db.suggestions.includes(s)) db.suggestions.push(s);
    } else gone.add(s.id);
  }
  const superseded = new Set(removed.filter((s) => s.status === 'superseded').map((s) => s.id));
  dropProposalJobs(db, superseded, (j) => j.state === 'running');
  for (const s of db.suggestions) {
    if (s.status !== 'superseded' || runningTryon(db, s.id)) continue;
    if (s.render) pictures.push(s.render.imagePath);
    gone.add(s.id);
  }
  db.suggestions = db.suggestions.filter((s) => !gone.has(s.id));
  dropProposalJobs(db, gone);
  return pictures;
}

/** Every proposal cover picture, to compare before and after a write. */
export const suggestionPictures = (db: DB) => (db.suggestions ?? []).flatMap((s) => (s.render ? [s.render.imagePath] : []));

/**
 * Deletes proposal covers nothing names any more (no proposal, no look's result), with their cached thumbnails.
 * Only files inside the renders folder are touched; a picture «Додати» made a look's result stays.
 */
export function cleanupUnreferencedSuggestionRenders(projectRoot: string, dataDir: string, db: DB, candidatePaths: Iterable<string>) {
  const renders = path.resolve(dataDir, 'media', 'renders') + path.sep;
  const used = new Set([...db.results.map((r) => r.imagePath), ...suggestionPictures(db)]);
  for (const rel of new Set(candidatePaths)) {
    if (used.has(rel)) continue;
    const abs = path.resolve(projectRoot, rel);
    if (!abs.startsWith(renders)) continue;
    fs.rmSync(abs, { force: true });
    dropThumbnails(dataDir, rel);
  }
}
