// Onboarding's AI steps:
// - capsule_bootstrap (step 4 since 29.11): 2–3 distinct capsules proposed from the person's own confirmed wardrobe, each
//   a closed set with 1–3 purchases → human review → capsules, sets and purchases at once → starter_looks
// - starter_looks: 2–3 first looks per approved capsule (one piece apart = a variant), their first try-ons and ratings
// - capsule_plan / capsule_match (the earlier five-step setup, kept for older clients): capsules from a free-text
//   request, then the wardrobe matched onto them
import type { BootstrapCapsuleDraft, Capsule, CapsuleDraft, CapsuleMatchDraft, Category, DB, Job, Look, LookVariant, Need, Period, Season, SlotKey, SlotRef, Slots } from './schema.ts';
import { fitPromptBlock } from './fit.ts';
import { CATEGORIES, PERIODS, SEASONS, emptySlots } from './schema.ts';
import { HttpError, newId, now } from './store.ts';
import { focusLine, replyLanguage } from './person.ts';
import { CATEGORY_UK, ownedItems } from './analysis.ts';
import { PERIOD_LABEL, currentPeriod, isBlockedEyewear } from '../src/lib.ts';
import { MAX_BASE_PIECES, STARTER_CAPSULE_LIMITS, fashionCapsules, pieceGroup, pieceKey, sameTitle, type PieceGroup } from '../src/capsule-pieces.ts';
import { placeLook, setCapsulePieces } from './capsule-membership.ts';
import { addVariant, closeLook, exactComposition } from './variants.ts';
import { queueAdvice } from './advisor.ts';
import { rendersPaused } from '../src/render-need.ts';
import { targetOf, type TargetIn } from '../src/look-variation.ts';
import { sameComposition } from '../src/look-memory.ts';

const str = { type: 'string' } as const;
const strArr = { type: 'array', items: str } as const;

export const CAPSULE_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'reason', 'capsules'],
  properties: {
    status: { type: 'string', enum: ['done', 'error'] },
    reason: str,
    capsules: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'season', 'periods', 'description', 'situations', 'keyPieces'],
        properties: {
          name: str,
          season: { type: 'string', enum: [...SEASONS] },
          periods: { type: 'array', items: { type: 'string', enum: [...PERIODS] } },
          description: str,
          situations: strArr,
          keyPieces: strArr,
        },
      },
    },
  },
} as const;

export const CAPSULE_MATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'reason', 'sets', 'unmatchedItemIds'],
  properties: {
    status: { type: 'string', enum: ['done', 'error'] },
    reason: str,
    sets: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['capsuleId', 'ownedItemIds', 'baseItemIds', 'missing', 'note'],
        properties: {
          capsuleId: str,
          ownedItemIds: strArr,
          baseItemIds: strArr,
          note: str,
          missing: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['title', 'category', 'priority', 'why'],
              properties: {
                title: str,
                category: { type: 'string', enum: [...CATEGORIES] },
                priority: { type: 'string', enum: ['core', 'optional'] },
                why: str,
              },
            },
          },
        },
      },
    },
    unmatchedItemIds: strArr,
  },
} as const;

const clip = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Queues a capsule_plan job from the person's lifestyle/style request. */
export function queueCapsulePlan(db: DB, prompt: string): Job {
  const clean = clip(prompt, 800);
  if (!clean) throw new HttpError(400, 'Опиши, які капсули або стиль тобі потрібні');
  if (db.jobs.some((j) => j.kind === 'capsule_plan' && (j.state === 'queued' || j.state === 'running'))) {
    throw new HttpError(409, 'Капсули вже підбираються — зачекай на результат');
  }
  db.onboarding ??= {};
  db.onboarding.capsulePrompt = clean;
  const job: Job = {
    id: newId('J'),
    kind: 'capsule_plan',
    lookVersion: 0,
    snapshot: { lookName: 'План капсул', slots: [], basePhotoIds: [], basePhotoPaths: [] },
    instructions: clean,
    state: 'queued',
    origin: 'site',
    createdAt: now(),
  };
  db.jobs.push(job);
  return job;
}

export function capsulePlanPrompt(db: DB, job: Job): string {
  const existing = fashionCapsules(db).map((c) => c.name);
  const prefs = db.profile.preferences;
  const period = currentPeriod(new Date(), db.profile.hemisphere);
  const lang = replyLanguage(db);
  return [
    `You are the Capsula fashion stylist worker running unattended. Answer with JSON only (schema enforced). Write every text in ${lang}.`,
    focusLine(db),
    `Current weather period: ${PERIOD_LABEL[period]}${db.profile.location ? `, near ${db.profile.location}` : ''}.`,
    `Profile preferences — comfort: ${prefs.comfort || '—'}; materials: ${prefs.materials || '—'}; fit: ${prefs.fit || '—'}; branding: ${prefs.branding || '—'}.`,
    '',
    `The person asks for capsules: "${job.instructions}"`,
    '',
    'Design 2 to 4 DISTINCT fashion capsules tailored to this person.',
    'Strict Capsula rules:',
    `- Each capsule is ONE distinct fashion style (silhouette, colour palette, materials, mood) built on a compact closed set (up to ${STARTER_CAPSULE_LIMITS.garments} garments, ${STARTER_CAPSULE_LIMITS.shoes} pairs of shoes, ${STARTER_CAPSULE_LIMITS.accessories} accessories) where almost every top pairs with every bottom.`,
    '- NEVER create a capsule that is merely a season ("Summer"), a ranking ("Best"), or a dump of random clothes.',
    '- Use clear, modern, refined style names (e.g. Smart Casual, Coastal Linen, Quiet City, Studio Minimal, Weekend Outdoor — in English or natural local fashion naming matching the language).',
    `- description: 2–3 concise sentences in ${lang} covering the style idea, neutral + accent colour palette, and key fabrics/materials.`,
    '- periods: 1 to 5 weather periods from the enum where this capsule is worn; season: matching overall season (warm | transitional | cold | all).',
    '- situations: 2–3 short situations (≤ 22 chars each, e.g. "Офіс", "Вечеря", "Прогулянка" or "Office", "Dinner", "City walk").',
    '- keyPieces: 5–6 concise example key pieces of the style (colour + garment type) appropriate for the person\'s wardrobe focus.',
    existing.length ? `Already in this wardrobe (do NOT repeat these names): ${existing.join(', ')}.` : '',
    'Return status "error" only if the request is unreadable; otherwise status "done" and reason "".',
  ]
    .filter(Boolean)
    .join('\n');
}

