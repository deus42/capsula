// Shared data contract for the site, the Codex runner and agent imports.
// Every write goes through validateDb before it reaches disk.
import { pieceSetError } from '../src/capsule-pieces.ts';

export const SCHEMA_VERSION = 1;

export const CATEGORIES = ['outerwear', 'knitwear', 'shirts', 'tees', 'dresses', 'trousers', 'shorts', 'skirts', 'shoes', 'accessories'] as const;
export type Category = (typeof CATEGORIES)[number];

export const ITEM_STATUSES = ['needs_confirmation', 'confirmed', 'inactive'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** 'worn': the person's own photo of a look actually worn; never a base, identity or garment source. */
export const PHOTO_KINDS = ['source', 'base', 'item', 'label', 'detail', 'product', 'packshot', 'worn'] as const;
export type PhotoKind = (typeof PHOTO_KINDS)[number];

export const SLOT_KEYS = ['top', 'layer', 'bottom', 'shoes', 'accessories'] as const;
export type SlotKey = (typeof SLOT_KEYS)[number];

export const SEASONS = ['all', 'warm', 'transitional', 'cold'] as const;
export type Season = (typeof SEASONS)[number];
/** The five weather periods (owner, 19.11; seasonal spec): a fashion capsule belongs to one or more. */
export const PERIODS = ['spring', 'summer', 'early-autumn', 'late-autumn', 'winter'] as const;
export type Period = (typeof PERIODS)[number];

export const JOB_STATES = ['queued', 'running', 'done', 'needs_data', 'error'] as const;
export type JobState = (typeof JOB_STATES)[number];

export const REVIEW_STATES = ['pending', 'accepted', 'rework'] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export const REWORK_REASONS = ['face', 'proportions', 'garment', 'background', 'other'] as const;
export type ReworkReason = (typeof REWORK_REASONS)[number];

export const MEASURE_KEYS = ['height', 'chest', 'waist', 'hips', 'shoulders', 'sleeve', 'inseam', 'foot'] as const;
export type MeasureKey = (typeof MEASURE_KEYS)[number];

/** Garment cuts the profile can prefer or avoid; shop searches and styling follow them. */
export const FIT_TYPES = ['slim', 'tapered', 'tailored', 'straight', 'regular', 'relaxed', 'oversized', 'skinny'] as const;
export type FitType = (typeof FIT_TYPES)[number];

/** Structured fit: cuts to look for and cuts never to buy; `auto` comes from the figure or the measurements, `owner` from Profile. */
export interface FitProfile {
  preferred: FitType[];
  avoid: FitType[];
  /** One neutral line on the tailoring proportions it was based on. */
  bodySummary?: string;
  source: 'auto' | 'owner';
  updatedAt: string;
}

/** The nearest physical store of a shop found in «Покупки» (owner, 19.11). */
export interface StorePlace {
  key: string;
  name: string;
  /** Mall or street and city, e.g. «Arkadia, Warsaw»; empty when online only. */
  place: string;
  /** Approximate road distance from the owner's shopping place. */
  km?: number;
  online: boolean;
  url?: string;
  checkedAt: string;
}

export interface HistoryEntry {
  at: string;
  action: string;
  note?: string;
}

export interface HashedFile { path: string; sha256: string }

/** Owner-confirmed face/body references; frozen into each new try-on. */
export interface IdentityReference {
  sourcePhotoId: string;
  original: HashedFile;
  face: HashedFile;
  /** Explicit owner exception: this exact generated portrait replaces the original face crop. */
  approvedPortrait?: { approvedAt: string; provisional: boolean };
  body: HashedFile;
  preserveHeadAngle: boolean;
  hairstyle?: string;
  noGlasses?: boolean;
  /** Rejected identity setup must be replaced before another personal try-on. */
  disabledReason?: string;
  bodyOriginal?: HashedFile;
  hair?: { sourcePhotoId: string; original: HashedFile; crop: HashedFile };
  confirmedAt: string;
}

export function validHashedFile(file: HashedFile): boolean {
  return !!file && typeof file.path === 'string' && !!file.path && !file.path.startsWith('/') && !file.path.split(/[\\/]/).includes('..') && /^[a-f0-9]{64}$/.test(file.sha256);
}

export function validIdentity(ref: IdentityReference): boolean {
  return !!ref && typeof ref.sourcePhotoId === 'string' && typeof ref.preserveHeadAngle === 'boolean' && !!ref.confirmedAt
    && (!ref.approvedPortrait || (Number.isFinite(Date.parse(ref.approvedPortrait.approvedAt)) && typeof ref.approvedPortrait.provisional === 'boolean' && !!ref.bodyOriginal && !ref.hair))
    && [ref.original, ref.face, ref.body, ...(ref.bodyOriginal ? [ref.bodyOriginal] : []), ...(ref.hair ? [ref.hair.original, ref.hair.crop] : [])].every(validHashedFile) && new Set([ref.original.path, ref.face.path, ref.body.path]).size === 3;
}

export interface Photo {
  id: string;
  kind: PhotoKind;
  /** Display copy, relative to the project root. */
  path: string;
  /** Untouched original when the display copy was converted (HEIC → JPEG). */
  originalPath?: string;
  originalName: string;
  source: 'chat-2026-11-14' | 'upload' | 'generated';
  /** Keep personal originals available as references, independently of item/base selection. */
  preserveAsReference?: boolean;
  /** Owner-supplied face references are separate from full-body sources. */
  referenceRole?: 'face';
  observation?: string;
  /** SHA-256 of the uploaded original. */
  sha256?: string;
  /** 64-bit perceptual difference hash of the upright image (16 hex), for re-encoded duplicate uploads. */
  dhash?: string;
  archivedAt?: string;
  baseCandidate?: { suitable: boolean; issues?: string };
  /** Owner's check against the base-photo standard; null = not checked. */
  meetsStandard?: boolean | null;
  note?: string;
  /** Archived styling reference, separate from owner photos and generated try-ons. */
  inspiration?: {
    title: string;
    sourceUrl: string;
    sourceNote: string;
    tags: string[];
    sha256: string;
  };
  createdAt: string;
}

export interface Item {
  id: string;
  rev: number;
  category: Category;
  /** Wardrobe filter independent of the outfit slot. */
  sport?: boolean;
  title: string;
  color?: string;
  brand?: string;
  model?: string;
  composition?: string;
  fit?: string;
  size?: string;
  status: ItemStatus;
  photoIds: string[];
  observation?: string;
  confirmedFact?: string;
  origin: 'candidate' | 'purchase' | 'manual' | 'split' | 'merge' | 'intake';
  mergedFrom?: string[];
  mergedInto?: string;
  splitFrom?: string;
  purchasedFromProduct?: string;
  possibleDuplicateOf?: string;
  /** Generated catalogue image (reconstruction, not evidence). */
  packshotId?: string;
  /** Advisor's rating (agent judgement; the site adds the counts). Stale when `rev` differs from the item's. */
  rating?: ItemRating;
  /** Face-free crop of an original garment photo, never an identity reference. */
  tryonReference?: HashedFile & { source: HashedFile };
  history: HistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface ItemRating {
  score: number;
  note: string;
  /** A visible or stated reason to replace the item; empty when it is fine. */
  replace?: string;
  replaceWith?: string;
  rev: number;
  at: string;
  /** The owner keeps the item: never suggest replacing it again. */
  kept?: boolean;
  /** The scoring scale this rating was made with (the honest rank scale, owner 19.11, is 2). */
  scale?: number;
}

export interface Need {
  id: string;
  rev: number;
  title: string;
  category: Category;
  priority: 'core' | 'optional';
  description: string;
  why: string;
  fitCheck: string;
  status: 'open' | 'covered';
  origin: 'source' | 'agent' | 'owner';
  sourceNote?: string;
  coveredByItem?: string;
  /** Looks whose own composition had its stand-in replaced by the owner's own item (restored if the cover is undone). */
  coveredLookIds?: string[];
  /** Variants whose stand-in was replaced the same way; only these exact compositions are restored on undo. */
  coveredVariantIds?: string[];
  /** Capsules whose set (pieces or base) took the owner's item in its place (restored if the cover is undone). */
  coveredCapsuleIds?: string[];
  /** Generated concept image of the desired type. */
  conceptPhotoId?: string;
  /** Advisor: this purchase replaces an owned item («замінить: …»). */
  replaces?: string;
  /** Advisor: what this capsule lacks for its style and season («Для капсули: …»). */
  forCapsule?: string;
  /** The old item this purchase took out of the wardrobe («Прибрати стару річ»); undo brings it back. */
  retired?: { id: string; status: ItemStatus };
  /** Shop links the owner dropped with ×: a new search never brings them back. */
  droppedUrls?: string[];
  /** The same dropped products by store and name (a link with other tracking or colour parameters is still the same product). */
  droppedModels?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Product {
  id: string;
  rev: number;
  needId: string;
  store: string;
  brand: string;
  model: string;
  sku?: string;
  url?: string;
  photoId?: string;
  composition?: string;
  fit?: string;
  price?: number | null;
  currency?: string;
  recommendedSize?: string;
  sizeBasis?: string;
  onlineAvailability: 'unknown' | 'in_stock' | 'out_of_stock';
  towerAvailability: 'unknown' | 'confirmed' | 'not_found';
  checkedAt?: string;
  sources?: string;
  /** Shop search: how well it fits the recommendation, its looks and the owner's taste (0–10), with one reason. */
  matchScore?: number;
  matchNote?: string;
  status: 'option' | 'chosen' | 'purchased';
  purchasedItemId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SlotRef {
  kind: 'item' | 'need' | 'product';
  id: string;
}

export type Slots = Record<SlotKey, SlotRef[]>;

export interface LookVersion {
  version: number;
  slots: Slots;
  at: string;
  note?: string;
}

export interface Look {
  id: string;
  rev: number;
  capsuleId: string | null;
  name: string;
  note?: string;
  slots: Slots;
  version: number;
  versions: LookVersion[];
  /** Owner liked it (ranked first). */
  favorite: boolean;
  /** Owner disliked it: hidden from the site, kept as a finished look and as a "never again" reference. */
  disliked?: boolean;
  ratedAt?: string;
  /** «Речі змінено → Ні»: the owner keeps the picture for this version, so the question does not return. */
  keptVersion?: number;
  /** Advisor: harmony 0–10 for this version and, maybe, one better owned piece; rejected swaps never return. */
  advice?: { score: number; why: string; version: number; swap?: { from: string; to: string }; rejected?: string[]; scale?: number };
  origin: 'source' | 'agent' | 'owner';
  sourceNote?: string;
  /** Ids it was known by before (a detached variant, a promoted legacy look): old links open this look. */
  legacyIds?: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * «Варіант образу» (owner, 28.11): the same look with one piece changed. It lives under its look — never as a look of
 * its own in a capsule — and shares the look's score, rating and place; its pictures, wears and versions are its own.
 */
export interface LookVariant {
  id: string;
  rev: number;
  /** The look in db.looks this is a variant of. */
  lookId: string;
  name: string;
  note?: string;
  slots: Slots;
  version: number;
  versions: LookVersion[];
  /** «Речі змінено → Ні» for this variant. */
  keptVersion?: number;
  /** The id it had as a separate look before the migration (28.11): old links still open it. */
  legacyLookId?: string;
  /** Other ids it was known by (a look folded into this variant, a detached-then-refolded look): old links open it. */
  legacyIds?: string[];
  origin: 'source' | 'agent' | 'owner';
  sourceNote?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Capsule {
  id: string;
  rev: number;
  /** 'selection' = outfits picked by the analyzer from owned items only. */
  kind?: 'capsule' | 'selection';
  name: string;
  season: Season;
  /** Weather periods the capsule is for (owner, 19.11); shown as a quiet line above its name. */
  periods?: Period[];
  description: string;
  situations: string[];
  favorite: boolean;
  /** Owner disliked it: the capsule and its looks are hidden, not deleted. */
  disliked?: boolean;
  ratedAt?: string;
  lookIds: string[];
  /**
   * The capsule's closed set (owner, 20.11): owned items or purchases to buy, under a seasonal soft guide and a hard
   * ceiling of 24 garments, 8 pairs of shoes and 8 accessories. Once saved, the capsule's looks use only these
   * pieces; until then the set is read from its visible looks.
   */
  pieces?: SlotRef[];
  /** One or two pieces of the set the capsule's looks are built on, like Karan's bodysuit. */
  base?: SlotRef[];
  /** Legacy multisport flag (a fourth accessory place): still accepted from old wardrobes, it changes no limit. */
  accessoryLimit?: 4;
  /** A retired capsule's old URL leads to the capsules that received its looks. */
  redirectCapsuleIds?: string[];
  origin: 'source' | 'agent' | 'owner';
  sourceNote?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SnapshotSlot {
  slot: SlotKey;
  kind: SlotRef['kind'];
  id: string;
  title: string;
  description: string;
  owned: boolean;
  photoPaths: string[];
  originalPhotoPaths?: string[];
  photoHashes?: HashedFile[];
}

export interface Job {
  id: string;
  /** Missing kind means a try-on (records created before packshots). */
  kind?: 'tryon' | 'packshot' | 'intake' | 'analyze' | 'shopsearch' | 'advise' | 'storefind' | 'discover' | 'wearreview' | 'identity_prep' | 'capsule_plan' | 'capsule_match' | 'fit_analysis' | 'capsule_bootstrap' | 'starter_looks' | 'batch_place';
  lookId?: string;
  /** tryon: the variant of `lookId` this picture is for; absent for the look itself. */
  variantId?: string;
  /** tryon: the open proposal whose first look this picture is for, instead of a saved look (never with `lookId`). */
  suggestionId?: string;
  /** wearreview: the worn look whose real photos are read. */
  wearId?: string;
  /** intake: uploaded photos to recognise. */
  inputPhotoIds?: string[];
  intakeIntent?: 'auto' | 'person' | 'garments';
  /** intake: batch upload during onboarding defers per-photo background advisor runs. */
  batch?: boolean;
  /** intake / batch_place: the post-setup upload burst (UploadBatch) this job belongs to. */
  uploadBatchId?: string;
  /** intake: its burst was closed and pruned; the job is never retried into a new burst. */
  uploadBatchClosed?: true;
  /** identity_prep: original photos and preferences for building the candidate base portrait + headless body crop. */
  identityInput?: { facePhotoId: string; bodyPhotoId: string; noGlasses: boolean; hairstyle?: string };
  /** capsule_match: optional subset of capsule ids to match wardrobe pieces onto; starter_looks: the approved capsules. */
  targetCapsuleIds?: string[];
  /** intake: wardrobe candidates created from the photo. */
  createdItemIds?: string[];
  /** Existing items an upload was attached to (shown and linked so nothing disappears silently). */
  attachedItemIds?: string[];
  /** analyze: the selection created. */
  capsuleId?: string;
  /** analyze ("Доповнити образ"): items every proposed look must contain. */
  requiredItemIds?: string[];
  /** Single-piece discovery may preview this unplaced item in a free slot. */
  proposedItemId?: string;
  itemId?: string;
  needId?: string;
  photoId?: string;
  lookVersion: number;
  snapshot: {
    lookName: string;
    slots: SnapshotSlot[];
    basePhotoIds: string[];
    basePhotoPaths: string[];
    identity?: IdentityReference;
  };
  instructions: string;
  state: JobState;
  stateNote?: string;
  retryOf?: string;
  resultId?: string;
  origin: 'site' | 'import';
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  logPath?: string;
  /**
   * Provenance: queued by the free setup itself before any early exit (a setup photo's recognition and the catalogue
   * pictures it makes, the approved purchases' pictures, the first looks, their try-ons and the one starter rating).
   * Only such jobs may still enter after «Відкрити гардероб» early; everything else waits for Capsula Pro.
   */
  starter?: boolean;
  /** The free-setup bucket this job was charged to (saved with the job; the ledger keeps one receipt per job). */
  starterCharge?: 'identity' | 'identityRedo' | 'starterPhotos' | 'triageRerender' | 'capsuleBootstrap' | 'starterTryon';
}

export interface Result {
  /** Owner removed this attempt from site display; original file/history remain local. */
  hiddenAt?: string;
  id: string;
  jobId: string;
  lookId: string;
  /** The variant of `lookId` it shows; absent for the look itself. */
  variantId?: string;
  lookVersion: number;
  imagePath: string;
  tool: string;
  model: string;
  prompt: string;
  sources: string[];
  usedItemPhotos: boolean;
  notes?: string;
  review: ReviewState;
  reviewReason?: ReworkReason;
  reviewNote?: string;
  reviewedAt?: string;
  favorite: boolean;
  note?: string;
  createdAt: string;
}

export interface Comparison {
  id: string;
  resultA: string;
  resultB: string;
  note?: string;
  favorite: boolean;
  createdAt: string;
}

/** Where one difference between the real photo and the look comes from. */
export const WEAR_CAUSES = ['outfit', 'render', 'substitution', 'unknown'] as const;
export type WearCause = (typeof WEAR_CAUSES)[number];

export interface WearText {
  /** With a render: what matches; without: what the real clothing shows. */
  seen: string;
  differences: { cause: WearCause; text: string }[];
  /** One styling adjustment that is easy to try. */
  adjust: string;
}

/** The stylist's one read of a wear, in both interface languages; pinned to what it compared. */
export interface WearReview {
  uk: WearText;
  en: WearText;
  /** The render it compared with; absent when it read the real photos alone. */
  resultId?: string;
  at: string;
}

/**
 * «Додати мій образ»: one appearance in one saved look, one or more of the person's own photos.
 * It stays pinned to the look version and the render that were current when it was added.
 */
export interface Wear {
  id: string;
  lookId: string;
  /** The variant of `lookId` that was worn; absent for the look itself. `lookVersion` is then the variant's. */
  variantId?: string;
  lookVersion: number;
  photoIds: string[];
  /** The current-version render beside it; never changes after the wear is added. */
  resultId?: string;
  /** The client's key for this one action: a repeated request returns the same wear. */
  key: string;
  review?: WearReview;
  /** «Одягну знову?»: the person's own answer, apart from the stylist. */
  again?: boolean;
  createdAt: string;
}

export interface Measurement {
  value: number | null;
  date?: string;
}

export interface KnownSize {
  id: string;
  brand: string;
  category: Category;
  size: string;
  note?: string;
}

export interface Profile {
  rev: number;
  basePhotoIds: string[];
  identity?: IdentityReference;
  measurements: Record<MeasureKey, Measurement>;
  knownSizes: KnownSize[];
  shoeSizeEu?: string;
  /** «Мої бренди»: brands the owner wears; shop search looks there first. */
  brands?: string[];
  /** «Де шукати»: the owner's shopping place (city or mall); «Знайти» checks its stores first. Empty = online only. */
  location?: string;
  /** «Мої магазини»: shops the owner likes; checked first, at the place and online. */
  stores?: string[];
  /** «Моє місце» (owner, 20.11): the location the browser shared, rounded to about 1 km; searches measure from it. */
  coords?: { lat: number; lon: number; at: string };
  /** «Відстань»: how far physical stores may be, in km; 0 = online only; unset = any distance. */
  radiusKm?: number;
  preferences: { comfort: string; materials: string; fit: string; branding: string };
  /** Interface and reply language; unset = the browser's, then Ukrainian. */
  language?: Language;
  /** «Який одяг підбирати?»: what the stylist, searches and try-ons dress the person in; unset = any. */
  wardrobeFocus?: WardrobeFocus;
  /** First sign-in: «На фото я або людина, яка дала згоду. Мені 18+». */
  consentAt?: string;
  /** Weather periods follow the hemisphere; unset = northern. */
  hemisphere?: 'north' | 'south';
  /** Whether glasses/sunglasses may be used in looks and suggestions; unset/false keeps them out. */
  allowEyewear?: boolean;
  /** «Крій» / «Уникати крою»: structured fit preferences enforced in shop searches and styling. */
  fitProfile?: FitProfile;
}

export const LANGUAGES = ['uk', 'en'] as const;
export type Language = (typeof LANGUAGES)[number];
export const WARDROBE_FOCUS = ['men', 'women', 'any'] as const;
export type WardrobeFocus = (typeof WARDROBE_FOCUS)[number];

export interface Settings {
  codexModel: string;
  reasoningEffort: 'low' | 'medium' | 'high' | 'xhigh';
  tailscaleLogin: string;
  concurrency?: number;
}

/** The try-on of a proposal's first look, made before it is added; it becomes the look's picture on «Додати». */
export interface SuggestionRender {
  jobId: string;
  imagePath: string;
  tool: string;
  model: string;
  prompt: string;
  sources: string[];
  usedItemPhotos: boolean;
  notes?: string;
  createdAt: string;
}

/** Advisor proposal: a new look or a new capsule from owned items, added only on the owner's «Додати». */
export interface Suggestion {
  id: string;
  kind: 'look' | 'capsule';
  /** «superseded»: a newer advisor answer or search replaced it while its try-on was still running; hidden, never «never again». */
  status: 'open' | 'accepted' | 'rejected' | 'superseded';
  name: string;
  why: string;
  capsuleId?: string | null;
  season?: Season;
  /** `buy`: pieces to buy for the look (search for new looks, owner 19.11) — they become purchases only on «Додати». */
  looks: { name: string; why: string; slots: Slots; buy?: { slot: SlotKey; title: string; category: Category; /** A piece of the capsule's closed set this purchase replaces (owner, 20.11). */ replaces?: string }[] }[];
  /** «search»: a result of «Нові» (owner, 19.11); otherwise an advisor proposal. */
  source?: 'search';
  /** The only owned piece this proposal may add to a saved set on acceptance. */
  proposedItemId?: string;
  /** A search the owner asked for in words: its new purchases may take a set past the soft guide, up to the ceiling. */
  explicit?: true;
  jobId: string;
  /** The try-on of `looks[0]` (one cover per card). */
  render?: SuggestionRender;
  createdAt: string;
  decidedAt?: string;
}

/** Candidate identity reference awaiting the person's own «Це я?» review on site before becoming profile.identity. */
export interface IdentityDraft {
  jobId: string;
  sourcePhotoId: string;
  bodyPhotoId: string;
  original: HashedFile;
  bodyOriginal: HashedFile;
  body: HashedFile;
  face: HashedFile;
  noGlasses: boolean;
  hairstyle?: string;
  /** The worker's own note on the portrait: kept for the logs, never shown on the review screen. */
  notes?: string;
  /** The body photo shows the knees or lower legs (false: a hint asks for a head-to-shoe photo). */
  bodyFullLength?: boolean;
  createdAt: string;
}

/** Proposed fashion capsule awaiting human review before entering db.capsules. */
export interface CapsuleDraft {
  id: string;
  name: string;
  season: Season;
  periods: Period[];
  description: string;
  situations: string[];
  keyPieces: string[];
  selected: boolean;
}

/** Proposed closed set (starter size: ≤12 garments, ≤4 shoes, ≤4 accessories) per capsule awaiting human review. */
export interface CapsuleMatchDraft {
  capsuleId: string;
  ownedItemIds: string[];
  baseItemIds: string[];
  missing: {
    id: string;
    title: string;
    category: Category;
    priority: 'core' | 'optional';
    why: string;
    selected: boolean;
  }[];
  note?: string;
}

/**
 * A wardrobe-first capsule proposal (setup step 4): a distinct style built around the person's own pieces, with its
 * closed set (owned pieces, 1–2 anchors) and 1–3 purchases that unlock the most looks. Waits for approval.
 */
export interface BootstrapCapsuleDraft {
  id: string;
  name: string;
  season: Season;
  periods: Period[];
  description: string;
  situations: string[];
  ownedItemIds: string[];
  baseItemIds: string[];
  missing: CapsuleMatchDraft['missing'];
  note?: string;
  selected: boolean;
}

/** The free setup's buckets (accounts mode); quota.ts holds their caps. */
export type StarterBucket = 'identity' | 'identityRedo' | 'starterPhotos' | 'triageRerender' | 'capsuleBootstrap' | 'starterTryon';
export const STARTER_BUCKETS: StarterBucket[] = ['identity', 'identityRedo', 'starterPhotos', 'triageRerender', 'capsuleBootstrap', 'starterTryon'];
/** A starter charge saved with the wardrobe until the ledger has its receipt: deleting the job never erases it. */
export interface PendingStarterCharge { jobId: string; bucket: StarterBucket; amount: number }

/** Resumable step-by-step onboarding state; proposals stay here until explicitly approved by the person. */
export interface OnboardingState {
  /** Four steps since 29.11; 5 is the last step of the older five-step setup. */
  step?: 1 | 2 | 3 | 4 | 5;
  completedAt?: string;
  /**
   * «Відкрити гардероб» while the last starter try-ons and ratings still run: the person is in the wardrobe, new
   * AI work waits for Capsula Pro, and the setup closes by itself (completedAt) once the starter work settles.
   */
  earlyExitedAt?: string;
  identityDraft?: IdentityDraft;
  capsulePrompt?: string;
  capsuleDrafts?: CapsuleDraft[];
  matchDrafts?: CapsuleMatchDraft[];
  unmatchedItemIds?: string[];
  /** Step 4: proposed capsules from the person's own wardrobe, and the optional short style note they came from. */
  bootstrapDrafts?: BootstrapCapsuleDraft[];
  bootstrapNote?: string;
  /** Step 4: capsules approved and starter looks, try-ons and ratings started. */
  starterActivatedAt?: string;
  starterCapsuleIds?: string[];
  /** The one starter rating finished: later edits never start another free one. */
  starterAdvisedAt?: string;
  /** Starter charges kept until the ledger receipts them (accounts mode); never sent to the browser. */
  pendingCharges?: PendingStarterCharge[];
}

/** A purchase an uploaded piece may cover, staged for the person's decision in «Перегляд». */
export interface StagedCover {
  itemId: string;
  needId: string;
  source: 'created' | 'attached';
  /** The upload photo that suggested it (a split or detached photo drops the cover). */
  photoId?: string;
}

export interface BatchItemDraft {
  itemId: string;
  suggestedCapsuleIds: string[];
  why?: string;
}

/** A first look for a new piece, made only of confirmed items and the burst's new pieces; saved only on «Застосувати». */
export interface BatchLookDraft {
  id: string;
  capsuleId: string;
  name: string;
  why: string;
  slots: Slots;
  featuredItemIds: string[];
}

/**
 * One post-setup upload burst (a file-picker selection): its photos are recognised, then one placement proposes where
 * the new pieces go; nothing reaches capsules, looks or purchases until the person applies the review.
 */
export interface UploadBatch {
  id: string;
  key: string;
  rev: number;
  createdAt: string;
  updatedAt: string;
  sealedAt?: string;
  placementSettledAt?: string;
  photoIds: string[];
  intakeJobIds: string[];
  createdItemIds: string[];
  /** Batch item id → the upload photo it came from. */
  itemPhotoMap?: Record<string, string>;
  attachedItemIds: string[];
  /** New pieces whose upload photo was split off or detached: the burst proposes nothing for them any more. */
  invalidatedItemIds?: string[];
  skippedPhotoIds?: string[];
  stagedCovers?: StagedCover[];
  itemDrafts?: BatchItemDraft[];
  lookDrafts?: BatchLookDraft[];
  placeJobId?: string;
  placementNote?: string;
  appliedTargets?: { lookId: string; variantId?: string; lookVersion: number }[];
  appliedTryonJobIds?: string[];
  status: 'processing' | 'ready' | 'applied' | 'dismissed';
  seenAt?: string;
  appliedAt?: string;
  dismissedAt?: string;
  tryonNotifDismissedAt?: string;
}

export const UPLOAD_BATCH_STATUSES = ['processing', 'ready', 'applied', 'dismissed'] as const;
export const BATCH_KEY = /^[a-zA-Z0-9_-]{12,48}$/;

export interface DB {
  schemaVersion: number;
  revision: number;
  updatedAt: string;
  photos: Photo[];
  items: Item[];
  needs: Need[];
  products: Product[];
  looks: Look[];
  /** Variants of looks (optional: older databases have none). */
  variants?: LookVariant[];
  capsules: Capsule[];
  jobs: Job[];
  results: Result[];
  comparisons: Comparison[];
  profile: Profile;
  settings: Settings;
  /** Advisor proposals (optional: older databases have none). */
  suggestions?: Suggestion[];
  /** Titles of advisor purchases the owner deleted: never proposed again. */
  declinedNeeds?: string[];
  /** Compositions of deleted looks (owner, 19.11): kept so no source ever proposes them, or anything within one piece, again. */
  lookMemory?: { slots: Slots; outcome: 'deleted'; ref: string; name: string; at: string }[];
  /** Where the nearest physical store of each shop is (owner, 19.11), keyed by the shop's plain name. */
  stores?: StorePlace[];
  /** Real photos of saved looks (optional: older databases have none). */
  wears?: Wear[];
  /** Step-by-step setup drafts and progress (optional: older databases have none). */
  onboarding?: OnboardingState;
  /** Post-setup upload bursts waiting for, or past, their review (optional). */
  uploadBatches?: UploadBatch[];
  /** Keys of closed and pruned bursts: a late photo never reopens one (FIFO, at most 200). */
  closedBatchKeys?: string[];
  /** «Не закриває»: purchases the person said a piece does not cover; never proposed again for that piece. */
  declinedCovers?: { itemId: string; needId: string; at: string }[];
}

export function emptySlots(): Slots {
  return { top: [], layer: [], bottom: [], shoes: [], accessories: [] };
}

const COLLECTIONS = ['photos', 'items', 'needs', 'products', 'looks', 'capsules', 'jobs', 'results', 'comparisons'] as const;

function isRelativeSafe(p: unknown): boolean {
  return typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !p.split(/[\\/]/).includes('..');
}

/** A composition's history: unique positive versions with well-formed pieces, the current and kept ones among them. */
function versionsError(versions: unknown, current: number, kept: number | undefined): string | null {
  if (!Array.isArray(versions) || !versions.length) return 'немає версій';
  const seen = new Set<number>();
  for (const v of versions as LookVersion[]) {
    if (!v || !Number.isInteger(v.version) || v.version < 1 || seen.has(v.version)) return 'некоректна або повторна версія';
    seen.add(v.version);
    if (!v.slots || typeof v.slots !== 'object' || SLOT_KEYS.some((k) => !Array.isArray(v.slots[k]) || v.slots[k].some((r) => !r || typeof r.id !== 'string' || !['item', 'need', 'product'].includes(r.kind)))) return `версія ${v.version}: некоректні речі`;
  }
  if (!seen.has(current)) return 'немає поточної версії';
  if (kept !== undefined && !seen.has(kept)) return 'немає збереженої версії';
  return null;
}

type Has = (c: (typeof COLLECTIONS)[number], id: string) => boolean;
const isDate = (v: unknown) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const strList = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');

function validSlots(slots: unknown, has: Has): boolean {
  if (!slots || typeof slots !== 'object') return false;
  return SLOT_KEYS.every((k) => Array.isArray((slots as Slots)[k]) && (slots as Slots)[k].every((r) => r && (r.kind === 'item' || r.kind === 'need' || r.kind === 'product') && typeof r.id === 'string'
    && has(r.kind === 'item' ? 'items' : r.kind === 'need' ? 'needs' : 'products', r.id)));
}

/** Upload bursts, closed keys and declined covers: well formed and pointing only at records that exist. */
function uploadBatchesError(d: DB, has: Has): string | null {
  if (d.closedBatchKeys !== undefined && (!strList(d.closedBatchKeys) || d.closedBatchKeys.length > 200)) return 'Партії фото: некоректні закриті ключі';
  if (d.declinedCovers !== undefined) {
    if (!Array.isArray(d.declinedCovers)) return 'Партії фото: некоректні відхилені покупки';
    for (const x of d.declinedCovers) if (!x || typeof x.itemId !== 'string' || typeof x.needId !== 'string' || !isDate(x.at)) return 'Партії фото: некоректна відхилена покупка';
  }
  if (d.uploadBatches === undefined) return null;
  if (!Array.isArray(d.uploadBatches)) return 'Колекція uploadBatches пошкоджена';
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const b of d.uploadBatches) {
    if (!b || typeof b.id !== 'string' || !b.id || ids.has(b.id)) return 'uploadBatches: запис без id або повторний id';
    ids.add(b.id);
    const e = (m: string) => `Партія фото ${b.id}: ${m}`;
    if (typeof b.key !== 'string' || !BATCH_KEY.test(b.key) || keys.has(b.key)) return e('некоректний ключ');
    keys.add(b.key);
    if (!Number.isInteger(b.rev) || b.rev < 1) return e('некоректна ревізія');
    if (!UPLOAD_BATCH_STATUSES.includes(b.status)) return e('невідомий стан');
    if (!isDate(b.createdAt) || !isDate(b.updatedAt)) return e('некоректна дата');
    for (const f of ['sealedAt', 'placementSettledAt', 'seenAt', 'appliedAt', 'dismissedAt', 'tryonNotifDismissedAt'] as const) if (b[f] !== undefined && !isDate(b[f])) return e('некоректна дата');
    if (!strList(b.photoIds) || b.photoIds.some((id) => !has('photos', id))) return e('немає фото');
    if (!strList(b.intakeJobIds) || b.intakeJobIds.some((id) => !has('jobs', id))) return e('немає завдання');
    if (!strList(b.createdItemIds) || b.createdItemIds.some((id) => !has('items', id))) return e('немає речі');
    if (!strList(b.attachedItemIds) || b.attachedItemIds.some((id) => !has('items', id))) return e('немає речі');
    if (b.invalidatedItemIds !== undefined && (!strList(b.invalidatedItemIds) || b.invalidatedItemIds.some((id) => !b.createdItemIds.includes(id)))) return e('немає речі');
    if (b.skippedPhotoIds !== undefined && (!strList(b.skippedPhotoIds) || b.skippedPhotoIds.some((id) => !has('photos', id)))) return e('немає фото');
    if (b.itemPhotoMap !== undefined && (!b.itemPhotoMap || typeof b.itemPhotoMap !== 'object' || Object.entries(b.itemPhotoMap).some(([item, photo]) => typeof photo !== 'string' || !has('items', item) || !has('photos', photo)))) return e('некоректне походження речей');
    if (b.placeJobId !== undefined && (typeof b.placeJobId !== 'string' || !d.jobs.some((j) => j.id === b.placeJobId && j.kind === 'batch_place'))) return e('немає завдання розміщення');
    if (b.placementNote !== undefined && typeof b.placementNote !== 'string') return e('некоректна примітка');
    if (b.stagedCovers !== undefined && (!Array.isArray(b.stagedCovers) || b.stagedCovers.some((c) => !c || !has('items', c.itemId) || !has('needs', c.needId) || (c.source !== 'created' && c.source !== 'attached') || (c.photoId !== undefined && !has('photos', c.photoId))))) return e('некоректна покупка');
    if (b.itemDrafts !== undefined && (!Array.isArray(b.itemDrafts) || b.itemDrafts.some((x) => !x || !has('items', x.itemId) || !strList(x.suggestedCapsuleIds) || x.suggestedCapsuleIds.some((id) => !has('capsules', id)) || (x.why !== undefined && typeof x.why !== 'string')))) return e('некоректна пропозиція речі');
    if (b.lookDrafts !== undefined && (!Array.isArray(b.lookDrafts) || b.lookDrafts.some((x) => !x || typeof x.id !== 'string' || !has('capsules', x.capsuleId) || typeof x.name !== 'string' || typeof x.why !== 'string' || !validSlots(x.slots, has) || !strList(x.featuredItemIds) || x.featuredItemIds.some((id) => !has('items', id))))) return e('некоректна пропозиція образу');
    if (b.appliedTargets !== undefined && (!Array.isArray(b.appliedTargets) || b.appliedTargets.some((t) => !t || !has('looks', t.lookId) || !Number.isInteger(t.lookVersion) || (t.variantId !== undefined && !(d.variants ?? []).some((v) => v.id === t.variantId && v.lookId === t.lookId))))) return e('некоректні застосовані образи');
    if (b.appliedTryonJobIds !== undefined && (!strList(b.appliedTryonJobIds) || b.appliedTryonJobIds.some((id) => !has('jobs', id)))) return e('немає примірки');
  }
  return null;
}

/** Returns a human-readable error, or null when the database is valid. */
export function validateDb(db: unknown): string | null {
  if (!db || typeof db !== 'object') return 'База не є обʼєктом';
  const d = db as DB;
  if (d.schemaVersion !== SCHEMA_VERSION) return `Непідтримувана версія схеми: ${String(d.schemaVersion)}`;
  if (typeof d.revision !== 'number') return 'Немає ревізії';
  const ids = new Map<string, Set<string>>();
  for (const c of COLLECTIONS) {
    const list = d[c];
    if (!Array.isArray(list)) return `Колекція ${c} відсутня`;
    const set = new Set<string>();
    for (const e of list as { id: string }[]) {
      if (!e || typeof e.id !== 'string' || !e.id) return `${c}: запис без id`;
      if (set.has(e.id)) return `${c}: повторний id ${e.id}`;
      set.add(e.id);
    }
    ids.set(c, set);
  }
  const has = (c: (typeof COLLECTIONS)[number], id: string) => ids.get(c)!.has(id);
  for (const p of d.photos) {
    if (!PHOTO_KINDS.includes(p.kind)) return `Фото ${p.id}: невідомий тип`;
    if (!isRelativeSafe(p.path)) return `Фото ${p.id}: недозволений шлях`;
    if (p.originalPath && !isRelativeSafe(p.originalPath)) return `Фото ${p.id}: недозволений шлях оригіналу`;
    if (p.archivedAt !== undefined && typeof p.archivedAt !== 'string') return `Фото ${p.id}: некоректна дата архівування`;
    if (p.referenceRole && (p.referenceRole !== 'face' || p.source === 'generated' || p.inspiration)) return `Фото ${p.id}: референс обличчя повинен бути власним оригіналом`;
    if (p.kind === 'worn' && (p.source !== 'upload' || p.referenceRole || p.inspiration)) return `Фото ${p.id}: фото образу повинно бути власним завантаженням`;
    if (p.dhash !== undefined && (typeof p.dhash !== 'string' || !/^[0-9a-f]{16}$/.test(p.dhash))) return `Фото ${p.id}: некоректний перцептивний хеш`;
  }
  const worn = new Set(d.photos.filter((p) => p.kind === 'worn').map((p) => p.id));
  const variants = new Map<string, LookVariant>();
  if (d.variants !== undefined) {
    if (!Array.isArray(d.variants)) return 'Колекція variants пошкоджена';
    for (const v of d.variants) {
      if (!v || typeof v.id !== 'string' || !v.id || variants.has(v.id)) return 'variants: запис без id або повторний id';
      variants.set(v.id, v);
    }
  }
  /** The variant a job, result or wear names must belong to the same look. */
  const variantOk = (lookId: string | undefined, variantId: unknown) => variantId === undefined || (typeof variantId === 'string' && variants.get(variantId)?.lookId === lookId);
  if (d.wears !== undefined) {
    if (!Array.isArray(d.wears)) return 'Колекція wears пошкоджена';
    const seen = new Set<string>();
    for (const w of d.wears) {
      if (!w || typeof w.id !== 'string' || !w.id || seen.has(w.id)) return 'wears: запис без id або повторний id';
      seen.add(w.id);
      const look = d.looks.find((l) => l.id === w.lookId);
      if (!look) return `Образ у житті ${w.id}: немає образу`;
      if (!variantOk(look.id, w.variantId)) return `Образ у житті ${w.id}: немає варіанта образу`;
      const composition = w.variantId ? variants.get(w.variantId)! : look;
      if (!Number.isInteger(w.lookVersion) || !composition.versions.some((v) => v.version === w.lookVersion)) return `Образ у житті ${w.id}: немає версії образу`;
      if (!Array.isArray(w.photoIds) || !w.photoIds.length || w.photoIds.some((id) => !worn.has(id))) return `Образ у житті ${w.id}: потрібні власні фото`;
      if (w.resultId) {
        // The pinned render is a picture of exactly the worn composition and version.
        const res = d.results.find((r) => r.id === w.resultId);
        if (!res) return `Образ у житті ${w.id}: немає рендера`;
        if (res.lookId !== w.lookId || (res.variantId ?? undefined) !== (w.variantId ?? undefined) || res.lookVersion !== w.lookVersion) return `Образ у житті ${w.id}: рендер іншого образу`;
      }
      if (w.review?.resultId && w.review.resultId !== w.resultId) return `Образ у житті ${w.id}: розбір іншого рендера`;
      if (w.again !== undefined && typeof w.again !== 'boolean') return `Образ у житті ${w.id}: некоректна відповідь`;
    }
  }
  for (const i of d.items) {
    if (!CATEGORIES.includes(i.category)) return `Річ ${i.id}: невідома категорія`;
    if (i.sport !== undefined && typeof i.sport !== 'boolean') return `Річ ${i.id}: некоректна категорія «Спорт»`;
    if (!ITEM_STATUSES.includes(i.status)) return `Річ ${i.id}: невідомий статус`;
    if (!i.title?.trim()) return `Річ ${i.id}: порожня назва`;
    if (i.possibleDuplicateOf !== undefined && (typeof i.possibleDuplicateOf !== 'string' || i.possibleDuplicateOf === i.id || !has('items', i.possibleDuplicateOf))) return `Річ ${i.id}: некоректне посилання на можливий дублікат`;
    for (const pid of i.photoIds) if (!has('photos', pid)) return `Річ ${i.id}: немає фото ${pid}`;
    if (i.packshotId && !has('photos', i.packshotId)) return `Річ ${i.id}: немає packshot`;
    if (i.tryonReference) {
      const crop = i.tryonReference;
      if (!validHashedFile(crop) || !validHashedFile(crop.source) || !i.photoIds.some((id) => d.photos.some((p) => p.id === id && p.path === crop.source.path && p.source !== 'generated' && !p.inspiration))) return `Річ ${i.id}: некоректний кроп власного оригіналу`;
    }
  }
  for (const n of d.needs) {
    if (!CATEGORIES.includes(n.category)) return `Потреба ${n.id}: невідома категорія`;
    if (n.conceptPhotoId && !has('photos', n.conceptPhotoId)) return `Потреба ${n.id}: немає концепт-фото`;
    if (n.coveredByItem && !has('items', n.coveredByItem)) return `Потреба ${n.id}: немає речі, що її закриває`;
    for (const id of n.coveredLookIds ?? []) if (!has('looks', id)) return `Потреба ${n.id}: немає образу ${id}`;
    if (n.coveredVariantIds !== undefined && (!Array.isArray(n.coveredVariantIds) || n.coveredVariantIds.some((id) => typeof id !== 'string' || !variants.has(id)))) return `Потреба ${n.id}: немає варіанта образу`;
    if (n.coveredCapsuleIds !== undefined && (!Array.isArray(n.coveredCapsuleIds) || n.coveredCapsuleIds.some((id) => typeof id !== 'string' || !has('capsules', id)))) return `Потреба ${n.id}: немає капсули`;
  }
  for (const p of d.products) {
    if (!has('needs', p.needId)) return `Товар ${p.id}: немає потреби ${p.needId}`;
    if (p.photoId && !has('photos', p.photoId)) return `Товар ${p.id}: немає фото`;
    if (p.purchasedItemId && !has('items', p.purchasedItemId)) return `Товар ${p.id}: немає речі покупки`;
  }
  const refOk = (r: SlotRef) =>
    (r.kind === 'item' && has('items', r.id)) || (r.kind === 'need' && has('needs', r.id)) || (r.kind === 'product' && has('products', r.id));
  for (const l of d.looks) {
    if (l.capsuleId && !has('capsules', l.capsuleId)) return `Образ ${l.id}: немає капсули`;
    // Variants live in db.variants since 28.11; a look never points at another look.
    if ('variantOf' in l) return `Образ ${l.id}: варіант має бути окремим записом`;
    for (const k of SLOT_KEYS) {
      if (!Array.isArray(l.slots?.[k])) return `Образ ${l.id}: немає слота ${k}`;
      for (const r of l.slots[k]) if (!refOk(r)) return `Образ ${l.id}: битий звʼязок ${r.kind}:${r.id}`;
    }
    const lookVersionErr = versionsError(l.versions, l.version, l.keptVersion);
    if (lookVersionErr) return `Образ ${l.id}: ${lookVersionErr}`;
    if (l.disliked !== undefined && typeof l.disliked !== 'boolean') return `Образ ${l.id}: некоректна оцінка`;
    if (l.disliked && l.favorite) return `Образ ${l.id}: лайк і дизлайк одночасно`;
    if (l.legacyIds !== undefined && (!Array.isArray(l.legacyIds) || l.legacyIds.some((id) => typeof id !== 'string' || !id))) return `Образ ${l.id}: некоректні попередні id`;
  }
  for (const v of variants.values()) {
    if (!has('looks', v.lookId)) return `Варіант ${v.id}: немає образу`;
    if (typeof v.name !== 'string' || typeof v.rev !== 'number') return `Варіант ${v.id}: некоректний запис`;
    for (const k of SLOT_KEYS) {
      if (!Array.isArray(v.slots?.[k])) return `Варіант ${v.id}: немає слота ${k}`;
      for (const r of v.slots[k]) if (!refOk(r)) return `Варіант ${v.id}: битий звʼязок ${r.kind}:${r.id}`;
    }
    const versionErr = versionsError(v.versions, v.version, v.keptVersion);
    if (versionErr) return `Варіант ${v.id}: ${versionErr}`;
    if (v.legacyIds !== undefined && (!Array.isArray(v.legacyIds) || v.legacyIds.some((id) => typeof id !== 'string' || !id))) return `Варіант ${v.id}: некоректні попередні id`;
  }
  for (const c of d.capsules) {
    if (!SEASONS.includes(c.season)) return `Капсула ${c.id}: невідомий сезон`;
    if (c.periods !== undefined && (!Array.isArray(c.periods) || c.periods.some((p) => !PERIODS.includes(p)) || new Set(c.periods).size !== c.periods.length)) return `Капсула ${c.id}: невідомий період`;
    for (const lid of c.lookIds) if (!has('looks', lid)) return `Капсула ${c.id}: немає образу ${lid}`;
    if (c.disliked !== undefined && typeof c.disliked !== 'boolean') return `Капсула ${c.id}: некоректна оцінка`;
    if (c.disliked && c.favorite) return `Капсула ${c.id}: лайк і дизлайк одночасно`;
    if (c.base && !c.pieces) return `Капсула ${c.id}: база без набору`;
    if (c.accessoryLimit !== undefined && c.accessoryLimit !== 4) return `Капсула ${c.id}: некоректний ліміт аксесуарів`;
    if (c.pieces !== undefined) {
      if (!Array.isArray(c.pieces) || (c.base !== undefined && !Array.isArray(c.base))) return `Капсула ${c.id}: некоректний набір`;
      const err = pieceSetError(d, c.pieces, c.base ?? [], c);
      if (err) return `Капсула ${c.id}: ${err}`;
    }
  }
  const batchErr = uploadBatchesError(d, has);
  if (batchErr) return batchErr;
  if (d.suggestions !== undefined && !Array.isArray(d.suggestions)) return 'Колекція suggestions пошкоджена';
  const suggestionIds = new Set((d.suggestions ?? []).map((s) => s?.id).filter((id): id is string => typeof id === 'string' && Boolean(id)));
  for (const j of d.jobs) {
    if (!JOB_STATES.includes(j.state)) return `Завдання ${j.id}: невідомий стан`;
    const isTryon = (j.kind ?? 'tryon') === 'tryon';
    if (j.suggestionId !== undefined && !isTryon) return `Завдання ${j.id}: пропозицію можна лише приміряти`;
    if (isTryon && j.suggestionId !== undefined) {
      // A proposal's try-on names the proposal only; once it is added the job moves to the new look.
      if (!(typeof j.suggestionId === 'string' && j.suggestionId && !j.lookId && !j.variantId && suggestionIds.has(j.suggestionId))) return `Завдання ${j.id}: немає пропозиції`;
    } else if (isTryon && !(j.lookId && has('looks', j.lookId))) return `Завдання ${j.id}: немає образу`;
    if (!variantOk(j.lookId, j.variantId)) return `Завдання ${j.id}: немає варіанта образу`;
    if (j.kind === 'packshot' && !((j.itemId && has('items', j.itemId)) || (j.needId && has('needs', j.needId)))) return `Завдання ${j.id}: немає речі`;
    if (j.kind === 'shopsearch' && !(j.needId && has('needs', j.needId))) return `Завдання ${j.id}: немає покупки`;
    if (j.photoId && !has('photos', j.photoId)) return `Завдання ${j.id}: немає фото результату`;
    if (j.kind === 'wearreview' && !(j.wearId && d.wears?.some((w) => w.id === j.wearId))) return `Завдання ${j.id}: немає образу в житті`;
    if (j.kind === 'identity_prep' && !(j.identityInput && has('photos', j.identityInput.facePhotoId) && has('photos', j.identityInput.bodyPhotoId))) return `Завдання ${j.id}: немає вихідних фото для опори`;
    if (j.kind === 'intake' && !(j.inputPhotoIds?.length && j.inputPhotoIds.every((p) => has('photos', p)))) return `Завдання ${j.id}: немає фото для розпізнавання`;
    if (j.intakeIntent !== undefined && j.intakeIntent !== 'auto' && j.intakeIntent !== 'person' && j.intakeIntent !== 'garments') return `Завдання ${j.id}: невідомий намір розпізнавання`;
    for (const id of j.createdItemIds ?? []) if (!has('items', id)) return `Завдання ${j.id}: немає створеної речі ${id}`;
    for (const id of j.attachedItemIds ?? []) if (!has('items', id)) return `Завдання ${j.id}: немає речі ${id}`;
    if (j.capsuleId && !has('capsules', j.capsuleId)) return `Завдання ${j.id}: немає підбірки`;
    for (const id of j.requiredItemIds ?? []) if (!has('items', id)) return `Завдання ${j.id}: немає речі ${id}`;
    if (j.retryOf && !has('jobs', j.retryOf)) return `Завдання ${j.id}: немає попередньої спроби`;
    if (j.starter !== undefined && typeof j.starter !== 'boolean') return `Завдання ${j.id}: некоректна ознака стартового завдання`;
    if (j.starterCharge !== undefined && !['identity', 'identityRedo', 'starterPhotos', 'triageRerender', 'capsuleBootstrap', 'starterTryon'].includes(j.starterCharge)) return `Завдання ${j.id}: невідомий стартовий ліміт`;
    if (j.resultId && !has('results', j.resultId)) return `Завдання ${j.id}: немає результату`;
    if (j.uploadBatchId !== undefined && (typeof j.uploadBatchId !== 'string' || !(d.uploadBatches ?? []).some((x) => x.id === j.uploadBatchId) || (j.kind !== 'intake' && j.kind !== 'batch_place'))) return `Завдання ${j.id}: немає партії фото`;
    if (j.uploadBatchClosed !== undefined && (j.uploadBatchClosed !== true || j.kind !== 'intake' || j.uploadBatchId !== undefined)) return `Завдання ${j.id}: некоректна ознака закритої партії`;
    if (j.kind === 'batch_place' && !j.uploadBatchId) return `Завдання ${j.id}: немає партії фото`;
    if (j.snapshot.identity && !validIdentity(j.snapshot.identity)) return `Завдання ${j.id}: некоректний оригінал зовнішності`;
  }
  for (const s of d.suggestions ?? []) {
    if (s?.explicit !== undefined && s.explicit !== true) return `Пропозиція ${s.id}: некоректна ознака явного запиту`;
    if (!s?.render) continue;
    // A proposal's picture is the finished try-on made for exactly this proposal.
    const job = d.jobs.find((j) => j.id === s.render!.jobId);
    if (!job) return `Пропозиція ${s.id}: немає завдання примірки`;
    if ((job.kind ?? 'tryon') !== 'tryon' || job.suggestionId !== s.id) return `Пропозиція ${s.id}: примірка іншого образу`;
    if (job.state !== 'done') return `Пропозиція ${s.id}: примірка ще не готова`;
    if (!isRelativeSafe(s.render.imagePath)) return `Пропозиція ${s.id}: недозволений шлях`;
  }
  for (const r of d.results) {
    if (!has('jobs', r.jobId)) return `Результат ${r.id}: немає завдання`;
    if (!variantOk(r.lookId, r.variantId)) return `Результат ${r.id}: немає варіанта образу`;
    if (!Number.isInteger(r.lookVersion) || r.lookVersion < 1) return `Результат ${r.id}: некоректна версія образу`;
    if (r.variantId && !variants.get(r.variantId)!.versions.some((x) => x.version === r.lookVersion)) return `Результат ${r.id}: немає версії варіанта`;
    if (!r.variantId) {
      const look = d.looks.find((l) => l.id === r.lookId);
      if (!look) return `Результат ${r.id}: немає образу`;
      if (!look.versions.some((x) => x.version === r.lookVersion)) return `Результат ${r.id}: немає версії образу`;
    }
    // A picture belongs to the try-on its job was made for: the same composition and version.
    const job = d.jobs.find((j) => j.id === r.jobId)!;
    if ((job.kind ?? 'tryon') !== 'tryon') return `Результат ${r.id}: завдання не примірка`;
    if (job.lookId !== r.lookId || (job.variantId ?? undefined) !== (r.variantId ?? undefined) || job.lookVersion === undefined || job.lookVersion !== r.lookVersion) return `Результат ${r.id}: завдання іншого образу`;
    if (!REVIEW_STATES.includes(r.review)) return `Результат ${r.id}: невідомий стан перевірки`;
    if (!isRelativeSafe(r.imagePath)) return `Результат ${r.id}: недозволений шлях`;
  }
  for (const c of d.comparisons) {
    if (!has('results', c.resultA) || !has('results', c.resultB)) return `Порівняння ${c.id}: немає результату`;
  }
  if (!d.profile || !Array.isArray(d.profile.basePhotoIds)) return 'Профіль пошкоджений';
  for (const pid of d.profile.basePhotoIds) if (!has('photos', pid)) return `Профіль: немає базового фото ${pid}`;
  if (d.profile.basePhotoIds.some((pid) => worn.has(pid))) return 'Профіль: фото образу не може бути базовим';
  if (d.profile.identity) {
    const ref = d.profile.identity;
    const p = d.photos.find((p) => p.id === ref.sourcePhotoId);
    if (!validIdentity(ref) || !p || p.source === 'generated' || p.inspiration || p.kind === 'worn' || ref.original.path !== p.path) return 'Профіль: зовнішність повинна походити з власного оригіналу';
    const originalPhoto = (file: HashedFile) => d.photos.some((p) => p.source !== 'generated' && !p.inspiration && p.path === file.path);
    if (ref.bodyOriginal && !originalPhoto(ref.bodyOriginal)) return 'Профіль: статура повинна походити з власного оригіналу';
    if (ref.hair && !d.photos.some((p) => p.id === ref.hair!.sourcePhotoId && p.source !== 'generated' && !p.inspiration && p.path === ref.hair!.original.path)) return 'Профіль: зачіска повинна походити з власного оригіналу';
  }
  for (const k of MEASURE_KEYS) if (!d.profile.measurements?.[k]) return `Профіль: немає мірки ${k}`;
  if (d.profile.language !== undefined && !LANGUAGES.includes(d.profile.language)) return 'Профіль: невідома мова';
  if (d.profile.wardrobeFocus !== undefined && !WARDROBE_FOCUS.includes(d.profile.wardrobeFocus)) return 'Профіль: невідомий гардероб';
  if (d.profile.hemisphere !== undefined && d.profile.hemisphere !== 'north' && d.profile.hemisphere !== 'south') return 'Профіль: невідома півкуля';
  if (d.profile.fitProfile !== undefined) {
    const f = d.profile.fitProfile;
    const valid = (list: unknown) => Array.isArray(list) && list.every((x) => FIT_TYPES.includes(x as FitType)) && new Set(list).size === list.length;
    if (!f || typeof f !== 'object' || !valid(f.preferred) || !valid(f.avoid)) return 'Профіль: невідомий крій';
    if (f.preferred.some((x) => f.avoid.includes(x))) return 'Профіль: крій не може бути водночас бажаним і небажаним';
    if (f.source !== 'auto' && f.source !== 'owner') return 'Профіль: невідоме джерело крою';
    if (f.bodySummary !== undefined && typeof f.bodySummary !== 'string') return 'Профіль: некоректний опис статури';
    if (typeof f.updatedAt !== 'string' || !Number.isFinite(Date.parse(f.updatedAt))) return 'Профіль: некоректна дата крою';
  }
  if (d.onboarding !== undefined) {
    const o = d.onboarding;
    if (!o || typeof o !== 'object') return 'Налаштування пошкоджені';
    if (o.step !== undefined && ![1, 2, 3, 4, 5].includes(o.step)) return 'Налаштування: невідомий крок';
    const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');
    if (o.starterActivatedAt !== undefined && typeof o.starterActivatedAt !== 'string') return 'Налаштування: некоректна дата запуску';
    if (o.earlyExitedAt !== undefined && (typeof o.earlyExitedAt !== 'string' || !Number.isFinite(Date.parse(o.earlyExitedAt)))) return 'Налаштування: некоректна дата виходу';
    if (o.starterAdvisedAt !== undefined && (typeof o.starterAdvisedAt !== 'string' || !Number.isFinite(Date.parse(o.starterAdvisedAt)))) return 'Налаштування: некоректна дата стартової оцінки';
    if (o.starterCapsuleIds !== undefined && !strings(o.starterCapsuleIds)) return 'Налаштування: некоректні стартові капсули';
    if (o.pendingCharges !== undefined && (!Array.isArray(o.pendingCharges) || o.pendingCharges.some((c) => !c || typeof c.jobId !== 'string' || !c.jobId
      || !STARTER_BUCKETS.includes(c.bucket) || !Number.isInteger(c.amount) || c.amount < 1))) return 'Налаштування: некоректні стартові списання';
    if (o.bootstrapNote !== undefined && typeof o.bootstrapNote !== 'string') return 'Налаштування: некоректне побажання';
    if (o.bootstrapDrafts !== undefined) {
      if (!Array.isArray(o.bootstrapDrafts)) return 'Налаштування: пошкоджені пропозиції капсул';
      for (const c of o.bootstrapDrafts) {
        if (!c || typeof c.id !== 'string' || typeof c.name !== 'string' || !SEASONS.includes(c.season)) return 'Пропозиція капсули: некоректний запис';
        if (!Array.isArray(c.periods) || c.periods.some((p) => !PERIODS.includes(p))) return `Пропозиція капсули ${c.id}: невідомий період`;
        if (!strings(c.situations) || !strings(c.ownedItemIds) || !strings(c.baseItemIds)) return `Пропозиція капсули ${c.id}: некоректний набір`;
        if (!Array.isArray(c.missing) || c.missing.some((m) => !m || typeof m.title !== 'string' || !CATEGORIES.includes(m.category))) return `Пропозиція капсули ${c.id}: некоректна покупка`;
        if (typeof c.selected !== 'boolean') return `Пропозиція капсули ${c.id}: некоректний вибір`;
      }
    }
  }
  if (d.onboarding?.identityDraft) {
    const draft = d.onboarding.identityDraft;
    const fp = d.photos.find((p) => p.id === draft.sourcePhotoId);
    const bp = d.photos.find((p) => p.id === draft.bodyPhotoId);
    if (!fp || !bp || fp.source === 'generated' || bp.source === 'generated' || fp.kind === 'worn' || bp.kind === 'worn') return 'Чернетка опори повинна походити з власних оригіналів';
    if (![draft.original, draft.bodyOriginal, draft.body, draft.face].every(validHashedFile)) return 'Чернетка опори: некоректний файл';
    if (draft.original.path !== fp.path || draft.bodyOriginal.path !== bp.path) return 'Чернетка опори: шлях оригіналу не збігається';
    if (draft.bodyFullLength !== undefined && typeof draft.bodyFullLength !== 'boolean') return 'Чернетка опори: некоректна ознака повного зросту';
  }
  if (!d.settings?.codexModel) return 'Налаштування: немає моделі Codex';
  return null;
}
