// `--mode mock`: a deterministic stand-in for the OpenAI API. The real Capsula server runs unchanged with
// OPENAI_BASE_URL pointing here, so every request goes through the real engine client (openai-engine.ts), the real
// runner, prompts and schemas. Answers follow each schema exactly; images are real PNGs drawn with sharp from the
// references the server attaches (a packshot is the garment on a studio background, a try-on is the identity plus
// the garments), so every downstream check reads genuine files.
//
// The stub deliberately proposes BOTH separate looks (≥2 core pieces apart) and one-piece variants, plus filler
// purchases, so the Look vs LookVariant routing is exercised on every run.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { emptySlots, type Category, type DB, type Item, type Need, type SlotRef, type Slots } from '../../app/server/schema.ts';
import { ANALYZE_SCHEMA, INTAKE_SCHEMA, VISUAL_DEDUP_SCHEMA } from '../../app/server/analysis.ts';
import { FACE_CHECK_SCHEMA, GARMENT_BOUNDS_SCHEMA } from '../../app/server/garment-references.ts';
import { HEAD_BOUNDS_SCHEMA } from '../../app/server/identity-prep.ts';
import { FIT_ANALYSIS_SCHEMA } from '../../app/server/fit.ts';
import { CAPSULE_BOOTSTRAP_SCHEMA, CAPSULE_MATCH_SCHEMA, CAPSULE_PLAN_SCHEMA, STARTER_LOOKS_SCHEMA } from '../../app/server/onboarding.ts';
import { ADVISE_SCHEMA } from '../../app/server/advisor.ts';
import { DISCOVER_SCHEMA } from '../../app/server/discover.ts';
import { SHOP_SEARCH_SCHEMA, STORE_FIND_SCHEMA } from '../../app/server/shop-search.ts';
import { WEAR_REVIEW_SCHEMA } from '../../app/server/wear-review.ts';
import { BATCH_PLACE_SCHEMA } from '../../app/server/upload-batch.ts';
import { siteLooks } from '../../app/src/lib.ts';
import { fashionCapsules } from '../../app/src/capsule-pieces.ts';
import { alreadySeen } from '../../app/src/look-memory.ts';
import { sharp } from './deps.ts';
import type { GarmentSpec } from './randomizer.ts';

type Json = Record<string, unknown>;
export type MockKind = 'intake' | 'visual_dedup' | 'garment_bounds' | 'face_check' | 'head_bounds' | 'fit_analysis' | 'capsule_bootstrap' | 'starter_looks' | 'advise' | 'analyze' | 'discover' | 'capsule_plan' | 'capsule_match' | 'shopsearch' | 'storefind' | 'wearreview' | 'batch_place' | 'unknown';

const KNOWN: [MockKind, object][] = [
  ['intake', INTAKE_SCHEMA], ['visual_dedup', VISUAL_DEDUP_SCHEMA], ['garment_bounds', GARMENT_BOUNDS_SCHEMA], ['face_check', FACE_CHECK_SCHEMA],
  ['head_bounds', HEAD_BOUNDS_SCHEMA], ['fit_analysis', FIT_ANALYSIS_SCHEMA], ['capsule_bootstrap', CAPSULE_BOOTSTRAP_SCHEMA], ['starter_looks', STARTER_LOOKS_SCHEMA],
  ['advise', ADVISE_SCHEMA], ['analyze', ANALYZE_SCHEMA], ['discover', DISCOVER_SCHEMA], ['capsule_plan', CAPSULE_PLAN_SCHEMA], ['capsule_match', CAPSULE_MATCH_SCHEMA],
  ['shopsearch', SHOP_SEARCH_SCHEMA], ['storefind', STORE_FIND_SCHEMA], ['wearreview', WEAR_REVIEW_SCHEMA], ['batch_place', BATCH_PLACE_SCHEMA],
];
const SCHEMA_KIND = new Map(KNOWN.map(([k, s]) => [JSON.stringify(s), k] as const));
/** Which job a structured request belongs to, from its schema (the server sends the exact constant). */
export const schemaKind = (schema: unknown): MockKind => SCHEMA_KIND.get(JSON.stringify(schema)) ?? 'unknown';