interface CapsulePlanReply {
  status: string;
  reason: string;
  capsules: { name: string; season: string; periods: string[]; description: string; situations: string[]; keyPieces: string[] }[];
}

export function applyCapsulePlan(db: DB, _job: Job, reply: CapsulePlanReply): string {
  const taken = new Set(fashionCapsules(db).map((c) => c.name.toLowerCase()));
  const drafts: CapsuleDraft[] = [];
  for (const raw of (reply.capsules ?? []).slice(0, 5)) {
    const name = clip(raw.name, 80);
    if (!name || taken.has(name.toLowerCase())) continue;
    taken.add(name.toLowerCase());
    const season: Season = SEASONS.includes(raw.season as Season) ? (raw.season as Season) : 'all';
    const periods = [...new Set((raw.periods ?? []).filter((p): p is Period => PERIODS.includes(p as Period)))];
    drafts.push({
      id: newId('CD'),
      name,
      season,
      periods: periods.length ? periods : ['spring', 'early-autumn'],
      description: clip(raw.description, 600),
      situations: (raw.situations ?? []).map((s) => clip(s, 40)).filter(Boolean).slice(0, 4),
      keyPieces: (raw.keyPieces ?? []).map((s) => clip(s, 80)).filter(Boolean).slice(0, 8),
      selected: true,
    });
  }
  db.onboarding ??= {};
  db.onboarding.capsuleDrafts = drafts;
  db.onboarding.step ??= 2;
  return drafts.length ? `Запропоновано капсул: ${drafts.length}` : 'Не вдалося підібрати нові капсули';
}

export function approveCapsules(
  db: DB,
  rawList: { name: string; season?: string; periods?: string[]; description?: string; situations?: string[] }[],
): Capsule[] {
  if (!Array.isArray(rawList) || !rawList.length) throw new HttpError(400, 'Вибери хоча б одну капсулу');
  const existing = new Set(fashionCapsules(db).map((c) => c.name.toLowerCase()));
  const created: Capsule[] = [];
  const at = now();
  for (const raw of rawList.slice(0, 8)) {
    const name = clip(raw.name, 80);
    if (!name || existing.has(name.toLowerCase())) continue;
    existing.add(name.toLowerCase());
    const season: Season = SEASONS.includes(raw.season as Season) ? (raw.season as Season) : 'all';
    const periods = [...new Set((raw.periods ?? []).filter((p): p is Period => PERIODS.includes(p as Period)))];
    const capsule: Capsule = {
      id: newId('C'),
      rev: 1,
      kind: 'capsule',
      name,
      season,
      ...(periods.length ? { periods } : {}),
      description: clip(raw.description, 1200),
      situations: (raw.situations ?? []).map((s) => clip(s, 60)).filter(Boolean).slice(0, 6),
      favorite: false,
      lookIds: [],
      origin: 'owner',
      createdAt: at,
      updatedAt: at,
    };
    db.capsules.push(capsule);
    created.push(capsule);
  }
  if (!created.length) throw new HttpError(409, 'Усі вибрані капсули вже існують');
  db.onboarding ??= {};
  delete db.onboarding.capsuleDrafts;
  db.onboarding.step = Math.max(db.onboarding.step ?? 2, 3) as 1 | 2 | 3 | 4 | 5;
  return created;
}

/** Owned items eligible for capsule matching (confirmed first; candidates included if the user skipped confirming). */
export function matchableItems(db: DB) {
  const all = ownedItems(db).filter((i) => !isBlockedEyewear(db, i.title));
  const confirmed = all.filter((i) => i.status === 'confirmed');
  return confirmed.length ? confirmed : all;
}

export function queueCapsuleMatch(db: DB, capsuleIds?: string[]): Job {
  const caps = fashionCapsules(db).filter((c) => !capsuleIds?.length || capsuleIds.includes(c.id));
  if (!caps.length) throw new HttpError(400, 'Спершу додай хоча б одну капсулу');
  const items = matchableItems(db);
  if (!items.length) throw new HttpError(400, 'Спершу додай речі в гардероб');
  if (db.jobs.some((j) => j.kind === 'capsule_match' && (j.state === 'queued' || j.state === 'running'))) {
    throw new HttpError(409, 'Розклад по капсулах уже триває — зачекай на результат');
  }
  const job: Job = {
    id: newId('J'),
    kind: 'capsule_match',
    lookVersion: 0,
    targetCapsuleIds: caps.map((c) => c.id),
    snapshot: { lookName: 'Набори капсул', slots: [], basePhotoIds: [], basePhotoPaths: [] },
    instructions: '',
    state: 'queued',
    origin: 'site',
    createdAt: now(),
  };
  db.jobs.push(job);
  return job;
}

