// The E2E agent's quality gates, run after Phase 1 and Phase 2. They read the wardrobe exactly as the server saved
// it and reuse the site's own canonical rules (validateDb, sameComposition, tooClose, capsuleRating, distinctLooks),
// so the agent and the runtime can never disagree about what a duplicate, a variant or a rating is.
import fs from 'node:fs';
import type { Capsule, DB, Look } from '../../app/server/schema.ts';
import { validateDb } from '../../app/server/schema.ts';
import { resolveAllowed } from '../../app/server/media.ts';
import { sameComposition, tooClose } from '../../app/src/look-memory.ts';
import { capsuleLooks, capsuleRating, distinctLooks, isBlockedEyewear } from '../../app/src/lib.ts';
import { isCapsuleHidden } from '../../app/src/rating.ts';
import { variantsOf } from '../../app/src/look-variation.ts';
import { sharp, type Page } from './deps.ts';

export interface AssertionResult {
  id: string;
  label: string;
  passed: boolean;
  /** What failed, with ids and titles (empty when passed). */
  details: string[];
}

export interface InvariantOptions {
  phase: 1 | 2;
  expectedMinItems?: number;
  expectedCapsulesRange?: [number, number];
  requireTryons?: boolean;
  /**
   * After the intentional repeat in Batch 2: at most `maxNewItems` items appeared since `beforeItems`, and (with
   * `repeatedSha256` or `repeatedName`) the repeated file is still one photo on at most one item card. The name
   * counts too because the site re-encodes HEIC and large photos in the browser before upload (another sha256).
   */
  duplicateCheck?: { beforeItems: number; maxNewItems: number; repeatedSha256?: string; repeatedName?: string; beforeRepeatedCards?: number; phase2Start?: string };
}

/** Starter try-ons the free setup queues at most (onboarding.ts MAX_STARTER_TRYONS). */
const STARTER_TRYONS = 6;
const MIN_IMAGE_BYTES = 1024;

const check = (id: string, label: string, details: string[]): AssertionResult => ({ id, label, passed: details.length === 0, details });

/** Capsules the person sees: not hidden, not disliked, not a selection. */
export const activeCapsules = (db: DB): Capsule[] => db.capsules.filter((c) => !c.disliked && c.kind !== 'selection' && !isCapsuleHidden(db, c));
/** A capsule's visible main looks, as its page and «Ще в капсулі» show them. */
export const visibleMains = (db: DB, c: Capsule): Look[] => distinctLooks(db, capsuleLooks(db, c.lookIds));
export const activeItems = (db: DB) => db.items.filter((i) => i.status === 'confirmed' && !i.mergedInto && !isBlockedEyewear(db, i.title));

function fileOk(userDir: string, rel: string | undefined): string | null {
  if (!rel) return 'no path';
  try {
    const abs = resolveAllowed(userDir, userDir, rel);
    return fs.existsSync(abs) ? null : `missing ${rel}`;
  } catch (e) {
    return `outside the data folder: ${rel} (${(e as Error).message})`;
  }
}

/** A real, decodable, non-trivial image file: null when fine, else why not. */
export async function imageProblem(userDir: string, rel: string | undefined): Promise<string | null> {
  const missing = fileOk(userDir, rel);
  if (missing) return missing;
  const abs = resolveAllowed(userDir, userDir, rel!);
  const size = fs.statSync(abs).size;
  if (size <= MIN_IMAGE_BYTES) return `${rel}: only ${size} bytes`;
  try {
    const meta = await sharp(abs).metadata();
    if (!meta.width || !meta.height) return `${rel}: no dimensions`;
  } catch (e) {
    return `${rel}: not decodable (${(e as Error).message})`;
  }
  return null;
}

const lookTag = (l: Pick<Look, 'id' | 'name'>) => `${l.id} «${l.name}»`;
/** A file name without its extension (a browser-converted HEIC keeps its stem). */
export const stem = (name: string | undefined) => (name ?? '').replace(/\.[^.]+$/, '').toLowerCase();

