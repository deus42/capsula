// The E2E agent's seeded randomizer: a deterministic PRNG, persona datasets from `.local/e2e-datasets/<person>/`,
// and the split of each photo pool into Batch 1 (the from-zero setup) and Batch 2 (the incremental upload after
// `pro`), with one Batch 1 photo repeated in Batch 2 to check upload deduplication end to end. The same seed always
// gives the same split and order; a fresh seed gives a different one, so no prompt or flow overfits one photo order.
//
// Also: a synthetic dataset (made-up garments drawn with sharp) for `--mode mock` and tests, so neither ever needs
// a real personal photo.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { sharp } from './deps.ts';

export type Focus = 'men' | 'women' | 'mixed';

/** What the mock engine answers for a garment photo of the synthetic dataset (keyed by pool file name). */
export interface GarmentSpec { title: string; category: string; color: string }

export interface DatasetManifest {
  id: string;
  focus?: Focus;
  /** Paths relative to the person's folder; default: `identity/face.*` and `identity/body.*`. */
  face?: string;
  body?: string;
  batch1Count?: number;
  batch2Count?: number;
  /** Optional randomized Batch 1 / Batch 2 size ranges (default 10–15 and 5–10). */
  batch1Range?: [number, number];
  batch2Range?: [number, number];
  /** A short style preference typed into Step 4. */
  styleNote?: string;
  /** Pool file name → a group (e.g. its category); Batch 1 then takes the groups in turn for garment diversity. */
  tags?: Record<string, string>;
  /** Pool file names left out of every run (blurry, private, noisy). */
  exclude?: string[];
  /** Synthetic dataset only: what each pool photo shows. */
  garments?: Record<string, GarmentSpec>;
}

export interface Dataset {
  id: string;
  dir: string;
  focus: Focus;
  facePath: string;
  bodyPath: string;
  /** Absolute paths, sorted by name. */
  pool: string[];
  manifest: DatasetManifest;
}

export interface PhotoPick {
  /** Absolute path. */
  file: string;
  /** File name inside `pool/`. */
  name: string;
  tag?: string;
  /** Set on the intentional repeat in Batch 2: the Batch 1 file name it repeats. */
  duplicateOf?: string;
}

export interface PersonaPlan {
  seed: number;
  personId: string;
  focus: Focus;
  facePath: string;
  bodyPath: string;
  batch1: PhotoPick[];
  batch2: PhotoPick[];
  intentionalDuplicate: PhotoPick | null;
  /** A photo staged in Step 2 and removed again before approval (null when the pool has none left). */
  stagedExtra: PhotoPick | null;
  styleNote: string;
}

export interface PlanOptions {
  batch1Count?: number;
  batch2Count?: number;
  /** Inclusive range for a random Batch 1 size when no count is set (default 10–15). */
  batch1Range?: [number, number];
  /** Inclusive range for a random Batch 2 size when no count is set (default 5–10). */
  batch2Range?: [number, number];
  /** Repeat one Batch 1 photo in Batch 2 (default true). */
  duplicate?: boolean;
}

export const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.heic'];
const isImage = (name: string) => IMAGE_EXTENSIONS.includes(path.extname(name).toLowerCase());