export function capsuleMatchPrompt(db: DB, job: Job, attached: string[]): string {
  const caps = fashionCapsules(db).filter((c) => !job.targetCapsuleIds?.length || job.targetCapsuleIds.includes(c.id));
  const items = matchableItems(db);
  const openNeeds = db.needs.filter((n) => n.status === 'open');
  const lang = replyLanguage(db);
  const prefs = db.profile.preferences;
  return [
    `You are the Capsula wardrobe architect worker running unattended. Answer with JSON only (schema enforced). Write all text in ${lang}.`,
    focusLine(db),
    `Profile preferences — comfort: ${prefs.comfort || '—'}; materials: ${prefs.materials || '—'}; fit: ${prefs.fit || '—'}; branding: ${prefs.branding || '—'}.`,
    fitPromptBlock(db),
    '',
    'Task: match the person\'s existing wardrobe items onto their fashion capsules as COMPACT CLOSED SETS.',
    `A starter capsule holds up to ${STARTER_CAPSULE_LIMITS.garments} garments (outerwear + knitwear + shirts + tees + dresses + trousers + shorts + skirts), ${STARTER_CAPSULE_LIMITS.shoes} pairs of shoes, and ${STARTER_CAPSULE_LIMITS.accessories} accessories, counting ownedItemIds and missing purchases together.`,
    'Rules:',
    '- Every capsule must stay true to its aesthetic, palette, materials and weather periods. Prefer cohesion over stuffing every item in.',
    '- A truly versatile basic (e.g. white sneakers, plain tee, neutral coat) may be shared across 2 capsules, but each capsule should keep a distinct core.',
    `- baseItemIds: pick 1 to ${MAX_BASE_PIECES} anchor owned item id(s) from that capsule's ownedItemIds that hold the capsule together (e.g. unstructured blazer, signature trousers, key coat).`,
    '- missing: propose 0 to 3 high-leverage pieces to BUY that fit within the capsule\'s remaining capacity and multiply valid outfit combinations (formula: (tops × bottoms + dresses) × (layers + 1) × shoes). Reuse exact titles from Open purchases below when relevant.',
    '- unmatchedItemIds: owned item ids that genuinely do not fit any of these capsules (be honest, do not force mismatches into capsules).',
    `- note: one concise sentence in ${lang} explaining the cohesion and main gap of the capsule.`,
    attached.length ? `Catalogue thumbnails of ${attached.length} owned items are attached (named by item id) for colour and silhouette reference.` : '',
    '',
    'Capsules (id | name | periods | brief):',
    caps.map((c) => `${c.id} | ${c.name} | ${(c.periods ?? []).map((p) => PERIOD_LABEL[p]).join(', ') || '—'} | ${c.description.replace(/\s+/g, ' ').slice(0, 350)}`).join('\n'),
    '',
    'Owned wardrobe items (id | category | title | details):',
    items.map((i) => `${i.id} | ${CATEGORY_UK[i.category]} (${i.category}) | ${i.title}${[i.color, i.brand, i.fit].filter(Boolean).length ? ` | ${[i.color, i.brand, i.fit].filter(Boolean).join(', ')}` : ''}`).join('\n'),
    '',
    openNeeds.length ? `Open purchases already planned: ${openNeeds.map((n) => `${n.title} (${n.category})`).join('; ')}` : '',
    'Return status "error" only if no valid sets can be produced; otherwise status "done" and reason "".',
  ]
    .filter(Boolean)
    .join('\n');
}

interface CapsuleMatchReply {
  status: string;
  reason: string;
  sets: {
    capsuleId: string;
    ownedItemIds: string[];
    baseItemIds: string[];
    missing: { title: string; category: string; priority: string; why: string }[];
    note: string;
  }[];
  unmatchedItemIds: string[];
}

export function applyCapsuleMatch(db: DB, job: Job, reply: CapsuleMatchReply): string {
  const validCaps = new Map(fashionCapsules(db).filter((c) => !job.targetCapsuleIds?.length || job.targetCapsuleIds.includes(c.id)).map((c) => [c.id, c]));
  const itemById = new Map(matchableItems(db).map((i) => [i.id, i] as const));
  const drafts: CapsuleMatchDraft[] = [];
  const usedAnywhere = new Set<string>();

  for (const raw of reply.sets ?? []) {
    const cap = validCaps.get(raw.capsuleId);
    if (!cap || drafts.some((d) => d.capsuleId === raw.capsuleId)) continue;
    const limits = STARTER_CAPSULE_LIMITS;
    const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
    const ownedItemIds: string[] = [];
    for (const id of [...new Set(raw.ownedItemIds ?? [])]) {
      const item = itemById.get(id);
      if (!item) continue;
      const g = pieceGroup(item.category);
      if (counts[g] >= limits[g]) continue;
      counts[g] += 1;
      ownedItemIds.push(id);
      usedAnywhere.add(id);
    }
    const baseItemIds = [...new Set(raw.baseItemIds ?? [])]
      .filter((id) => ownedItemIds.includes(id))
      .slice(0, MAX_BASE_PIECES);

    const missing: CapsuleMatchDraft['missing'] = [];
    for (const m of (raw.missing ?? []).slice(0, 4)) {
      const title = clip(m.title, 100);
      const category = m.category as Category;
      if (!title || !CATEGORIES.includes(category)) continue;
      const g = pieceGroup(category);
      if (counts[g] >= limits[g]) continue;
      if (missing.some((x) => x.category === category && sameTitle(x.title, title))) continue;
      counts[g] += 1;
      missing.push({
        id: newId('CM'),
        title,
        category,
        priority: m.priority === 'optional' ? 'optional' : 'core',
        why: clip(m.why, 220),
        selected: true,
      });
    }
    drafts.push({
      capsuleId: raw.capsuleId,
      ownedItemIds,
      baseItemIds,
      missing,
      ...(clip(raw.note, 260) ? { note: clip(raw.note, 260) } : {}),
    });
  }

  const unmatchedItemIds = [...itemById.keys()].filter((id) => !usedAnywhere.has(id));
  db.onboarding ??= {};
  db.onboarding.matchDrafts = drafts;
  db.onboarding.unmatchedItemIds = unmatchedItemIds;
  db.onboarding.step = Math.max(db.onboarding.step ?? 4, 4) as 1 | 2 | 3 | 4 | 5;
  return drafts.length ? `Підготовлено наборів: ${drafts.length}` : 'Не вдалося зібрати набори капсул';
}