/** Every spec invariant over one saved wardrobe; `passed` only when every check passes. */
export async function evaluateWardrobeInvariants(db: DB, userDir: string, opts: InvariantOptions): Promise<{ passed: boolean; checks: AssertionResult[] }> {
  const checks: AssertionResult[] = [];
  const capsules = activeCapsules(db);
  const items = activeItems(db);

  // 1. Schema integrity.
  const invalid = validateDb(db);
  checks.push(check('schema', 'Schema integrity (validateDb)', invalid ? [invalid] : []));

  // 2. Job health.
  checks.push(check('jobs-error', 'No failed jobs', db.jobs.filter((j) => j.state === 'error').map((j) => `${j.id} ${j.kind ?? 'tryon'}: ${j.stateNote ?? ''}`)));
  checks.push(check('jobs-stuck', 'No queued or running jobs left', db.jobs.filter((j) => j.state === 'queued' || j.state === 'running').map((j) => `${j.id} ${j.kind ?? 'tryon'} ${j.state}`)));

  // 3. Media and render integrity.
  const missing: string[] = [];
  for (const p of db.photos) {
    const a = fileOk(userDir, p.path);
    if (a) missing.push(`photo ${p.id}: ${a}`);
    if (p.originalPath) {
      const b = fileOk(userDir, p.originalPath);
      if (b) missing.push(`photo ${p.id} original: ${b}`);
    }
  }
  for (const r of db.results) {
    const a = fileOk(userDir, r.imagePath);
    if (a) missing.push(`result ${r.id}: ${a}`);
  }
  checks.push(check('media-files', 'No missing media files (photos, originals, results)', missing));
  const packshots: string[] = [];
  for (const item of items) {
    const photo = item.packshotId ? db.photos.find((p) => p.id === item.packshotId) : undefined;
    if (!photo) {
      packshots.push(`${item.id} «${item.title}»: no catalogue picture`);
      continue;
    }
    const problem = await imageProblem(userDir, photo.path);
    if (problem) packshots.push(`${item.id} «${item.title}»: ${problem}`);
  }
  checks.push(check('packshots', 'Every active confirmed item has a valid catalogue picture', packshots));
  if (opts.requireTryons) {
    const problems: string[] = [];
    const identity = db.profile.identity;
    if (!identity?.approvedPortrait) problems.push('no approved identity («Це я?») on the profile');
    let covered = 0;
    let mainsTotal = 0;
    for (const c of capsules) {
      const mains = visibleMains(db, c);
      mainsTotal += mains.length;
      let inCapsule = 0;
      for (const look of mains) {
        // Only a picture of the composition as it is now counts: a stale render of an older version does not.
        const results = db.results.filter((r) => r.lookId === look.id && !r.variantId && !r.hiddenAt && r.lookVersion === look.version);
        if (!results.length) continue;
        const bad = (await Promise.all(results.map((r) => imageProblem(userDir, r.imagePath)))).filter(Boolean);
        if (bad.length === results.length) problems.push(`${lookTag(look)}: no readable try-on (${bad.join('; ')})`);
        else {
          covered += 1;
          inCapsule += 1;
        }
      }
      if (mains.length && !inCapsule) problems.push(`capsule ${c.id} «${c.name}»: no look has a try-on`);
    }
    const want = Math.min(STARTER_TRYONS, mainsTotal);
    if (covered < want) problems.push(`only ${covered} of ${mainsTotal} visible looks have a try-on (want at least ${want})`);
    // A try-on that finished must have its picture.
    for (const j of db.jobs.filter((x) => (x.kind ?? 'tryon') === 'tryon' && x.state === 'done')) {
      if (!db.results.some((r) => r.jobId === j.id)) problems.push(`try-on ${j.id} finished without a result`);
    }
    checks.push(check('tryons', 'Approved identity and valid try-ons on the visible looks', problems));
  }

  // 4. Zero duplicates.
  const dupes: string[] = [];
  for (const c of db.capsules) {
    const looks = db.looks.filter((l) => l.capsuleId === c.id);
    const comps = looks.flatMap((l) => [{ tag: lookTag(l), slots: l.slots }, ...variantsOf(db, l.id).map((v) => ({ tag: `${v.id} «${v.name}» (variant of ${l.id})`, slots: v.slots }))]);
    for (let i = 0; i < comps.length; i++) for (let j = i + 1; j < comps.length; j++) {
      if (sameComposition(db, comps[i].slots, comps[j].slots)) dupes.push(`capsule ${c.id} «${c.name}»: ${comps[i].tag} = ${comps[j].tag}`);
    }
  }
  checks.push(check('dup-compositions', 'No exact duplicate compositions in any capsule', dupes));
  // The same outfit never stands in two capsules (each capsule is its own style), as a look or as a variant.
  const across: string[] = [];
  const everywhere = capsules.flatMap((c) => visibleMains(db, c).flatMap((l) => [{ capsule: c, tag: lookTag(l), slots: l.slots }, ...variantsOf(db, l.id).map((v) => ({ capsule: c, tag: `${v.id} «${v.name}» (variant of ${l.id})`, slots: v.slots }))]));
  for (let i = 0; i < everywhere.length; i++) for (let j = i + 1; j < everywhere.length; j++) {
    const [a, b] = [everywhere[i], everywhere[j]];
    if (a.capsule.id !== b.capsule.id && sameComposition(db, a.slots, b.slots)) across.push(`${a.tag} in «${a.capsule.name}» = ${b.tag} in «${b.capsule.name}»`);
  }
  checks.push(check('dup-cross-capsule', 'No composition repeats across capsules', across));
  checks.push(check('dup-items', 'No unresolved duplicate flags on confirmed items', items.filter((i) => i.possibleDuplicateOf).map((i) => `${i.id} «${i.title}» may duplicate ${i.possibleDuplicateOf}`)));
  if (opts.duplicateCheck) {
    const d = opts.duplicateCheck;
    const problems: string[] = [];
    const created = db.items.length - d.beforeItems;
    if (created > d.maxNewItems) problems.push(`${created} new items for at most ${d.maxNewItems} new photos`);
    if (d.repeatedSha256 || d.repeatedName) {
      const photos = db.photos.filter((p) => (d.repeatedSha256 && p.sha256 === d.repeatedSha256) || (d.repeatedName && p.source === 'upload' && stem(p.originalName) === stem(d.repeatedName)));
      if (photos.length !== 1) problems.push(`the repeated file is ${photos.length} photos (want 1)`);
      const cards = db.items.filter((i) => !i.mergedInto && photos.some((p) => i.photoIds.includes(p.id)));
      const allowedCards = d.beforeRepeatedCards ?? 1;
      if (cards.length > allowedCards) problems.push(`the repeated file is on ${cards.length} item cards (want at most ${allowedCards}): ${cards.map((i) => `${i.id} «${i.title}»`).join(', ')}`);
      if (d.phase2Start) {
        const added = cards.filter((i) => i.createdAt >= d.phase2Start!);
        if (added.length) problems.push(`the repeated file created ${added.length} new item(s) in Phase 2: ${added.map((i) => `${i.id} «${i.title}»`).join(', ')}`);
      }
    }
    checks.push(check('dup-upload', 'The repeated Batch 2 photo created no duplicate item', problems));
  }

  // 5. Universal ratings coverage.
  checks.push(check('rating-items', 'Every active confirmed item is rated', items.filter((i) => typeof i.rating?.score !== 'number').map((i) => `${i.id} «${i.title}»`)));
  const unscored: string[] = [];
  for (const c of capsules) for (const l of visibleMains(db, c)) {
    if (!(l.advice?.version === l.version && typeof l.advice?.score === 'number')) unscored.push(`${lookTag(l)} in «${c.name}» (advice v${l.advice?.version ?? '—'}, look v${l.version})`);
  }
  checks.push(check('rating-looks', 'Every visible main look has a current score', unscored));
  checks.push(check('rating-capsules', 'Every active capsule has a rating', capsules.filter((c) => capsuleRating(db, c) === null).map((c) => `${c.id} «${c.name}»`)));

  // 6. Look vs LookVariant: ≥2 core pieces apart = separate looks, ≤1 = a variant (accessories ignored).
  const close: string[] = [];
  for (const c of capsules) {
    const mains = visibleMains(db, c);
    for (let i = 0; i < mains.length; i++) for (let j = i + 1; j < mains.length; j++) {
      if (tooClose(db, mains[i].slots, mains[j].slots)) close.push(`capsule «${c.name}»: ${lookTag(mains[i])} and ${lookTag(mains[j])} are ≤1 core piece apart — one must be a variant`);
    }
  }
  checks.push(check('look-vs-variant', 'Visible main looks of a capsule differ by ≥2 core pieces', close));
  const orphans: string[] = [];
  for (const v of db.variants ?? []) {
    const parent = db.looks.find((l) => l.id === v.lookId);
    if (!parent) {
      orphans.push(`${v.id} «${v.name}»: its look ${v.lookId} does not exist`);
      continue;
    }
    if (parent.capsuleId && !db.capsules.some((c) => c.id === parent.capsuleId && c.lookIds.includes(parent.id))) orphans.push(`${v.id} «${v.name}»: its look ${lookTag(parent)} is not in its capsule ${parent.capsuleId}`);
    const siblings = variantsOf(db, parent.id).filter((x) => x.id !== v.id);
    if (sameComposition(db, parent.slots, v.slots)) orphans.push(`${v.id} «${v.name}» is identical to its look ${lookTag(parent)}`);
    for (const s of siblings) if (s.id > v.id && sameComposition(db, s.slots, v.slots)) orphans.push(`${v.id} «${v.name}» is identical to its sibling ${s.id} «${s.name}»`);
    if (!tooClose(db, parent.slots, v.slots) && !siblings.some((s) => tooClose(db, s.slots, v.slots))) orphans.push(`${v.id} «${v.name}» is not within one piece of ${lookTag(parent)} or its variants`);
  }
  checks.push(check('variants-family', 'Every variant belongs to an existing look and its closeness family', orphans));

  // Expectations of the run itself.
  if (opts.expectedMinItems !== undefined) {
    checks.push(check('items-count', `At least ${opts.expectedMinItems} active confirmed items`, items.length >= opts.expectedMinItems ? [] : [`${items.length} active confirmed items`]));
  }
  if (opts.expectedCapsulesRange) {
    const [lo, hi] = opts.expectedCapsulesRange;
    checks.push(check('capsules-count', `${lo}–${hi} active capsules`, capsules.length >= lo && capsules.length <= hi ? [] : [`${capsules.length} active capsules`]));
  }
  return { passed: checks.every((c) => c.passed), checks };
}

