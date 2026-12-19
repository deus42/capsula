// Quotas and the monthly budget, accounts mode only.
// Every account has a monthly allowance per kind of AI work; finished jobs are counted in a small SQLite ledger
// (jobs can be deleted from a wardrobe, the ledger keeps the count). Every API call's cost is recorded too: once
// the accounts' total reaches MONTHLY_BUDGET_USD, generation pauses for everyone but the owner until the 1st.
// The owner has no allowance and their spending is kept apart from the budget.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STARTER_BUCKETS, type DB, type Job, type PendingStarterCharge, type StarterBucket } from './schema.ts';
import { HttpError, type MutateOpts, type Store } from './store.ts';

export { STARTER_BUCKETS, type StarterBucket };

export type QuotaKind = 'tryon' | 'packshot' | 'intake' | 'styling' | 'advice';
export const QUOTA_KINDS: QuotaKind[] = ['tryon', 'packshot', 'intake', 'styling', 'advice'];

/** Which allowance a job uses: «Підібрати», «Нові», onboarding plans/matches and shop searches share styling; identity setup counts as a try-on. */
export function quotaKind(job: Pick<Job, 'kind'>): QuotaKind {
  switch (job.kind ?? 'tryon') {
    case 'tryon':
    case 'identity_prep': return 'tryon';
    case 'packshot': return 'packshot';
    case 'intake': return 'intake';
    case 'advise':
    case 'batch_place': return 'advice';
    default: return 'styling';
  }
}

const EXHAUSTED: Record<QuotaKind, string> = {
  tryon: 'Ліміт примірок на цей місяць вичерпано',
  packshot: 'Ліміт фото речей на цей місяць вичерпано',
  intake: 'Ліміт розпізнавання фото на цей місяць вичерпано',
  styling: 'Ліміт підборів на цей місяць вичерпано',
  advice: 'Ліміт порадника на цей місяць вичерпано',
};
export const PAUSED = 'Генерацію призупинено до 1-го числа: місячний бюджет вичерпано';

/**
 * Plans (accounts mode). A new account is `free` and gets one Free Starter Onboarding Grant: the whole four-step
 * setup on the site's tokens, bucket by bucket. Once the setup is finished, a `free` account keeps reading and
 * editing everything it has, but new uploads and new AI work ask for Capsula Pro (402). `pro` keeps the monthly
 * allowances; the owner has no limits at all.
 */
export type Plan = 'free' | 'pro';
export const PLANS: Plan[] = ['free', 'pro'];
/** What the free setup covers: 1 identity + 2 redos, 25 wardrobe photos, 5 picture redos, a proposal + 1 more, 6 try-ons. */
export const STARTER_GRANT_CAPS: Record<StarterBucket, number> = { identity: 1, identityRedo: 2, starterPhotos: 25, triageRerender: 5, capsuleBootstrap: 2, starterTryon: 6 };
export const SUBSCRIPTION_REQUIRED = 'Продовжити з підпискою Capsula Pro';
export const QUEUE_FULL_PREFIX = 'У черзі вже ';
/** The 402 every gated request answers once the free setup is over (or its bucket is used up). */
export const paywallError = (bucket?: StarterBucket) => new HttpError(402, SUBSCRIPTION_REQUIRED, { paywall: true, code: 'subscription_required', ...(bucket ? { bucket } : {}) });

/** One starter charge, keyed by the job that used it: replayed into the ledger at most once. */
export interface StarterCharge { jobId: string; bucket: StarterBucket }

export interface PlanRow { userId: string; plan: Plan; onboardingGrantedAt: string; onboardingCompletedAt: string | null }

/** The session's view of the free setup: what is left of each bucket. */
export interface OnboardingGrant {
  /** The free setup is under way: its buckets apply. */
  active: boolean;
  completed: boolean;
  remaining: Record<StarterBucket, number>;
  caps: Record<StarterBucket, number>;
}

export interface QuotaConfig {
  limits: Record<QuotaKind, number>;
  /** Try-ons waiting or running at once per account. */
  tryonQueue: number;
  /** Hard monthly spend for every account but the owner's; null leaves only the OpenAI project limit. */
  budgetUsd: number | null;
}

