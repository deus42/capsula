import type { DB, IdentityReference, Job } from '../server/schema.ts';

/** Frozen retries must not bring back a superseded face, physique or presentation. Shared by the server and the site. */
export function sameIdentity(current: IdentityReference | undefined, frozen: IdentityReference | undefined) {
  if (!current) return !frozen;
  if (!frozen) return false;
  const key = (r: IdentityReference) => JSON.stringify([
    r.sourcePhotoId, r.original.path, r.original.sha256,
    r.face.path, r.face.sha256, r.body.path, r.body.sha256,
    r.bodyOriginal?.path, r.bodyOriginal?.sha256,
    r.hair?.crop.path, r.hair?.crop.sha256,
    r.preserveHeadAngle, r.noGlasses, r.hairstyle,
    r.approvedPortrait?.approvedAt, r.approvedPortrait?.provisional,
  ]);
  return key(current) === key(frozen);
}

type IdentityDb = { profile: Pick<DB['profile'], 'identity' | 'basePhotoIds'>; photos: Pick<DB['photos'][number], 'id' | 'archivedAt'>[] };

/**
 * Whether a try-on's frozen person is the person the profile shows now: the same pinned identity (neither paused),
 * or — with none pinned — exactly the profile's active base photos. One rule for cards, «Додати», the runner and looks.
 */
export function matchesProfileIdentity(db: IdentityDb, snapshot: Pick<Job['snapshot'], 'identity' | 'basePhotoIds'>) {
  const current = db.profile.identity;
  if (current) return !current.disabledReason && !snapshot.identity?.disabledReason && sameIdentity(current, snapshot.identity);
  if (snapshot.identity) return false;
  const active = [...new Set(db.profile.basePhotoIds.filter((id) => db.photos.some((p) => p.id === id && !p.archivedAt)))].sort();
  const frozen = [...new Set(snapshot.basePhotoIds)].sort();
  return active.length > 0 && active.length === frozen.length && active.every((id, i) => id === frozen[i]);
}