/** Pixel tops of the parts that must not move when a variant is switched. */
const MEASURED = ['h1', '.deck-names', '.hero-pic'];
async function tops(page: Page): Promise<Record<string, number | null>> {
  return page.evaluate((sels) => Object.fromEntries(sels.map((s) => {
    const el = document.querySelector(s);
    return [s, el ? Math.round(el.getBoundingClientRect().top * 10) / 10 : null];
  })), MEASURED);
}
const settle = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 250)))));
const siblingNames = (page: Page) => page.$$eval('.sib-strip .sib .nm', (els) => els.map((e) => (e.textContent ?? '').trim()));
/** Pure parser for one «Ще в капсулі» link: exact same-origin `/looks/<id>` with no query or hash, else null. */
export function siblingTargetId(href: string, expectedOrigin: string): string | null {
  try {
    const u = new URL(href);
    if (u.origin !== expectedOrigin || u.search || u.hash) return null;
    const m = /^\/looks\/([^/?#]+)$/.exec(u.pathname);
    return m ? decodeURIComponent(m[1]) : null;
  } catch {
    return null;
  }
}
/** Where each «Ще в капсулі» card leads: exact same-origin `/looks/<id>` links with no query or hash (null for anything else). */
const siblingTargets = async (page: Page, expectedOrigin: string) =>
  (await page.$$eval('.sib-strip a.sib', (els) => els.map((e) => (e as HTMLAnchorElement).href))).map((href) => siblingTargetId(href, expectedOrigin));
/** The viewports the layout-shift check runs at: desktop and phone. */
export const UI_VIEWPORTS = [{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }] as const;

/**
 * In the real browser: every main look and every variant of each active capsule shows the same «Ще в капсулі»
 * (the capsule's other visible looks, never the current one), switching between the main slide and a variant moves
 * nothing (h1, the variant names and the picture keep their top), and no console or page error appears.
 */
export async function verifyCapsuleUiInvariants(page: Page, baseUrl: string, db: DB): Promise<AssertionResult[]> {
  const expectedOrigin = new URL(baseUrl).origin;
  const errors: string[] = [];
  const onConsole = (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); };
  const onPageError = (e: Error) => errors.push(`page: ${e.message}`);
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  const siblingProblems: string[] = [];
  const shiftProblems: string[] = [];
  let visited = 0;
  const initial = page.viewportSize();
  try {
    for (const viewport of UI_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      const at = `[${viewport.name} ${viewport.width}×${viewport.height}]`;
      for (const c of activeCapsules(db)) {
        const mains = visibleMains(db, c);
        for (const look of mains) {
          const expected = mains.filter((l) => l.id !== look.id);
          const expectedNames = expected.map((l) => l.name);
          const expectedIds = expected.map((l) => l.id).sort().join('|');
          await page.goto(`${baseUrl}/looks/${look.id}`, { waitUntil: 'networkidle' });
          await page.waitForSelector('h1');
          await settle(page);
          visited += 1;
          const onMain = await siblingNames(page);
          const linksMain = await siblingTargets(page, expectedOrigin);
          if ([...onMain].sort().join('|') !== [...expectedNames].sort().join('|')) {
            siblingProblems.push(`${at} «${c.name}» ${lookTag(look)}: «Ще в капсулі» shows [${onMain.join(', ')}], expected [${expectedNames.join(', ')}]`);
          }
          if ([...linksMain].map(String).sort().join('|') !== expectedIds) {
            siblingProblems.push(`${at} «${c.name}» ${lookTag(look)}: «Ще в капсулі» links to [${linksMain.join(', ')}], expected [${expected.map((l) => l.id).join(', ')}]`);
          }
          const variants = variantsOf(db, look.id);
          if (!variants.length) continue;
          const before = await tops(page);
          // The deck is the look, then its variants in order (lookCompositions): positions, not names, which may repeat.
          for (const [i, v] of variants.entries()) {
            await page.locator('.deck-names button').nth(i + 1).click();
            await page.waitForFunction((id) => new URL(location.href).searchParams.get('v') === id, v.id);
            await settle(page);
            visited += 1;
            const after = await tops(page);
            for (const s of MEASURED) {
              if (before[s] !== after[s]) shiftProblems.push(`${at} «${c.name}» ${lookTag(look)} → variant ${v.id} «${v.name}»: ${s} moved ${before[s]} → ${after[s]}`);
            }
            const onVariant = await siblingNames(page);
            const linksVariant = await siblingTargets(page, expectedOrigin);
            if (onVariant.join('|') !== onMain.join('|') || linksVariant.join('|') !== linksMain.join('|')) {
              siblingProblems.push(`${at} «${c.name}» variant ${v.id} «${v.name}»: «Ще в капсулі» [${onVariant.join(', ')}] → [${linksVariant.join(', ')}] differs from its look's [${onMain.join(', ')}] → [${linksMain.join(', ')}]`);
            }
          }
          // Back to the main slide: still nothing moves.
          await page.locator('.deck-names button').first().click();
          await page.waitForFunction(() => !new URL(location.href).searchParams.get('v'));
          await settle(page);
          const back = await tops(page);
          for (const s of MEASURED) if (before[s] !== back[s]) shiftProblems.push(`${at} «${c.name}» ${lookTag(look)} back to the main slide: ${s} moved ${before[s]} → ${back[s]}`);
        }
      }
    }
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    if (initial) await page.setViewportSize(initial).catch(() => undefined);
  }
  return [
    check('ui-visited', 'Look pages and variants opened in the browser', visited ? [] : ['no visible look to open']),
    check('ui-siblings', '«Ще в капсулі» shows and links the same other looks on every look and variant of a capsule (desktop and phone)', siblingProblems),
    check('ui-layout-shift', '0 px layout shift between the main slide and its variants at 1440×900 and 390×844', shiftProblems),
    check('ui-console', 'No console or page errors on look pages', errors),
  ];
}

export const SWEEP_ROUTES = ['/home', '/capsules', '/capsules?tab=new', '/capsules?tab=looks', '/wardrobe', '/shopping', '/profile'] as const;

/**
 * Full-app browser sweep across all primary routes at desktop (1440×900), mobile (390×844) and narrow mobile
 * (320×568): verifies zero broken images, zero horizontal overflow, ≥44 px touch targets on phones, zero unexpected
 * HTTP >=400 responses, and zero console/page errors.
 */
/**
 * Runs IN THE PAGE (passed as source): every visible control's REAL hit box — its box, widened by an absolutely placed
 * ::before/::after with negative insets, then cut by every overflow-clipping ancestor — is at least 44 px tall, and an
 * icon-only one 44 px wide; a pseudo-element with pointer-events: none widens nothing (it takes no taps); the control
 * owns the claimed 44 px region it says it has (document.elementFromPoint at its centre and at four points just inside
 * its edges), so no neighbour or overlay steals the tap; and no control's hit box spills partly onto a separate control beside it (an overlay wholly on top of a
 * bigger control and the fixed rail over scrolled content are not neighbours). Links inside running text are exempt from the size
 * rule; a checkbox or radio is measured by the label around it. Returns one line per problem.
 */
export function touchTargetProblems(): string[] {
  const out: string[] = [];
  const name = (el: Element) => `${el.tagName.toLowerCase()}${typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).join('.') : ''}`;
  const label = (el: HTMLElement, w: number, h: number, why = '') => {
    const text = (el.textContent ?? '').trim();
    const shown = el.getAttribute('aria-label') || text.slice(0, 32) || name(el);
    return `${name(el)} «${shown}» ${Math.round(w)}×${Math.round(h)}${why}`;
  };
  const grow = (v: string) => Math.max(0, -(parseFloat(v) || 0));
  const clips = (style: CSSStyleDeclaration) => [style.overflowX, style.overflowY].some((v) => v === 'hidden' || v === 'clip' || v === 'auto' || v === 'scroll');
  type Box = { left: number; top: number; right: number; bottom: number };
  const measured: { el: HTMLElement; target: HTMLElement; ext: Box }[] = [];
  for (const el of document.querySelectorAll<HTMLElement>('button, a[href], select, [role="button"], input:not([type="hidden"]), textarea')) {
    const rect0 = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (rect0.width === 0 || rect0.height === 0 || style.visibility === 'hidden' || el.closest('[hidden], [aria-hidden="true"]')) continue;
    if (style.pointerEvents === 'none' && !(el as HTMLButtonElement).disabled) {
      out.push(label(el, rect0.width, rect0.height, ' — pointer-events: none (it takes no taps)'));
      continue;
    }
    if (style.display === 'inline' && el.parentElement?.closest('p, li, figcaption')) continue;
    const target = (el.matches('input[type="checkbox"], input[type="radio"]') ? el.closest('label') ?? el : el) as HTMLElement;
    target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
    const box = target.getBoundingClientRect();
    const ext: Box = { left: 0, top: 0, right: 0, bottom: 0 };
    for (const pseudo of ['::before', '::after']) {
      const ps = getComputedStyle(target, pseudo);
      // A widening pseudo-element that takes no taps (pointer-events: none) gives the control no hit area.
      if (ps.content === 'none' || ps.position !== 'absolute' || ps.pointerEvents === 'none') continue;
      ext.left = Math.max(ext.left, grow(ps.left));
      ext.top = Math.max(ext.top, grow(ps.top));
      ext.right = Math.max(ext.right, grow(ps.right));
      ext.bottom = Math.max(ext.bottom, grow(ps.bottom));
    }
    let hit: Box = { left: box.left - ext.left, top: box.top - ext.top, right: box.right + ext.right, bottom: box.bottom + ext.bottom };
    let clippedBy = '';
    for (let a = target.parentElement; a && a !== document.documentElement && a !== document.body; a = a.parentElement) {
      if (!clips(getComputedStyle(a))) continue;
      const r = a.getBoundingClientRect();
      const next = { left: Math.max(hit.left, r.left + a.clientLeft), top: Math.max(hit.top, r.top + a.clientTop), right: Math.min(hit.right, r.left + a.clientLeft + a.clientWidth), bottom: Math.min(hit.bottom, r.top + a.clientTop + a.clientHeight) };
      if (next.bottom - next.top < hit.bottom - hit.top - 0.5 || next.right - next.left < hit.right - hit.left - 0.5) clippedBy = ` (clipped by ${name(a)})`;
      hit = next;
    }
    const w = Math.max(0, hit.right - hit.left);
    const h = Math.max(0, hit.bottom - hit.top);
    const text = (el.textContent ?? '').trim();
    if (h + 0.5 < 44 || (!text && w + 0.5 < 44)) {
      out.push(label(el, w, h, clippedBy));
      continue;
    }
    // The claimed region (44 px tall, 44 px wide or the text control's own width) is tapped at its centre and at four
    // points just inside its edges: each must land on the control itself.
    const cx = (hit.left + hit.right) / 2, cy = (hit.top + hit.bottom) / 2;
    const rw = Math.min(w, 44) / 2 - 1.5, rh = 44 / 2 - 1.5;
    const points: [string, number, number][] = [['centre', cx, cy], ['top edge', cx, cy - rh], ['bottom edge', cx, cy + rh], ['left edge', cx - rw, cy], ['right edge', cx + rw, cy]];
    let stolen = '';
    for (const [where, x, y] of points) {
      const owner = document.elementFromPoint(x, y);
      if (owner && (owner === target || target.contains(owner) || el.contains(owner))) continue;
      stolen = ` — its ${where} is taken by ${owner ? name(owner) : 'nothing'}`;
      break;
    }
    if (stolen) {
      out.push(label(el, w, h, stolen));
      continue;
    }
    measured.push({ el, target, ext });
  }
  // Separate controls never share tap area: all read in one scroll state, cut only by fixed clips (hidden/clip, not
  // scrolling containers); nested controls belong to each other.
  const page = measured.map((m) => {
    const r = m.target.getBoundingClientRect();
    let box: Box = { left: r.left - m.ext.left, top: r.top - m.ext.top, right: r.right + m.ext.right, bottom: r.bottom + m.ext.bottom };
    for (let a = m.target.parentElement; a && a !== document.documentElement && a !== document.body; a = a.parentElement) {
      const st = getComputedStyle(a);
      if (![st.overflowX, st.overflowY].some((v) => v === 'hidden' || v === 'clip')) continue;
      const c = a.getBoundingClientRect();
      box = { left: Math.max(box.left, c.left), top: Math.max(box.top, c.top), right: Math.min(box.right, c.right), bottom: Math.min(box.bottom, c.bottom) };
    }
    // A control on the fixed or sticky layer (the bottom rail) never shares a scroll position with the page under it.
    let pinned = false;
    for (let a: HTMLElement | null = m.target; a && a !== document.body; a = a.parentElement) {
      const pos = getComputedStyle(a).position;
      if (pos === 'fixed' || pos === 'sticky') { pinned = true; break; }
    }
    return { ...m, box, pinned };
  });
  for (let i = 0; i < page.length; i++) {
    for (let j = i + 1; j < page.length; j++) {
      const a = page[i], b = page[j];
      if (a.target.contains(b.target) || b.target.contains(a.target) || a.pinned || b.pinned) continue;
      // A control placed wholly on top of a bigger one (⟳ on a cover) is an overlay, not a neighbour: only a partial
      // overlap means a hit area spills onto the control beside it.
      const inside = (x: Box, y: Box) => x.left >= y.left - 0.5 && x.right <= y.right + 0.5 && x.top >= y.top - 0.5 && x.bottom <= y.bottom + 0.5;
      if (inside(a.box, b.box) || inside(b.box, a.box)) continue;
      const ox = Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
      const oy = Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
      if (ox > 1 && oy > 1) out.push(`${label(a.el, a.box.right - a.box.left, a.box.bottom - a.box.top)} overlaps ${label(b.el, b.box.right - b.box.left, b.box.bottom - b.box.top)} by ${Math.round(ox)}×${Math.round(oy)}`);
    }
  }
  window.scrollTo(0, 0);
  return [...new Set(out)];
}

/** The sweep's routes: the primary ones, the setup, and one look and one item detail page when the wardrobe has them. */
export function sweepRoutes(detail: { lookId?: string; itemId?: string } = {}): string[] {
  return [...SWEEP_ROUTES, '/setup', ...(detail.lookId ? [`/looks/${detail.lookId}`] : []), ...(detail.itemId ? [`/wardrobe/${detail.itemId}`] : [])];
}

export async function verifyAllRoutesUi(page: Page, baseUrl: string, detail: { lookId?: string; itemId?: string } = {}): Promise<AssertionResult[]> {
  const origin = new URL(baseUrl).origin;
  const errors: string[] = [];
  const badResponses: string[] = [];
  const brokenImages: string[] = [];
  const overflows: string[] = [];
  const smallTargets: string[] = [];
  const onConsole = (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); };
  const onPageError = (e: Error) => errors.push(`page: ${e.message}`);
  const onResponse = (r: { url(): string; status(): number }) => {
    if (r.status() >= 400 && r.url().startsWith(origin)) badResponses.push(`${r.status()} ${new URL(r.url()).pathname}`);
  };
  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  page.on('response', onResponse);
  const initial = page.viewportSize();
  const routes = sweepRoutes(detail);
  const checks: { name: string; width: number; height: number; routes: readonly string[] }[] = [
    { name: 'desktop', width: 1440, height: 900, routes },
    { name: 'mobile', width: 390, height: 844, routes },
    { name: 'narrow', width: 320, height: 568, routes },
  ];
  try {
    for (const vp of checks) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      for (const route of vp.routes) {
        const at = `[${vp.name} ${vp.width}×${vp.height} ${route}]`;
        await page.goto(`${baseUrl}${route}`, { waitUntil: 'networkidle' });
        await settle(page);
        const phone = vp.width <= 600;
        const snap = await page.evaluate(({ measureTargets, probe }) => {
          // The touch probe travels as source text: it runs in the page, not in Node.
          const touchProblems = new Function(`return (${probe})`)() as () => string[];
          const doc = document.documentElement;
          const overflow = doc.scrollWidth - doc.clientWidth;
          // Images first: the touch check below scrolls, which starts lazy images loading mid-check.
          const imgs = [...document.querySelectorAll('img')]
            .filter((el) => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== 'hidden';
            })
            // Broken: loaded and failed, or still not loaded although it is eager or already on screen (a lazy image
            // far below the fold has simply not been asked for yet).
            .filter((el) => {
              if (el.complete) return el.naturalWidth === 0;
              const r = el.getBoundingClientRect();
              return el.loading !== 'lazy' || (r.bottom > 0 && r.top < window.innerHeight);
            })
            .map((el) => el.getAttribute('src') ?? '(no src)');
          const small: string[] = measureTargets ? touchProblems() : [];
          return { overflow, broken: imgs, small: [...new Set(small)] };
        }, { measureTargets: phone, probe: touchTargetProblems.toString() });
        if (snap.overflow > 1) overflows.push(`${at} horizontal overflow +${snap.overflow}px`);
        for (const s of snap.small) smallTargets.push(`${at} ${s}`);
        for (const src of snap.broken) brokenImages.push(`${at} broken <img> ${src}`);
      }
    }
  } finally {
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    page.off('response', onResponse);
    if (initial) await page.setViewportSize(initial).catch(() => undefined);
  }
  return [
    check('routes-images', 'All primary routes, the setup and a look and item page load every visible image cleanly (1440px, 390px, 320px)', brokenImages),
    check('routes-overflow', 'Zero horizontal overflow across all swept routes at 1440px, 390px and 320px', overflows),
    check('routes-touch', 'Every control on every swept route has a clipped, unobstructed ≥44 px hit box it owns (elementFromPoint) at 390px and 320px', smallTargets),
    check('routes-http', 'Zero HTTP ≥400 responses across all primary routes', badResponses),
    check('routes-console', 'Zero console or page errors across all primary routes', errors),
  ];
}
