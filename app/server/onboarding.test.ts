// End-to-end automated tests for the 5-step human-in-the-loop onboarding pipeline:
// identity_prep → approve → capsule_plan → approve → batch intake & triage → capsule_match → approve sets → discover,
// plus quota enforcement and strict multi-tenant isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { Capsule, CapsuleMatchDraft, DB, Item } from './schema.ts';
import { SCHEMA_VERSION, validateDb } from './schema.ts';
import { HttpError, createStore } from './store.ts';
import { dispatch, upload, type Ctx } from './routes.ts';
import { createRunner } from './runner.ts';
import { verifyReferenceFiles } from './identity.ts';
import { createTenants, emptyDb } from './tenants.ts';
import { resolveAllowed } from './media.ts';
import { INTAKE_SCHEMA } from './analysis.ts';

const at = '2026-11-22T00:00:00.000Z';

function seedEmpty(): DB {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 1,
    updatedAt: at,
    photos: [],
    items: [],
    needs: [],
    products: [],
    looks: [],
    capsules: [],
    jobs: [],
    results: [],
    comparisons: [],
    profile: {
      rev: 1,
      basePhotoIds: [],
      measurements: { height: { value: null }, chest: { value: null }, waist: { value: null }, hips: { value: null }, shoulders: { value: null }, sleeve: { value: null }, inseam: { value: null }, foot: { value: null } },
      knownSizes: [],
      preferences: { comfort: '', materials: '', fit: '', branding: '' },
      wardrobeFocus: 'women',
      language: 'uk',
    },
    settings: { codexModel: 'test-model', reasoningEffort: 'medium', tailscaleLogin: '' },
  };
}

const makePng = (w = 120, h = 160, background = '#d6c8b8') =>
  sharp({ create: { width: w, height: h, channels: 3, background } }).png().toBuffer();

function setup(admit?: Ctx['admit']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-onboarding-'));
  const store = createStore(dir, seedEmpty);
  let drained = 0;
  const ctx: Ctx = { store, projectRoot: dir, drain: () => void drained++, admit };
  const call = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(ctx, method, p, body) as Promise<any>;
  return { dir, store, ctx, call, drained: () => drained };
}

test('Step 1 (identity_prep): headless body crop + studio portrait stay in draft until «Це я?» approval, verify hashes, and allow redo/discard', async () => {
  const prevNoSwift = process.env.CAPSULA_NO_SWIFT;
  process.env.CAPSULA_NO_SWIFT = '1';
  try {
  const { dir, store, ctx, call } = setup();
  const faceBuf = await makePng(240, 300, '#c8a890');
  const bodyBuf = await makePng(240, 480, '#8899aa');
  const facePhoto = await upload(ctx, new URLSearchParams({ kind: 'base', role: 'face' }), faceBuf, 'portrait.png');
  const bodyPhoto = await upload(ctx, new URLSearchParams({ kind: 'base' }), bodyBuf, 'fullbody.png');
  assert.equal(store.read().photos.find((p) => p.id === facePhoto.id)?.referenceRole, 'face');

  const portraitOut = await makePng(256, 320, '#f2f1ee');
  let headChecks = 0;
  let faceChecks = 0;
  let fitChecks = 0;
  const engine = {
    label: 'gpt-text',
    imageLabel: 'gpt-image',
    json: async (req: { prompt: string; images: string[] }) => {
      if (req.prompt.includes('headBottom')) { headChecks++; return { reply: { hasPerson: true, headBottom: 0.2, fullBody: false } }; }
      if (req.prompt.includes('tailoring worker')) {
        fitChecks++;
        assert.match(req.images[0], /media\/identity\/.*\/body\.png$/, 'the fit is read from the headless body crop only');
        assert.match(req.prompt, /Never comment on weight/);
        return { reply: { status: 'done', reason: '', preferred: ['slim', 'tapered'], avoid: ['regular', 'tapered'], bodySummary: 'Плечі ширші за стегна.' } };
      }
      faceChecks++;
      return { reply: { faces: [false] } };
    },
    image: async (req: { resultFile: string; images: string[]; prompt: string }) => {
      assert.equal(req.images.length, 1, 'portrait generation receives only the original face reference');
      assert.match(req.prompt, /identity-preserve studio reference portrait/);
      fs.writeFileSync(req.resultFile, portraitOut);
      return { ok: true };
    },
  } as never;

  const job = await call('POST', '/api/identity/prepare', {
    facePhotoId: facePhoto.id,
    bodyPhotoId: bodyPhoto.id,
    noGlasses: true,
    hairstyle: 'natural waves',
  });
  assert.equal(job.kind, 'identity_prep');
  await createRunner(store, dir, '/usr/bin/false', { engine }).drain();

  let db = store.read();
  assert.equal(db.jobs.find((j) => j.id === job.id)?.state, 'done', db.jobs.find((j) => j.id === job.id)?.stateNote ?? '');
  assert.equal(headChecks, 1, 'head location ran once');
  assert.equal(faceChecks, 1, 'headless face check ran once');
  assert.equal(fitChecks, 1, 'the new body crop queued one figure-based fit analysis');
  assert.deepEqual(db.profile.fitProfile && { ...db.profile.fitProfile, updatedAt: undefined }, { preferred: ['slim', 'tapered'], avoid: ['regular'], bodySummary: 'Плечі ширші за стегна.', source: 'auto', updatedAt: undefined }, 'preferred and avoided cuts stay disjoint');
  assert.equal(db.profile.identity, undefined, 'generated portrait never enters profile.identity before human approval');
  const draft = db.onboarding?.identityDraft;
  assert.ok(draft, 'candidate identity saved in onboarding.identityDraft');
  const bodyMeta = await sharp(resolveAllowed(dir, dir, draft.body.path)).metadata();
  assert.ok((bodyMeta.height ?? 0) < 480 && (bodyMeta.height ?? 0) > 300, 'headless body crop cut off the top head region');
  assert.equal(draft.sourcePhotoId, facePhoto.id);
  assert.equal(draft.bodyPhotoId, bodyPhoto.id);
  assert.equal(validateDb(db), null);
  assert.equal(draft.bodyFullLength, false, 'a thigh-up body photo is flagged for the quiet full-length hint');

  // Tampering with the draft portrait on disk blocks approval until re-generated.
  const draftFaceAbs = resolveAllowed(dir, dir, draft.face.path);
  const savedBytes = fs.readFileSync(draftFaceAbs);
  fs.writeFileSync(draftFaceAbs, Buffer.from('tampered'));
  await assert.rejects(call('POST', '/api/identity/approve', {}), /змінився/);
  fs.writeFileSync(draftFaceAbs, savedBytes);

  // Human clicks «Це я — зберегти»: promotes draft → live profile.identity passing validateDb + verifyReferenceFiles.
  const approved = await call('POST', '/api/identity/approve', {});
  db = store.read();
  assert.equal(validateDb(db), null);
  assert.equal(db.onboarding?.identityDraft, undefined);
  assert.equal(db.onboarding?.step, 2);
  assert.equal(db.profile.identity?.sourcePhotoId, facePhoto.id);
  assert.equal(db.profile.identity?.approvedPortrait?.provisional, false);
  assert.equal(db.profile.allowEyewear, false);
  assert.equal(approved.face.path, draft.face.path);

  // Verify the pinned identity passes try-on integrity verification without error.
  verifyReferenceFiles(
    { id: 'J-check', lookVersion: 1, snapshot: { lookName: 'x', slots: [], basePhotoIds: [facePhoto.id], basePhotoPaths: [], identity: db.profile.identity }, instructions: '', state: 'queued', origin: 'site', createdAt: at },
    (p) => resolveAllowed(dir, dir, p),
  );

  // Discarding a draft never deletes uploaded originals.
  await call('POST', '/api/identity/prepare', { facePhotoId: facePhoto.id, bodyPhotoId: bodyPhoto.id, instructions: 'softer light' });
  await createRunner(store, dir, '/usr/bin/false', { engine }).drain();
  assert.ok(store.read().onboarding?.identityDraft);
  await call('DELETE', '/api/identity/draft', {});
  assert.equal(store.read().onboarding?.identityDraft, undefined);
  assert.equal(store.read().photos.length, 2, 'originals stay intact');
  } finally {
    if (prevNoSwift === undefined) delete process.env.CAPSULA_NO_SWIFT;
    else process.env.CAPSULA_NO_SWIFT = prevNoSwift;
  }
});