export interface ApprovedSetInput {
  capsuleId: string;
  ownedItemIds: string[];
  baseItemIds?: string[];
  missing?: { title: string; category: Category; priority?: 'core' | 'optional'; why?: string }[];
}

/** Commits human-reviewed closed sets onto capsules and creates/reuses approved shopping Needs. */
export function approveSets(db: DB, sets: ApprovedSetInput[]): { capsules: number; needsCreated: number; needIds: string[] } {
  if (!Array.isArray(sets) || !sets.length) throw new HttpError(400, 'Немає наборів для затвердження');
  const at = now();
  let capsules = 0;
  let needsCreated = 0;
  const needIds: string[] = [];

  for (const s of sets) {
    const capsule = db.capsules.find((c) => c.id === s.capsuleId);
    if (!capsule || capsule.redirectCapsuleIds) throw new HttpError(404, 'Капсулу не знайдено');
    const pieces: SlotRef[] = [];
    const seen = new Set<string>();
    // The starter size, as in the proposal: whatever exceeds it is left out, never saved half-valid.
    const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
    for (const id of s.ownedItemIds ?? []) {
      const item = db.items.find((i) => i.id === id && i.status !== 'inactive' && !i.mergedInto);
      if (!item) continue;
      const ref: SlotRef = { kind: 'item', id: item.id };
      const g = pieceGroup(item.category);
      if (!seen.has(pieceKey(ref)) && counts[g] < STARTER_CAPSULE_LIMITS[g]) {
        seen.add(pieceKey(ref));
        counts[g] += 1;
        pieces.push(ref);
      }
    }
    for (const m of s.missing ?? []) {
      const title = clip(m.title, 120);
      if (!title || !CATEGORIES.includes(m.category)) continue;
      if (counts[pieceGroup(m.category)] >= STARTER_CAPSULE_LIMITS[pieceGroup(m.category)]) continue;
      let need = db.needs.find((n) => n.status === 'open' && n.category === m.category && sameTitle(n.title, title));
      if (!need) {
        need = {
          id: newId('N'),
          rev: 1,
          title,
          category: m.category,
          priority: m.priority === 'optional' ? 'optional' : 'core',
          description: '',
          why: clip(m.why, 240),
          fitCheck: '',
          status: 'open',
          origin: 'agent',
          forCapsule: capsule.id,
          createdAt: at,
          updatedAt: at,
        };
        db.needs.push(need);
        needsCreated += 1;
      }
      needIds.push(need.id);
      const ref: SlotRef = { kind: 'need', id: need.id };
      if (!seen.has(pieceKey(ref))) {
        seen.add(pieceKey(ref));
        counts[pieceGroup(m.category)] += 1;
        pieces.push(ref);
      }
    }
    const base: SlotRef[] = [...new Set(s.baseItemIds ?? [])]
      .filter((id) => seen.has(`item:${id}`))
      .slice(0, MAX_BASE_PIECES)
      .map((id) => ({ kind: 'item', id }));
    setCapsulePieces(db, capsule, pieces, base);
    capsule.rev += 1;
    capsule.updatedAt = at;
    capsules += 1;
  }

  db.onboarding ??= {};
  delete db.onboarding.matchDrafts;
  delete db.onboarding.unmatchedItemIds;
  db.onboarding.step = Math.max(db.onboarding.step ?? 4, 5) as 1 | 2 | 3 | 4 | 5;
  return { capsules, needsCreated, needIds: [...new Set(needIds)] };
}


// ── Step 4 (since 29.11): wardrobe-first capsules, then starter looks, try-ons and ratings ────────────────────

const missingSchema = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'category', 'priority', 'why'],
    properties: {
      title: str,
      category: { type: 'string', enum: [...CATEGORIES] },
      priority: { type: 'string', enum: ['core', 'optional'] },
      why: str,
    },
  },
} as const;

export const CAPSULE_BOOTSTRAP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'reason', 'capsules'],
  properties: {
    status: { type: 'string', enum: ['done', 'error'] },
    reason: str,
    capsules: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'season', 'periods', 'description', 'situations', 'ownedItemIds', 'baseItemIds', 'missing', 'note'],
        properties: {
          name: str,
          season: { type: 'string', enum: [...SEASONS] },
          periods: { type: 'array', items: { type: 'string', enum: [...PERIODS] } },
          description: str,
          situations: strArr,
          ownedItemIds: strArr,
          baseItemIds: strArr,
          missing: missingSchema,
          note: str,
        },
      },
    },
  },
} as const;

/** Proposals per request: at most three capsules, at most three purchases each. */
const MAX_BOOTSTRAP_CAPSULES = 3;
const MAX_FILLERS = 3;
/** Catalogue thumbnails attached to the proposal (enough for a 25-photo setup). */
export const BOOTSTRAP_THUMBS = 40;

const pendingKind = (db: DB, kind: Job['kind']) => db.jobs.some((j) => j.kind === kind && (j.state === 'queued' || j.state === 'running'));

/** Queues the wardrobe-first proposal: every confirmed piece, the fit, the season and an optional short style note. */
export function queueCapsuleBootstrap(db: DB, note?: string): Job {
  if (!matchableItems(db).length) throw new HttpError(400, 'Спершу додай речі в гардероб');
  if (pendingKind(db, 'capsule_bootstrap')) throw new HttpError(409, 'Капсули вже підбираються — зачекай на результат');
  const clean = clip(note, 300);
  db.onboarding ??= {};
  if (clean) db.onboarding.bootstrapNote = clean;
  else delete db.onboarding.bootstrapNote;
  const job: Job = {
    id: newId('J'),
    kind: 'capsule_bootstrap',
    lookVersion: 0,
    snapshot: { lookName: 'Капсули з моїх речей', slots: [], basePhotoIds: [], basePhotoPaths: [] },
    instructions: clean,
    state: 'queued',
    origin: 'site',
    createdAt: now(),
  };
  db.jobs.push(job);
  return job;
}