/** A minimal answer that satisfies any JSON schema: first enum value, empty strings and arrays, false, 0. */
export function schemaDefault(schema: unknown): unknown {
  const s = (schema ?? {}) as { type?: string; enum?: unknown[]; properties?: Record<string, unknown>; required?: string[] };
  if (Array.isArray(s.enum) && s.enum.length) return s.enum.includes('done') ? 'done' : s.enum[0];
  switch (s.type) {
    case 'object': return Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, schemaDefault(v)]));
    case 'array': return [];
    case 'string': return '';
    case 'number': case 'integer': return 0;
    case 'boolean': return false;
    default: return null;
  }
}

const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
const hashInt = (text: string) => parseInt(createHash('sha1').update(text).digest('hex').slice(0, 8), 16);

const TOPS: Category[] = ['shirts', 'tees', 'knitwear', 'dresses'];
const BOTTOMS: Category[] = ['trousers', 'shorts', 'skirts'];
type Role = 'top' | 'layer' | 'bottom' | 'shoes' | 'accessories';
const roleOf = (c: Category | undefined): Role | null => (!c ? null : TOPS.includes(c) ? 'top' : c === 'outerwear' ? 'layer' : BOTTOMS.includes(c) ? 'bottom' : c === 'shoes' ? 'shoes' : c === 'accessories' ? 'accessories' : null);

const STYLES = [
  { name: 'Smart Casual', season: 'transitional', periods: ['spring', 'early-autumn'], description: 'Navy, sand and white: clean tailoring with soft knits.', situations: ['Офіс', 'Вечеря'] },
  { name: 'Mediterranean Casual', season: 'warm', periods: ['spring', 'summer'], description: 'Light layers, airy colours and relaxed silhouettes.', situations: ['Відпустка', 'Місто'] },
  { name: 'Outdoor Casual', season: 'cold', periods: ['late-autumn', 'winter'], description: 'Field jackets, sturdy shoes and earthy colours.', situations: ['Прогулянка', 'Вихідні'] },
];
/** Filler purchases per capsule and role: distinct titles (and colour families) so plannedNeed never merges them. */
const FILLERS: Record<'top' | 'bottom' | 'shoes' | 'layer', { title: string; category: Category }[]> = {
  top: [{ title: 'Кремова лляна сорочка', category: 'shirts' }, { title: 'Рожева футболка-поло', category: 'tees' }, { title: 'Зелений кардиган', category: 'knitwear' }],
  bottom: [{ title: 'Оливкові чиноси', category: 'trousers' }, { title: 'Білі лляні штани', category: 'trousers' }, { title: 'Коричневі вельветові штани', category: 'trousers' }],
  shoes: [{ title: 'Бордові лофери', category: 'shoes' }, { title: 'Сині замшеві кеди', category: 'shoes' }, { title: 'Червоні черевики', category: 'shoes' }],
  layer: [{ title: 'Темно-синій бомбер', category: 'outerwear' }, { title: 'Пісочний тренч', category: 'outerwear' }, { title: 'Сіра стьобана куртка', category: 'outerwear' }],
};

const FALLBACK_KINDS: { category: Category; word: string }[] = [
  { category: 'tees', word: 'футболка' }, { category: 'shirts', word: 'сорочка' }, { category: 'trousers', word: 'штани' },
  { category: 'shoes', word: 'кеди' }, { category: 'knitwear', word: 'светр' }, { category: 'outerwear', word: 'куртка' },
];
const FALLBACK_COLOURS = ['сірий', 'темно-синій', 'пісочний', 'оливковий', 'бордовий', 'білий', 'чорний', 'коричневий'];