/** mulberry32: a small, fast, deterministic 32-bit PRNG; returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fisher–Yates on a copy. */
export function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const randInt = (rng: () => number, lo: number, hi: number) => lo + Math.floor(rng() * (hi - lo + 1));
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** A fresh seed for a run (recorded in the report so the run can be replayed with `--seed`). */
export const freshSeed = () => (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0;

/** `identity/<stem>.*`, or null. */
function findIdentity(dir: string, stem: string): string | null {
  const idDir = path.join(dir, 'identity');
  if (!fs.existsSync(idDir)) return null;
  const hit = fs.readdirSync(idDir).sort().find((f) => isImage(f) && path.parse(f).name.toLowerCase() === stem);
  return hit ? path.join(idDir, hit) : null;
}

/** One persona folder: optional manifest.json, identity/face.* and identity/body.*, and pool/* photos. */
export function loadDataset(dir: string): Dataset {
  const abs = path.resolve(dir);
  const manifestFile = path.join(abs, 'manifest.json');
  const manifest: DatasetManifest = fs.existsSync(manifestFile)
    ? { id: path.basename(abs), ...(JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as Partial<DatasetManifest>) }
    : { id: path.basename(abs) };
  const facePath = manifest.face ? path.resolve(abs, manifest.face) : findIdentity(abs, 'face');
  const bodyPath = manifest.body ? path.resolve(abs, manifest.body) : findIdentity(abs, 'body');
  if (!facePath || !fs.existsSync(facePath)) throw new Error(`${manifest.id}: no face photo (identity/face.* or manifest.face)`);
  if (!bodyPath || !fs.existsSync(bodyPath)) throw new Error(`${manifest.id}: no full-body photo (identity/body.* or manifest.body)`);
  const poolDir = path.join(abs, 'pool');
  const excluded = new Set(manifest.exclude ?? []);
  const pool = fs.existsSync(poolDir)
    ? fs.readdirSync(poolDir).filter((f) => isImage(f) && !excluded.has(f)).sort().map((f) => path.join(poolDir, f))
    : [];
  if (!pool.length) throw new Error(`${manifest.id}: pool/ has no photos`);
  const focus: Focus = manifest.focus === 'women' || manifest.focus === 'mixed' ? manifest.focus : 'men';
  return { id: manifest.id, dir: abs, focus, facePath, bodyPath, pool, manifest };
}

/** Every persona folder under `root` (each with a pool/), sorted by name. */
export function listDatasets(root: string): Dataset[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(root, d.name, 'pool')))
    .map((d) => d.name)
    .sort()
    .map((name) => loadDataset(path.join(root, name)));
}

/**
 * The run's photos: Batch 1 (default 10–15, never the whole pool so Batch 2 keeps at least one), a disjoint
 * Batch 2 (default 5–10 from the rest), both shuffled, plus one Batch 1 photo repeated in Batch 2 (`duplicateOf`).
 * With tags for most of the pool, Batch 1 takes the groups in turn so every kind of garment is represented.
 */
export function planPersonaRun(dataset: Dataset, seed: number, opts: PlanOptions = {}): PersonaPlan {
  const rng = mulberry32(seed);
  const tags = dataset.manifest.tags ?? {};
  const pick = (file: string): PhotoPick => {
    const name = path.basename(file);
    return tags[name] ? { file, name, tag: tags[name] } : { file, name };
  };
  const pool = dataset.pool.map(pick);
  const n = pool.length;
  const [b1lo, b1hi] = opts.batch1Range ?? dataset.manifest.batch1Range ?? [10, 15];
  const [b2lo, b2hi] = opts.batch2Range ?? dataset.manifest.batch2Range ?? [5, 10];
  const wanted1 = opts.batch1Count ?? dataset.manifest.batch1Count ?? randInt(rng, b1lo, b1hi);
  const count1 = clamp(wanted1, 1, Math.max(1, n - 1));
  const tagged = pool.filter((p) => p.tag).length;
  let first: PhotoPick[];
  if (tagged * 2 >= n) {
    // Round robin over the groups (each group and the group order shuffled), so Batch 1 is diverse.
    const groups = new Map<string, PhotoPick[]>();
    for (const p of pool) groups.set(p.tag ?? '', [...(groups.get(p.tag ?? '') ?? []), p]);
    const queues = shuffle([...groups.keys()].sort(), rng).map((k) => shuffle(groups.get(k)!, rng));
    first = [];
    while (first.length < count1 && queues.some((q) => q.length)) {
      for (const q of queues) if (first.length < count1 && q.length) first.push(q.shift()!);
    }
  } else {
    first = shuffle(pool, rng).slice(0, count1);
  }
  const batch1 = shuffle(first, rng);
  const taken = new Set(batch1.map((p) => p.name));
  const rest = shuffle(pool.filter((p) => !taken.has(p.name)), rng);
  const wanted2 = opts.batch2Count ?? dataset.manifest.batch2Count ?? randInt(rng, b2lo, b2hi);
  const count2 = clamp(wanted2, 0, rest.length);
  const second = rest.slice(0, count2);
  const stagedExtra = rest[count2] ?? null;
  let intentionalDuplicate: PhotoPick | null = null;
  const batch2 = [...second];
  if (opts.duplicate !== false && batch1.length) {
    const source = batch1[Math.floor(rng() * batch1.length)];
    intentionalDuplicate = { ...source, duplicateOf: source.name };
    batch2.splice(Math.floor(rng() * (batch2.length + 1)), 0, intentionalDuplicate);
  }
  return {
    seed: seed >>> 0,
    personId: dataset.id,
    focus: dataset.focus,
    facePath: dataset.facePath,
    bodyPath: dataset.bodyPath,
    batch1,
    batch2,
    intentionalDuplicate,
    stagedExtra,
    styleNote: dataset.manifest.styleNote ?? '',
  };
}