test('Steps 2–4: capsule_plan → approve → batch intake & triage → capsule_match (10+3+3 caps) → approve closed sets', async () => {
  const { dir, store, ctx, call } = setup();

  // Step 2: Plan capsules from user prompt.
  const planReply = {
    status: 'done',
    reason: '',
    capsules: [
      { name: 'Studio Minimal', season: 'all', periods: ['spring', 'early-autumn', 'late-autumn'], description: 'Clean architectural silhouettes in sand, charcoal and ivory wool/cotton.', situations: ['Студія', 'Місто'], keyPieces: ['Пісочний тренч', 'Біла сорочка', 'Прямі чорні штани'] },
      { name: 'Coastal Weekend', season: 'warm', periods: ['spring', 'summer'], description: 'Relaxed coastal linen and striped knits in navy, cream and tan.', situations: ['Вихідні', 'Прогулянка'], keyPieces: ['Смугастий джемпер', 'Прямі джинси', 'Лофери'] },
    ],
  };

  let callMode: 'plan' | 'intake' | 'match' = 'plan';
  let intakeCount = 0;
  const mockItems = [
    { title: 'Пісочний тренч', category: 'outerwear', color: 'пісочний', notes: 'двобортний', duplicateOf: '', coversNeed: '' },
    { title: 'Біла бавовняна сорочка', category: 'shirts', color: 'білий', notes: 'вільна', duplicateOf: '', coversNeed: '' },
    { title: 'Прямі чорні штани', category: 'trousers', color: 'чорний', notes: 'висока талія', duplicateOf: '', coversNeed: '' },
    { title: 'Чорні шкіряні лофери', category: 'shoes', color: 'чорний', notes: 'мінімалістичні', duplicateOf: '', coversNeed: '' },
    { title: 'Смугастий трикотажний джемпер', category: 'knitwear', color: 'темно-синій', notes: 'бретонська смужка', duplicateOf: '', coversNeed: '' },
    { title: 'Неонова спортивна майка', category: 'tees', color: 'неоново-зелений', notes: 'для залу', duplicateOf: '', coversNeed: '' },
  ];

  const engine = {
    label: 'gpt-text',
    imageLabel: 'gpt-image',
    json: async () => {
      if (callMode === 'plan') return { reply: planReply };
      if (callMode === 'intake') {
        const g = mockItems[intakeCount++];
        return { reply: { status: 'done', reason: '', photoType: 'garments_only', singlePerson: false, baseSuitable: false, baseIssues: '', label: { itemId: '', brand: '', size: '', composition: '' }, garments: g ? [g] : [] } };
      }
      const db = store.read();
      const cap1 = db.capsules[0].id;
      const cap2 = db.capsules[1].id;
      const byTitle = (t: string) => db.items.find((i) => i.title === t)!.id;
      return {
        reply: {
          status: 'done',
          reason: '',
          sets: [
            {
              capsuleId: cap1,
              ownedItemIds: [byTitle('Пісочний тренч'), byTitle('Біла бавовняна сорочка'), byTitle('Прямі чорні штани'), byTitle('Чорні шкіряні лофери')],
              baseItemIds: [byTitle('Пісочний тренч'), byTitle('Прямі чорні штани'), byTitle('Біла бавовняна сорочка')], // 3 proposed → capped to MAX_BASE_PIECES (2)
              missing: [{ title: 'Кремовий кашеміровий светр', category: 'knitwear', priority: 'core', why: 'Додає теплі шари під тренч.' }],
              note: 'Міцна база; бракує світлого трикотажу.',
            },
            {
              capsuleId: cap2,
              ownedItemIds: [byTitle('Смугастий трикотажний джемпер'), byTitle('Біла бавовняна сорочка'), byTitle('Чорні шкіряні лофери')],
              baseItemIds: [byTitle('Смугастий трикотажний джемпер')],
              missing: [{ title: 'Світлі прямі джинси', category: 'trousers', priority: 'core', why: 'Закриває низ для всіх верхів.' }],
              note: 'Потрібен базовий денім.',
            },
          ],
          unmatchedItemIds: [byTitle('Неонова спортивна майка')],
        },
      };
    },
    image: async (req: { resultFile: string }) => {
      fs.writeFileSync(req.resultFile, await makePng(128, 128, '#ffffff'));
      return { ok: true };
    },
  } as never;

  await call('POST', '/api/onboarding/plan-capsules', { prompt: 'Мінімалістична студія і спокійні вихідні біля моря' });
  await createRunner(store, dir, '/usr/bin/false', { engine }).drain();
  let db = store.read();
  assert.equal(db.capsules.length, 0, 'drafts do not enter db.capsules before approval');
  assert.equal(db.onboarding?.capsuleDrafts?.length, 2);

  // Human approves both capsules (editing one name) + creates a custom capsule via POST /api/capsules.
  const drafts = db.onboarding!.capsuleDrafts!;
  await call('POST', '/api/onboarding/approve-capsules', {
    capsules: drafts.map((d, i) => (i === 0 ? { ...d, name: 'Studio Minimalism' } : d)),
  });
  db = store.read();
  assert.equal(db.capsules.length, 2);
  assert.equal(db.capsules[0].name, 'Studio Minimalism');
  assert.equal(db.onboarding?.capsuleDrafts, undefined);
  assert.equal(db.onboarding?.step, 3);

  const custom = await call('POST', '/api/capsules', { name: 'Evening Clean', season: 'all', periods: ['spring', 'winter'], description: 'Quiet black tailoring.' });
  assert.equal(custom.name, 'Evening Clean');
  await assert.rejects(call('POST', '/api/capsules', { name: 'Evening Clean' }), /вже є/);

  // Step 3: Batch upload 6 garment photos (batch=1 defers background advise jobs).
  callMode = 'intake';
  for (let i = 0; i < mockItems.length; i++) {
    await upload(ctx, new URLSearchParams({ kind: 'intake', batch: '1', intent: 'garments', run: '0' }), await makePng(80, 80, `#${i}${i}${i}888`), `g-${i}.png`);
  }
  await createRunner(store, dir, '/usr/bin/false', { engine }).drain();
  db = store.read();
  assert.equal(db.items.length, 6);
  assert.equal(db.jobs.filter((j) => j.kind === 'advise').length, 1, 'a batch upload queues one advisor run after its last photo, not one per photo');
  assert.equal(db.items.every((i) => i.status === 'needs_confirmation'), true);
  assert.equal(db.items.every((i) => Boolean(i.packshotId)), true, 'every recognized item got a packshot');

  // Inline batch triage: confirm 5 items and retire 1.
  const neon = db.items.find((i) => i.title === 'Неонова спортивна майка')!;
  const toConfirm = db.items.filter((i) => i.id !== neon.id).map((i) => i.id);
  const confirmed = await call('POST', '/api/items/batch-status', { ids: toConfirm, status: 'confirmed' });
  assert.equal(confirmed.updated, 5);
  await call('POST', '/api/items/batch-status', { ids: [neon.id], status: 'inactive' });

  // Step 4: Match confirmed wardrobe onto approved capsules.
  callMode = 'match';
  await call('POST', '/api/onboarding/match-capsules', { capsuleIds: [db.capsules[0].id, db.capsules[1].id] });
  await createRunner(store, dir, '/usr/bin/false', { engine }).drain();
  db = store.read();
  assert.equal(db.onboarding?.matchDrafts?.length, 2);
  assert.equal(db.onboarding!.matchDrafts![0].baseItemIds.length, 2, 'base pieces capped at MAX_BASE_PIECES = 2');
  assert.equal(db.capsules[0].pieces, undefined, 'sets stay in draft until human approval');

  // Human approves the matched sets → persists capsule.pieces + creates Shopping needs.
  const approvedSets = await call('POST', '/api/onboarding/approve-sets', {
    sets: db.onboarding!.matchDrafts!.map((m) => ({
      capsuleId: m.capsuleId,
      ownedItemIds: m.ownedItemIds,
      baseItemIds: m.baseItemIds,
      missing: m.missing.filter((x) => x.selected),
    })),
  });
  assert.equal(approvedSets.capsules, 2);
  assert.equal(approvedSets.needsCreated, 2);
  db = store.read();
  assert.deepEqual(db.jobs.filter((j) => j.kind === 'packshot' && j.needId).map((j) => j.needId).sort(), approvedSets.needIds.slice().sort(), 'every approved set purchase gets its concept picture');
  assert.equal(validateDb(db), null);
  assert.equal(db.capsules[0].pieces?.length, 5, '4 owned + 1 missing need');
  assert.equal(db.capsules[0].base?.length, 2);
  assert.equal(db.needs.length, 2);
  assert.equal(db.onboarding?.matchDrafts, undefined);
  assert.equal(db.onboarding?.step, 5);

  // Completing onboarding waits for queued concept pictures, then sets completedAt cleanly.
  await assert.rejects(call('PATCH', '/api/onboarding', { complete: true }), (e: { status?: number }) => e.status === 409);
  await store.mutate((d) => {
    for (const j of d.jobs) if (j.state === 'queued' || j.state === 'running') j.state = 'done';
  });
  await call('PATCH', '/api/onboarding', { complete: true });
  assert.ok(store.read().onboarding?.completedAt);
});