const count = (v: string | undefined, fallback: number) => {
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Quota values must be whole numbers ≥ 0, got "${v}"`);
  return n;
};

export function quotaConfigFromEnv(env: NodeJS.ProcessEnv): QuotaConfig {
  const budget = env.MONTHLY_BUDGET_USD?.trim();
  const budgetUsd = budget ? Number(budget) : null;
  if (budgetUsd !== null && !(Number.isFinite(budgetUsd) && budgetUsd >= 0)) throw new Error(`MONTHLY_BUDGET_USD must be a number, got "${budget}"`);
  return {
    limits: {
      tryon: count(env.QUOTA_TRYON, 10),
      packshot: count(env.QUOTA_PACKSHOT, 60),
      intake: count(env.QUOTA_INTAKE, 100),
      styling: count(env.QUOTA_STYLING, 30),
      advice: count(env.QUOTA_ADVICE, 30),
    },
    tryonQueue: count(env.QUOTA_TRYON_QUEUE, 3),
    budgetUsd,
  };
}

/** The calendar month in UTC, e.g. "2026-11"; allowances renew on the 1st. */
export const monthOf = (at = new Date()) => at.toISOString().slice(0, 7);

const receiptKey = (jobId: string, bucket: string) => `${jobId}|${bucket}`;

/** The ledger: finished jobs per account, month and kind, and the cost of every API call. */
export function createUsage(file: string) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE IF NOT EXISTS usage_done (
    month TEXT NOT NULL, userId TEXT NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (month, userId, kind))`);
  db.exec(`CREATE TABLE IF NOT EXISTS usage_cost (
    month TEXT NOT NULL, userId TEXT NOT NULL, owner INTEGER NOT NULL DEFAULT 0, usd REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (month, userId))`);
  db.exec(`CREATE TABLE IF NOT EXISTS account_plans (
    userId TEXT PRIMARY KEY, plan TEXT NOT NULL DEFAULT 'free', onboardingGrantedAt TEXT NOT NULL, onboardingCompletedAt TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS onboarding_usage (
    userId TEXT NOT NULL, bucket TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (userId, bucket))`);
  // Receipts of starter charges, one per job and bucket: a charge replayed after a crash is never counted twice.
  db.exec(`CREATE TABLE IF NOT EXISTS onboarding_charges (
    user_id TEXT NOT NULL, job_id TEXT NOT NULL, bucket TEXT NOT NULL, amount INTEGER NOT NULL DEFAULT 1, at TEXT NOT NULL,
    UNIQUE (user_id, job_id, bucket))`);
  // The test-account command line changes plans while the server runs.
  db.exec('PRAGMA busy_timeout = 5000');
  const planRow = (userId: string): PlanRow | null => {
    const row = db.prepare('SELECT userId, plan, onboardingGrantedAt, onboardingCompletedAt FROM account_plans WHERE userId = ?').get(userId) as PlanRow | undefined;
    return row ? { ...row, plan: row.plan === 'pro' ? 'pro' : 'free', onboardingCompletedAt: row.onboardingCompletedAt ?? null } : null;
  };
  return {
    /** The account's plan, or null before it was first seen. */
    getPlan: planRow,
    /** Records an account the first time it is seen; an existing row is left as it is. */
    ensurePlan(userId: string, plan: Plan = 'free', completedAt: string | null = null): PlanRow {
      db.prepare('INSERT OR IGNORE INTO account_plans (userId, plan, onboardingGrantedAt, onboardingCompletedAt) VALUES (?, ?, ?, ?)').run(userId, plan, new Date().toISOString(), completedAt);
      return planRow(userId)!;
    },
    setPlan(userId: string, plan: Plan) {
      if (!PLANS.includes(plan)) throw new Error(`Unknown plan "${String(plan)}"`);
      db.prepare('INSERT INTO account_plans (userId, plan, onboardingGrantedAt) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET plan = excluded.plan').run(userId, plan, new Date().toISOString());
      return planRow(userId)!;
    },
    /** The free setup is over: kept at the first time it finished. */
    completeOnboarding(userId: string) {
      const at = new Date().toISOString();
      db.prepare('INSERT INTO account_plans (userId, plan, onboardingGrantedAt, onboardingCompletedAt) VALUES (?, \'free\', ?, ?) ON CONFLICT DO UPDATE SET onboardingCompletedAt = COALESCE(onboardingCompletedAt, excluded.onboardingCompletedAt)').run(userId, at, at);
      return planRow(userId)!;
    },
    onboardingCounts(userId: string): Record<StarterBucket, number> {
      const out = Object.fromEntries(STARTER_BUCKETS.map((b) => [b, 0])) as Record<StarterBucket, number>;
      for (const row of db.prepare('SELECT bucket, count FROM onboarding_usage WHERE userId = ?').all(userId) as { bucket: StarterBucket; count: number }[]) if (row.bucket in out) out[row.bucket] = row.count;
      return out;
    },
    addOnboardingUsage(userId: string, bucket: StarterBucket, n = 1) {
      if (!(n > 0)) return;
      db.prepare('INSERT INTO onboarding_usage (userId, bucket, count) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET count = count + excluded.count').run(userId, bucket, n);
    },
    /**
     * Charges one starter job once: its receipt and the bucket's count go in one transaction, and a receipt already
     * there (a replay after a crash, a second reconcile) changes nothing. Returns whether it was charged now.
     */
    chargeOnboarding(userId: string, jobId: string, bucket: StarterBucket, amount = 1): boolean {
      if (!STARTER_BUCKETS.includes(bucket) || !(amount > 0)) return false;
      db.exec('BEGIN IMMEDIATE');
      try {
        const res = db.prepare('INSERT OR IGNORE INTO onboarding_charges (user_id, job_id, bucket, amount, at) VALUES (?, ?, ?, ?, ?)').run(userId, jobId, bucket, amount, new Date().toISOString());
        const fresh = Number(res.changes) === 1;
        if (fresh) db.prepare('INSERT INTO onboarding_usage (userId, bucket, count) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET count = count + excluded.count').run(userId, bucket, amount);
        db.exec('COMMIT');
        return fresh;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    /** The job ids already charged to an account (receipts). */
    chargedJobs(userId: string): Set<string> {
      return new Set((db.prepare('SELECT job_id FROM onboarding_charges WHERE user_id = ?').all(userId) as { job_id: string }[]).map((r) => r.job_id));
    },
    /** Receipts keyed like the table's UNIQUE (user_id, job_id, bucket): `${jobId}|${bucket}`. */
    chargeReceipts(userId: string): Set<string> {
      return new Set((db.prepare('SELECT job_id, bucket FROM onboarding_charges WHERE user_id = ?').all(userId) as { job_id: string; bucket: string }[]).map((r) => receiptKey(r.job_id, r.bucket)));
    },
    addDone(userId: string, kind: QuotaKind, month = monthOf()) {
      db.prepare('INSERT INTO usage_done (month, userId, kind, count) VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET count = count + 1').run(month, userId, kind);
    },
    addCost(userId: string, owner: boolean, usd: number, month = monthOf()) {
      if (!(usd > 0)) return;
      db.prepare('INSERT INTO usage_cost (month, userId, owner, usd) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET usd = usd + excluded.usd').run(month, userId, owner ? 1 : 0, usd);
    },
    done(userId: string, month = monthOf()): Record<QuotaKind, number> {
      const out = Object.fromEntries(QUOTA_KINDS.map((k) => [k, 0])) as Record<QuotaKind, number>;
      for (const row of db.prepare('SELECT kind, count FROM usage_done WHERE month = ? AND userId = ?').all(month, userId) as { kind: QuotaKind; count: number }[]) out[row.kind] = row.count;
      return out;
    },
    spent(userId: string, month = monthOf()) {
      return (db.prepare('SELECT usd FROM usage_cost WHERE month = ? AND userId = ?').get(month, userId) as { usd: number } | undefined)?.usd ?? 0;
    },
    /** What counts against the budget: every account but the owner's. */
    budgetSpent(month = monthOf()) {
      return (db.prepare('SELECT COALESCE(SUM(usd), 0) AS usd FROM usage_cost WHERE month = ? AND owner = 0').get(month) as { usd: number }).usd;
    },
    /** A deleted account: its counts go; its spending stays in the month's total under no account. */
    forget(userId: string) {
      db.prepare('DELETE FROM usage_done WHERE userId = ?').run(userId);
      db.prepare('DELETE FROM account_plans WHERE userId = ?').run(userId);
      db.prepare('DELETE FROM onboarding_usage WHERE userId = ?').run(userId);
      db.prepare('DELETE FROM onboarding_charges WHERE user_id = ?').run(userId);
      db.prepare("UPDATE usage_cost SET userId = 'deleted:' || month || ':' || rowid WHERE userId = ?").run(userId);
    },
    close: () => db.close(),
  };
}
export type Usage = ReturnType<typeof createUsage>;

const pendingJob = (j: Job) => j.state === 'queued' || j.state === 'running';

export interface QuotaStatus {
  month: string;
  owner: boolean;
  paused: boolean;
  /** Per kind: finished this month plus waiting or running now, against the allowance (null for the owner). */
  kinds: Record<QuotaKind, { used: number; limit: number | null }>;
  /** Owner only: this month's spending of all accounts against the budget, and the owner's own apart. */
  spentUsd?: number;
  budgetUsd?: number | null;
  ownSpentUsd?: number;
  /** null for the owner, who has no plan. */
  plan: Plan | null;
  /** A `free` account whose setup is over: new uploads and AI work need Capsula Pro. */
  paywallRequired: boolean;
  /** The free setup's buckets (null for the owner). */
  onboardingGrant: OnboardingGrant | null;
}

/** A wardrobe that was in use before plans existed keeps its monthly allowances (`pro`); a new one starts `free`. */
export const inUseBeforePlans = (db: Pick<DB, 'photos' | 'items' | 'looks'> & { onboarding?: DB['onboarding'] }) =>
  Boolean(db.onboarding?.completedAt || db.photos?.length || db.items?.length || db.looks?.length);

/**
 * Plans came after accounts: once, at startup and before any request, every wardrobe already on disk that was in
 * use and has no plan yet is recorded as `pro`. Requests never infer a plan (a new account that adds a piece by
 * hand stays `free`). Returns the accounts recorded.
 */
export function grandfatherExistingAccounts(dataDir: string, usage: Usage): string[] {
  const users = path.join(dataDir, 'users');
  let ids: string[];
  try {
    ids = fs.readdirSync(users, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const id of ids) {
    if (usage.getPlan(id)) continue;
    let db: DB;
    try {
      db = JSON.parse(fs.readFileSync(path.join(users, id, 'db.json'), 'utf8')) as DB;
    } catch {
      continue;
    }
    if (!inUseBeforePlans(db)) continue;
    usage.ensurePlan(id, 'pro', db.onboarding?.completedAt ?? new Date().toISOString());
    out.push(id);
  }
  return out;
}

/** Starter buckets counted from the jobs a write queues, inside the write (never outside the tenant's lock). */
const tryonJob = (j: Pick<Job, 'kind'>) => (j.kind ?? 'tryon') === 'tryon';
const waiting = (j: Pick<Job, 'state'>) => j.state === 'queued' || j.state === 'needs_data' || j.state === 'running';

/**
 * One account's view of the allowances: checks before a request, trims what slips through, counts what finishes.
 * An account without a plan row is `free` in its setup; plans are never inferred from a wardrobe at request time
 * (see grandfatherExistingAccounts). The fifth argument is ignored (callers from before that rule).
 */
export function accountQuota(cfg: QuotaConfig, usage: Usage, userId: string, owner: boolean, _legacyRead?: () => DB) {
  const paused = () => !owner && cfg.budgetUsd !== null && usage.budgetSpent() >= cfg.budgetUsd;
  const row = (_db?: DB): PlanRow => usage.getPlan(userId) ?? usage.ensurePlan(userId, 'free', null);
  /**
   * The setup is over by either record: the ledger's, or the wardrobe's own completedAt (saved first, so a crash
   * before the ledger write still closes the grant: fail-closed).
   */
  const setupClosed = (r: PlanRow, db?: DB) => Boolean(r.onboardingCompletedAt || db?.onboarding?.completedAt);
  /** A `free` account in its free setup: the starter buckets apply. */
  const grantActive = (db?: DB) => {
    if (owner) return false;
    const r = row(db);
    return r.plan === 'free' && !setupClosed(r, db);
  };
  /**
   * «Відкрити гардероб» before the starter work settled (db.onboarding.earlyExitedAt): the free setup still runs its
   * own follow-ups in the background, but everything new the person asks for already needs Capsula Pro.
   */
  const earlyExited = (db?: DB) => {
    if (owner || !db?.onboarding?.earlyExitedAt) return false;
    const r = row(db);
    return r.plan === 'free' && !setupClosed(r, db);
  };
  /**
   * Fail-closed: a `free` account answers 402 once the ledger OR the wardrobe says the setup closed or was left early.
   * Without `db` only the ledger counts (the runner's own wake-ups of starter try-ons pass no wardrobe).
   */
  const paywallRequired = (db?: DB) => {
    if (owner) return false;
    const r = row(db);
    return r.plan === 'free' && Boolean(r.onboardingCompletedAt || db?.onboarding?.completedAt || db?.onboarding?.earlyExitedAt);
  };
  /**
   * The wardrobe's completedAt is saved before the ledger is told: whenever it is there and the ledger is not, the
   * ledger is closed now (idempotent; on open, recover, after each runner settle and on every session read).
   */
  const reconcileOnboarding = (db?: DB): boolean => {
    if (owner || !db?.onboarding?.completedAt) return false;
    if (usage.getPlan(userId)?.onboardingCompletedAt) return false;
    usage.completeOnboarding(userId);
    return true;
  };
  /**
   * Starter jobs whose charge (job.starterCharge, saved with the job) has no receipt yet are charged now, once each: a
   * crash between the wardrobe write and the ledger write never leaves a starter job uncharged or charged twice.
   */
  const reconcileCharges = (db?: DB): number => {
    if (owner || !db) return 0;
    const owed = db.jobs.filter((j) => j.starterCharge && (j.state === 'queued' || j.state === 'running' || j.state === 'done' || j.state === 'needs_data' || j.state === 'error'));
    if (!owed.length) return 0;
    const paid = usage.chargeReceipts(userId);
    let n = 0;
    for (const j of owed) if (!paid.has(receiptKey(j.id, j.starterCharge!)) && usage.chargeOnboarding(userId, j.id, j.starterCharge!)) n += 1;
    return n;
  };
  /**
   * Inside a write: the charges the wardrobe still holds (db.onboarding.pendingCharges) get their receipts, once
   * each; the receipted ones leave the list. A ledger that still fails keeps them for the next write.
   */
  const settlePendingCharges = (db: DB): number => {
    const pending = db.onboarding?.pendingCharges;
    if (!pending?.length) return 0;
    let paid: Set<string>;
    try {
      paid = usage.chargeReceipts(userId);
    } catch {
      return 0;
    }
    const left: PendingStarterCharge[] = [];
    let n = 0;
    for (const c of pending) {
      try {
        if (!paid.has(receiptKey(c.jobId, c.bucket))) usage.chargeOnboarding(userId, c.jobId, c.bucket, c.amount);
        n += 1;
      } catch {
        left.push(c);
      }
    }
    if (left.length) db.onboarding!.pendingCharges = left;
    else delete db.onboarding!.pendingCharges;
    return n;
  };
  /**
   * What the free setup used: the ledger's counts plus the wardrobe's charges with no receipt yet (deduplicated by
   * job and bucket), so a ledger that fails to write never admits more than the caps.
   */
  const usedCounts = (db?: DB): Record<StarterBucket, number> => {
    const counts = usage.onboardingCounts(userId);
    const pending = db?.onboarding?.pendingCharges;
    if (!pending?.length) return counts;
    let paid: Set<string>;
    try {
      paid = usage.chargeReceipts(userId);
    } catch {
      paid = new Set();
    }
    const seen = new Set<string>();
    for (const c of pending) {
      const key = receiptKey(c.jobId, c.bucket);
      if (paid.has(key) || seen.has(key) || !(c.bucket in counts)) continue;
      seen.add(key);
      counts[c.bucket] += c.amount;
    }
    return counts;
  };
  /** The free setup may hold all its starter try-ons in the queue at once. */
  const queueCap = (db?: DB) => (grantActive(db) ? Math.max(cfg.tryonQueue, STARTER_GRANT_CAPS.starterTryon) : cfg.tryonQueue);
  /** Identity setup: the first attempt, then the redos. */
  const resolve = (bucket: StarterBucket, counts: Record<StarterBucket, number>): StarterBucket =>
    bucket === 'identity' && counts.identity >= STARTER_GRANT_CAPS.identity ? 'identityRedo' : bucket;
  const remaining = (db?: DB): Record<StarterBucket, number> => {
    const counts = usedCounts(db);
    return Object.fromEntries(STARTER_BUCKETS.map((b) => [b, Math.max(0, STARTER_GRANT_CAPS[b] - counts[b])])) as Record<StarterBucket, number>;
  };
  function onboardingGrant(db?: DB): OnboardingGrant | null {
    if (owner) return null;
    const r = row(db);
    return { active: r.plan === 'free' && !setupClosed(r, db), completed: setupClosed(r, db), remaining: remaining(db), caps: { ...STARTER_GRANT_CAPS } };
  }
  /** Starter work beyond its bucket, or any gated work after the setup, asks for Capsula Pro. */
  function admitOnboarding(db: DB | undefined, bucket: StarterBucket, n = 1) {
    if (owner) return;
    const r = row(db);
    if (r.plan === 'pro') return;
    if (setupClosed(r, db) || earlyExited(db)) throw paywallError();
    const counts = usedCounts(db);
    const b = resolve(bucket, counts);
    if (counts[b] + n > STARTER_GRANT_CAPS[b]) throw paywallError(b);
  }
  /** Records starter work once it is queued; nothing is counted outside the free setup. */
  function spendOnboarding(bucket: StarterBucket, n = 1) {
    if (!grantActive() || !(n > 0)) return;
    usage.addOnboardingUsage(userId, resolve(bucket, usage.onboardingCounts(userId)), n);
  }

  function used(db: DB, exclude?: Set<string>) {
    const done = usage.done(userId);
    for (const j of db.jobs) if (pendingJob(j) && !exclude?.has(j.id)) done[quotaKind(j)] += 1;
    return done;
  }
  const tryonsPending = (db: DB, exclude?: Set<string>) => db.jobs.filter((j) => quotaKind(j) === 'tryon' && pendingJob(j) && !exclude?.has(j.id)).length;

  return {
    paused,
    plan: (): Plan | null => (owner ? null : row().plan),
    setPlan: (plan: Plan) => usage.setPlan(userId, plan),
    completeOnboarding: () => (owner ? null : usage.completeOnboarding(userId)),
    paywallRequired,
    earlyExited,
    reconcileOnboarding,
    reconcileCharges,
    settlePendingCharges,
    grantActive,
    onboardingGrant,
    admitOnboarding,
    spendOnboarding,
    /** Starter try-ons the setup may still queue by itself: the bucket while it runs, 6 for `pro` and the owner, none after. */
    starterTryonsLeft(db?: DB): number {
      if (owner || row(db).plan === 'pro') return STARTER_GRANT_CAPS.starterTryon;
      return grantActive(db) ? remaining(db).starterTryon : 0;
    },
    /** A photo upload: refused after the free setup; a wardrobe photo during it uses a starter photo. */
    admitUpload(db: DB, starter: boolean, n = 1) {
      if (owner) return;
      if (paywallRequired(db)) throw paywallError();
      if (starter && grantActive(db)) admitOnboarding(db, 'starterPhotos', n);
    },
    /** «Перерендер» of a piece that already has a picture: a starter redo during the setup, the monthly pictures for `pro`. */
    admitRerender(db: DB) {
      if (owner) return;
      if (paywallRequired(db)) throw paywallError();
      if (paused()) throw new HttpError(429, PAUSED, { quota: 'budget' });
      if (used(db).packshot + 1 > cfg.limits.packshot) throw new HttpError(429, EXHAUSTED.packshot, { quota: 'packshot' });
      if (grantActive(db)) admitOnboarding(db, 'triageRerender');
    },
    /** Before a request that starts AI work: a clear 429 instead of a job that would never run (402 after the free setup). */
    admit(db: DB, kind: QuotaKind, n = 1) {
      if (owner) return;
      if (paywallRequired(db)) throw paywallError();
      if (paused()) throw new HttpError(429, PAUSED, { quota: 'budget' });
      if (used(db)[kind] + n > cfg.limits[kind]) throw new HttpError(429, EXHAUSTED[kind], { quota: kind });
      const cap = queueCap(db);
      if (kind === 'tryon' && tryonsPending(db) + n > cap) throw new HttpError(429, `${QUEUE_FULL_PREFIX}${cap} примірки — дочекайся, поки вони будуть готові`, { quota: 'queue' });
    },
    /**
     * Inside every write: new jobs beyond an allowance (or while paused) are dropped, so background work such
     * as the advisor or covers after a photo never goes over. After the free setup a `free` account keeps editing
     * by hand with no AI work behind it: every new job goes. After an early exit only the setup's own follow-ups
     * enter (job.starter): the pictures of a finishing setup photo, a starter try-on woken by its picture and the one
     * starter rating; everything an edit would start is dropped and the edit itself still saves. During the setup the
     * starter buckets counted from jobs are charged here, inside the same lock as the write that queued them: each
     * kept job carries its bucket (job.starterCharge) and gets a receipt once the write is saved. Returns the dropped ids.
     */
    trim(db: DB, before: Map<string, Pick<Job, 'kind' | 'state' | 'lookId' | 'variantId' | 'lookVersion'> & { starter?: boolean; stateNote?: string }>, charges?: StarterCharge[], opts: MutateOpts = {}): string[] {
      if (owner) return [];
      const fresh = db.jobs.filter((j) => !before.has(j.id) && (j.state === 'queued' || j.state === 'needs_data'));
      if (!fresh.length) return [];
      const r = row();
      const dropped = new Set<string>();
      const keptWaiting = new Set<string>();
      const liveIds = new Set(db.jobs.map((j) => j.id));
      const waitingBefore = (j: Job) => [...before].filter(([id, b]) =>
        !liveIds.has(id) && tryonJob(b) && b.state === 'needs_data'
        && b.lookId === j.lookId && (b.variantId ?? undefined) === (j.variantId ?? undefined) && b.lookVersion === j.lookVersion);
      const hadWaiting = (j: Job) => waitingBefore(j).length > 0;
      if (r.plan === 'free' && setupClosed(r, db)) {
        for (const j of fresh) dropped.add(j.id);
      } else {
        if (earlyExited(db)) {
          // Only the free setup's own follow-ups: at most one starter rating, and none once it has finished.
          let ratingOpen = !db.onboarding?.starterAdvisedAt && !db.jobs.some((x) => x.kind === 'advise' && x.starter && before.has(x.id));
          for (const j of fresh) {
            let follow = false;
            // A starter try-on wakes only in a write that may wake it (the runner's own, a cancellation opening queue
            // room): a person's edit (attaching a photo by hand) never restarts AI work after the early exit.
            const starterWaiting = tryonJob(j) ? waitingBefore(j).find(([, b]) => b.starter === true) : undefined;
            if (j.kind === 'packshot') follow = j.starter === true;
            else if (tryonJob(j)) follow = j.starter === true && Boolean(starterWaiting) && opts.starterWake === true;
            else if (j.kind === 'advise' && j.starter === true && ratingOpen) {
              follow = true;
              ratingOpen = false;
            }
            if (follow) continue;
            if (tryonJob(j) && hadWaiting(j)) {
              // A woken try-on of no starter look keeps waiting (no AI work) instead of vanishing; a starter one woken
              // by an edit keeps waiting for what it waited for.
              j.state = 'needs_data';
              j.stateNote = starterWaiting ? (starterWaiting[1].stateNote ?? SUBSCRIPTION_REQUIRED) : SUBSCRIPTION_REQUIRED;
              keptWaiting.add(j.id);
            } else dropped.add(j.id);
          }
        }
        const freshIds = new Set(fresh.map((j) => j.id));
        const queued = fresh.filter((j) => j.state === 'queued' && !dropped.has(j.id));
        const counts = used(db, freshIds);
        let tryons = tryonsPending(db, freshIds);
        const stop = paused();
        const grant = r.plan === 'free' && !setupClosed(r, db);
        const cap = grant ? Math.max(cfg.tryonQueue, STARTER_GRANT_CAPS.starterTryon) : cfg.tryonQueue;
        for (const j of queued) {
          const k = quotaKind(j);
          if (stop || counts[k] + 1 > cfg.limits[k] || (k === 'tryon' && tryons + 1 > cap)) {
            // A waking try-on that cannot enter the queue stays waiting instead of vanishing.
            if (k === 'tryon' && hadWaiting(j)) {
              j.state = 'needs_data';
              j.stateNote = stop
                ? PAUSED
                : counts[k] + 1 > cfg.limits[k]
                  ? EXHAUSTED[k]
                  : `${QUEUE_FULL_PREFIX}${cap} примірки — дочекайся, поки вони будуть готові`;
              keptWaiting.add(j.id);
            } else dropped.add(j.id);
          } else {
            counts[k] += 1;
            if (k === 'tryon') tryons += 1;
          }
        }
        if (grant) {
          const left = remaining(db);
          const out: StarterCharge[] = [];
          // A try-on that replaces a waiting one (a picture arrived, the composition changed) is not a new one.
          const replaced = [...before].filter(([id, j]) => tryonJob(j) && (j.state === 'queued' || j.state === 'needs_data') && !liveIds.has(id)).length;
          const rerender = (j: Job) => j.kind === 'packshot' && Boolean(j.itemId && db.items.find((i) => i.id === j.itemId)?.packshotId);
          const buckets: [StarterBucket, (j: Job) => boolean, number][] = [
            ['starterTryon', (j) => tryonJob(j) && !keptWaiting.has(j.id), Math.max(0, replaced - keptWaiting.size)],
            ['triageRerender', rerender, 0],
            ['starterPhotos', (j) => j.kind === 'intake', 0],
            ['capsuleBootstrap', (j) => j.kind === 'capsule_bootstrap', 0],
          ];
          for (const [bucket, match, free] of buckets) {
            // Replacements first: they use the free places, and what goes over the bucket is new work.
            const matches = fresh.filter((j) => !dropped.has(j.id) && match(j)).sort((a, b) => Number(hadWaiting(b)) - Number(hadWaiting(a)));
            let allowed = left[bucket] + free;
            let carried = free;
            for (const j of matches) {
              if (allowed <= 0) {
                dropped.add(j.id);
                continue;
              }
              allowed -= 1;
              if (carried > 0) {
                carried -= 1;
                continue;
              }
              j.starterCharge = bucket;
              out.push({ jobId: j.id, bucket });
            }
          }
          // Identity: the first attempt, then the redos.
          let firstLeft = left.identity;
          let redoLeft = left.identityRedo;
          for (const j of fresh) {
            if (dropped.has(j.id) || j.kind !== 'identity_prep') continue;
            const bucket: StarterBucket | null = firstLeft > 0 ? 'identity' : redoLeft > 0 ? 'identityRedo' : null;
            if (!bucket) {
              dropped.add(j.id);
              continue;
            }
            if (bucket === 'identity') firstLeft -= 1;
            else redoLeft -= 1;
            j.starterCharge = bucket;
            out.push({ jobId: j.id, bucket });
          }
          const kept = out.filter((c) => !dropped.has(c.jobId));
          // Saved with the wardrobe too: a failed receipt and a deleted job never erase the charge.
          if (kept.length) {
            db.onboarding ??= {};
            const have = new Set((db.onboarding.pendingCharges ?? []).map((c) => receiptKey(c.jobId, c.bucket)));
            const add = kept.filter((c) => !have.has(receiptKey(c.jobId, c.bucket))).map((c) => ({ jobId: c.jobId, bucket: c.bucket, amount: 1 }));
            if (add.length) db.onboarding.pendingCharges = [...(db.onboarding.pendingCharges ?? []), ...add];
          }
          if (charges) charges.push(...kept);
          else for (const c of kept) usage.chargeOnboarding(userId, c.jobId, c.bucket);
        }
      }
      if (dropped.size) db.jobs = db.jobs.filter((j) => !dropped.has(j.id));
      return [...dropped];
    },
    /** Receipts for what a saved write charged (see trim): each job is counted once, even when replayed. */
    commitOnboardingCharges(charges: StarterCharge[]) {
      for (const c of charges) usage.chargeOnboarding(userId, c.jobId, c.bucket);
    },
    finished: (kind: QuotaKind) => usage.addDone(userId, kind),
    cost: (usd: number) => usage.addCost(userId, owner, usd),
    /** A queued job may start: everything waits while the budget is spent, except the owner's. */
    canStart: () => !paused(),
    status(db: DB): QuotaStatus {
      // Every session read heals a ledger that missed the setup's close (a crash between the two writes).
      try {
        reconcileOnboarding(db);
      } catch {
        /* the paywall already follows the wardrobe; the next read tries again */
      }
      const counts = used(db);
      const kinds = Object.fromEntries(QUOTA_KINDS.map((k) => [k, { used: counts[k], limit: owner ? null : cfg.limits[k] }])) as QuotaStatus['kinds'];
      const base = { month: monthOf(), owner, paused: paused(), kinds, plan: owner ? null : row(db).plan, paywallRequired: paywallRequired(db), onboardingGrant: onboardingGrant(db) };
      return owner ? { ...base, spentUsd: round(usage.budgetSpent()), budgetUsd: cfg.budgetUsd, ownSpentUsd: round(usage.spent(userId)) } : base;
    },
  };
}
export type AccountQuota = ReturnType<typeof accountQuota>;

const round = (usd: number) => Math.round(usd * 100) / 100;

/**
 * The account's store with its allowances applied: every write drops new jobs beyond them, and jobs that
 * finish in a write are counted once it is saved.
 */
export function meteredStore(store: Store, quota: AccountQuota): Store {
  let chain: Promise<unknown> = Promise.resolve();
  // Starter charges saved with their jobs but not yet receipted (the first write after open, or a failed commit).
  let reconcile = true;
  return {
    ...store,
    mutate<T>(fn: (db: DB) => T, opts: MutateOpts = {}): Promise<T> {
      const run = chain.then(async () => {
        if (reconcile && fs.existsSync(store.dataDir)) {
          try {
            quota.reconcileCharges(store.read());
            reconcile = false;
          } catch {
            /* a missing folder or a busy ledger: the next write tries again */
          }
        }
        let finished: Job[] = [];
        let charges: StarterCharge[] = [];
        const out = await store.mutate((db) => {
          // Charges the wardrobe holds from earlier writes get their receipts first (inside the lock).
          quota.settlePendingCharges(db);
          const before = new Map(db.jobs.map((j) => [j.id, { kind: j.kind, state: j.state, lookId: j.lookId, variantId: j.variantId, lookVersion: j.lookVersion, starter: j.starter, stateNote: j.stateNote }] as const));
          const result = fn(db);
          const pendingCharges: StarterCharge[] = [];
          quota.trim(db, before, pendingCharges, opts);
          charges = pendingCharges;
          finished = db.jobs.filter((j) => j.state === 'done' && before.has(j.id) && before.get(j.id)!.state !== 'done');
          return result;
        }, opts);
        // Charged only after store.mutate validates and writes db.json cleanly, and before the next write enters the lock.
        // The charge is saved with the job, so a crash or a failed ledger write here is replayed (once) later.
        try {
          if (charges.length) quota.commitOnboardingCharges(charges);
        } catch {
          reconcile = true;
        }
        for (const j of finished) quota.finished(quotaKind(j));
        return out;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