const itemLine = (i: DB['items'][number]) =>
  `${i.id} | ${CATEGORY_UK[i.category]} (${i.category}) | ${i.title}${[i.color, i.brand, i.fit].filter(Boolean).length ? ` | ${[i.color, i.brand, i.fit].filter(Boolean).join(', ')}` : ''}`;

export function capsuleBootstrapPrompt(db: DB, job: Job, attached: string[]): string {
  const items = matchableItems(db);
  const existing = fashionCapsules(db).map((c) => c.name);
  const prefs = db.profile.preferences;
  const period = currentPeriod(new Date(), db.profile.hemisphere);
  const lang = replyLanguage(db);
  return [
    `You are the Capsula fashion stylist and wardrobe architect running unattended. Answer with JSON only (schema enforced). Write every text in ${lang}.`,
    focusLine(db),
    `Current weather period: ${PERIOD_LABEL[period]}${db.profile.location ? `, near ${db.profile.location}` : ''}.`,
    `Profile preferences — comfort: ${prefs.comfort || '—'}; materials: ${prefs.materials || '—'}; fit: ${prefs.fit || '—'}; branding: ${prefs.branding || '—'}.`,
    fitPromptBlock(db),
    job.instructions ? `The person's own short style note: "${job.instructions}"` : '',
    '',
    'Task: look at the person\'s OWN wardrobe below and propose 2 to 3 DISTINCT fashion capsules built around the pieces they actually own.',
    'Strict Capsula rules:',
    '- Each capsule is ONE distinct fashion style (silhouette, colour palette, materials, mood) — never a season ("Summer"), a ranking ("Best") or a dump of random clothes. The capsules must clearly differ from each other.',
    '- Use clear, modern, refined style names (e.g. Smart Casual, Coastal Linen, Quiet City, Studio Minimal, Weekend Outdoor).',
    `- Each capsule is a COMPACT CLOSED SET: up to ${STARTER_CAPSULE_LIMITS.garments} garments, ${STARTER_CAPSULE_LIMITS.shoes} pairs of shoes and ${STARTER_CAPSULE_LIMITS.accessories} accessories, counting ownedItemIds and missing purchases together, where almost every top pairs with every bottom.`,
    '- ownedItemIds: the owned item ids from the list below that belong to the style. A truly versatile basic may be shared by 2 capsules; leave out pieces that fit none.',
    `- baseItemIds: 1 to ${MAX_BASE_PIECES} anchor ids from that capsule's ownedItemIds that hold the style together.`,
    `- missing: 1 to ${MAX_FILLERS} high-leverage pieces to BUY that fit the remaining capacity and multiply the valid outfits most (formula: (tops × bottoms + dresses) × (layers + 1) × shoes). Never propose something the person already owns.`,
    `- description: 2–3 concise sentences in ${lang} — the style idea, the neutral + accent palette, the key fabrics.`,
    '- periods: 1 to 5 weather periods from the enum where the capsule is worn; season: the matching overall season (warm | transitional | cold | all).',
    '- situations: 2–3 short situations (≤ 22 chars each).',
    `- note: one concise sentence in ${lang} on why this capsule works with these pieces and what the purchases unlock.`,
    existing.length ? `Already in this wardrobe (do NOT repeat these names): ${existing.join(', ')}.` : '',
    attached.length ? `Catalogue thumbnails of ${attached.length} owned items are attached (named by item id) for colour and silhouette reference.` : '',
    '',
    'Owned wardrobe items (id | category | title | details):',
    items.map(itemLine).join('\n'),
    '',
    'Return status "error" only if no capsule can be built; otherwise status "done" and reason "".',
  ]
    .filter(Boolean)
    .join('\n');
}

interface MissingReply { title: string; category: string; priority: string; why: string }
interface CapsuleBootstrapReply {
  status: string;
  reason: string;
  capsules: { name: string; season: string; periods: string[]; description: string; situations: string[]; ownedItemIds: string[]; baseItemIds: string[]; missing: MissingReply[]; note: string }[];
}

/** Owned pieces and purchases within the starter size: the closed set's own rules, applied to a proposal. */
function closedSet(db: DB, owned: string[], missing: MissingReply[]) {
  const itemById = new Map(matchableItems(db).map((i) => [i.id, i] as const));
  const limits = STARTER_CAPSULE_LIMITS;
  const counts: Record<PieceGroup, number> = { garments: 0, shoes: 0, accessories: 0 };
  const ownedItemIds: string[] = [];
  for (const id of [...new Set(owned ?? [])]) {
    const item = itemById.get(id);
    if (!item) continue;
    const g = pieceGroup(item.category);
    if (counts[g] >= limits[g]) continue;
    counts[g] += 1;
    ownedItemIds.push(id);
  }
  const fillers: CapsuleMatchDraft['missing'] = [];
  for (const m of (missing ?? []).slice(0, MAX_FILLERS + 1)) {
    if (fillers.length >= MAX_FILLERS) break;
    const title = clip(m?.title, 100);
    const category = m?.category as Category;
    if (!title || !CATEGORIES.includes(category)) continue;
    const g = pieceGroup(category);
    if (counts[g] >= limits[g]) continue;
    if (fillers.some((x) => x.category === category && sameTitle(x.title, title))) continue;
    if (ownedItemIds.some((id) => itemById.get(id)!.category === category && sameTitle(itemById.get(id)!.title, title))) continue;
    counts[g] += 1;
    fillers.push({ id: newId('CM'), title, category, priority: m.priority === 'optional' ? 'optional' : 'core', why: clip(m.why, 220), selected: true });
  }
  return { ownedItemIds, fillers };
}