test('Step 3: garment batch intake flags a duplicate and absorb preserves the confirmed piece', async (t) => {
  const { dir, store, ctx, call } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const metadata = { title: 'Navy chinos', category: 'trousers', color: 'Navy', brand: 'Owner brand', size: '32' };
  const confirmed: Item = await call('POST', '/api/items', metadata);
  const original = await upload(ctx, new URLSearchParams({ kind: 'detail', item: confirmed.id }), await makePng(), 'original.png');
  const bytes = await makePng(140, 170, '#22334a');
  const photo = await upload(ctx, new URLSearchParams({ kind: 'intake', batch: '1', intent: 'garments' }), bytes, 'new-angle.png');
  const intake = store.read().jobs.find((j) => j.kind === 'intake')!;
  assert.equal(intake.intakeIntent, 'garments');
  assert.equal(intake.batch, true);

  const engine = {
    label: 'gpt-text',
    json: async ({ schema }: { schema: object }) => {
      assert.equal(schema, INTAKE_SCHEMA);
      return { reply: { status: 'done', photoType: 'garments_only', garments: [
        { title: 'Pleated trousers', category: 'trousers', color: 'navy', notes: 'Same pocket seam', duplicateOf: confirmed.id },
      ] } };
    },
  } as never;
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, canStart: (j) => j.kind === 'intake' });
  await runner.drain();
  const before = store.read();
  const candidate = before.items.find((item) => item.id !== confirmed.id);
  assert.ok(candidate);
  assert.equal(candidate.status, 'needs_confirmation');
  assert.equal(candidate.possibleDuplicateOf, confirmed.id);
  assert.deepEqual(before.items.find((item) => item.id === confirmed.id)?.photoIds, [original.id]);
  assert.ok(!before.jobs.some((j) => j.kind === 'packshot' && j.itemId === candidate.id));

  const merged: Item = await call('POST', `/api/items/${confirmed.id}/absorb`, { sourceId: candidate.id });
  assert.equal(merged.id, confirmed.id);
  assert.equal(merged.status, 'confirmed');
  for (const key of ['title', 'category', 'color', 'brand', 'size'] as const) assert.equal(merged[key], metadata[key]);
  assert.deepEqual(merged.photoIds, [original.id, photo.id]);
  const after = store.read();
  const source = after.items.find((item) => item.id === candidate.id);
  assert.equal(source?.status, 'inactive');
  assert.equal(source?.mergedInto, confirmed.id);
  assert.ok(after.items.every((item) => !item.possibleDuplicateOf));
  assert.deepEqual(fs.readFileSync(resolveAllowed(dir, dir, photo.path)), bytes);
  assert.equal(validateDb(after), null);
});

test('Step 4: match and approve trims every capsule to the starter size; the legacy multisport flag changes nothing', async (t) => {
  const { dir, store, call } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const multisport: Capsule = await call('POST', '/api/capsules', { name: 'Multisport', accessoryLimit: 4 });
  const standard: Capsule = await call('POST', '/api/capsules', { name: 'Studio Minimal' });
  const accessories: Item[] = [];
  for (const title of ['Helmet', 'Gloves', 'Cap', 'Watch', 'Belt', 'Scarf']) {
    accessories.push(await call('POST', '/api/items', { title, category: 'accessories' }));
  }
  const missing = ['Backpack', 'Tote', 'Socks'].map((title) => ({ title, category: 'accessories', priority: 'core', why: '' }));
  const caps = [multisport, standard];
  let ownedItemIds: string[] = [];
  let prompt = '';
  const engine = {
    label: 'gpt-text',
    json: async (req: { prompt: string }) => {
      prompt = req.prompt;
      return { reply: { status: 'done', sets: caps.map((c) => ({ capsuleId: c.id, ownedItemIds, missing })) } };
    },
  } as never;
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, canStart: (j) => j.kind === 'capsule_match' });
  const limit = 4;
  for (const ownedCount of [6, 2]) {
    ownedItemIds = accessories.slice(0, ownedCount).map((item) => item.id);
    await call('POST', '/api/onboarding/match-capsules', { capsuleIds: caps.map((c) => c.id) });
    await runner.drain();
    assert.match(prompt, /A starter capsule holds up to 12 garments .*, 4 pairs of shoes, and 4 accessories/);
    assert.doesNotMatch(prompt, /limits: |Multisport capsules may/);

    const drafts = store.read().onboarding?.matchDrafts;
    assert.ok(drafts);
    assert.equal(drafts.length, 2);
    for (const cap of caps) {
      const draft: CapsuleMatchDraft | undefined = drafts.find((d) => d.capsuleId === cap.id);
      assert.ok(draft);
      assert.deepEqual(draft.ownedItemIds, ownedItemIds.slice(0, limit));
      assert.deepEqual(draft.missing.map((m) => m.title), missing.slice(0, Math.max(0, limit - ownedCount)).map((m) => m.title));
    }
    // An approval asking for more than the starter size is trimmed, never saved past it.
    await call('POST', '/api/onboarding/approve-sets', { sets: drafts.map((d) => ({ ...d, ownedItemIds: accessories.map((a) => a.id) })) });
    const db = store.read();
    assert.equal(validateDb(db), null);
    for (const cap of caps) assert.equal(db.capsules.find((c) => c.id === cap.id)?.pieces?.length, limit);
  }
});

