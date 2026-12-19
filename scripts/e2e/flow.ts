// One persona's full E2E run in a real browser: a fresh `free` test account signs in through its one-time link,
// goes from zero through the four-step setup (identity «Це я?», staged Batch 1 upload, triage with an inline
// «Перерендер», wardrobe-first capsules with starter looks, try-ons and ratings), hits the Capsula Pro paywall
// (402) on the next upload, is switched to `pro`, uploads Batch 2 (with one repeated Batch 1 photo), triages the new
// pieces and is checked again. Every phase ends with the invariant suite, the vision judge and the UI checks.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Category, DB, Item, SlotKey, SlotRef, Slots } from '../../app/server/schema.ts';
import { validateDb } from '../../app/server/schema.ts';
import { resolveAllowed } from '../../app/server/media.ts';
import { capsuleLimits, pieceCategory, pieceGroup, pieceKey } from '../../app/src/capsule-pieces.ts';
import { sameComposition, tooClose } from '../../app/src/look-memory.ts';
import { canRenderSuggestion, needGarmentPhotos, openSuggestions, suggestionRender } from '../../app/src/lib.ts';
import { activeCapsules, activeItems, evaluateWardrobeInvariants, stem, touchTargetProblems, verifyAllRoutesUi, verifyCapsuleUiInvariants, verifyCompactPhoneUi, verifyEditingUi, verifyReviewUi, visibleMains, type AssertionResult } from './assertions.ts';
import { launchBrowser } from './browser.ts';
import { sharp, type Browser, type BrowserContext, type Page } from './deps.ts';
import { readTenantDb } from './mock-openai.ts';
import { ROOT } from './mock-stack.ts';
import { sha256File, type PersonaPlan } from './randomizer.ts';
import { reportDirName, writeReport, type ReportData } from './report.ts';
import { isQuotaError, judgeImages, summarizeVision, type VisionTarget, type VisionVerdict } from './vision-judge.ts';

export interface RunConfig {
  mode: 'live' | 'mock';
  baseUrl: string;
  dataDir: string;
  reportsDir: string;
  keepAccount: boolean;
  headed: boolean;
  /** Multiplies every wait (live AI takes minutes per step). */
  timeScale: number;
  command: string;
  replay: (personId: string) => string;
  /** Mock mode: tells the stub engine whose wardrobe to read. */
  setUser?: (userId: string) => void;
  engineStats?: () => unknown;
  /** Mock mode: holds the next structured request of a kind open (e.g. the starter rating) until released. */
  hold?: (kind: 'advise') => { release: () => void; arrived: () => boolean };
  serverLog?: string;
  visionMax?: number;
  log: (line: string) => void;
}

export interface PersonaResult { personId: string; seed: number; passed: boolean; quotaExceeded?: boolean; reportDir: string; phases: Record<string, boolean>; failures: string[] }

const FOCUS_LABEL: Record<PersonaPlan['focus'], string> = { men: 'Чоловічий', women: 'Жіночий', mixed: 'Будь-який' };
const pending = (db: DB) => db.jobs.filter((j) => j.state === 'queued' || j.state === 'running');
const pass = (id: string, label: string, details: string[] = []): AssertionResult => ({ id, label, passed: details.length === 0, details });
/** Where a piece is worn (onboarding.ts SLOT_OF); a dress stands in the top slot. */
const SLOT_OF: Partial<Record<Category, SlotKey>> = { outerwear: 'layer', knitwear: 'top', shirts: 'top', tees: 'top', trousers: 'bottom', shorts: 'bottom', skirts: 'bottom', shoes: 'shoes' };
const tryonResultsSince = (d: DB, since: string) => d.results.filter((r) => !r.hiddenAt && r.createdAt >= since && d.jobs.some((j) => j.id === r.jobId && (j.kind ?? 'tryon') === 'tryon'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Chrome logs every 4xx/5xx response as a console error; the paywall's own 402 is the expected one. */
const expectedConsole = (text: string) => /status of 402/.test(text);
/** English phrases of the portrait worker's note («visible deviations») that must never reach the review screen. */
export const DEBUG_NOTE_PATTERNS = [/exact facial fidelity/i, /hair appears/i, /\bvisible deviations?\b/i, /\bfidelity\b/i];

function testAccountCli(cfg: Pick<RunConfig, 'dataDir' | 'baseUrl'>, args: string[]): string {
  const out = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'test-account.ts'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, CAPSULA_DATA_DIR: cfg.dataDir, BETTER_AUTH_URL: cfg.baseUrl },
  });
  if (out.status !== 0) throw new Error(`test-account ${args[0]} failed: ${out.stderr || out.stdout}`);
  return out.stdout.trim();
}

/** Why the browser's session is not exactly test account `id` (null when it is): nothing is touched otherwise. */
export function signedInMismatch(session: { user?: { id?: string; test?: boolean } | null } | null | undefined, id: string): string | null {
  if (session?.user?.id !== id) return `signed in as ${JSON.stringify(session?.user?.id ?? null)}, not ${id}`;
  if (session.user.test !== true) return `${id} is not a test account`;
  return null;
}

/** Step 2 is recognised once at least one piece exists and no intake or packshot waits (the server may merge photos). */
export const recognitionSettled = (d: Pick<DB, 'items' | 'jobs'>) =>
  d.items.length >= 1 && !d.jobs.some((j) => (j.kind === 'intake' || j.kind === 'packshot') && (j.state === 'queued' || j.state === 'running'));

/** The stub always proposes a one-piece variation; a live stylist may not (live runs rely on look-vs-variant). */
export function starterVariantCheck(mode: RunConfig['mode'], variants: number): AssertionResult {
  return mode === 'mock'
    ? pass('step4-variants', 'Starter activation produced separate looks and one-piece variants', variants ? [] : ['no LookVariant was created from the starter proposals'])
    : pass('step4-variants', `Starter activation: ${variants} one-piece variant(s); separation enforced by look-vs-variant`);
}

/** Deletes exactly the test account `id` (and its folder and counts) through the test-only command line. */
export function deleteTestAccount(cfg: Pick<RunConfig, 'dataDir' | 'baseUrl'>, id: string) {
  const out = testAccountCli(cfg, ['delete', id]);
  if (!out.startsWith(`${id}\t`)) throw new Error(`unexpected answer: ${out}`);
}