export function applyCapsuleBootstrap(db: DB, _job: Job, reply: CapsuleBootstrapReply): string {
  const taken = new Set(fashionCapsules(db).map((c) => c.name.toLowerCase()));
  const drafts: BootstrapCapsuleDraft[] = [];
  for (const raw of reply.capsules ?? []) {
    if (drafts.length >= MAX_BOOTSTRAP_CAPSULES) break;
    const name = clip(raw?.name, 80);
    if (!name || taken.has(name.toLowerCase())) continue;
    const { ownedItemIds, fillers } = closedSet(db, raw.ownedItemIds, raw.missing);
    if (!ownedItemIds.length) continue;
    taken.add(name.toLowerCase());
    const season: Season = SEASONS.includes(raw.season as Season) ? (raw.season as Season) : 'all';
    const periods = [...new Set((raw.periods ?? []).filter((p): p is Period => PERIODS.includes(p as Period)))];
    const note = clip(raw.note, 260);
    drafts.push({
      id: newId('CB'),
      name,
      season,
      periods: periods.length ? periods : [currentPeriod(new Date(), db.profile.hemisphere)],
      description: clip(raw.description, 600),
      situations: (raw.situations ?? []).map((x) => clip(x, 40)).filter(Boolean).slice(0, 4),
      ownedItemIds,
      baseItemIds: [...new Set(raw.baseItemIds ?? [])].filter((id) => ownedItemIds.includes(id)).slice(0, MAX_BASE_PIECES),
      missing: fillers,
      ...(note ? { note } : {}),
      selected: true,
    });
  }
  db.onboarding ??= {};
  db.onboarding.bootstrapDrafts = drafts;
  db.onboarding.step = 4;
  return drafts.length ? `Запропоновано капсул: ${drafts.length}` : 'Не вдалося підібрати капсули з цих речей';
}

export interface BootstrapApproval {
  name: string;
  season?: string;
  periods?: string[];
  description?: string;
  situations?: string[];
  ownedItemIds?: string[];
  baseItemIds?: string[];
  /** The purchases to keep (a draft's unselected ones are left out by the client or by `selected: false`). */
  missing?: { title: string; category: Category; priority?: 'core' | 'optional'; why?: string; selected?: boolean }[];
}

/** The purchase a capsule plans: an open one with the same title is reused, otherwise it is created. */
function plannedNeed(db: DB, capsule: Capsule, m: { title: string; category: Category; priority?: string; why?: string }, at: string): { need: Need; created: boolean } | null {
  const title = clip(m.title, 120);
  if (!title || !CATEGORIES.includes(m.category)) return null;
  const open = db.needs.find((n) => n.status === 'open' && n.category === m.category && sameTitle(n.title, title));
  if (open) return { need: open, created: false };
  const need: Need = {
    id: newId('N'),
    rev: 1,
    title,
    category: m.category,
    priority: m.priority === 'optional' ? 'optional' : 'core',
    description: '',
    why: clip(m.why, 240),
    fitCheck: '',
    status: 'open',
    origin: 'agent',
    forCapsule: capsule.id,
    createdAt: at,
    updatedAt: at,
  };
  db.needs.push(need);
  return { need, created: true };
}

/**
 * «Затвердити капсули»: the approved capsules with their closed sets and purchases, all in one write, then the
 * starter activation is queued. Returns the capsules and the purchases (whose pictures the caller queues).
 */
export function approveBootstrapCapsules(db: DB, input: BootstrapApproval[]): { capsuleIds: string[]; needIds: string[]; needsCreated: number; job: Job } {
  const list = (Array.isArray(input) ? input : []).filter((c) => c && typeof c === 'object' && clip(c.name, 80)).slice(0, MAX_BOOTSTRAP_CAPSULES);
  if (!db.onboarding?.bootstrapDrafts?.length) throw new HttpError(400, 'Спершу запропонуй капсули з гардероба');
  if (!list.length) throw new HttpError(400, 'Вибери хоча б одну капсулу');
  if (pendingKind(db, 'starter_looks')) throw new HttpError(409, 'Перші образи вже складаються — зачекай на результат');
  const at = now();
  const capsuleIds: string[] = [];
  const needIds: string[] = [];
  let needsCreated = 0;
  const names = new Set<string>();
  for (const raw of list) {
    const name = clip(raw.name, 80);
    if (names.has(name.toLowerCase())) throw new HttpError(409, `Дві капсули з назвою «${name}»`);
    names.add(name.toLowerCase());
    const season: Season = SEASONS.includes(raw.season as Season) ? (raw.season as Season) : 'all';
    const periods = [...new Set((raw.periods ?? []).filter((p): p is Period => PERIODS.includes(p as Period)))];
    // A capsule of the same name is updated (a second approval), never doubled.
    let capsule = fashionCapsules(db).find((c) => c.name.toLowerCase() === name.toLowerCase());
    if (!capsule) {
      capsule = { id: newId('C'), rev: 1, kind: 'capsule', name, season, description: '', situations: [], favorite: false, lookIds: [], origin: 'agent', createdAt: at, updatedAt: at };
      db.capsules.push(capsule);
    }
    capsule.season = season;
    if (periods.length) capsule.periods = periods;
    if (raw.description !== undefined) capsule.description = clip(raw.description, 1200);
    if (raw.situations !== undefined) capsule.situations = (raw.situations ?? []).map((x) => clip(x, 60)).filter(Boolean).slice(0, 6);
    const kept = (raw.missing ?? []).filter((m) => m && m.selected !== false);
    // The same closed-set limits as the proposal: whatever exceeds them is left out, never saved half-valid.
    const { ownedItemIds, fillers } = closedSet(db, raw.ownedItemIds ?? [], kept.map((m) => ({ title: m.title, category: m.category, priority: m.priority ?? 'core', why: m.why ?? '' })));
    if (!ownedItemIds.length && !fillers.length) throw new HttpError(400, `Капсула «${name}» без речей`);
    const pieces: SlotRef[] = ownedItemIds.map((id) => ({ kind: 'item', id }));
    for (const f of fillers) {
      const planned = plannedNeed(db, capsule, f, at);
      if (!planned) continue;
      if (planned.created) needsCreated += 1;
      needIds.push(planned.need.id);
      if (!pieces.some((r) => r.kind === 'need' && r.id === planned.need.id)) pieces.push({ kind: 'need', id: planned.need.id });
    }
    const base: SlotRef[] = [...new Set(raw.baseItemIds ?? [])].filter((id) => ownedItemIds.includes(id)).slice(0, MAX_BASE_PIECES).map((id) => ({ kind: 'item', id }));
    setCapsulePieces(db, capsule, pieces, base);
    capsule.rev += 1;
    capsule.updatedAt = at;
    capsuleIds.push(capsule.id);
  }
  db.onboarding ??= {};
  delete db.onboarding.bootstrapDrafts;
  db.onboarding.step = 4;
  db.onboarding.starterActivatedAt = at;
  db.onboarding.starterCapsuleIds = capsuleIds;
  const job = queueStarterLooks(db, capsuleIds);
  return { capsuleIds, needIds: [...new Set(needIds)], needsCreated, job };
}