export interface MockEngineOptions {
  /** The wardrobe the current request belongs to (read from disk), for answers that name ids. */
  readDb: () => DB | null;
  /** sha256 of a pool photo → what it shows (the synthetic dataset); other photos get a stable guess. */
  garments?: Map<string, GarmentSpec>;
}

export interface MockStats { json: Partial<Record<MockKind, number>>; images: { packshot: number; tryon: number }; errors: string[] }

/** The stub engine: answers by job kind, deterministic for the same wardrobe and inputs. */
export function createMockEngine(opts: MockEngineOptions) {
  const stats: MockStats = { json: {}, images: { packshot: 0, tryon: 0 }, errors: [] };
  let renders = 0;

  function intake(images: Buffer[]): Json {
    const buf = images[0];
    const known = buf ? opts.garments?.get(sha(buf)) : undefined;
    const spec: GarmentSpec = known ?? (() => {
      const h = buf ? hashInt(sha(buf)) : 0;
      const kind = FALLBACK_KINDS[h % FALLBACK_KINDS.length];
      const colour = FALLBACK_COLOURS[Math.floor(h / 7) % FALLBACK_COLOURS.length];
      return { title: `${colour[0].toUpperCase()}${colour.slice(1)} ${kind.word}`, category: kind.category, color: colour };
    })();
    return {
      status: 'done', reason: '', photoType: 'garments_only', singlePerson: false, baseSuitable: false, baseIssues: '',
      label: { itemId: '', brand: '', size: '', composition: '' },
      garments: [{ title: spec.title, category: spec.category, color: spec.color, notes: 'Синтетичне тестове фото.', duplicateOf: '', coversNeed: '', sport: false }],
    };
  }

  function bootstrap(db: DB | null): Json {
    const items = (db?.items ?? []).filter((i) => i.status === 'confirmed' && !i.mergedInto);
    const pool = items.length ? items : (db?.items ?? []).filter((i) => i.status !== 'inactive' && !i.mergedInto);
    const count = pool.length >= 6 ? 3 : 2;
    const byRole = (role: Role) => pool.filter((i) => roleOf(i.category) === role);
    const capsules = STYLES.slice(0, count).map((style, k) => {
      const rotate = <T>(list: T[]) => list.map((_, i) => list[(i + k) % list.length]);
      // Owned pieces in the capsule's own order; the server keeps 10 garments, 3 shoes and 3 accessories.
      const owned = [...rotate(byRole('top')), ...rotate(byRole('bottom')), ...rotate(byRole('layer')), ...rotate(byRole('shoes')).slice(0, 3), ...byRole('accessories').slice(0, 2)];
      const missing: { title: string; category: Category; priority: string; why: string }[] = [];
      for (const role of ['top', 'bottom', 'shoes'] as const) {
        const have = owned.filter((i) => roleOf(i.category) === role).length;
        for (let n = have; n < 2 && missing.length < 3; n++) missing.push({ ...FILLERS[role][(k + n) % 3], priority: 'core', why: 'Відкриває ще кілька поєднань.' });
      }
      if (!missing.length) missing.push({ ...FILLERS.layer[k % 3], priority: 'optional', why: 'Третій шар для прохолодних днів.' });
      return {
        ...style,
        ownedItemIds: owned.map((i) => i.id),
        baseItemIds: owned.slice(0, 2).map((i) => i.id),
        missing,
        note: 'Тестова капсула з синтетичних речей.',
      };
    });
    return { status: 'done', reason: '', capsules };
  }

  function starterLooks(db: DB | null, prompt: string): Json {
    const ids = [...prompt.matchAll(/^Capsule (\S+) \|/gm)].map((m) => m[1]);
    const looks: Json[] = [];
    // Outfits already proposed for an earlier capsule: each capsule gets its own (the server never saves a repeat).
    const taken = new Set<string>();
    const key = (pieces: string[]) => [...pieces].sort().join('|');
    const apart = (a: string[], b: string[]) => a.filter((id, i) => id !== b[i]).length;
    for (const [k, capsuleId] of ids.entries()) {
      const capsule = db?.capsules.find((c) => c.id === capsuleId);
      if (!capsule?.pieces?.length) continue;
      const category = (r: SlotRef): Category | undefined => (r.kind === 'item' ? db!.items.find((i: Item) => i.id === r.id)?.category : db!.needs.find((n: Need) => n.id === r.id)?.category);
      const role = (want: Role) => {
        const refs = capsule.pieces!.filter((r) => roleOf(category(r)) === want);
        const own = refs.filter((r) => r.kind === 'item');
        // Owned pieces rotated per capsule first, purchases after them.
        return [...own.map((_, i) => own[(i + k) % own.length]), ...refs.filter((r) => r.kind !== 'item')].map((r) => r.id);
      };
      const [T, B, S, A] = [role('top'), role('bottom'), role('shoes'), role('accessories')];
      if (!T.length || !B.length || !S.length) continue;
      const needIds = new Set(capsule.pieces.filter((r) => r.kind === 'need').map((r) => r.id));
      const combos = T.flatMap((t) => B.flatMap((b) => S.map((sh) => [t, b, sh])));
      const free = (c: string[]) => !taken.has(key(c));
      const first = combos.find(free);
      if (!first) continue;
      taken.add(key(first));
      // One core piece apart from the first look: the server must save it as that look's variant.
      const variant = T.filter((t) => t !== first[0]).map((t) => [t, first[1], first[2]]).find(free) ?? null;
      if (variant) taken.add(key(variant));
      // Two or three core pieces apart: a separate look, built with a purchase when the set has one.
      const others = combos.filter((c) => free(c) && apart(c, first) >= 2 && (!variant || apart(c, variant) >= 2));
      const second = others.find((c) => c.some((id) => needIds.has(id))) ?? others[0];
      if (second) taken.add(key(second));
      looks.push({ capsuleId, name: `Перший образ ${k + 1}`, why: 'Чисте поєднання на щодень.', pieceIds: first });
      if (variant) looks.push({ capsuleId, name: `Варіант ${k + 1}`, why: 'Та сама база з іншим верхом.', pieceIds: variant });
      if (second) looks.push({ capsuleId, name: `Другий образ ${k + 1}`, why: 'Інший низ і взуття для вечора.', pieceIds: second });
      // The first look again with an accessory (a variant: accessories never make a look new), or exactly again (skipped).
      looks.push({ capsuleId, name: `Повтор ${k + 1}`, why: 'Те саме з аксесуаром.', pieceIds: A[0] ? [...first, A[0]] : first });
    }
    return { status: 'done', reason: '', looks };
  }

  function discover(db: DB | null): Json {
    if (!db) return { status: 'done', reason: '', looks: [] };
    const owned = new Map(db.items.filter((i) => i.status !== 'inactive' && !i.mergedInto).map((i) => [i.id, i] as const));
    const caps = db.capsules.filter((c) => !c.redirectCapsuleIds && c.kind !== 'selection' && !c.disliked);
    const looks: Json[] = [];
    const fresh: Slots[] = [];
    for (const c of caps) {
      const allowed = c.pieces ? c.pieces.filter((r) => r.kind === 'item' && owned.has(r.id)).map((r) => owned.get(r.id)!) : [...owned.values()];
      const tops = allowed.filter((i) => roleOf(i.category) === 'top');
      const layers = allowed.filter((i) => roleOf(i.category) === 'layer');
      const bottoms = allowed.filter((i) => roleOf(i.category) === 'bottom');
      const shoes = allowed.filter((i) => roleOf(i.category) === 'shoes');
      const combos: { top: string[]; layer: string[]; bottom: string[]; shoes: string[] }[] = [];
      for (const b of bottoms) for (const s of shoes) for (const t of tops) {
        combos.push({ top: [t.id], layer: [], bottom: [b.id], shoes: [s.id] });
        for (const l of layers) combos.push({ top: [t.id], layer: [l.id], bottom: [b.id], shoes: [s.id] });
      }
      for (const combo of combos) {
        if (looks.length >= 3) break;
        const slots: Slots = {
          ...emptySlots(),
          top: combo.top.map((id) => ({ kind: 'item', id })),
          layer: combo.layer.map((id) => ({ kind: 'item', id })),
          bottom: combo.bottom.map((id) => ({ kind: 'item', id })),
          shoes: combo.shoes.map((id) => ({ kind: 'item', id })),
        };
        if (alreadySeen(db, slots, fresh)) continue;
        fresh.push(slots);
        looks.push({
          capsuleId: c.id,
          name: `Новий образ ${looks.length + 1}`,
          why: 'Свіже поєднання з наявних речей капсули.',
          top: combo.top,
          layer: combo.layer,
          bottom: combo.bottom,
          shoes: combo.shoes,
          accessories: [],
          buy: [],
        });
      }
    }
    return { status: 'done', reason: '', looks };
  }

  /** A photo burst's placement: every new piece into the first visible capsule, and one fresh look with it when one fits. */
  function batchPlace(db: DB | null): Json {
    const burst = db?.uploadBatches?.find((b) => b.status === 'processing' && b.placeJobId);
    if (!db || !burst) return { status: 'done', reason: '', items: [], looks: [] };
    const caps = fashionCapsules(db);
    const created = burst.createdItemIds.map((id) => db.items.find((i) => i.id === id)).filter((i): i is Item => Boolean(i && !i.mergedInto && i.status !== 'inactive'));
    const target = caps[0];
    const items = created.map((i) => ({ itemId: i.id, capsuleIds: target ? [target.id] : [], why: 'Тримає палітру капсули.', coverNeedId: '' }));
    const looks: Json[] = [];
    if (target) {
      const owned = db.items.filter((i) => i.status === 'confirmed' && !i.mergedInto);
      const pick = (role: string) => [...created, ...owned].find((i) => roleOf(i.category) === role);
      for (const fresh of created) {
        const parts = new Map<string, Item>([[roleOf(fresh.category) ?? 'other', fresh]]);
        for (const role of ['top', 'bottom', 'shoes']) if (!parts.has(role) && pick(role)) parts.set(role, pick(role)!);
        if (!parts.has('top') || !parts.has('bottom') || !parts.has('shoes')) continue;
        const slots: Slots = { ...emptySlots(), top: [{ kind: 'item', id: parts.get('top')!.id }], bottom: [{ kind: 'item', id: parts.get('bottom')!.id }], shoes: [{ kind: 'item', id: parts.get('shoes')!.id }] };
        if (alreadySeen(db, slots, [])) continue;
        looks.push({ capsuleId: target.id, name: 'Новий образ з фото', why: 'Нова річ у знайомому поєднанні.', pieceIds: [...parts.values()].map((i) => i.id) });
        break;
      }
    }
    return { status: 'done', reason: '', items, looks };
  }

  function advise(db: DB | null): Json {
    const items = (db?.items ?? []).filter((i) => i.status !== 'inactive' && !i.mergedInto);
    const looks = db ? siteLooks(db) : [];
    return {
      status: 'done', reason: '', newLooks: [], newCapsules: [], newNeeds: [], coveredNeeds: [],
      items: items.map((i) => ({ id: i.id, score: 6 + (hashInt(i.id) % 4), note: 'Добре поєднується з базою.', replace: '', replaceWith: '' })),
      looks: looks.map((l) => ({ id: l.id, score: 7 + (hashInt(l.id) % 3), weakItem: '', swapTo: '', why: 'Цілісний образ.' })),
    };
  }

  function bounds(prompt: string): Json {
    const crops = [...prompt.matchAll(/^(\d+)\. .* — photos ([\d, ]+)\./gm)].map((m) => ({
      slot: Number(m[1]), image: Number(m[2].split(',')[0].trim()), x: 0.03, y: 0.03, width: 0.94, height: 0.94,
    }));
    return { crops };
  }

  // Held kinds: the next request of that kind waits until the test releases it (a job held open on purpose).
  const holds = new Map<MockKind, { started: boolean; promise: Promise<void>; release: () => void }>();
  return {
    label: 'mock-text',
    imageLabel: 'mock-image',
    stats,
    /** Holds the next structured request of `kind` open; returns release() and whether the held request has arrived. */
    hold(kind: MockKind): { release: () => void; arrived: () => boolean } {
      let release!: () => void;
      const promise = new Promise<void>((r) => { release = r; });
      const entry = { started: false, promise, release: () => { holds.delete(kind); release(); } };
      holds.set(kind, entry);
      return { release: entry.release, arrived: () => entry.started };
    },
    /** Waits while a hold on `kind` is open (the HTTP handler calls it before answering). */
    async gate(kind: MockKind): Promise<void> {
      const entry = holds.get(kind);
      if (!entry) return;
      entry.started = true;
      await entry.promise;
    },
    /** A structured answer for `schema`. */
    answer(schema: unknown, prompt: string, images: Buffer[]): Json {
      const kind = schemaKind(schema);
      stats.json[kind] = (stats.json[kind] ?? 0) + 1;
      const db = (() => {
        try {
          return opts.readDb();
        } catch {
          return null;
        }
      })();
      switch (kind) {
        case 'intake': return intake(images);
        case 'visual_dedup': return { matches: [] };
        case 'garment_bounds': return bounds(prompt);
        case 'face_check': return { faces: images.map(() => false) };
        case 'head_bounds': return { hasPerson: true, headBottom: 0.22, fullBody: true };
        case 'fit_analysis': {
          const cuts = [...FIT_ANALYSIS_SCHEMA.properties.preferred.items.enum];
          return { status: 'done', reason: '', preferred: cuts.slice(0, 2), avoid: cuts.slice(-1), bodySummary: 'Збалансовані пропорції.' };
        }
        case 'capsule_bootstrap': return bootstrap(db);
        case 'starter_looks': return starterLooks(db, prompt);
        case 'advise': return advise(db);
        case 'discover': return discover(db);
        case 'batch_place': return batchPlace(db);
        default: return schemaDefault(schema) as Json;
      }
    },
    /** One PNG: a packshot (the garment on a studio background, or a concept drawn from the prompt) or a try-on. */
    async render(prompt: string, images: Buffer[], packshot: boolean): Promise<Buffer> {
      renders += 1;
      const tint = hashInt(`${prompt}:${renders}`);
      if (packshot) {
        stats.images.packshot += 1;
        const canvas = sharp({ create: { width: 1024, height: 1024, channels: 3, background: { r: 246, g: 245, b: 242 } } });
        if (images[0]) {
          const garment = await sharp(images[0]).rotate().resize(820, 820, { fit: 'contain', background: { r: 246, g: 245, b: 242 } }).modulate({ brightness: 1 + ((tint % 7) - 3) / 100 }).png().toBuffer();
          return canvas.composite([{ input: garment, left: 102, top: 102 }]).png().toBuffer();
        }
        const hue = tint % 360;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect x="262" y="180" width="500" height="660" rx="60" fill="hsl(${hue},38%,42%)"/><rect x="262" y="180" width="500" height="80" rx="30" fill="hsl(${hue},30%,30%)"/></svg>`;
        return canvas.composite([{ input: Buffer.from(svg) }]).png().toBuffer();
      }
      stats.images.tryon += 1;
      const layers: { input: Buffer; left: number; top: number }[] = [];
      if (images[0]) layers.push({ input: await sharp(images[0]).rotate().resize(520, 620, { fit: 'cover' }).png().toBuffer(), left: 252, top: 60 });
      const garments = images.slice(1, 7);
      for (const [i, g] of garments.entries()) {
        layers.push({ input: await sharp(g).rotate().resize(300, 360, { fit: 'contain', background: { r: 236, g: 235, b: 231 } }).png().toBuffer(), left: 80 + (i % 3) * 300, top: 740 + Math.floor(i / 3) * 380 });
      }
      return sharp({ create: { width: 1024, height: 1536, channels: 3, background: { r: 236, g: 235, b: 231 } } }).composite(layers).png().toBuffer();
    },
  };
}
export type MockEngine = ReturnType<typeof createMockEngine>;

/** The known English worker note the mock portrait returns; the browser must never see it. */
export const MOCK_PORTRAIT_NOTE = 'Visible deviations: exact facial fidelity remains unverified; hair appears slightly fuller.';

const readBody = (req: http.IncomingMessage) => new Promise<Buffer>((resolve, reject) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
  req.on('error', reject);
});

const fromDataUrl = (url: string) => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

/**
 * The fake OpenAI endpoints the real engine calls: POST /v1/responses (structured JSON), /v1/images/edits
 * (multipart with reference images) and /v1/images/generations. Listens on loopback only.
 */
export async function startMockOpenAI(engine: MockEngine): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void (async () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      try {
        const body = await readBody(req);
        const url = req.url ?? '';
        if (req.method === 'POST' && url.endsWith('/responses')) {
          const data = JSON.parse(body.toString('utf8')) as { input: { content: { type: string; text?: string; image_url?: string }[] }[]; text: { format: { schema: unknown } } };
          const content = data.input?.[0]?.content ?? [];
          const prompt = content.filter((c) => c.type === 'input_text').map((c) => c.text ?? '').join('\n');
          const images = content.filter((c) => c.type === 'input_image' && c.image_url).map((c) => fromDataUrl(c.image_url!));
          await engine.gate(schemaKind(data.text?.format?.schema));
          const reply = engine.answer(data.text?.format?.schema, prompt, images);
          return send(200, { output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(reply) }] }], usage: { input_tokens: 400 + images.length * 200, output_tokens: 120 } });
        }
        if (req.method === 'POST' && (url.endsWith('/images/edits') || url.endsWith('/images/generations'))) {
          let prompt = '';
          let size = '1024x1024';
          const images: Buffer[] = [];
          if (url.endsWith('/images/edits')) {
            const form = await new Response(new Uint8Array(body), { headers: { 'content-type': String(req.headers['content-type'] ?? '') } }).formData();
            prompt = String(form.get('prompt') ?? '');
            size = String(form.get('size') ?? size);
            for (const f of form.getAll('image[]')) if (typeof f !== 'string') images.push(Buffer.from(await f.arrayBuffer()));
          } else {
            const data = JSON.parse(body.toString('utf8')) as { prompt?: string; size?: string };
            prompt = data.prompt ?? '';
            size = data.size ?? size;
          }
          const png = await engine.render(prompt, images, size === '1024x1024');
          // A worker note in English (as a real portrait model may add): it must stay server-side and never reach
          // the «Це я?» review (state view strips it; the E2E Step 1 check proves it).
          const portrait = /studio portrait/i.test(prompt) && size !== '1024x1024';
          return send(200, { data: [{ b64_json: png.toString('base64'), ...(portrait ? { revised_prompt: MOCK_PORTRAIT_NOTE } : {}) }], usage: { input_tokens: 600, output_tokens: 1200 } });
        }
        send(404, { error: { message: `mock: no route ${req.method} ${url}` } });
      } catch (e) {
        engine.stats.errors.push(String((e as Error)?.stack ?? e));
        send(500, { error: { message: `mock: ${(e as Error).message}` } });
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

/** Reads one account's wardrobe file as the server last saved it. */
export function readTenantDb(dataDir: string, userId: string): DB {
  const file = path.join(dataDir, 'users', userId, 'db.json');
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as DB;
    } catch (e) {
      if (attempt >= 5) throw e;
    }
  }
}