export const sha256File = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ── Synthetic dataset ─────────────────────────────────────────────────────────

interface SyntheticGarment extends GarmentSpec { file: string; fill: string; shape: 'tee' | 'shirt' | 'knit' | 'polo' | 'jacket' | 'trousers' | 'jeans' | 'shorts' | 'sneakers' | 'loafers' | 'boots' | 'belt'; floor: string }

/** Twelve made-up garments of distinct kinds and colour families (titles in Ukrainian, as the site asks the model). */
export const SYNTHETIC_GARMENTS: SyntheticGarment[] = [
  { file: 'g01-tee.png', shape: 'tee', title: 'Сіра бавовняна футболка', category: 'tees', color: 'сірий', fill: '#8f9499', floor: '#e9e4da' },
  { file: 'g02-oxford.png', shape: 'shirt', title: 'Блакитна оксфордська сорочка', category: 'shirts', color: 'блакитний', fill: '#a9c7e8', floor: '#d8d2c6' },
  { file: 'g03-knit.png', shape: 'knit', title: 'Темно-синій вовняний светр', category: 'knitwear', color: 'темно-синій', fill: '#24324f', floor: '#efe9df' },
  { file: 'g04-polo.png', shape: 'polo', title: 'Бордове трикотажне поло', category: 'knitwear', color: 'бордовий', fill: '#7a2335', floor: '#dcd5ca' },
  { file: 'g05-jacket.png', shape: 'jacket', title: 'Оливкова польова куртка', category: 'outerwear', color: 'оливковий', fill: '#5d6b3a', floor: '#e6e1d8' },
  { file: 'g06-chinos.png', shape: 'trousers', title: 'Пісочні чиноси', category: 'trousers', color: 'пісочний', fill: '#c8b28a', floor: '#f0ece6' },
  { file: 'g07-jeans.png', shape: 'jeans', title: 'Джинси індиго', category: 'trousers', color: 'індиго', fill: '#3b5a85', floor: '#e2ddd3' },
  { file: 'g08-shorts.png', shape: 'shorts', title: 'Графітові шорти', category: 'shorts', color: 'графітовий', fill: '#3a3c40', floor: '#ebe6dd' },
  { file: 'g09-sneakers.png', shape: 'sneakers', title: 'Білі шкіряні кеди', category: 'shoes', color: 'білий', fill: '#f7f7f4', floor: '#b9b2a6' },
  { file: 'g10-loafers.png', shape: 'loafers', title: 'Коричневі замшеві лофери', category: 'shoes', color: 'коричневий', fill: '#6b4428', floor: '#e4dfd5' },
  { file: 'g11-boots.png', shape: 'boots', title: 'Чорні черевики челсі', category: 'shoes', color: 'чорний', fill: '#1d1d1f', floor: '#dad4c9' },
  { file: 'g12-belt.png', shape: 'belt', title: 'Ремінь кольору кемел', category: 'accessories', color: 'кемел', fill: '#b07a43', floor: '#eeeae3' },
];

const W = 640;
const H = 800;