/** Queues the starter activation for approved capsules: first looks, then their try-ons and ratings. */
export function queueStarterLooks(db: DB, capsuleIds: string[]): Job {
  const job: Job = {
    id: newId('J'),
    kind: 'starter_looks',
    lookVersion: 0,
    targetCapsuleIds: [...new Set(capsuleIds)],
    snapshot: { lookName: 'Перші образи', slots: [], basePhotoIds: [], basePhotoPaths: [] },
    instructions: '',
    state: 'queued',
    origin: 'site',
    createdAt: now(),
  };
  job.starter = true;
  db.jobs.push(job);
  return job;
}

export const STARTER_LOOKS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'reason', 'looks'],
  properties: {
    status: { type: 'string', enum: ['done', 'error'] },
    reason: str,
    looks: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['capsuleId', 'name', 'why', 'pieceIds'],
        properties: { capsuleId: str, name: str, why: str, pieceIds: strArr },
      },
    },
  },
} as const;

/** Where a piece is worn in a look. */
const SLOT_OF: Record<Category, SlotKey> = { outerwear: 'layer', knitwear: 'top', shirts: 'top', tees: 'top', dresses: 'top', trousers: 'bottom', shorts: 'bottom', skirts: 'bottom', shoes: 'shoes', accessories: 'accessories' };
/** Proposed looks a capsule may receive at once (2–3 looks, plus a one-piece variant). */
const STARTER_PER_CAPSULE = 4;
/** Starter try-ons: at most six, spread over the approved capsules. */
export const MAX_STARTER_TRYONS = 6;

const starterCapsules = (db: DB, job: Job) =>
  (job.targetCapsuleIds ?? []).map((id) => db.capsules.find((c) => c.id === id && !c.redirectCapsuleIds && c.pieces?.length)).filter((c): c is Capsule => Boolean(c));

const pieceLine = (db: DB, r: SlotRef) => {
  if (r.kind === 'item') {
    const i = db.items.find((x) => x.id === r.id);
    return i ? `${i.id} | ${i.category} | ${i.title}${i.color ? ` (${i.color})` : ''} | owned` : '';
  }
  const n = db.needs.find((x) => x.id === r.id);
  return n ? `${n.id} | ${n.category} | ${n.title} | TO BUY` : '';
};

export function starterLooksPrompt(db: DB, job: Job, attached: string[] = []): string {
  const lang = replyLanguage(db);
  const caps = starterCapsules(db, job);
  return [
    `You are the Capsula fashion stylist running unattended. Answer with JSON only (schema enforced). Write every text in ${lang}.`,
    focusLine(db),
    fitPromptBlock(db),
    '',
    'Task: compose the FIRST looks for each capsule below, strictly from that capsule\'s closed set.',
    'Rules:',
    '- For every capsule propose 2 or 3 strong, clearly different looks; each look differs from the others of its capsule by at least 2 core pieces (accessories do not count).',
    '- Where the set has pieces TO BUY, at least one look of that capsule uses one of them.',
    '- Where the set has a second piece for the same slot, also add ONE variation per capsule that swaps exactly one core piece (top, layer, bottom or shoes) of one of its looks; it is shown as that look\'s variant.',
    '- pieceIds: only ids listed under that capsule. A complete look has shoes plus either a dress or a top/outer layer with a bottom; at most one piece per slot except accessories.',
    `- name: a short evocative look name in ${lang}; why: one concise sentence in ${lang} on the occasion and why it works.`,
    attached.length ? `Catalogue thumbnails of ${attached.length} owned pieces are attached (named by item id).` : '',
    '',
    ...caps.flatMap((c) => [
      `Capsule ${c.id} | ${c.name} | ${(c.periods ?? []).map((p) => PERIOD_LABEL[p]).join(', ') || '—'} | ${c.description.replace(/\s+/g, ' ').slice(0, 300)}`,
      'Pieces (id | category | title | owned or TO BUY):',
      ...(c.pieces ?? []).map((r) => pieceLine(db, r)).filter(Boolean),
      '',
    ]),
    'Return status "error" only if no look can be built; otherwise status "done" and reason "".',
  ]
    .filter((x) => x !== '')
    .join('\n');
}