test('Onboarding quotas and multi-tenant isolation: account B cannot access account A drafts or exceed allowances', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-onb-tenants-'));
  const tenants = createTenants({ projectRoot: dir, dataDir: dir, seed: emptyDb });
  const a = tenants.forUser('user-onb-aaaa', true);
  const b = tenants.forUser('user-onb-bbbb', true);
  a.runner.stop();
  b.runner.stop();
  const quiet = (ctx: Ctx): Ctx => ({ ...ctx, drain: () => undefined });

  const photoA = await upload(quiet(a.ctx), new URLSearchParams({ kind: 'base', role: 'face' }), await makePng(80, 80, '#ccaa88'), 'a.png');
  await assert.rejects(
    dispatch(quiet(b.ctx), 'POST', '/api/identity/prepare', { facePhotoId: photoA.id, bodyPhotoId: photoA.id }),
    /не знайдено/,
    'account B cannot prepare identity from account A photo',
  );
  await assert.rejects(
    dispatch(quiet(b.ctx), 'POST', '/api/identity/approve', {}),
    /Немає підготовленої опори/,
  );

  // Quota denial blocks plan-capsules and identity/prepare cleanly with 429.
  const deniedCtx: Ctx = {
    ...quiet(a.ctx),
    admit: () => { throw new HttpError(429, 'Ліміт вичерпано'); },
  };
  await assert.rejects(dispatch(deniedCtx, 'POST', '/api/onboarding/plan-capsules', { prompt: 'Smart casual' }), /Ліміт/);
  await assert.rejects(dispatch(deniedCtx, 'POST', '/api/identity/prepare', { facePhotoId: photoA.id, bodyPhotoId: photoA.id }), /Ліміт/);
});

// ── Zero-to-Value setup (29.11): «Перерендер», wardrobe-first capsules and the automatic starter activation ──