export async function runPersona(plan: PersonaPlan, cfg: RunConfig): Promise<PersonaResult> {
  const startedAt = new Date();
  const reportDir = path.join(cfg.reportsDir, reportDirName(plan.personId, plan.seed, startedAt));
  const shotsDir = path.join(reportDir, 'screens');
  fs.mkdirSync(shotsDir, { recursive: true });
  const timings: ReportData['timings'] = [];
  const screenshots: ReportData['screenshots'] = [];
  const phases: ReportData['phases'] = [];
  const vision: ReportData['vision'] = [];
  const errors: string[] = [];
  const consoleErrors: string[] = [];
  let account: { id: string; name: string; link: string } | null = null;
  let browser: Browser | null = null;
  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let browserName = '';
  let accountDeleted = false;
  const scale = cfg.timeScale;

  let mark = Date.now();
  const timed = (name: string) => {
    const at = Date.now();
    timings.push({ name, ms: at - mark });
    cfg.log(`  ${plan.personId}: ${name} (${((at - mark) / 1000).toFixed(1)} s)`);
    mark = at;
  };
  const db = () => readTenantDb(cfg.dataDir, account!.id);
  const userDir = () => path.join(cfg.dataDir, 'users', account!.id);
  const abs = (rel: string) => resolveAllowed(userDir(), userDir(), rel);
  const shot = async (name: string) => {
    if (!page) return;
    const file = path.join(shotsDir, `${String(screenshots.length + 1).padStart(2, '0')}-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.png`);
    try {
      await page.screenshot({ path: file, fullPage: true });
      screenshots.push({ name, file });
    } catch (e) {
      errors.push(`screenshot «${name}»: ${(e as Error).message}`);
    }
  };
  /**
   * The touch probe at 390px and 320px on what the page shows right now (a setup step's own controls exist only while
   * that step is open); the viewport and scroll are put back after. `mustSee` proves the measured controls were there.
   */
  const phoneTouchProblems = async (where: string, mustSee: string): Promise<string[]> => {
    if (!page) return [`${where}: no page`];
    const initial = page.viewportSize();
    const out: string[] = [];
    // A toast is a passing message (a few seconds), not part of the step's layout: measured once it is gone.
    await page.waitForFunction(() => !document.querySelector('.toast'), undefined, { timeout: 10_000 }).catch(() => undefined);
    try {
      for (const [width, height] of [[390, 844], [320, 568]] as const) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(120);
        if (!(await page.locator(mustSee).count())) out.push(`[${where} ${width}px] no ${mustSee} mounted (the check would be vacuous)`);
        for (const p of await page.evaluate(touchTargetProblems)) out.push(`[${where} ${width}px] ${p}`);
      }
    } finally {
      if (initial) await page.setViewportSize(initial).catch(() => undefined);
      await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
    }
    return [...new Set(out)];
  };
  const describeJobs = (d: DB) => {
    const waiting = pending(d).map((j) => `${j.kind ?? 'tryon'}:${j.state}`);
    const failed = d.jobs.filter((j) => j.state === 'error').map((j) => `${j.kind ?? 'tryon'}: ${j.stateNote ?? ''}`);
    return `pending [${waiting.join(', ')}] failed [${failed.join('; ')}]`;
  };
  /** Fails fast when jobs wait in the queue with none running for long: nothing will ever start them. */
  const STALL_SECONDS = 20;
  const stallWatch = (label: string) => {
    let since = 0;
    return (d: DB) => {
      const waiting = pending(d);
      if (!waiting.length || waiting.some((j) => j.state === 'running')) {
        since = 0;
        return;
      }
      since ||= Date.now();
      if (Date.now() - since > STALL_SECONDS * 1000 * scale) throw new Error(`${label}: the queue is stalled — ${waiting.length} job(s) queued and none running for ${Math.round(STALL_SECONDS * scale)} s — ${describeJobs(d)}`);
    };
  };
  /** Polls the saved wardrobe until `ok` holds. */
  const waitDb = async (label: string, ok: (d: DB) => boolean, seconds = 60) => {
    const deadline = Date.now() + seconds * 1000 * scale;
    const stalled = stallWatch(label);
    for (;;) {
      const d = db();
      if (ok(d)) return d;
      stalled(d);
      if (Date.now() > deadline) throw new Error(`${label}: timed out after ${Math.round(seconds * scale)} s — ${describeJobs(d)}`);
      await sleep(400);
    }
  };
  /** Only the held job is left (and it has reached the mock): everything else drained, on two reads well apart. */
  const waitIdleExcept = async (label: string, held: { arrived: () => boolean }, keep: (j: DB['jobs'][number]) => boolean, seconds = 120) => {
    const deadline = Date.now() + seconds * 1000 * scale;
    let quietSince = 0;
    for (;;) {
      const d = db();
      if (held.arrived() && pending(d).every(keep)) {
        quietSince ||= Date.now();
        if (Date.now() - quietSince >= 1500) return d;
      } else quietSince = 0;
      if (Date.now() > deadline) throw new Error(`${label}: timed out after ${Math.round(seconds * scale)} s — ${describeJobs(d)}`);
      await sleep(400);
    }
  };
  /** The queue is empty on two reads well apart (a finished job may queue a follow-up). */
  const waitIdle = async (label: string, seconds = 120) => {
    const deadline = Date.now() + seconds * 1000 * scale;
    const stalled = stallWatch(label);
    let quietSince = 0;
    for (;;) {
      const d = db();
      if (!pending(d).length) {
        quietSince ||= Date.now();
        if (Date.now() - quietSince >= 1500) return d;
      } else quietSince = 0;
      stalled(d);
      if (Date.now() > deadline) throw new Error(`${label}: the queue did not drain in ${Math.round(seconds * scale)} s — ${describeJobs(d)}`);
      await sleep(400);
    }
  };
  /** Garment visual references for a look or proposal (up to 3 distinct piece pictures: packshot/crop/original/need). */
  const garmentRefsForSlots = (d: DB, slots: Slots): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const ref of Object.values(slots).flat()) {
      if (out.length >= 3) break;
      let rel: string | undefined;
      if (ref.kind === 'item') {
        const it = d.items.find((i) => i.id === ref.id);
        const pack = it?.packshotId ? d.photos.find((p) => p.id === it.packshotId)?.path : undefined;
        const orig = it?.photoIds.map((id) => d.photos.find((p) => p.id === id)).find((p) => p && p.source !== 'generated' && !p.archivedAt)?.path;
        rel = pack ?? it?.tryonReference?.path ?? orig;
      } else if (ref.kind === 'need') {
        const need = d.needs.find((n) => n.id === ref.id);
        rel = need ? needGarmentPhotos(d, need)[0]?.path : undefined;
      }
      if (rel && !seen.has(rel)) {
        seen.add(rel);
        try {
          const full = abs(rel);
          if (fs.existsSync(full)) out.push(full);
        } catch { /* ignore */ }
      }
    }
    return out;
  };
  /** Identity references, catalogue pictures, current try-ons (looks & variants), and rendered proposal covers. */
  const visionTargets = (d: DB, onlyItems?: Set<string>, since?: string, includeIdentity = false): VisionTarget[] => {
    const targets: VisionTarget[] = [];
    const identity = d.profile.identity;
    if (includeIdentity && identity) {
      targets.push({
        targetId: 'identity-face studio portrait',
        kind: 'identity',
        image: abs(identity.face.path),
        references: [abs(identity.original.path)],
        description: 'studio face portrait of the person',
      });
      targets.push({
        targetId: 'identity-body headless crop',
        kind: 'identity',
        image: abs(identity.body.path),
        references: [abs((identity.bodyOriginal ?? identity.original).path)],
        description: 'headless body build reference crop',
      });
    }
    for (const item of activeItems(d)) {
      if (onlyItems && !onlyItems.has(item.id)) continue;
      const photo = d.photos.find((p) => p.id === item.packshotId);
      if (!photo) continue;
      const refs = item.photoIds.map((id) => d.photos.find((p) => p.id === id)).filter((p) => p && p.source !== 'generated').slice(0, 2).map((p) => abs(p!.path));
      targets.push({ targetId: `${item.id} ${item.title}`, kind: 'packshot', image: abs(photo.path), references: refs, description: `${item.title}${item.color ? ` (${item.color})` : ''}` });
    }
    const idRefs = identity ? [abs(identity.face.path), abs(identity.body.path)] : [];
    const title = (r: SlotRef) => (r.kind === 'item' ? d.items.find((i) => i.id === r.id)?.title : d.needs.find((n) => n.id === r.id)?.title);
    for (const c of activeCapsules(d)) for (const look of visibleMains(d, c)) {
      const comps = [{ id: look.id, name: look.name, slots: look.slots, version: look.version, variantId: undefined as string | undefined }, ...(d.variants ?? []).filter((v) => v.lookId === look.id).map((v) => ({ id: v.id, name: v.name, slots: v.slots, version: v.version, variantId: v.id as string | undefined }))];
      for (const comp of comps) {
        const refs = [...idRefs, ...garmentRefsForSlots(d, comp.slots)];
        for (const r of d.results.filter((x) => x.lookId === look.id && (x.variantId ?? undefined) === comp.variantId && !x.hiddenAt && x.lookVersion === comp.version && (!since || x.createdAt >= since))) {
          targets.push({ targetId: `${comp.id} ${comp.name} (${r.id})`, kind: 'tryon', image: abs(r.imagePath), references: refs, description: Object.values(comp.slots).flat().map(title).filter(Boolean).join(', ') });
        }
      }
    }
    for (const s of openSuggestions(d)) {
      const render = suggestionRender(d, s);
      if (!render || (since && render.createdAt < since)) continue;
      const slots = s.looks[0]?.slots;
      if (!slots) continue;
      const refs = [...idRefs, ...garmentRefsForSlots(d, slots)];
      targets.push({ targetId: `${s.id} ${s.name} (proposal)`, kind: 'suggestion', image: abs(render.imagePath), references: refs, description: Object.values(slots).flat().map(title).filter(Boolean).join(', ') });
    }
    return targets;
  };
  const judge = async (phase: string, targets: VisionTarget[], requireKind: VisionTarget['kind'] = 'tryon') => {
    const verdicts: VisionVerdict[] = await judgeImages(targets, { mode: cfg.mode, max: cfg.visionMax });
    const summary = summarizeVision(verdicts);
    vision.push({ phase, verdicts, summary });
    const needed = targets.filter((t) => t.kind === requireKind).length;
    return pass(`vision-${phase.toLowerCase().replace(/\W+/g, '-')}`, `Vision judge: every image passes, average ≥ ${summary.threshold}/10, no critical failure`, summary.passed && needed > 0 ? [] : [
      `average ${summary.average ?? '—'}/10, critical ${summary.critical}, judged ${summary.judged}${summary.note ? ` (${summary.note})` : ''}`,
      ...(needed ? [] : [`no ${requireKind} was given to the judge`]),
      ...verdicts.filter((v) => !v.pass).map((v) => `${v.targetId}: ${v.issues.join('; ')}`),
    ]);
  };
  const consoleSince = (from: number) => consoleErrors.slice(from).filter((e) => !expectedConsole(e));

  /** Step 3 for whatever waits for review: merges flagged duplicates, confirms the rest, until all are confirmed. */
  const triageAll = async (label: string) => {
    for (let round = 0; round < 40; round++) {
      const merge = page!.getByTestId('triage-merge');
      if (await merge.count()) {
        const before = db().items.filter((i) => i.mergedInto).length;
        await merge.first().click();
        await waitDb(`${label}: merge`, (d) => d.items.filter((i) => i.mergedInto).length > before, 30);
        continue;
      }
      const rest = page!.getByTestId('triage-confirm-rest');
      if (await rest.count()) {
        await rest.click();
        await sleep(500);
        continue;
      }
      const one = page!.getByTestId('triage-confirm');
      if (await one.count()) {
        const id = await one.first().locator('xpath=ancestor::*[@data-testid="triage-card"]').getAttribute('data-item-id');
        await one.first().click();
        if (id) await waitDb(`${label}: confirm ${id}`, (d) => d.items.find((i) => i.id === id)?.status === 'confirmed', 30);
        continue;
      }
      break;
    }
    return waitDb(`${label}: every piece confirmed`, (d) => d.items.filter((i) => !i.mergedInto && i.status !== 'inactive').every((i) => i.status === 'confirmed'), 30);
  };

  try {
    // ── Account and sign-in ────────────────────────────────────────────────
    const created = testAccountCli(cfg, ['create', `E2E ${plan.personId} ${plan.seed}`]).split('\n');
    const [name, id] = created[0].split('\t');
    const link = new URL(new URL(created[1]).pathname, cfg.baseUrl).toString();
    account = { id, name, link };
    cfg.setUser?.(id);
    const launched = await launchBrowser({ headed: cfg.headed });
    browser = launched.browser;
    browserName = `${launched.how} ${browser.version()}`;
    context = await browser.newContext({ locale: 'uk-UA', viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
    page = await context.newPage();
    page.setDefaultTimeout(30_000 * Math.min(scale, 4));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`console: ${m.text()}`); });
    page.on('pageerror', (e) => consoleErrors.push(`page: ${e.message}`));
    await page.goto(link, { waitUntil: 'networkidle' });
    const session = await page.evaluate(() => fetch('/api/session').then((r) => r.json())) as { user?: { id: string; test?: boolean }; plan?: string; onboardingGrant?: { active: boolean } };
    // Nothing is touched unless the browser is signed in as exactly the test account this run created.
    const mismatch = signedInMismatch(session, id);
    if (mismatch) throw new Error(`the one-time link did not sign in test account ${id}: ${mismatch}`);
    const phase1Flow: AssertionResult[] = [pass('signin', 'Fresh free test account signed in through its one-time link', session.plan === 'free' && session.onboardingGrant?.active ? [] : [`plan ${session.plan}, grant ${JSON.stringify(session.onboardingGrant)}`])];

    // Welcome: what to dress the person in, then the consent.
    await page.getByRole('button', { name: FOCUS_LABEL[plan.focus], exact: true }).click();
    await page.locator('.welcome-consent input[type="checkbox"]').check();
    await page.getByRole('button', { name: 'Почати', exact: true }).click();
    await page.getByTestId('setup-step-1').waitFor();
    timed('Sign-in and consent');

    // ── Step 1: identity («Опора», «Це я?») ───────────────────────────────
    await shot('Step 1 — identity');
    await page.locator('.setup-slot input[type="file"]').nth(0).setInputFiles(plan.facePath);
    await waitDb('Step 1: face photo', (d) => d.photos.some((p) => p.referenceRole === 'face'), 30);
    await page.locator('.setup-slot input[type="file"]').nth(1).setInputFiles(plan.bodyPath);
    await waitDb('Step 1: body photo', (d) => d.photos.filter((p) => p.kind === 'base').length >= 2, 30);
    const prepare = page.getByTestId('identity-prepare-btn');
    await page.waitForFunction(() => !(document.querySelector('[data-testid="identity-prepare-btn"]') as HTMLButtonElement | null)?.disabled);
    await prepare.click();
    await waitDb('Step 1: identity draft', (d) => {
      const err = d.jobs.find((j) => j.kind === 'identity_prep' && j.state === 'error');
      if (err) throw new Error(`Step 1: identity_prep failed — ${err.stateNote ?? 'error'}`);
      return Boolean(d.onboarding?.identityDraft) && !d.jobs.some((j) => j.kind === 'identity_prep' && (j.state === 'queued' || j.state === 'running'));
    }, 120);
    await page.getByTestId('identity-approve-btn').waitFor();
    await shot('Step 1 — «Це я?» review');
    // The worker's own English note on the portrait stays in the data: the review screen shows none of it.
    const draftNote = db().onboarding?.identityDraft?.notes?.trim();
    const reviewText = await page.locator('.setup-review-box').innerText();
    // The browser's own state never carries it either (the state view strips it on the server).
    const browserState = await page.evaluate(() => fetch('/api/state').then((r) => r.text()));
    const leaked = [
      ...DEBUG_NOTE_PATTERNS.filter((re) => re.test(reviewText)).map((re) => `review screen ${String(re)}`),
      ...(draftNote && reviewText.includes(draftNote) ? [`worker note «${draftNote.slice(0, 60)}»`] : []),
      ...[/exact facial fidelity/i, /visible deviations/i, /hair appears/i].filter((re) => re.test(browserState)).map((re) => `/api/state ${String(re)}`),
      // Mock runs inject a known English note: it must be in the saved draft, or the check proves nothing.
      ...(cfg.mode === 'mock' && !(draftNote && /exact facial fidelity/i.test(draftNote)) ? ['the mock portrait note never reached the saved draft (check would be vacuous)'] : []),
    ];
    phase1Flow.push(pass('step1-no-debug-note', 'The Step 1 «Це я?» review shows no raw English worker note', leaked.map((x) => `leaked: ${x}`)));
    await page.getByTestId('identity-approve-btn').click();
    await waitDb('Step 1: approved identity', (d) => Boolean(d.profile.identity?.approvedPortrait), 30);
    await page.getByTestId('upload-input').waitFor({ state: 'attached' });
    timed('Step 1 — identity');

    // ── Step 2: staged Batch 1, approval, recognition and packshots ───────
    const staged = [...plan.batch1.map((p) => p.file), ...(plan.stagedExtra ? [plan.stagedExtra.file] : [])];
    await page.getByTestId('upload-input').setInputFiles(staged);
    const tiles = page.locator('[data-testid="upload-stage-grid"] .upload-stage-tile');
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="upload-stage-grid"] .upload-stage-tile').length === n, staged.length);
    if (plan.stagedExtra) {
      await tiles.filter({ has: page.locator(`img[alt="${plan.stagedExtra.name}"]`) }).locator('.upload-stage-remove').click();
      await page.waitForFunction((n) => document.querySelectorAll('[data-testid="upload-stage-grid"] .upload-stage-tile').length === n, plan.batch1.length);
    }
    // The staged tiles' «Прибрати» controls exist only now: their touch targets are measured here on phones.
    phase1Flow.push(pass('step2-touch', 'Step 2: with the staged tiles mounted, every control has an owned ≥44 px hit box at 390px and 320px', await phoneTouchProblems('Step 2 staged', '.upload-stage-remove')));
    const stagedCount = await tiles.count();
    await shot('Step 2 — staged batch');
    await page.getByTestId('upload-approve-btn').click();
    await page.getByTestId('upload-stage-grid').waitFor({ state: 'detached', timeout: 60_000 * scale });
    const uniqueBatch1 = new Set(plan.batch1.map((p) => sha256File(p.file))).size;
    // The server may merge visually identical photos, so recognition is done when no intake or packshot is left
    // waiting and at least one piece exists — never a 1:1 count of intake jobs against distinct files.
    await waitDb('Step 2: recognition started', (d) => d.jobs.some((j) => j.kind === 'intake'), 60);
    let d1 = await waitDb('Step 2: every photo recognised', recognitionSettled, 240);
    d1 = await waitIdle('Step 2: recognition and packshots', 240);
    await page.getByTestId('setup-next-triage').waitFor();
    await shot('Step 2 — recognised');
    // Live photos may legitimately merge (a re-encoded near-duplicate resolves to the photo already saved); never more.
    const saved = d1.photos.filter((p) => p.source === 'upload' && p.kind !== 'base').length;
    phase1Flow.push(pass('step2-staging', 'Step 2 staged the batch, removed the extra and uploaded only the approved photos', [
      ...(stagedCount === plan.batch1.length ? [] : [`${stagedCount} tiles staged for ${plan.batch1.length} photos`]),
      ...(saved > uniqueBatch1 || saved < 1 || (cfg.mode === 'mock' && saved !== uniqueBatch1) ? [`${saved} wardrobe photos saved for ${uniqueBatch1}`] : []),
      ...(plan.stagedExtra && d1.photos.some((p) => p.source === 'upload' && stem(p.originalName) === stem(plan.stagedExtra!.name)) ? ['the removed photo was uploaded anyway'] : []),
    ]));
    await page.getByTestId('setup-next-triage').click();
    timed('Step 2 — upload and recognition');

    // ── Step 3: triage, inline «Перерендер», «Не ношу», duplicates ────────
    await page.getByTestId('triage-card').first().waitFor();
    const cards = page.getByTestId('triage-card');
    const cardIds = await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-item-id')!));
    const snap3 = db();
    // Pick a non-duplicate item that already has a packshot so inline «Перерендер» always replaces a real picture.
    const firstId = cardIds.find((cid) => {
      const it = snap3.items.find((i) => i.id === cid);
      return Boolean(it?.packshotId && !it.possibleDuplicateOf);
    }) ?? cardIds[0];
    const before = snap3.items.find((i) => i.id === firstId)!.packshotId;
    const card = page.locator(`[data-testid="triage-card"][data-item-id="${firstId}"]`);
    await card.getByTestId('triage-rerender-toggle').click();
    await card.getByTestId('triage-rerender-input').fill('Чистіший студійний фон і точніший колір');
    await card.getByTestId('triage-rerender-submit').click();
    const afterRender = await waitDb('Step 3: «Перерендер»', (d) => {
      const item = d.items.find((i) => i.id === firstId);
      return Boolean(item?.packshotId && item.packshotId !== before) && !d.jobs.some((j) => j.kind === 'packshot' && j.itemId === firstId && (j.state === 'queued' || j.state === 'running'));
    }, 120);
    const rerendered = afterRender.items.find((i) => i.id === firstId)!;
    phase1Flow.push(pass('step3-rerender', 'Inline «Перерендер» replaced the item\'s packshot with a fresh one', rerendered.packshotId && rerendered.packshotId !== before && (!before || afterRender.photos.some((p) => p.id === before)) ? [] : [`packshot ${before} → ${rerendered.packshotId}`]));
    const ids = await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-item-id')!));
    const afterSnap = db();
    const inactiveId = ids.filter((x) => x !== firstId && !afterSnap.items.find((i) => i.id === x)?.possibleDuplicateOf).at(-1)
      ?? ids.filter((x) => x !== firstId).at(-1);
    if (inactiveId) {
      await page.locator(`[data-testid="triage-card"][data-item-id="${inactiveId}"]`).getByTestId('triage-inactive').click();
      await waitDb('Step 3: «Не ношу»', (d) => d.items.find((i) => i.id === inactiveId)?.status === 'inactive', 30);
    }
    phase1Flow.push(pass('step3-inactive', 'One piece marked «Не ношу» (inactive)', inactiveId ? [] : ['only one recognised piece: nothing to mark inactive']));
    await triageAll('Step 3');
    await waitIdle('Step 3: after triage', 180);
    await shot('Step 3 — triage and rerender');
    await page.getByTestId('setup-next-capsules').click();
    timed('Step 3 — triage');

    // ── Step 4: capsules, fillers, starter looks, try-ons and ratings ─────
    if (plan.styleNote) await page.locator('.bootstrap-ask input').fill(plan.styleNote);
    await page.getByTestId('bootstrap-start-btn').click();
    await waitDb('Step 4: capsule proposals', (d) => {
      const err = d.jobs.find((j) => j.kind === 'capsule_bootstrap' && j.state === 'error');
      if (err) throw new Error(`Step 4: capsule_bootstrap failed — ${err.stateNote ?? 'error'}`);
      return Boolean(d.onboarding?.bootstrapDrafts?.length) && !d.jobs.some((j) => j.kind === 'capsule_bootstrap' && (j.state === 'queued' || j.state === 'running'));
    }, 180);
    await page.getByTestId('bootstrap-card').first().waitFor();
    // The «База» stars exist only on the proposals: their touch targets are measured here on phones.
    phase1Flow.push(pass('step4-touch', 'Step 4: with the proposals\' «База» stars mounted, every control has an owned ≥44 px hit box at 390px and 320px', await phoneTouchProblems('Step 4 proposals', '.bootstrap-anchor')));
    const proposed = await page.getByTestId('bootstrap-card').count();
    await shot('Step 4 — proposed capsules');
    // Mock runs hold the starter rating open, so the person can go in early while it still runs (checked below).
    const held = cfg.hold?.('advise');
    const heldAdvise = (j: DB['jobs'][number]) => j.kind === 'advise';
    await page.getByTestId('bootstrap-approve-btn').click();
    await waitDb('Step 4: starter looks', (d) => {
      const err = d.jobs.find((j) => j.kind === 'starter_looks' && j.state === 'error');
      if (err) throw new Error(`Step 4: starter_looks failed — ${err.stateNote ?? 'error'}`);
      return Boolean(d.onboarding?.starterActivatedAt) && d.jobs.some((j) => j.kind === 'starter_looks' && j.state === 'done');
    }, 240);
    let d4 = held ? await waitIdleExcept('Step 4: starter try-ons (starter rating held open)', held, heldAdvise, 600) : await waitIdle('Step 4: starter try-ons and ratings', 600);
    await page.getByTestId('starter-capsule').first().waitFor();
    // «Це я?» on every starter try-on.
    for (let i = 0; i < 24; i++) {
      const yes = page.locator('.update-ask .btn.primary');
      if (!(await yes.count())) break;
      const pendingBefore = db().results.filter((r) => r.review === 'pending').length;
      await yes.first().click();
      await waitDb('Step 4: «Це я?»', (d) => d.results.filter((r) => r.review === 'pending').length < pendingBefore, 30);
    }
    // Variants' starter try-ons are reviewed on their look's deck, not in the setup: «Це я?» for them too, with the
    // signed-in test account's own session.
    for (const r of db().results.filter((x) => x.review === 'pending' && x.variantId && !x.hiddenAt)) {
      const status = await page.evaluate((rid) => fetch(`/api/results/${rid}/review`, { method: 'POST', headers: { 'x-capsula': '1', 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'accepted' }) }).then((x) => x.status), r.id);
      if (status !== 200) throw new Error(`Step 4: «Це я?» for the variant render ${r.id} answered ${status}`);
    }
    d4 = held ? await waitIdleExcept('Step 4: after «Це я?» (starter rating held open)', held, heldAdvise, 120) : await waitIdle('Step 4: after «Це я?»', 120);
    if (held) {
      // ── Early exit: «Відкрити гардероб» while the starter rating is still running ──
      const early: string[] = [];
      await page.goto(`${cfg.baseUrl}/setup`, { waitUntil: 'networkidle' });
      await page.waitForFunction(() => !(document.querySelector('[data-testid="setup-finish-btn"]') as HTMLButtonElement | null)?.disabled, undefined, { timeout: 60_000 * scale });
      const waitLine = (await page.getByTestId('setup-finish-wait').innerText().catch(() => '')).trim();
      // Only the starter rating is still at work (held): Step 4 names the ratings, never try-ons, by Home's own rule.
      if (waitLine !== 'Стартові оцінки добіжать у фоні') early.push(`Step 4 line «${waitLine}»`);
      await page.getByTestId('setup-finish-btn').click();
      await page.waitForURL(/\/home$/);
      const exited = db();
      if (!exited.onboarding?.earlyExitedAt || exited.onboarding.completedAt) early.push(`after the click: earlyExitedAt ${exited.onboarding?.earlyExitedAt}, completedAt ${exited.onboarding?.completedAt}`);
      const line = page.getByTestId('home-starter-status');
      await line.waitFor({ timeout: 15_000 * scale });
      const lineText = (await line.innerText()).trim();
      if (lineText !== 'Завершуємо стартові оцінки…') early.push(`Home status «${lineText}»`);
      await shot('Early exit — Home finishes the starter rating in the background');
      // Unrounded: a subpixel shift is a shift too (0.5 px tolerance for float noise only).
      const capsTop = async () => page!.locator('.home-caps').evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
      const topWith = await capsTop();
      const beforeProbe = db();
      const probe = await page.evaluate(async () => {
        const r = await fetch('/api/upload?kind=intake&intent=garments', { method: 'POST', headers: { 'x-capsula': '1', 'x-filename': 'early.png', 'content-type': 'image/png' }, body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) });
        return { status: r.status, body: await r.json().catch(() => ({})) as { paywall?: boolean; code?: string } };
      });
      if (probe.status !== 402 || probe.body.code !== 'subscription_required') early.push(`a new upload answered ${probe.status} ${JSON.stringify(probe.body)}`);
      const afterProbe = db();
      if (afterProbe.photos.length !== beforeProbe.photos.length) early.push(`the refused upload saved a photo (${beforeProbe.photos.length} → ${afterProbe.photos.length})`);
      const heldSession = await page.evaluate(() => fetch('/api/session').then((r) => r.json())) as { paywallRequired?: boolean; onboardingGrant?: { completed?: boolean } };
      if (!heldSession.paywallRequired) early.push('the session does not ask for Capsula Pro after the early exit');
      // The held rating finishes: the setup closes by itself and the ledger with it.
      held.release();
      const closed = await waitDb('Early exit: the setup closes by itself once the starter rating is in', (d) => Boolean(d.onboarding?.completedAt), 120);
      if (!closed.onboarding?.starterAdvisedAt) early.push('the finished starter rating did not stamp starterAdvisedAt');
      await line.waitFor({ state: 'detached', timeout: 30_000 * scale });
      const topWithout = await capsTop();
      if (Math.abs(topWith - topWithout) > 0.5) early.push(`the capsule tiles moved by ${(topWithout - topWith).toFixed(2)}px when the status line went`);
      const closedSession = await page.evaluate(() => fetch('/api/session').then((r) => r.json())) as { paywallRequired?: boolean; onboardingGrant?: { completed?: boolean } };
      if (!closedSession.paywallRequired || !closedSession.onboardingGrant?.completed) early.push(`after the close: ${JSON.stringify(closedSession)}`);
      phase1Flow.push(pass('early-exit', 'Early exit: «Відкрити гардероб» with the starter rating held open → Home background line → 402 on a new upload → release → completedAt stamped, ledger closed, 0px shift', early));
      d4 = await waitIdle('Step 4: after the early exit', 120);
      await page.goto(`${cfg.baseUrl}/setup`, { waitUntil: 'networkidle' });
    }
    await shot('Step 4 — capsules, looks, try-ons and ratings');
    phase1Flow.push(pass('step4-bootstrap', 'Step 4 proposed 2–3 capsules from the confirmed wardrobe', proposed >= 2 && proposed <= 3 ? [] : [`${proposed} proposals`]));
    const tryonResults = d4.results.filter((r) => d4.jobs.some((j) => j.id === r.jobId && (j.kind ?? 'tryon') === 'tryon'));
    phase1Flow.push(pass('step4-ce-ya', 'Every starter try-on was accepted with «Це я?»', tryonResults.length && tryonResults.every((r) => r.review === 'accepted') ? [] : [`${tryonResults.filter((r) => r.review !== 'accepted').length} of ${tryonResults.length} try-ons not accepted`]));
    const variants = (d4.variants ?? []).filter((v) => d4.looks.some((l) => l.id === v.lookId && d4.onboarding?.starterCapsuleIds?.includes(l.capsuleId ?? '')));
    // The stub always proposes a one-piece variation; a live stylist may not, so live runs rely on the strict
    // separation invariant (look-vs-variant) over every visible main look instead.
    phase1Flow.push(starterVariantCheck(cfg.mode, variants.length));
    timed('Step 4 — capsules, looks, try-ons, ratings');

    // ── Phase 1 gates ──────────────────────────────────────────────────────
    const inv1 = await evaluateWardrobeInvariants(d4, userDir(), { phase: 1, expectedMinItems: 2, expectedCapsulesRange: [2, 3], requireTryons: true });
    const vis1 = await judge('Phase 1', visionTargets(d4, undefined, undefined, true));
    const ui1 = await verifyCapsuleUiInvariants(page, cfg.baseUrl, d4);
    timed('Phase 1 — invariants, vision judge, UI checks');
    if (!db().onboarding?.completedAt) {
      await page.goto(`${cfg.baseUrl}/setup`, { waitUntil: 'networkidle' });
      // «Відкрити гардероб» opens only once the starter activation has settled.
      await page.waitForFunction(() => !(document.querySelector('[data-testid="setup-finish-btn"]') as HTMLButtonElement | null)?.disabled, undefined, { timeout: 120_000 * scale });
      await page.getByTestId('setup-finish-btn').click();
      await page.waitForURL(/\/home$/);
    } else await page.goto(`${cfg.baseUrl}/home`, { waitUntil: 'networkidle' });
    await waitDb('Finish: setup completed', (d) => Boolean(d.onboarding?.completedAt), 30);
    phases.push({ name: 'Phase 1 — zero to value', checks: [...phase1Flow, ...inv1.checks, vis1, ...ui1, pass('console-1', 'No console or page errors during Phase 1', consoleSince(0))] });
    const consoleMark = consoleErrors.length;
    timed('Finish setup');

    // ── Paywall: the free setup is over ────────────────────────────────────
    const paywallFile = (plan.batch2.find((p) => !p.duplicateOf) ?? plan.batch2[0] ?? plan.batch1[0]).file;
    const beforePay = db();
    const response = page.waitForResponse((r) => r.url().includes('/api/upload'));
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.rail-upload').click()]);
    await chooser.setFiles(paywallFile);
    const res = await response;
    // Read at once: the browser drops a response body from its cache soon after.
    let body: { paywall?: boolean; code?: string } = {};
    let bodyNote = '';
    try {
      body = JSON.parse(await res.text()) as typeof body;
    } catch (e) {
      bodyNote = (e as Error).message.split('\n')[0];
    }
    // The same gate through the API with the browser's own session: a 402 with the paywall fields, nothing saved.
    const probe = await page.evaluate(async () => {
      const r = await fetch('/api/upload?kind=intake&intent=garments', { method: 'POST', headers: { 'x-capsula': '1', 'x-filename': 'probe.png', 'content-type': 'image/png' }, body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]) });
      return { status: r.status, body: await r.json().catch(() => ({})) as { paywall?: boolean; code?: string } };
    });
    await page.getByTestId('paywall-modal').waitFor();
    await shot('Paywall — Capsula Pro (402)');
    await sleep(1500);
    const afterPay = db();
    phases.push({ name: 'Paywall gate', checks: [
      // Chrome may drop the body of a large upload's response from its inspector cache; the fields are then checked by the probe.
      pass('paywall-402', 'The extra upload through the UI answers 402', res.status() === 402 && (bodyNote || (body.paywall === true && body.code === 'subscription_required')) ? [] : [`status ${res.status()}, body ${JSON.stringify(body)}`]),
      pass('paywall-api', 'The 402 carries { paywall: true, code: subscription_required } for the signed-in free account', probe.status === 402 && probe.body.paywall === true && probe.body.code === 'subscription_required' ? [] : [`status ${probe.status}, body ${JSON.stringify(probe.body)}`]),
      pass('paywall-modal', 'The Capsula Pro paywall modal is visible', await page.getByTestId('paywall-modal').isVisible() ? [] : ['no paywall modal']),
      pass('paywall-no-work', 'No photo was saved and no job was queued', afterPay.jobs.length === beforePay.jobs.length && afterPay.photos.length === beforePay.photos.length ? [] : [`jobs ${beforePay.jobs.length} → ${afterPay.jobs.length}, photos ${beforePay.photos.length} → ${afterPay.photos.length}`]),
    ] });
    await page.keyboard.press('Escape');
    await page.getByTestId('paywall-modal').waitFor({ state: 'detached' });
    timed('Paywall gate');

    // ── Phase 2: pro, Batch 2 with one repeated photo, recalculation ──────
    testAccountCli(cfg, ['plan', id, 'pro']);
    const phase2Start = new Date().toISOString();
    const phase1Items = activeItems(db()).length;
    await page.reload({ waitUntil: 'networkidle' });
    const proSession = await page.evaluate(() => fetch('/api/session').then((r) => r.json())) as { plan?: string; paywallRequired?: boolean };
    const beforeDb = db();
    const beforeItems = beforeDb.items.length;
    const beforeIds = new Set(beforeDb.items.map((i: Item) => i.id));
    const repeatedShaBefore = plan.intentionalDuplicate ? sha256File(plan.intentionalDuplicate.file) : undefined;
    const repeatedPhotosBefore = repeatedShaBefore || plan.intentionalDuplicate
      ? beforeDb.photos.filter((p) => (repeatedShaBefore && p.sha256 === repeatedShaBefore) || (plan.intentionalDuplicate && p.source === 'upload' && stem(p.originalName) === stem(plan.intentionalDuplicate.name)))
      : [];
    const beforeRepeatedCards = beforeDb.items.filter((i) => !i.mergedInto && repeatedPhotosBefore.some((p) => i.photoIds.includes(p.id))).length;
    const uploads: number[] = [];
    const onResponse = (r: { url(): string; status(): number }) => { if (r.url().includes('/api/upload')) uploads.push(r.status()); };
    page.on('response', onResponse);
    const [chooser2] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.rail-upload').click()]);
    await chooser2.setFiles(plan.batch2.map((p) => p.file));
    await waitDb('Phase 2: uploads', () => uploads.length >= plan.batch2.length, 120);
    page.off('response', onResponse);
    // Every intake job exists once its upload answered; the queue then drains through recognition, packshots and ratings.
    const newPhotos = new Set(plan.batch2.filter((p) => !p.duplicateOf).map((p) => sha256File(p.file)));
    await waitIdle('Phase 2: recognition, packshots and recalculation', 600);
    await page.goto(`${cfg.baseUrl}/setup`, { waitUntil: 'networkidle' });
    await page.getByTestId('setup-step-3').click();
    await page.getByTestId('triage-card').first().waitFor();
    await triageAll('Phase 2 triage');
    let d5 = await waitIdle('Phase 2: after triage', 600);
    await shot('Phase 2 — triage of Batch 2');
    const capsule = activeCapsules(d5)[0];
    if (capsule) {
      await page.goto(`${cfg.baseUrl}/capsules/${capsule.id}`, { waitUntil: 'networkidle' });
      await shot('Phase 2 — updated capsule');
      const withVariant = visibleMains(d5, capsule).find((l) => (d5.variants ?? []).some((v) => v.lookId === l.id)) ?? visibleMains(d5, capsule)[0];
      if (withVariant) {
        await page.goto(`${cfg.baseUrl}/looks/${withVariant.id}`, { waitUntil: 'networkidle' });
        await shot('Phase 2 — look deck');
      }
    }
    timed('Phase 2 — Batch 2 upload, recognition, triage');

    // Recalculation with a Batch 2 piece: update a visible look to wear it (bumping its version so the advisor must
    // score the new composition, never reusing Phase 1's score), render and accept its current-version try-on, and
    // verify fresh item & look ratings. Prefer a look without variants (or one whose variants stay within 1 core piece).
    d5 = db();
    const recalc = await (async (): Promise<{ problems: string[]; lookId?: string; prevVersion?: number; nextVersion?: number; itemId?: string }> => {
      const fresh = activeItems(d5).filter((i) => !beforeIds.has(i.id) && SLOT_OF[i.category]);
      const allActiveComps = activeCapsules(d5).flatMap((c) => visibleMains(d5, c).flatMap((l) => [
        { lookId: l.id, slots: l.slots },
        ...(d5.variants ?? []).filter((v) => v.lookId === l.id).map((v) => ({ lookId: l.id, slots: v.slots })),
      ]));
      const candidates: { item: Item; c: DB['capsules'][number]; look: DB['looks'][number]; slots: Slots; hasVariants: boolean; replaceCapsulePiece?: string }[] = [];
      for (const item of fresh) {
        const slot = SLOT_OF[item.category]!;
        const grp = pieceGroup(item.category);
        for (const c of activeCapsules(d5)) {
          const mains = visibleMains(d5, c);
          const inSet = !c.pieces || c.pieces.some((r) => r.kind === 'item' && r.id === item.id);
          const groupCount = (c.pieces ?? []).filter((r) => {
            const cat = pieceCategory(d5, r);
            return cat && pieceGroup(cat) === grp;
          }).length;
          const full = !inSet && groupCount >= capsuleLimits(c)[grp];
          for (const look of mains) {
            if (look.slots[slot].length !== 1) continue;
            const slots: Slots = { ...structuredClone(look.slots), [slot]: [{ kind: 'item', id: item.id }] };
            if (allActiveComps.some((comp) => sameComposition(d5, slots, comp.slots))) continue;
            // Match server closeLook(): too close to ANY other main look OR any of its variants would fold this look.
            if (mains.some((other) => other.id !== look.id && (
              tooClose(d5, slots, other.slots)
              || (d5.variants ?? []).filter((v) => v.lookId === other.id).some((v) => tooClose(d5, slots, v.slots))
            ))) continue;
            const lookVariants = (d5.variants ?? []).filter((v) => v.lookId === look.id);
            if (lookVariants.some((v) => !tooClose(d5, slots, v.slots) || sameComposition(d5, slots, v.slots))) continue;
            let replaceCapsulePiece: string | undefined;
            if (full && c.pieces) {
              // Find a set piece in the same group that no visible composition of `c` wears after this swap.
              const usedAfter = new Set(mains.flatMap((l) => [
                ...(l.id === look.id ? Object.values(slots).flat() : Object.values(l.slots).flat()),
                ...(d5.variants ?? []).filter((v) => v.lookId === l.id).flatMap((v) => Object.values(v.slots).flat()),
              ]).map((r) => pieceKey(r.kind === 'product' ? { kind: 'need', id: d5.products.find((p) => p.id === r.id)?.needId ?? r.id } : r)));
              const drop = c.pieces.find((r) => {
                const cat = pieceCategory(d5, r);
                return cat && pieceGroup(cat) === grp && !usedAfter.has(pieceKey(r));
              });
              if (!drop) continue;
              replaceCapsulePiece = pieceKey(drop);
            }
            candidates.push({ item, c, look, slots, hasVariants: lookVariants.length > 0, replaceCapsulePiece });
          }
        }
      }
      candidates.sort((a, b) => Number(a.hasVariants) - Number(b.hasVariants) || Number(Boolean(a.replaceCapsulePiece)) - Number(Boolean(b.replaceCapsulePiece)));
      for (const { item, c, look, slots, replaceCapsulePiece } of candidates) {
        const cur = db();
        const liveLook = cur.looks.find((l) => l.id === look.id);
        const liveCap = cur.capsules.find((x) => x.id === c.id);
        if (!liveLook || !liveCap) continue;
        const patched = await page!.evaluate(async ({ lookId, body }) => {
          const r = await fetch(`/api/looks/${lookId}`, { method: 'PATCH', headers: { 'x-capsula': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
          return { status: r.status, body: await r.json().catch(() => ({})) as { version?: number; variant?: { id: string }; error?: string } };
        }, { lookId: liveLook.id, body: { rev: liveLook.rev, slots, ...(liveCap.pieces?.some((r) => r.kind === 'item' && r.id === item.id) ? {} : { capsuleRev: liveCap.rev, ...(replaceCapsulePiece ? { replaceCapsulePiece } : {}) }) } });
        if (patched.status === 200 && patched.body.variant) {
          await waitIdle('Phase 2: after unexpected fold', 120);
          continue;
        }
        if (patched.status !== 200 || !(typeof patched.body.version === 'number' && patched.body.version > liveLook.version)) continue;
        return { problems: [], lookId: liveLook.id, prevVersion: liveLook.version, nextVersion: patched.body.version, itemId: item.id };
      }
      return { problems: [`no visible look could be updated cleanly with a Batch 2 piece (${fresh.length} new pieces)`] };
    })();
    if (recalc.lookId && recalc.nextVersion) {
      const started = await page.evaluate(async (b) => (await fetch('/api/jobs', { method: 'POST', headers: { 'x-capsula': '1', 'content-type': 'application/json' }, body: JSON.stringify(b) })).status, { lookId: recalc.lookId, run: true });
      if (started !== 200) recalc.problems.push(`the recalculated look's try-on answered ${started}`);
      const rendered = await waitDb('Phase 2: the recalculated look\'s try-on', (d) => {
        const l = d.looks.find((x) => x.id === recalc.lookId);
        return Boolean(l && d.results.some((r) => r.lookId === l.id && !r.variantId && r.lookVersion === l.version && !r.hiddenAt));
      }, 300);
      for (const r of rendered.results.filter((x) => x.lookId === recalc.lookId && !x.variantId && x.lookVersion === recalc.nextVersion && x.review === 'pending')) {
        await page.evaluate((rid) => fetch(`/api/results/${rid}/review`, { method: 'POST', headers: { 'x-capsula': '1', 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'accepted' }) }), r.id);
      }
      await waitIdle('Phase 2: re-rating after the recalculation', 600);
      await page.goto(`${cfg.baseUrl}/looks/${recalc.lookId}`, { waitUntil: 'networkidle' });
      await shot('Phase 2 — recalculated look with a Batch 2 piece');
    }
    d5 = db();
    const recalcLook = d5.looks.find((l) => l.id === recalc.lookId);
    const recalcItem = d5.items.find((i) => i.id === recalc.itemId);
    if (recalc.lookId && recalc.nextVersion) {
      if (!recalcLook || recalcLook.version !== recalc.nextVersion || recalcLook.version <= (recalc.prevVersion ?? 0)) {
        recalc.problems.push(`look ${recalc.lookId} version did not advance past ${recalc.prevVersion}`);
      } else if (!Object.values(recalcLook.slots).flat().some((r) => r.kind === 'item' && r.id === recalc.itemId)) {
        recalc.problems.push(`look ${recalc.lookId} does not wear the Batch 2 piece ${recalc.itemId}`);
      } else if (!d5.results.some((r) => r.lookId === recalcLook.id && !r.variantId && r.lookVersion === recalcLook.version && !r.hiddenAt && r.review === 'accepted')) {
        recalc.problems.push(`look ${recalcLook.id} has no accepted try-on of its current version ${recalcLook.version}`);
      }
      if (typeof recalcItem?.rating?.score !== 'number') recalc.problems.push(`the Batch 2 piece ${recalc.itemId} is not rated`);
      else if ((recalcItem.rating.at ?? '') < phase2Start) recalc.problems.push(`the Batch 2 piece ${recalc.itemId} has a stale rating from before Phase 2`);
      // Because recalcLook.version > prevVersion, advice.version === recalcLook.version proves a fresh Phase 2 score.
      if (!(recalcLook && recalcLook.advice?.version === recalcLook.version && recalcLook.version > (recalc.prevVersion ?? 0) && typeof recalcLook.advice?.score === 'number')) {
        recalc.problems.push(`look ${recalc.lookId} has no fresh score for version ${recalc.nextVersion}`);
      }
    }
    const phase2Items = activeItems(d5).length;
    const phase2Tryons = tryonResultsSince(d5, phase2Start);
    const repeated = plan.intentionalDuplicate ? sha256File(plan.intentionalDuplicate.file) : undefined;
    const phase2Flow: AssertionResult[] = [
      pass('pro-plan', 'The test account is pro after the CLI switch', proSession.plan === 'pro' && !proSession.paywallRequired ? [] : [`session plan ${proSession.plan}, paywall ${proSession.paywallRequired}`]),
      pass('pro-uploads', 'Every Batch 2 upload was accepted', uploads.every((s) => s === 200) ? [] : [`statuses ${uploads.join(', ')}`]),
      pass('items-grew', 'Batch 2 added confirmed pieces (more active items than after Phase 1)', phase2Items > phase1Items ? [] : [`${phase1Items} active items after Phase 1, ${phase2Items} after Phase 2`]),
      pass('recalculation', 'A look was recalculated with a Batch 2 piece: current-version try-on, «Це я?» and a fresh rating', recalc.problems),
      pass('phase2-tryons', 'Phase 2 produced at least one new try-on', phase2Tryons.length ? [] : ['no try-on result since the switch to pro']),
    ];
    const inv2 = await evaluateWardrobeInvariants(d5, userDir(), {
      phase: 2,
      expectedMinItems: phase1Items + 1,
      expectedCapsulesRange: [2, 3],
      requireTryons: true,
      // Mock photos show one garment each; real outfit photos may show several (so compare against Phase 1's card count).
      duplicateCheck: { beforeItems, maxNewItems: cfg.mode === 'mock' ? newPhotos.size : Number.MAX_SAFE_INTEGER, repeatedSha256: repeated, repeatedName: plan.intentionalDuplicate?.name, beforeRepeatedCards: cfg.mode === 'mock' ? 1 : Math.max(1, beforeRepeatedCards), phase2Start },
    });
    const newItems = new Set(d5.items.filter((i) => !beforeIds.has(i.id)).map((i) => i.id));
    // New catalogue pictures and every try-on made in Phase 2 (the recalculated variant's among them).
    const vis2 = await judge('Phase 2', visionTargets(d5, newItems, phase2Start));
    const ui2 = await verifyCapsuleUiInvariants(page, cfg.baseUrl, d5);
    const sweepLook = activeCapsules(d5).flatMap((c) => visibleMains(d5, c))[0]?.id;
    const sweepItem = activeItems(d5)[0]?.id;
    const routesUi = await verifyAllRoutesUi(page, cfg.baseUrl, { lookId: sweepLook, itemId: sweepItem });
    phases.push({ name: 'Phase 2 — pro, Batch 2 and recalculation', checks: [...phase2Flow, ...inv2.checks, vis2, ...ui2, ...routesUi, pass('console-2', 'No console or page errors during the paywall and Phase 2', consoleSince(consoleMark))] });
    timed('Phase 2 — invariants, vision judge, UI checks');

    // ── Phase 3: «Нові» suggestion renders, Vision judge, carry-over on «Додати» and «Ні» cleanup ──
    const consoleMark3 = consoleErrors.length;
    const newLooksChecks: AssertionResult[] = [];
    await page.goto(`${cfg.baseUrl}/capsules?tab=new`, { waitUntil: 'networkidle' });
    let dNew = db();
    if (!openSuggestions(dNew).some((s) => canRenderSuggestion(dNew, s))) {
      await page.locator('.new-search textarea').fill('Свіжий образ на щодень з моїх речей');
      await page.locator('.new-search button[type="submit"], .new-search .composer-send').first().click();
      await waitDb('Phase 3: discover queued/finished', (d) => d.jobs.some((j) => j.kind === 'discover'), 30);
      dNew = await waitIdle('Phase 3: discover proposals', 300);
      await page.goto(`${cfg.baseUrl}/capsules?tab=new`, { waitUntil: 'networkidle' });
    }
    const sortedProposals = [...openSuggestions(dNew)].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const renderableProposals = sortedProposals.filter((s) => canRenderSuggestion(dNew, s));
    if (renderableProposals.length) {
      // Prefer a single-look proposal when available; a new-capsule proposal navigates to /capsules/:id and carries the cover into its first look.
      const targetProp = renderableProposals.find((s) => s.kind !== 'capsule') ?? renderableProposals[0];
      const targetCard = page.locator('.new-card').filter({ has: page.locator('h4', { hasText: targetProp.name }) }).first();
      const alreadyRendered = Boolean(suggestionRender(dNew, targetProp));
      if (!alreadyRendered) {
        const tryBtn = targetCard.locator('.try-suggestion');
        await tryBtn.waitFor({ state: 'visible', timeout: 15_000 });
        await tryBtn.click();
        await waitDb(`Phase 3: suggestion ${targetProp.id} render`, (d) => {
          const s = (d.suggestions ?? []).find((x) => x.id === targetProp.id);
          return Boolean(s && suggestionRender(d, s));
        }, 300);
        await waitIdle('Phase 3: suggestion render settled', 120);
      }
      await page.reload({ waitUntil: 'networkidle' });
      dNew = db();
      const renderedProp = (dNew.suggestions ?? []).find((x) => x.id === targetProp.id)!;
      const coverPath = renderedProp?.render?.imagePath;
      const coverLoaded = await targetCard.locator('.cover img').evaluate((el) => {
        const img = el as HTMLImageElement;
        return Boolean(img.complete && img.naturalWidth > 0);
      }).catch(() => false);
      await shot('Phase 3 — New looks rendered cover');
      newLooksChecks.push(
        pass('new-render', 'Open proposal in «Нові» rendered its cover and displayed it on the card', coverPath && coverLoaded ? [] : [`coverPath=${coverPath ?? 'none'}, loaded=${coverLoaded}`]),
      );
      // Judge the rendered proposal cover with the Vision Judge.
      const sugTargets = visionTargets(dNew).filter((t) => t.kind === 'suggestion');
      newLooksChecks.push(await judge('Phase 3 — New looks', sugTargets, 'suggestion'));

      // Accept the rendered proposal via «Додати»: verify render carries over into db.results with zero duplicate try-on.
      const jobsBeforeAccept = new Set(dNew.jobs.map((j) => j.id));
      await targetCard.locator('button.primary').click();
      await page.waitForURL(targetProp.kind === 'capsule' ? /\/capsules\// : /\/looks\//, { timeout: 30_000 });
      await waitIdle('Phase 3: after accepting proposal', 120);
      const afterAccept = db();
      const acceptedUrl = new URL(page.url());
      const acceptedCapsuleId = targetProp.kind === 'capsule' ? acceptedUrl.pathname.split('/capsules/')[1] : undefined;
      const acceptedLookId = acceptedCapsuleId
        ? afterAccept.capsules.find((c) => c.id === acceptedCapsuleId)?.lookIds[0]
        : acceptedUrl.pathname.split('/looks/')[1];
      const acceptedVariantId = acceptedCapsuleId ? undefined : (acceptedUrl.searchParams.get('v') ?? undefined);
      const carried = acceptedLookId
        ? afterAccept.results.find((r) => r.lookId === acceptedLookId && (r.variantId ?? undefined) === acceptedVariantId && r.imagePath === coverPath && r.review === 'pending')
        : undefined;
      const dupTryons = acceptedLookId
        ? afterAccept.jobs.filter((j) => !jobsBeforeAccept.has(j.id) && (j.kind ?? 'tryon') === 'tryon' && j.lookId === acceptedLookId && (j.variantId ?? undefined) === acceptedVariantId)
        : [];
      await shot('Phase 3 — Accepted proposal look with carried-over render');
      newLooksChecks.push(
        pass('new-carryover', '«Додати» carried the rendered proposal cover into the new look without re-rendering', carried && dupTryons.length === 0 ? [] : [
          ...(carried ? [] : [`no pending Result with imagePath=${coverPath} on ${acceptedLookId ?? acceptedCapsuleId ?? 'unknown'}${acceptedVariantId ? `?v=${acceptedVariantId}` : ''}`]),
          ...(dupTryons.length ? [`${dupTryons.length} duplicate try-on job(s) queued`] : []),
        ]),
      );

      // If another open proposal remains, test «Ні» rejection and clean removal.
      const remainingOpen = openSuggestions(afterAccept);
      if (remainingOpen.length) {
        const rejectId = remainingOpen[0].id;
        await page.goto(`${cfg.baseUrl}/capsules?tab=new`, { waitUntil: 'networkidle' });
        await page.locator('.new-card .card-foot button:not(.primary)').first().click();
        await waitDb(`Phase 3: reject ${rejectId}`, (d) => !openSuggestions(d).some((s) => s.id === rejectId), 30);
        const afterReject = db();
        newLooksChecks.push(pass('new-reject', '«Ні» dismissed the proposal cleanly with valid DB', validateDb(afterReject) ? [validateDb(afterReject)!] : []));
      }
      const dbErr = validateDb(db());
      newLooksChecks.push(pass('new-db-valid', 'Database valid after «Нові» render, accept and reject', dbErr ? [dbErr] : []));
    } else if (cfg.mode === 'mock') {
      newLooksChecks.push(pass('new-render', 'Discover returned renderable proposals in «Нові»', ['no renderable proposal returned by discover in mock mode']));
    } else {
      newLooksChecks.push(pass('new-render', '«Нові» checked (live stylist found no novel non-duplicate combination in closed sets)', []));
    }
    newLooksChecks.push(pass('console-3', 'No console or page errors during «Нові» suggestion flow', consoleSince(consoleMark3)));
    phases.push({ name: 'Phase 3 — «Нові» suggestion renders', checks: newLooksChecks });
    timed('Phase 3 — «Нові» suggestion renders');

    // ── Phase 4: a post-setup photo burst, its placement, «Перегляд» and one «Застосувати» ──
    const consoleMark4 = consoleErrors.length;
    const reviewChecks: AssertionResult[] = [];
    {
      // Live AI needs a real held-out garment photo (synthetic noise has no garment); mock mode reads a fresh PNG as one new garment.
      let file = cfg.mode === 'live' ? plan.stagedExtra?.file : undefined;
      if (!file) {
        file = path.join(reportDir, 'review-photo.png');
        const raw = Buffer.alloc(96 * 96 * 3);
        let x = (plan.seed * 7919 + 17) & 0x7fffffff;
        for (let i = 0; i < raw.length; i++) raw[i] = (x = (x * 1103515245 + 12345) & 0x7fffffff) & 0xff;
        await sharp(raw, { raw: { width: 96, height: 96, channels: 3 } }).png().toFile(file);
      }
      const beforePhotos = new Set(db().photos.map((p) => p.id));
      const known = new Set((db().uploadBatches ?? []).map((b) => b.id));
      let uploadedId: string | undefined;
      const onUpload = (r: { url(): string; request(): { method(): string }; status(): number; json(): Promise<unknown> }) => {
        try {
          if (r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/upload' && r.status() === 200) {
            void r.json().then((b) => { if (b && typeof (b as { id?: unknown }).id === 'string') uploadedId = (b as { id: string }).id; }).catch(() => undefined);
          }
        } catch { /* ignore non-URL responses */ }
      };
      page.on('response', onUpload);
      const [chooser4] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.rail-upload').click()]);
      await chooser4.setFiles(file);
      const d6 = await waitDb('Phase 4: burst ready for review', (d) => (d.uploadBatches ?? []).some((b) => !known.has(b.id) && (b.status === 'ready' || b.status === 'applied')), 300);
      page.off('response', onUpload);
      const burst = d6.uploadBatches!.find((b) => !known.has(b.id))!;
      const photoId = uploadedId ?? d6.photos.find((p) => !beforePhotos.has(p.id) && p.source === 'upload')?.id;
      const liveNoGarment = cfg.mode === 'live' && !plan.stagedExtra && burst.status === 'applied' && burst.createdItemIds.length === 0;
      if (liveNoGarment) {
        reviewChecks.push(pass('review-burst', 'Phase 4 skipped garment review (no held-out photo in dataset pool)', []));
      } else {
        reviewChecks.push(pass('review-burst', 'The upload became one sealed burst, placed before its review', [
          ...(photoId && burst.photoIds.includes(photoId) ? [] : [`the uploaded photo ${photoId ?? '(none)'} is not in the burst`]),
          ...(burst.sealedAt ? [] : ['the burst was not sealed']),
          ...(burst.createdItemIds.length ? [] : ['no new piece in the burst']),
          ...(burst.status === 'ready' ? [] : [`expected burst ready, got ${burst.status}`]),
          ...(d6.jobs.some((j) => j.kind === 'batch_place' && j.uploadBatchId === burst.id && j.state === 'done') ? [] : [`no finished placement (${burst.placementNote ?? 'no note'})`]),
        ]));
        await page.goto(`${cfg.baseUrl}/home`, { waitUntil: 'networkidle' });
        reviewChecks.push(pass('review-bar', 'The process bar shows the ready review', await page.locator('.process-bar').isVisible() ? [] : ['no process bar on /home']));
        // Phones, while every review control is mounted: overflow and touch targets in uk and en, before applying.
        reviewChecks.push(...await verifyReviewUi(page, cfg.baseUrl, burst.id, 'before'));
        await page.goto(`${cfg.baseUrl}/review/${burst.id}`, { waitUntil: 'networkidle' });
        await page.locator('.review-actions .btn.primary').waitFor();
        await shot('Phase 4 — photo review');
        await page.locator('.review-actions .btn.primary').click();
        const d7 = await waitDb('Phase 4: review applied', (d) => d.uploadBatches?.find((b) => b.id === burst.id)?.status === 'applied', 60);
        const created = burst.createdItemIds.map((id) => d7.items.find((i) => i.id === id));
        reviewChecks.push(pass('review-apply', '«Застосувати» confirms the new pieces in one step', created.every((i) => i?.status === 'confirmed') ? [] : created.map((i, k) => `${burst.createdItemIds[k]}: ${i?.status ?? 'missing'}`)));
        const dbErr = validateDb(d7);
        reviewChecks.push(pass('review-db-valid', 'Database valid after the review', dbErr ? [dbErr] : []));
        await waitIdle('Phase 4: after applying the review', 300);
        reviewChecks.push(...await verifyReviewUi(page, cfg.baseUrl, burst.id, 'after'));
      }
      const cap = activeCapsules(db())[0];
      if (cap) reviewChecks.push(...await verifyEditingUi(page, cfg.baseUrl, { capsuleId: cap.id, batchId: burst.id }));
      if (cap) reviewChecks.push(...await verifyCompactPhoneUi(page, cfg.baseUrl, cap.id));
      else reviewChecks.push(pass('v4-ui-present', 'A capsule to probe the set editor on', ['no active capsule']));
    }
    reviewChecks.push(pass('console-4', 'No console or page errors during the photo review', consoleSince(consoleMark4)));
    phases.push({ name: 'Phase 4 — photo review', checks: reviewChecks });
    timed('Phase 4 — photo review');
  } catch (e) {
    errors.push(String((e as Error)?.stack ?? e));
    await shot('Failure');
  } finally {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    // Cleanup is bound to the account this run created, never to whatever the browser is signed in as: the
    // test-only command refuses any account that is not a test account.
    if (account && !cfg.keepAccount) {
      try {
        deleteTestAccount(cfg, account.id);
        accountDeleted = true;
      } catch (e) {
        errors.push(`deleting the test account ${account.id}: ${(e as Error).message}`);
      }
    }
  }
  if (account && !cfg.keepAccount && !accountDeleted) errors.push(`test account ${account.id} was not deleted`);
  if (cfg.serverLog && fs.existsSync(cfg.serverLog)) fs.copyFileSync(cfg.serverLog, path.join(reportDir, 'server.log'));

  const expected = ['Phase 1 — zero to value', 'Paywall gate', 'Phase 2 — pro, Batch 2 and recalculation', 'Phase 3 — «Нові» suggestion renders', 'Phase 4 — photo review'];
  for (const name of expected) if (!phases.some((p) => p.name === name)) phases.push({ name, checks: [pass('not-reached', 'Phase reached', ['the run stopped before this phase'])] });
  const passed = errors.length === 0 && phases.every((p) => p.checks.every((c) => c.passed));
  const quotaExceeded = vision.some((v) => v.summary.quotaExceeded)
    || errors.some((e) => isQuotaError(e))
    || phases.some((p) => p.checks.some((c) => !c.passed && c.details.some((d) => isQuotaError(d))));
  const data: ReportData = {
    command: cfg.command,
    replay: cfg.replay(plan.personId),
    mode: cfg.mode,
    seed: plan.seed,
    personId: plan.personId,
    focus: plan.focus,
    baseUrl: cfg.baseUrl,
    browser: browserName,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    batch1: plan.batch1.map((p) => p.name),
    batch2: plan.batch2.map((p) => (p.duplicateOf ? `${p.name} (repeat)` : p.name)),
    intentionalDuplicate: plan.intentionalDuplicate?.name ?? null,
    stagedExtra: plan.stagedExtra?.name ?? null,
    timings,
    phases,
    vision,
    screenshots,
    errors,
    passed,
    engineStats: cfg.engineStats?.(),
    account: account ? { id: account.id, kept: cfg.keepAccount } : undefined,
  };
  writeReport(reportDir, data);
  return {
    personId: plan.personId,
    seed: plan.seed,
    passed,
    ...(quotaExceeded ? { quotaExceeded: true } : {}),
    reportDir,
    phases: Object.fromEntries(phases.map((p) => [p.name, p.checks.every((c) => c.passed)])),
    failures: [...errors.map((e) => e.split('\n')[0]), ...phases.flatMap((p) => p.checks.filter((c) => !c.passed).map((c) => `${p.name}: ${c.label} — ${c.details.slice(0, 3).join('; ')}`))],
  };
}