interface StarterLooksReply { status: string; reason: string; looks: { capsuleId: string; name: string; why: string; pieceIds: string[] }[] }

/** A proposal's pieces as slots, from the capsule's own set only; null when the look is not complete. */
function starterSlots(db: DB, capsule: Capsule, ids: string[]): Slots | null {
  const inSet = new Map((capsule.pieces ?? []).map((r) => [r.id, r] as const));
  const slots = emptySlots();
  for (const id of [...new Set(ids ?? [])]) {
    const ref = inSet.get(id);
    if (!ref) continue;
    const category = ref.kind === 'item' ? db.items.find((i) => i.id === id)?.category : db.needs.find((n) => n.id === id)?.category;
    if (!category) continue;
    const slot = SLOT_OF[category];
    if (slot !== 'accessories' && slots[slot].length) continue;
    slots[slot].push({ kind: ref.kind, id: ref.id });
  }
  const dress = slots.top.some((r) => (r.kind === 'item' ? db.items.find((i) => i.id === r.id)?.category : db.needs.find((n) => n.id === r.id)?.category) === 'dresses');
  return slots.shoes.length && (dress || ((slots.top.length || slots.layer.length) && slots.bottom.length)) ? slots : null;
}

export interface StarterOutcome { looks: Look[]; variants: LookVariant[]; tryonJobIds: string[]; adviceJobId?: string; note: string }

/**
 * Saves the starter looks through the closeness rules (the same composition is skipped, one core piece from a
 * visible look becomes its variant, the rest are looks), queues up to `maxTryons` try-ons spread over the capsules
 * (looks first) with `render`, and one advisor run so every piece, look and capsule gets its score.
 */
export function applyStarterLooks(db: DB, job: Job, reply: StarterLooksReply, maxTryons: number, render?: (db: DB, targets: TargetIn[]) => Job[], renderable?: (db: DB, slots: Slots) => boolean): StarterOutcome {
  const caps = starterCapsules(db, job);
  type StarterPick = { target: TargetIn; slots: Slots };
  const perCapsule = new Map<string, { mains: StarterPick[]; variants: StarterPick[] }>(caps.map((c) => [c.id, { mains: [], variants: [] }]));
  const looks: Look[] = [];
  const variants: LookVariant[] = [];
  const taken = new Map<string, number>();
  for (const raw of reply.looks ?? []) {
    const capsule = caps.find((c) => c.id === raw?.capsuleId);
    if (!capsule || (taken.get(capsule.id) ?? 0) >= STARTER_PER_CAPSULE) continue;
    const slots = starterSlots(db, capsule, raw.pieceIds);
    // The same outfit is never saved twice: not in this capsule, and not as a look or variant of another one.
    if (!slots || exactComposition(db, capsule.id, slots) || [...db.looks, ...(db.variants ?? [])].some((c) => sameComposition(db, c.slots, slots))) continue;
    const name = clip(raw.name, 120) || 'Образ';
    const why = clip(raw.why, 400);
    const parent = closeLook(db, capsule, slots);
    if (parent) {
      const variant = addVariant(db, parent, { name, note: why, slots, origin: 'agent', sourceNote: 'Перші образи' });
      variants.push(variant);
      perCapsule.get(capsule.id)!.variants.push({ target: targetOf(parent, variant), slots });
    } else {
      const at = now();
      const look: Look = { id: newId('L'), rev: 1, capsuleId: capsule.id, name, note: why || undefined, slots, version: 1, versions: [{ version: 1, slots, at }], favorite: false, origin: 'agent', sourceNote: 'Перші образи', createdAt: at, updatedAt: at };
      if (!look.note) delete look.note;
      db.looks.push(look);
      placeLook(db, look, capsule);
      looks.push(look);
      perCapsule.get(capsule.id)!.mains.push({ target: look.id, slots });
    }
    taken.set(capsule.id, (taken.get(capsule.id) ?? 0) + 1);
  }
  // Round robin over the capsules: EVERY capsule's main looks before ANY variant (so variants never starve another
  // capsule's main look), and within each group renderable compositions first (a failed filler waits at «needs_data»).
  const picked: TargetIn[] = [];
  const limit = Math.max(0, Math.min(MAX_STARTER_TRYONS, Math.floor(maxTryons)));
  const ready = (p: StarterPick) => !renderable || renderable(db, p.slots);
  for (const group of ['mains', 'variants'] as const) {
    for (const pass of [true, false]) {
      const queues = caps.map((c) => perCapsule.get(c.id)![group].filter((p) => ready(p) === pass));
      while (picked.length < limit && queues.some((q) => q.length)) {
        for (const q of queues) if (picked.length < limit && q.length) picked.push(q.shift()!.target);
      }
    }
  }
  const starterJobs = render && picked.length && !rendersPaused(db) ? render(db, picked).filter((j) => j.state === 'queued' || j.state === 'needs_data') : [];
  // The first try-ons and the rating are the setup's own (job.starter): they may still finish after an early exit.
  for (const j of starterJobs) j.starter = true;
  const tryonJobIds = starterJobs.map((j) => j.id);
  const advice = looks.length || variants.length ? queueAdvice(db, 'Перші образи') : null;
  const rating = advice ?? (looks.length || variants.length ? db.jobs.find((j) => j.kind === 'advise' && j.state === 'queued') : undefined);
  if (rating) rating.starter = true;
  db.onboarding ??= {};
  db.onboarding.starterActivatedAt ??= now();
  const note = looks.length || variants.length
    ? `Перших образів: ${looks.length}${variants.length ? `, варіантів: ${variants.length}` : ''}${tryonJobIds.length ? ` — примірки в черзі: ${tryonJobIds.length}` : ''}`
    : 'Не вдалося скласти перші образи з цих наборів';
  return { looks, variants, tryonJobIds, adviceJobId: advice?.id, note };
}