/** A picture whose perceptual hash differs from every other (solid colours all hash alike). */
const noisePng = (w = 96, h = 128) => {
  const raw = Buffer.alloc(w * h * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(Math.random() * 256);
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
};

test('Step 3 «Перерендер»: force regenerates an existing packshot, replaces it once ready, keeps the originals and uses the free redos', async (t) => {
  const { dir, store, ctx, call } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { accountQuota, createUsage, meteredStore, quotaConfigFromEnv } = await import('./quota.ts');
  const usage = createUsage(path.join(dir, 'usage.sqlite'));
  t.after(() => usage.close());
  const quota = accountQuota(quotaConfigFromEnv({}), usage, 'user-rerender', false);
  quota.status(store.read()); // the account is first seen empty, like a new sign-in
  // The account's own store counts the redos inside the write that queues them; the route checks them under the lock.
  const gated: Ctx = { ...ctx, store: meteredStore(store, quota), admitRerender: () => quota.admitRerender(store.read()), admitStarter: (b, n) => quota.admitOnboarding(undefined, b, n) };
  const gatedCall = (method: string, p: string, body: Record<string, unknown> = {}) => dispatch(gated, method, p, body) as Promise<any>;

  const item: Item = await call('POST', '/api/items', { title: 'Navy overshirt', category: 'shirts', color: 'navy' });
  const original = await upload(ctx, new URLSearchParams({ kind: 'item', item: item.id }), await noisePng(), 'overshirt.png');
  const prompts: string[] = [];
  const engine = {
    label: 'gpt-text',
    imageLabel: 'gpt-image',
    json: async () => ({ reply: { faces: [false], hasPerson: false } }),
    image: async (req: { resultFile: string; prompt: string }) => {
      prompts.push(req.prompt);
      fs.writeFileSync(req.resultFile, await makePng(128, 128, '#ffffff'));
      return { ok: true };
    },
  } as never;
  const runner = createRunner(store, dir, '/usr/bin/false', { engine });
  await runner.drain();
  const first = store.read().items.find((i) => i.id === item.id)!.packshotId;
  assert.ok(first, 'the first picture is made from the real photo');

  // A plain request for a piece that already has a picture is a redo too: it uses one of the free redos.
  const plain = await gatedCall('POST', '/api/packshots', { itemIds: [item.id] });
  assert.equal(plain.created, 1, 'a plain request still queues — and counts like «Перерендер»');
  assert.equal(quota.onboardingGrant(store.read())!.remaining.triageRerender, 4, 'the plain redo is counted');
  await runner.drain();
  const second = store.read().items.find((i) => i.id === item.id)!.packshotId;

  const forced = await gatedCall('POST', '/api/packshots', { itemIds: [item.id], force: true, instructions: 'warmer navy, flat lay' });
  assert.equal(forced.created, 1);
  const again = await gatedCall('POST', '/api/packshots', { itemIds: [item.id], force: true });
  assert.equal(again.created, 0, 'one picture at a time per piece');
  assert.equal(quota.onboardingGrant(store.read())!.remaining.triageRerender, 3, 'one more free redo used (the queued duplicate is not counted)');
  await runner.drain();
  const db = store.read();
  const after = db.items.find((i) => i.id === item.id)!;
  assert.notEqual(after.packshotId, second, 'the new picture replaces the old one');
  assert.ok(db.photos.some((p) => p.id === second), 'the previous picture stays as history');
  assert.deepEqual(after.photoIds, [original.id], 'the real photos are untouched');
  assert.match(prompts.at(-1)!, /warmer navy, flat lay/, 'the note reaches the picture');
  assert.equal(validateDb(db), null);

  // The remaining free redos, then Capsula Pro.
  for (let i = 0; i < 3; i++) {
    await gatedCall('POST', '/api/packshots', { itemIds: [item.id], force: true });
    await runner.drain();
  }
  assert.equal(quota.onboardingGrant(store.read())!.remaining.triageRerender, 0);
  await assert.rejects(gatedCall('POST', '/api/packshots', { itemIds: [item.id], force: true }), (e: HttpError) =>
    e.status === 402 && (e.details as { paywall: boolean; bucket: string }).paywall === true && (e.details as { bucket: string }).bucket === 'triageRerender');
  await assert.rejects(gatedCall('POST', '/api/packshots', { itemIds: [item.id, 'W-other'], force: true }), /по одній речі/);
  quota.setPlan('pro');
  assert.equal((await gatedCall('POST', '/api/packshots', { itemIds: [item.id], force: true })).created, 1, 'pro redraws within the monthly pictures');
});

test('Step 4: wardrobe-first bootstrap proposes 2–3 closed-set capsules with fillers; approval activates starter looks, variants, try-ons and ratings', async (t) => {
  const { dir, store, ctx, call } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { CAPSULE_BOOTSTRAP_SCHEMA, STARTER_LOOKS_SCHEMA } = await import('./onboarding.ts');
  const { ADVISE_SCHEMA } = await import('./advisor.ts');
  const { tooClose } = await import('../src/look-memory.ts');
  const { capsuleRating, siteLooks } = await import('../src/lib.ts');
  const { closeLook } = await import('./variants.ts');

  await upload(ctx, new URLSearchParams({ kind: 'base' }), await noisePng(120, 200), 'me.png');
  const specs = [
    ['Sand chinos', 'trousers'], ['Charcoal trousers', 'trousers'], ['Indigo jeans', 'trousers'],
    ['White oxford', 'shirts'], ['Navy knit polo', 'knitwear'], ['Grey tee', 'tees'], ['Linen shirt', 'shirts'],
    ['Suede loafers', 'shoes'], ['White sneakers', 'shoes'], ['Field jacket', 'outerwear'], ['Neon gym tank', 'tees'],
  ] as const;
  const ids: Record<string, string> = {};
  for (const [title, category] of specs) {
    const item: Item = await call('POST', '/api/items', { title, category });
    await upload(ctx, new URLSearchParams({ kind: 'item', item: item.id }), await noisePng(), `${title}.png`);
    ids[title] = item.id;
  }
  const engine = {
    label: 'gpt-text',
    imageLabel: 'gpt-image',
    json: async (req: { schema: object; prompt: string; images?: string[] }) => {
      if (req.schema === CAPSULE_BOOTSTRAP_SCHEMA) {
        assert.match(req.prompt, /quiet linen and navy/, 'the short style note reaches the stylist');
        assert.ok(!req.prompt.includes(ids['Neon gym tank']), 'a piece marked «Не ношу» is not proposed');
        assert.ok((req.images?.length ?? 0) > 0, 'catalogue thumbnails are attached');
        return { reply: { status: 'done', reason: '', capsules: [
          { name: 'Smart Casual', season: 'transitional', periods: ['spring', 'early-autumn'], description: 'Clean navy and sand.', situations: ['Офіс', 'Вечеря'],
            ownedItemIds: [ids['Sand chinos'], ids['Charcoal trousers'], ids['White oxford'], ids['Navy knit polo'], ids['Suede loafers'], ids['Field jacket'], 'W-unknown'],
            baseItemIds: [ids['Navy knit polo'], ids['Sand chinos'], ids['White oxford']],
            missing: [{ title: 'Navy unstructured blazer', category: 'outerwear', priority: 'core', why: 'Lifts every look.' }, { title: 'Navy unstructured blazer', category: 'outerwear', priority: 'core', why: 'dup' }, { title: 'Brown belt', category: 'accessories', priority: 'optional', why: 'Finishes.' }, { title: 'Cream knit', category: 'knitwear', priority: 'optional', why: 'x' }, { title: 'Fourth', category: 'shirts', priority: 'optional', why: 'x' }],
            note: 'Strong base.' },
          { name: 'Mediterranean Casual', season: 'warm', periods: ['summer', 'spring'], description: 'Linen and denim.', situations: ['Відпустка'],
            ownedItemIds: [ids['Indigo jeans'], ids['Linen shirt'], ids['Grey tee'], ids['White sneakers']], baseItemIds: [ids['Linen shirt']],
            missing: [{ title: 'Off-white linen trousers', category: 'trousers', priority: 'core', why: 'Second bottom.' }], note: 'Light.' },
          { name: 'Smart Casual', season: 'all', periods: [], description: 'duplicate name', situations: [], ownedItemIds: [ids['Grey tee']], baseItemIds: [], missing: [], note: '' },
          { name: 'Nothing owned', season: 'all', periods: [], description: '', situations: [], ownedItemIds: ['W-nope'], baseItemIds: [], missing: [], note: '' },
        ] } };
      }
      if (req.schema === STARTER_LOOKS_SCHEMA) {
        const db = store.read();
        const smart = db.capsules.find((c) => c.name === 'Smart Casual')!;
        const med = db.capsules.find((c) => c.name === 'Mediterranean Casual')!;
        const blazer = db.needs.find((n) => n.title === 'Navy unstructured blazer')!;
        const linen = db.needs.find((n) => n.title === 'Off-white linen trousers')!;
        return { reply: { status: 'done', reason: '', looks: [
          { capsuleId: smart.id, name: 'Office navy', why: 'Office', pieceIds: [ids['Navy knit polo'], ids['Sand chinos'], ids['Suede loafers']] },
          // One core piece apart from «Office navy»: a variant, never a second look.
          { capsuleId: smart.id, name: 'Office oxford', why: 'Office', pieceIds: [ids['White oxford'], ids['Sand chinos'], ids['Suede loafers']] },
          // Two core pieces apart, with the purchase: a look of its own.
          { capsuleId: smart.id, name: 'Blazer evening', why: 'Dinner', pieceIds: [ids['White oxford'], ids['Charcoal trousers'], ids['Suede loafers'], blazer.id] },
          // The same composition again: skipped.
          { capsuleId: smart.id, name: 'Office navy again', why: '', pieceIds: [ids['Sand chinos'], ids['Navy knit polo'], ids['Suede loafers']] },
          // A piece outside the closed set is ignored; incomplete looks are skipped.
          { capsuleId: smart.id, name: 'Incomplete', why: '', pieceIds: [ids['Neon gym tank'], ids['Suede loafers']] },
          { capsuleId: med.id, name: 'Linen day', why: 'Beach town', pieceIds: [ids['Linen shirt'], ids['Indigo jeans'], ids['White sneakers']] },
          { capsuleId: med.id, name: 'Linen trousers', why: 'Evening', pieceIds: [ids['Grey tee'], linen.id, ids['White sneakers']] },
        ] } };
      }
      if (req.schema === ADVISE_SCHEMA) {
        const db = store.read();
        return { reply: { status: 'done', reason: '', newLooks: [], newCapsules: [], newNeeds: [], coveredNeeds: [],
          items: db.items.filter((i) => i.status !== 'inactive').map((i) => ({ id: i.id, score: 8, note: 'Good.', replace: '', replaceWith: '' })),
          looks: siteLooks(db).map((l) => ({ id: l.id, score: 8, weakItem: '', swapTo: '', why: 'Works.' })) } };
      }
      return { reply: { faces: [false], hasPerson: false } };
    },
    image: async (req: { resultFile: string }) => {
      fs.writeFileSync(req.resultFile, await makePng(128, 128, '#ffffff'));
      return { ok: true };
    },
  } as never;
  // Try-ons stay queued here (their renderer has its own tests); everything else runs.
  // The starter write reads what the bucket allows inside itself (the account's write counts what it keeps).
  let starterReads = 0;
  const runner = createRunner(store, dir, '/usr/bin/false', { engine, canStart: (j) => (j.kind ?? 'tryon') !== 'tryon', starter: { tryonsLeft: () => (starterReads += 1, 6) } });
  await runner.drain();
  await call('POST', '/api/items/batch-status', { ids: [ids['Neon gym tank']], status: 'inactive' });

  await call('POST', '/api/onboarding/bootstrap-capsules', { note: 'quiet linen and navy' });
  await assert.rejects(call('POST', '/api/onboarding/bootstrap-capsules', {}), /вже підбираються/);
  await runner.drain();
  let db = store.read();
  assert.equal(db.capsules.length, 0, 'proposals stay drafts until approved');
  const drafts = db.onboarding!.bootstrapDrafts!;
  assert.deepEqual(drafts.map((d) => d.name), ['Smart Casual', 'Mediterranean Casual'], 'a repeated name and a capsule without owned pieces are dropped');
  assert.equal(db.onboarding?.bootstrapNote, 'quiet linen and navy');
  assert.equal(drafts[0].ownedItemIds.length, 6, 'unknown ids are left out');
  assert.equal(drafts[0].baseItemIds.length, 2, 'anchors capped at MAX_BASE_PIECES');
  assert.deepEqual(drafts[0].missing.map((m) => m.title), ['Navy unstructured blazer', 'Brown belt', 'Cream knit'], 'at most three distinct purchases');
  assert.equal(validateDb(db), null);

  // The person keeps the blazer and the belt, drops the knit, and renames nothing.
  const approved = drafts.map((d) => ({ ...d, missing: d.missing.map((m) => ({ ...m, selected: m.title !== 'Cream knit' })) }));
  const res = await call('POST', '/api/onboarding/approve-bootstrap', { capsules: approved });
  db = store.read();
  assert.equal(res.capsuleIds.length, 2);
  assert.equal(res.needsCreated, 3);
  assert.equal(db.onboarding?.bootstrapDrafts, undefined);
  assert.ok(db.onboarding?.starterActivatedAt);
  const smart = db.capsules.find((c) => c.name === 'Smart Casual')!;
  assert.equal(smart.pieces?.length, 8, '6 owned + blazer + belt');
  assert.equal(smart.base?.length, 2);
  assert.ok(!db.needs.some((n) => n.title === 'Cream knit'));
  assert.deepEqual(db.jobs.filter((j) => j.kind === 'packshot' && j.needId).map((j) => j.needId).sort(), [...res.needIds].sort(), 'every purchase gets its concept picture');
  assert.equal(db.jobs.filter((j) => j.kind === 'starter_looks').length, 1);
  assert.equal(validateDb(db), null);

  await runner.drain();
  db = store.read();
  const starter = db.jobs.find((j) => j.kind === 'starter_looks')!;
  assert.equal(starter.state, 'done', starter.stateNote ?? '');
  const smartLooks = db.looks.filter((l) => l.capsuleId === smart.id);
  assert.deepEqual(smartLooks.map((l) => l.name).sort(), ['Blazer evening', 'Office navy']);
  const variants = db.variants ?? [];
  assert.deepEqual(variants.map((v) => v.name), ['Office oxford'], 'one core piece apart is a variant of its look');
  assert.equal(variants[0].lookId, smartLooks.find((l) => l.name === 'Office navy')!.id);
  for (const capsule of db.capsules) {
    const mains = db.looks.filter((l) => capsule.lookIds.includes(l.id));
    for (const a of mains) for (const b of mains) if (a !== b) assert.equal(tooClose(db, a.slots, b.slots), false, `${a.name} and ${b.name} are separate looks`);
    for (const l of mains) assert.equal(closeLook(db, capsule, l.slots, { lookId: l.id }), undefined);
  }
  const tryons = db.jobs.filter((j) => (j.kind ?? 'tryon') === 'tryon');
  assert.ok(tryons.length >= 4 && tryons.length <= 6, `starter try-ons: ${tryons.length}`);
  for (const capsule of db.capsules) assert.ok(tryons.some((j) => capsule.lookIds.includes(j.lookId!)), `${capsule.name} gets its try-on`);
  assert.ok(starterReads > 0, 'the starter bucket is read inside the write that queues its try-ons');
  // Ratings: every confirmed piece, every visible look and every capsule.
  assert.ok(db.jobs.some((j) => j.kind === 'advise' && j.state === 'done'));
  for (const item of db.items.filter((i) => i.status === 'confirmed')) assert.ok(item.rating, `${item.title} is rated`);
  for (const look of db.looks) assert.equal(look.advice?.version, look.version, `${look.name} is scored`);
  for (const capsule of db.capsules) assert.notEqual(capsuleRating(db, capsule), null, `${capsule.name} has a rating`);
  assert.equal(validateDb(db), null);

  // «Відкрити гардероб» ends the setup — only once the starter try-ons (still queued here) have settled.
  let completed = 0;
  await assert.rejects(dispatch({ ...ctx, completeOnboarding: () => void completed++ }, 'PATCH', '/api/onboarding', { complete: true }), /Перші образи ще готуються/);
  assert.equal(completed, 0);
  await store.mutate((d) => { for (const j of d.jobs) if (j.state === 'queued' || j.state === 'running') j.state = 'done'; });
  await dispatch({ ...ctx, completeOnboarding: () => void completed++ }, 'PATCH', '/api/onboarding', { complete: true });
  assert.ok(store.read().onboarding?.completedAt);
  assert.equal(completed, 1, 'the account leaves its free setup');
});

test('Step 4 starter try-ons follow the free setup: none once its six are used, at most what is left otherwise; a legacy step 5 reads as 4', async (t) => {
  const { dir, store, call } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { STARTER_LOOKS_SCHEMA, applyStarterLooks, queueStarterLooks } = await import('./onboarding.ts');
  const { queueNewLookRenders } = await import('./routes.ts');
  const ctx = { store, projectRoot: dir, drain: () => undefined };
  await upload(ctx, new URLSearchParams({ kind: 'base' }), await noisePng(120, 200), 'me.png');
  const ids: string[] = [];
  for (const [title, category] of [['Tee A', 'tees'], ['Shirt B', 'shirts'], ['Knit C', 'knitwear'], ['Jeans', 'trousers'], ['Chinos', 'trousers'], ['Shorts', 'shorts'], ['Sneakers', 'shoes'], ['Loafers', 'shoes']] as const) {
    const item: Item = await call('POST', '/api/items', { title, category });
    await upload(ctx, new URLSearchParams({ kind: 'item', item: item.id }), await noisePng(), `${title}.png`);
    ids.push(item.id);
  }
  const capsule: Capsule = await call('POST', '/api/capsules', { name: 'Weekend' });
  await call('PATCH', `/api/capsules/${capsule.id}`, { rev: store.read().capsules[0].rev, expectedDerivedPieces: [], pieces: ids.map((id) => ({ kind: 'item', id })) });
  const reply = { status: 'done', reason: '', looks: [
    { capsuleId: capsule.id, name: 'One', why: '', pieceIds: [ids[0], ids[3], ids[6]] },
    { capsuleId: capsule.id, name: 'Two', why: '', pieceIds: [ids[1], ids[4], ids[7]] },
    { capsuleId: capsule.id, name: 'Three', why: '', pieceIds: [ids[2], ids[5], ids[6]] },
  ] };
  assert.ok(STARTER_LOOKS_SCHEMA);
  const out = await store.mutate((db) => applyStarterLooks(db, queueStarterLooks(db, [capsule.id]), reply, 0, queueNewLookRenders));
  assert.equal(out.looks.length, 3);
  assert.equal(out.tryonJobIds.length, 0, 'no starter try-ons left: none queued');
  assert.ok(store.read().jobs.some((j) => j.kind === 'advise' && j.state === 'queued'), 'the ratings run anyway');
  const two = await store.mutate((db) => {
    db.looks = [];
    db.capsules[0].lookIds = [];
    return applyStarterLooks(db, queueStarterLooks(db, [capsule.id]), reply, 2, queueNewLookRenders);
  });
  assert.equal(two.tryonJobIds.length, 2, 'only what the bucket still allows');

  await call('PATCH', '/api/onboarding', { step: 5 });
  assert.equal(store.read().onboarding?.step, 4, 'the older five-step setup lands on the last of four steps');
  await store.mutate((db) => { db.onboarding!.step = 5; });
  assert.equal(validateDb(store.read()), null, 'a stored legacy step 5 stays valid');
});

// ── 2.12: full-length hint without debug notes, progressive Step 4 and the early exit ─────────────────

test('Step 1 (2.12): the body crop reports full length; the review shows a quiet hint and never the worker note', async (t) => {
  const { HEAD_BOUNDS_SCHEMA, HEAD_BOUNDS_PROMPT, prepareBodyCrop } = await import('./identity-prep.ts');
  assert.deepEqual([...HEAD_BOUNDS_SCHEMA.required], ['hasPerson', 'headBottom', 'fullBody']);
  assert.equal(HEAD_BOUNDS_SCHEMA.properties.fullBody.type, 'boolean');
  assert.match(HEAD_BOUNDS_PROMPT, /fullBody is true only when the knees or lower legs are visible/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsula-bodycrop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'body.png');
  fs.writeFileSync(source, await makePng(200, 420, '#8899aa'));
  const crop = (fullBody?: boolean) => prepareBodyCrop({
    sourceAbs: source, destAbs: path.join(dir, 'out', 'body.png'), jobDir: dir, preferSharp: true,
    locateHead: async () => ({ hasPerson: true, headBottom: 0.2, ...(fullBody === undefined ? {} : { fullBody }) }),
    faceCheck: async () => [false],
  });
  assert.deepEqual(await crop(false), { fullBody: false });
  assert.deepEqual(await crop(true), { fullBody: true });
  assert.deepEqual(await crop(), { fullBody: undefined }, 'an older answer without the flag shows no hint');

  // macOS: the Swift tool's JSON carries fullBody and bodyFrac (a tall headless photo counts as full length).
  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/swift')) {
    const { execFileSync } = await import('node:child_process');
    const input = path.join(dir, 'in.json');
    fs.writeFileSync(input, JSON.stringify({ source, destination: path.join(dir, 'swift.png') }));
    const out = JSON.parse(execFileSync('/usr/bin/swift', [path.join(path.dirname(new URL(import.meta.url).pathname), 'garment-imaging.swift'), 'bodycrop', input], { encoding: 'utf8', timeout: 120_000 }));
    // A blank tall image shows no face and no body: unknown, never certified as full length.
    assert.equal(out.ok, true);
    assert.equal(out.fullBody, null);
    assert.ok('fullBody' in out, 'the unknown answer is sent as null, not left out');
    assert.ok(out.bodyFrac > 0 && out.bodyFrac <= 1);
  }

  const setupSrc = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'pages', 'Setup.tsx'), 'utf8');
  assert.doesNotMatch(setupSrc, /draft\.notes/, 'the worker note never reaches the review screen');
  assert.match(setupSrc, /draft\.bodyFullLength === false && \(/);
  assert.match(setupSrc, /t\('На фото не видно ніг у повний зріст — для точніших пропорцій краще фото від голови до взуття\.'\)/);
});