function garmentSvg(g: SyntheticGarment, seed: number): string {
  // A different tilt and offset per photo, like real flat lays, so no two silhouettes share a perceptual hash.
  const angle = ((seed * 37) % 17) - 8;
  const dx = ((seed * 53) % 61) - 30;
  const dy = ((seed * 29) % 41) - 20;
  const f = g.fill;
  const line = '#00000033';
  const shapes: Record<SyntheticGarment['shape'], string> = {
    tee: `<path d="M190 170 L270 130 Q320 165 370 130 L450 170 L520 260 L455 300 L440 270 L440 640 L200 640 L200 270 L185 300 L120 260 Z" fill="${f}" stroke="${line}" stroke-width="3"/>`,
    shirt: `<path d="M180 160 L280 120 L320 175 L360 120 L460 160 L530 420 L470 440 L445 300 L445 670 L195 670 L195 300 L170 440 L110 420 Z" fill="${f}" stroke="${line}" stroke-width="3"/><path d="M280 120 L320 210 L360 120" fill="none" stroke="#ffffff" stroke-width="6"/>${[250, 320, 390, 460, 530, 600].map((y) => `<circle cx="320" cy="${y}" r="7" fill="#f4f1ea"/>`).join('')}`,
    knit: `<path d="M175 165 L270 125 Q320 150 370 125 L465 165 L540 470 L480 490 L450 320 L450 650 L190 650 L190 320 L160 490 L100 470 Z" fill="${f}" stroke="${line}" stroke-width="3"/>${Array.from({ length: 14 }, (_, i) => `<line x1="${200 + i * 18}" y1="610" x2="${200 + i * 18}" y2="650" stroke="#ffffff22" stroke-width="5"/>`).join('')}`,
    polo: `<path d="M190 170 L275 130 L320 160 L365 130 L450 170 L515 280 L455 310 L440 285 L440 630 L200 630 L200 285 L185 310 L125 280 Z" fill="${f}" stroke="${line}" stroke-width="3"/><path d="M275 130 L300 200 L320 160 L340 200 L365 130" fill="${f}" stroke="#ffffff55" stroke-width="5"/><circle cx="320" cy="225" r="6" fill="#ffffffaa"/><circle cx="320" cy="255" r="6" fill="#ffffffaa"/>`,
    jacket: `<path d="M160 160 L280 115 L320 160 L360 115 L480 160 L560 500 L490 520 L465 330 L465 690 L175 690 L175 330 L150 520 L80 500 Z" fill="${f}" stroke="${line}" stroke-width="4"/><rect x="210" y="400" width="80" height="70" fill="#00000022"/><rect x="350" y="400" width="80" height="70" fill="#00000022"/><line x1="320" y1="160" x2="320" y2="690" stroke="#2c2c2c" stroke-width="5"/>`,
    trousers: `<path d="M220 110 L420 110 L455 690 L350 690 L322 300 L292 690 L185 690 Z" fill="${f}" stroke="${line}" stroke-width="3"/><rect x="220" y="110" width="200" height="34" fill="#00000018"/>`,
    jeans: `<path d="M215 110 L425 110 L445 700 L345 700 L320 310 L295 700 L195 700 Z" fill="${f}" stroke="${line}" stroke-width="3"/><path d="M230 150 Q260 200 300 150 M340 150 Q380 200 410 150" fill="none" stroke="#e0b25a" stroke-width="4"/>`,
    shorts: `<path d="M200 230 L440 230 L475 520 L345 540 L320 380 L295 540 L165 520 Z" fill="${f}" stroke="${line}" stroke-width="3"/><rect x="200" y="230" width="240" height="30" fill="#00000022"/>`,
    sneakers: `<path d="M120 470 Q150 380 260 390 L330 430 Q420 440 470 470 L470 520 L120 520 Z" fill="${f}" stroke="#555" stroke-width="4"/><rect x="120" y="510" width="350" height="22" fill="#d9d4cc"/><path d="M170 300 Q200 230 290 240 L350 270 Q430 280 470 300 L470 340 L170 340 Z" fill="${f}" stroke="#555" stroke-width="4"/>`,
    loafers: `<path d="M110 480 Q120 400 240 395 Q380 395 470 450 Q500 480 470 520 L130 520 Q105 510 110 480 Z" fill="${f}" stroke="${line}" stroke-width="4"/><path d="M180 260 Q190 190 300 185 Q430 185 510 230 Q535 255 510 290 L200 290 Q175 285 180 260 Z" fill="${f}" stroke="${line}" stroke-width="4"/><rect x="250" y="415" width="90" height="16" fill="#00000044"/>`,
    boots: `<path d="M150 240 L270 240 L280 440 Q400 440 470 480 L470 540 L150 540 Z" fill="${f}" stroke="#444" stroke-width="4"/><rect x="200" y="240" width="40" height="160" fill="#6a6a6a"/><path d="M330 150 L430 150 L438 330 Q520 330 560 360 L560 400 L330 400 Z" fill="${f}" stroke="#444" stroke-width="4"/>`,
    belt: `<rect x="60" y="370" width="520" height="56" rx="10" fill="${f}" stroke="${line}" stroke-width="3"/><rect x="110" y="356" width="70" height="84" rx="8" fill="none" stroke="#c9c2b0" stroke-width="10"/>${Array.from({ length: 5 }, (_, i) => `<circle cx="${330 + i * 40}" cy="398" r="6" fill="#00000055"/>`).join('')}`,
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs><filter id="grain"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="${seed}"/><feColorMatrix type="saturate" values="0"/><feComponentTransfer><feFuncA type="table" tableValues="0 0.10"/></feComponentTransfer><feComposite in2="SourceGraphic" operator="in"/></filter></defs>
  <rect width="${W}" height="${H}" fill="${g.floor}"/>
  <g transform="translate(${dx} ${dy}) rotate(${angle} 320 400)">${shapes[g.shape]}</g>
  <rect width="${W}" height="${H}" fill="${g.floor}" filter="url(#grain)" opacity="0.9"/>
</svg>`;
}

const faceSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800" viewBox="0 0 600 800">
  <rect width="600" height="800" fill="#e8e6e1"/>
  <rect x="150" y="560" width="300" height="240" rx="60" fill="#4a5a70"/>
  <rect x="265" y="470" width="70" height="110" fill="#d9b49a"/>
  <ellipse cx="300" cy="330" rx="140" ry="175" fill="#e2bfa5"/>
  <path d="M160 300 Q170 150 300 140 Q430 150 440 300 Q420 210 300 200 Q180 210 160 300 Z" fill="#6b4c35"/>
  <ellipse cx="248" cy="330" rx="16" ry="10" fill="#3a2a20"/><ellipse cx="352" cy="330" rx="16" ry="10" fill="#3a2a20"/>
  <path d="M300 345 L290 405 L312 405" fill="none" stroke="#b58f78" stroke-width="5"/>
  <path d="M255 440 Q300 465 345 440" fill="none" stroke="#a5655a" stroke-width="7"/>
</svg>`;

const bodySvg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="1200" viewBox="0 0 600 1200">
  <rect width="600" height="1200" fill="#e9e7e2"/>
  <ellipse cx="300" cy="140" rx="70" ry="88" fill="#e2bfa5"/>
  <path d="M232 120 Q240 50 300 48 Q360 50 368 120 Q350 90 300 88 Q250 90 232 120 Z" fill="#6b4c35"/>
  <rect x="272" y="220" width="56" height="50" fill="#d9b49a"/>
  <path d="M170 270 L430 270 L470 640 L420 650 L400 420 L400 660 L200 660 L200 420 L180 650 L130 640 Z" fill="#7f8a96"/>
  <path d="M200 660 L400 660 L395 1110 L320 1110 L300 760 L280 1110 L205 1110 Z" fill="#3e4652"/>
  <rect x="195" y="1105" width="95" height="40" rx="14" fill="#2a2a2a"/><rect x="310" y="1105" width="95" height="40" rx="14" fill="#2a2a2a"/>
</svg>`;

/**
 * Writes a complete made-up persona into `dir`: identity/face.png, identity/body.png, twelve distinct garment
 * photos in pool/ and a manifest (focus, batch sizes that fit a 12-photo pool, a tag per photo for diverse
 * Batch 1 sampling, and what each photo shows for the mock engine). Returns the loaded dataset.
 */
export async function createSyntheticDataset(dir: string, id = 'synthetic'): Promise<Dataset> {
  fs.mkdirSync(path.join(dir, 'identity'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'pool'), { recursive: true });
  await sharp(Buffer.from(faceSvg)).png().toFile(path.join(dir, 'identity', 'face.png'));
  await sharp(Buffer.from(bodySvg)).png().toFile(path.join(dir, 'identity', 'body.png'));
  for (const [i, g] of SYNTHETIC_GARMENTS.entries()) {
    await sharp(Buffer.from(garmentSvg(g, i + 3))).png().toFile(path.join(dir, 'pool', g.file));
  }
  const manifest: DatasetManifest = {
    id,
    focus: 'men',
    batch1Count: 8,
    batch2Count: 3,
    styleNote: 'спокійний смарт-кежуал, синій і пісочний',
    tags: Object.fromEntries(SYNTHETIC_GARMENTS.map((g) => [g.file, g.category === 'knitwear' || g.category === 'shirts' || g.category === 'tees' ? 'top' : g.category === 'shorts' ? 'trousers' : g.category])),
    garments: Object.fromEntries(SYNTHETIC_GARMENTS.map((g) => [g.file, { title: g.title, category: g.category, color: g.color }])),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return loadDataset(dir);
}
