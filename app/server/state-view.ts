import type { DB, OnboardingState } from './schema.ts';
import { publicIdentityError } from './identity-prep.ts';

/**
 * The setup as the browser sees it, in every answer (the state and PATCH /api/onboarding alike): the portrait
 * worker's own note (English, about fidelity) and the starter charges waiting for the ledger stay on the server.
 */
export function publicOnboarding<T extends OnboardingState>(onboarding: T): Omit<T, 'pendingCharges'> {
  const { pendingCharges: _c, ...rest } = onboarding;
  if (rest.identityDraft?.notes === undefined) return rest;
  const { notes: _n, ...draft } = rest.identityDraft;
  return { ...rest, identityDraft: draft };
}

/** Keep rejected images in local history while removing them from every site view. */
export function stateView(db: DB) {
  const hidden = new Set(db.results.filter((r) => r.hiddenAt).map((r) => r.id));
  const onboarding = db.onboarding ? publicOnboarding(db.onboarding) : undefined;
  return {
    ...db,
    ...(onboarding ? { onboarding } : {}),
    results: db.results.filter((r) => !hidden.has(r.id)).map(({ prompt: _p, ...r }) => r),
    // A proposal's picture, like a result, is shown without the prompt it was made from.
    ...(db.suggestions ? { suggestions: db.suggestions.map((s) => (s.render ? { ...s, render: (({ prompt: _p, ...r }) => r)(s.render) } : s)) } : {}),
    comparisons: db.comparisons.filter((c) => !hidden.has(c.resultA) && !hidden.has(c.resultB)),
    // A hidden render is not named beside the real photos either; the photos and the review text stay.
    wears: (db.wears ?? []).map((w) => (w.resultId && hidden.has(w.resultId) ? { ...w, resultId: undefined, review: w.review && { ...w.review, resultId: undefined } } : w)),
    jobs: db.jobs.map((j) => {
      const visible = j.resultId && hidden.has(j.resultId) ? { ...j, resultId: undefined } : j;
      const sanitized = visible.kind === 'identity_prep' && visible.state === 'error'
        ? { ...visible, stateNote: publicIdentityError(visible.stateNote) }
        : visible;
      const isTryOn = (j.kind ?? 'tryon') === 'tryon';
      const snapshot = {
        lookName: j.snapshot.lookName,
        slots: [],
        basePhotoIds: isTryOn ? j.snapshot.basePhotoIds : [],
        basePhotoPaths: [],
        ...(isTryOn && j.snapshot.identity ? { identity: j.snapshot.identity } : {}),
      };
      return { ...sanitized, snapshot };
    }),
  };
}