test('Step 4 (2.12): starter try-on progress counts current-version pictures; «Відкрити гардероб» opens early once looks are composed and one try-on is in', async () => {
  const { starterTryonProgress, canEnterWardrobeEarly, starterActivationPending } = await import('../src/starter-activation.ts');
  const slots = { top: [], layer: [], bottom: [], shoes: [], accessories: [] };
  const db = seedEmpty();
  db.variants = [];
  db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as never);
  db.profile.basePhotoIds = ['P-me'];
  db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L-1', 'L-2'], origin: 'agent', createdAt: at, updatedAt: at } as Capsule);
  db.capsules.push({ id: 'C-old', rev: 1, kind: 'capsule', name: 'Other', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L-9'], origin: 'agent', createdAt: at, updatedAt: at } as Capsule);
  for (const [id, version] of [['L-1', 1], ['L-2', 2], ['L-9', 1]] as const) db.looks.push({ id, rev: 1, capsuleId: id === 'L-9' ? 'C-old' : 'C-1', name: id, slots, version, versions: [], favorite: false, origin: 'agent', createdAt: at, updatedAt: at } as never);
  db.variants.push({ id: 'V-1', rev: 1, lookId: 'L-1', name: 'v', slots, version: 1, versions: [], origin: 'agent', createdAt: at, updatedAt: at } as never);
  const tj = (id: string, lookId: string, state: string, variantId?: string, lookVersion = 1, basePhotoIds = ['P-me']) => ({ id, kind: 'tryon', lookId, ...(variantId ? { variantId } : {}), lookVersion, snapshot: { lookName: id, slots: [], basePhotoIds, basePhotoPaths: [] }, instructions: '', state, origin: 'site', createdAt: at }) as never;
  const result = (id: string, jobId: string, lookId: string, lookVersion: number, variantId?: string, extra: Record<string, unknown> = {}) => ({ id, jobId, lookId, ...(variantId ? { variantId } : {}), lookVersion, imagePath: 'x.png', tool: 'x', model: 'x', prompt: '', sources: [], usedItemPhotos: true, review: 'pending', favorite: false, createdAt: at, ...extra }) as never;

  // Before the capsules are approved there is nothing to show and no early way in while setup work runs.
  db.jobs.push({ id: 'J-sl', kind: 'starter_looks', lookVersion: 0, snapshot: { lookName: 'x', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'running', origin: 'site', createdAt: at } as never);
  assert.equal(canEnterWardrobeEarly(db), false);
  db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: ['C-1'] };
  assert.deepEqual(starterTryonProgress(db), { ready: 0, total: 0 });
  assert.equal(canEnterWardrobeEarly(db), false, 'the first looks are still being composed');

  db.jobs[0].state = 'done';
  // J-2 is a try-on of L-2's OLDER composition (v1; L-2 is at v2): it is not one of the current starter try-ons.
  db.jobs.push(tj('J-1', 'L-1', 'running'), tj('J-2', 'L-2', 'queued'), tj('J-3', 'L-1', 'needs_data', 'V-1'), tj('J-9', 'L-9', 'done'));
  assert.equal(starterActivationPending(db), true);
  assert.deepEqual(starterTryonProgress(db), { ready: 0, total: 2 }, 'only current-version try-ons of starter looks count');
  assert.equal(canEnterWardrobeEarly(db), false, 'no try-on is ready yet');

  db.jobs.push(tj('J-old', 'L-2', 'done'), tj('J-v', 'L-1', 'done', 'V-1'), tj('J-x', 'L-1', 'done', 'V-1', 1, ['P-other']));
  db.results.push(result('R-old', 'J-old', 'L-2', 1), result('R-9', 'J-9', 'L-9', 1));
  assert.deepEqual(starterTryonProgress(db), { ready: 0, total: 2 }, 'a picture of an older composition is not ready');
  assert.equal(canEnterWardrobeEarly(db), false);
  // The look cards' rules: a hidden picture, a «Ні» (rework) and a picture of someone the profile no longer shows
  // are not ready.
  db.results.push(result('R-hidden', 'J-v', 'L-1', 1, 'V-1', { hiddenAt: at }), result('R-rework', 'J-v', 'L-1', 1, 'V-1', { review: 'rework' }), result('R-stranger', 'J-x', 'L-1', 1, 'V-1'));
  assert.deepEqual(starterTryonProgress(db), { ready: 0, total: 2 });
  assert.equal(canEnterWardrobeEarly(db), false, 'nothing the cards show yet: no early way in');
  // Pass 2 (M3): an accepted picture of someone the profile no longer shows is stale too: never ready.
  db.results.push(result('R-accepted-other', 'J-x', 'L-1', 1, 'V-1', { review: 'accepted' }));
  assert.deepEqual(starterTryonProgress(db), { ready: 0, total: 2 });
  assert.equal(canEnterWardrobeEarly(db), false);
  db.results.pop();
  db.results.push(result('R-v', 'J-v', 'L-1', 1, 'V-1'));
  assert.deepEqual(starterTryonProgress(db), { ready: 1, total: 2 });
  assert.equal(canEnterWardrobeEarly(db), true, 'a variant\'s current try-on is enough to go in');

  // Everything settled: the ordinary way in.
  for (const j of db.jobs) j.state = 'done';
  db.jobs.push(tj('J-2b', 'L-2', 'done', undefined, 2));
  db.results.push(result('R-1', 'J-1', 'L-1', 1), result('R-2', 'J-2b', 'L-2', 2));
  assert.deepEqual(starterTryonProgress(db), { ready: 3, total: 3 });
  assert.equal(starterActivationPending(db), false);
  assert.equal(canEnterWardrobeEarly(db), true);

  // The screens: Step 4 opens early with a quiet line; Home shows one status line only while an early exit finishes.
  const src = (f: string) => fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'pages', f), 'utf8');
  assert.match(src('Setup.tsx'), /canEnterEarly \? finishingLine : t\('Готуємо перші образи, примірки й рейтинги…'\)/);
  assert.match(src('Setup.tsx'), /: stage === 'ratings' \? t\('Стартові оцінки добіжать у фоні'\) : t\('Решта стартових примірок добіжать у фоні'\);/);
  const home = src('Home.tsx');
  assert.match(home, /const stage = db\.onboarding\?\.earlyExitedAt \? starterPendingStage\(db\) : null;/);
  // A reserved slot that is always there: the line comes and goes inside it.
  assert.match(home, /<div className="home-status" role="status" aria-live="polite" data-testid="home-status-slot">\s*\{stage && \(/);
  assert.match(home, /t\('Розпізнаємо речі та готуємо фото…'\)/);
  assert.match(home, /t\('Готуємо стартові примірки: \{ready\} з \{total\}…'/);
  assert.match(home, /t\('Завершуємо стартові оцінки…'\)/);
  assert.ok(home.indexOf('home-starter-status') < home.indexOf('className="home-caps"'), 'above the capsule tiles');
  const css = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'styles.css'), 'utf8');
  assert.match(css, /\.home-status \{ height: 48px;/, 'the slot takes the 48px gap above the tiles');
  assert.match(css, /\.home-status \+ \.home-caps \{ margin-top: 0; \}/);
  assert.match(css, /@media \(max-width: 820px\) \{ \.home-status \{ height: 30px; \} \}/, 'and the 30px gap on phones');
});

test('PATCH /api/onboarding (2.12): settled → closes; early → background finishing without closing the grant; too early → 409', async () => {
  const { store, ctx } = setup();
  let closed = 0;
  const c: Ctx = { ...ctx, completeOnboarding: () => void closed++ };
  const call = (body: Record<string, unknown>) => dispatch(c, 'PATCH', '/api/onboarding', body) as Promise<any>;
  const slots = { top: [], layer: [], bottom: [], shoes: [], accessories: [] };
  await store.mutate((db) => {
    db.capsules.push({ id: 'C-1', rev: 1, kind: 'capsule', name: 'Smart Casual', season: 'all', description: '', situations: [], favorite: false, lookIds: ['L-1'], origin: 'agent', createdAt: at, updatedAt: at } as Capsule);
    db.looks.push({ id: 'L-1', rev: 1, capsuleId: 'C-1', name: 'L-1', slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'agent', createdAt: at, updatedAt: at } as never);
    db.jobs.push({ id: 'J-adv', kind: 'advise', lookVersion: 0, snapshot: { lookName: 'Порадник', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: '', state: 'queued', origin: 'site', createdAt: at } as never);
    db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: ['C-1'] };
  });
  await assert.rejects(call({ complete: true }), (e: HttpError) => e.status === 409 && /Перші образи ще готуються/.test(e.message));
  assert.equal(closed, 0);
  await store.mutate((db) => {
    // A picture of the person the profile shows now (pass 2, M3: the identity counts even for an accepted one).
    db.photos.push({ id: 'P-me', kind: 'base', path: 'media/me.png', originalName: 'me.png', source: 'upload', createdAt: at } as never);
    db.profile.basePhotoIds = ['P-me'];
    db.jobs.push({ id: 'J-t', kind: 'tryon', lookId: 'L-1', lookVersion: 1, snapshot: { lookName: 'L-1', slots: [], basePhotoIds: ['P-me'], basePhotoPaths: [] }, instructions: '', state: 'done', origin: 'site', createdAt: at } as never);
    db.results.push({ id: 'R-1', jobId: 'J-t', lookId: 'L-1', lookVersion: 1, imagePath: 'x.png', tool: 'x', model: 'x', prompt: '', sources: [], usedItemPhotos: true, review: 'accepted', favorite: false, createdAt: at } as never);
  });
  const early = await call({ complete: true });
  assert.equal(early.backgroundFinishing, true);
  assert.ok(early.earlyExitedAt);
  assert.equal(early.completedAt, undefined);
  assert.equal(closed, 0, 'the grant stays open until the background work settles');
  assert.equal(validateDb(store.read()), null);
  assert.equal(store.read().onboarding?.earlyExitedAt, early.earlyExitedAt);

  await store.mutate((db) => { for (const j of db.jobs) j.state = 'done'; });
  const done = await call({ complete: true });
  assert.ok(done.completedAt);
  assert.equal(done.backgroundFinishing, undefined);
  assert.equal(closed, 1);
});

test('runner (2.12): an early-exited setup closes on recover once nothing is left, never while a job it started is put back', async () => {
  const { dir, store } = setup();
  let closed = 0;
  await store.mutate((db) => {
    db.onboarding = { step: 4, starterActivatedAt: at, starterCapsuleIds: [], earlyExitedAt: at };
    db.jobs.push({ id: 'J-run', kind: 'advise', lookVersion: 0, snapshot: { lookName: 'Порадник', slots: [], basePhotoIds: [], basePhotoPaths: [] }, instructions: 'Перші образи', state: 'running', logPath: 'jobs/J-run/codex.jsonl', origin: 'site', createdAt: at } as never);
  });
  const runner = createRunner(store, dir, '/usr/bin/false', { weeklyDelayMs: 60_000, onOnboardingComplete: () => void closed++ });
  try {
    assert.equal(await runner.recover(), 1, 'the interrupted starter rating goes back to the queue');
    assert.equal(store.read().onboarding?.completedAt, undefined);
    assert.equal(closed, 0);
    await store.mutate((db) => { db.jobs[0].state = 'error'; });
    await runner.recover();
    assert.ok(store.read().onboarding?.completedAt, 'closed after the restart');
    assert.equal(closed, 1);
    await runner.recover();
    assert.equal(closed, 1, 'closed once');
    // Without an early exit nothing closes by itself.
    await store.mutate((db) => { db.onboarding = { step: 4, starterActivatedAt: at }; });
    await runner.recover();
    assert.equal(store.read().onboarding?.completedAt, undefined);
  } finally {
    runner.stop();
  }
});
