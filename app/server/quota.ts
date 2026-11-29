// Quotas and the monthly budget, accounts mode only.
// Every account has a monthly allowance per kind of AI work; finished jobs are counted in a small SQLite ledger
// (jobs can be deleted from a wardrobe, the ledger keeps the count). Every API call's cost is recorded too: once
// the accounts' total reaches MONTHLY_BUDGET_USD, generation pauses for everyone but the owner until the 1st.
// The owner has no allowance and their spending is kept apart from the budget.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DB, Job } from './schema.ts';
import { HttpError, type Store } from './store.ts';

export type QuotaKind = 'tryon' | 'packshot' | 'intake' | 'styling' | 'advice';
export const QUOTA_KINDS: QuotaKind[] = ['tryon', 'packshot', 'intake', 'styling', 'advice'];

/** Which allowance a job uses: «Підібрати», «Нові», onboarding plans/matches and shop searches share styling; identity setup counts as a try-on. */
export function quotaKind(job: Pick<Job, 'kind'>): QuotaKind {
  switch (job.kind ?? 'tryon') {
    case 'tryon':
    case 'identity_prep': return 'tryon';
    case 'packshot': return 'packshot';
    case 'intake': return 'intake';
    case 'advise': return 'advice';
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
export type StarterBucket = 'identity' | 'identityRedo' | 'starterPhotos' | 'triageRerender' | 'capsuleBootstrap' | 'starterTryon';
export const STARTER_BUCKETS: StarterBucket[] = ['identity', 'identityRedo', 'starterPhotos', 'triageRerender', 'capsuleBootstrap', 'starterTryon'];
/** What the free setup covers: 1 identity + 2 redos, 25 wardrobe photos, 5 picture redos, a proposal + 1 more, 6 try-ons. */
export const STARTER_GRANT_CAPS: Record<StarterBucket, number> = { identity: 1, identityRedo: 2, starterPhotos: 25, triageRerender: 5, capsuleBootstrap: 2, starterTryon: 6 };
export const SUBSCRIPTION_REQUIRED = 'Продовжити з підпискою Capsula Pro';
export const QUEUE_FULL_PREFIX = 'У черзі вже ';
/** The 402 every gated request answers once the free setup is over (or its bucket is used up). */
export const paywallError = (bucket?: StarterBucket) => new HttpError(402, SUBSCRIPTION_REQUIRED, { paywall: true, code: 'subscription_required', ...(bucket ? { bucket } : {}) });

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
  /** A `free` account in its free setup: the starter buckets apply. */
  const grantActive = (db?: DB) => {
    if (owner) return false;
    const r = row(db);
    return r.plan === 'free' && !r.onboardingCompletedAt;
  };
  const paywallRequired = (db?: DB) => {
    if (owner) return false;
    const r = row(db);
    return r.plan === 'free' && Boolean(r.onboardingCompletedAt);
  };
  /** The free setup may hold all its starter try-ons in the queue at once. */
  const queueCap = (db?: DB) => (grantActive(db) ? Math.max(cfg.tryonQueue, STARTER_GRANT_CAPS.starterTryon) : cfg.tryonQueue);
  /** Identity setup: the first attempt, then the redos. */
  const resolve = (bucket: StarterBucket, counts: Record<StarterBucket, number>): StarterBucket =>
    bucket === 'identity' && counts.identity >= STARTER_GRANT_CAPS.identity ? 'identityRedo' : bucket;
  const remaining = (): Record<StarterBucket, number> => {
    const counts = usage.onboardingCounts(userId);
    return Object.fromEntries(STARTER_BUCKETS.map((b) => [b, Math.max(0, STARTER_GRANT_CAPS[b] - counts[b])])) as Record<StarterBucket, number>;
  };
  function onboardingGrant(db?: DB): OnboardingGrant | null {
    if (owner) return null;
    const r = row(db);
    return { active: r.plan === 'free' && !r.onboardingCompletedAt, completed: Boolean(r.onboardingCompletedAt), remaining: remaining(), caps: { ...STARTER_GRANT_CAPS } };
  }
  /** Starter work beyond its bucket, or any gated work after the setup, asks for Capsula Pro. */
  function admitOnboarding(db: DB | undefined, bucket: StarterBucket, n = 1) {
    if (owner) return;
    const r = row(db);
    if (r.plan === 'pro') return;
    if (r.onboardingCompletedAt) throw paywallError();
    const counts = usage.onboardingCounts(userId);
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
    grantActive,
    onboardingGrant,
    admitOnboarding,
    spendOnboarding,
    /** Starter try-ons the setup may still queue by itself: the bucket while it runs, 6 for `pro` and the owner, none after. */
    starterTryonsLeft(db?: DB): number {
      if (owner || row(db).plan === 'pro') return STARTER_GRANT_CAPS.starterTryon;
      return grantActive(db) ? remaining().starterTryon : 0;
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
     * by hand with no AI work behind it: every new job goes. During the setup the starter buckets counted from jobs
     * (try-ons, picture redos of a piece that has one, photo recognitions) are spent here, inside the same lock as
     * the write that queued them, and nothing beyond a bucket is kept. Returns the dropped ids.
     */
    trim(db: DB, before: Map<string, Pick<Job, 'kind' | 'state' | 'lookId' | 'variantId' | 'lookVersion'>>, charges?: [StarterBucket, number][]): string[] {
      if (owner) return [];
      const fresh = db.jobs.filter((j) => !before.has(j.id) && (j.state === 'queued' || j.state === 'needs_data'));
      if (!fresh.length) return [];
      const r = row();
      const dropped = new Set<string>();
      const keptWaiting = new Set<string>();
      const liveIds = new Set(db.jobs.map((j) => j.id));
      const hadWaiting = (j: Job) => [...before].some(([id, b]) =>
        !liveIds.has(id) && tryonJob(b) && b.state === 'needs_data'
        && b.lookId === j.lookId && (b.variantId ?? undefined) === (j.variantId ?? undefined) && b.lookVersion === j.lookVersion);
      if (r.plan === 'free' && r.onboardingCompletedAt) {
        for (const j of fresh) dropped.add(j.id);
      } else {
        const queued = fresh.filter((j) => j.state === 'queued');
        const freshIds = new Set(fresh.map((j) => j.id));
        const counts = used(db, freshIds);
        let tryons = tryonsPending(db, freshIds);
        const stop = paused();
        const cap = r.plan === 'free' && !r.onboardingCompletedAt ? Math.max(cfg.tryonQueue, STARTER_GRANT_CAPS.starterTryon) : cfg.tryonQueue;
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
        if (r.plan === 'free' && !r.onboardingCompletedAt) {
          const left = remaining();
          // A try-on that replaces a waiting one (a picture arrived, the composition changed) is not a new one.
          const replaced = [...before].filter(([id, j]) => tryonJob(j) && (j.state === 'queued' || j.state === 'needs_data') && !liveIds.has(id)).length;
          const rerender = (j: Job) => j.kind === 'packshot' && Boolean(j.itemId && db.items.find((i) => i.id === j.itemId)?.packshotId);
          const buckets: [StarterBucket, (j: Job) => boolean, number][] = [
            ['starterTryon', (j) => tryonJob(j) && !keptWaiting.has(j.id), Math.max(0, replaced - keptWaiting.size)],
            ['triageRerender', rerender, 0],
            ['starterPhotos', (j) => j.kind === 'intake', 0],
          ];
          for (const [bucket, match, free] of buckets) {
            let allowed = left[bucket] + free;
            let kept = 0;
            for (const j of fresh) {
              if (dropped.has(j.id) || !match(j)) continue;
              if (allowed > 0) {
                allowed -= 1;
                kept += 1;
              } else dropped.add(j.id);
            }
            if (kept > free) {
              if (charges) charges.push([bucket, kept - free]);
              else usage.addOnboardingUsage(userId, bucket, kept - free);
            }
          }
        }
      }
      if (dropped.size) db.jobs = db.jobs.filter((j) => !dropped.has(j.id));
      return [...dropped];
    },
    commitOnboardingCharges(charges: [StarterBucket, number][]) {
      for (const [bucket, n] of charges) usage.addOnboardingUsage(userId, bucket, n);
    },
    finished: (kind: QuotaKind) => usage.addDone(userId, kind),
    cost: (usd: number) => usage.addCost(userId, owner, usd),
    /** A queued job may start: everything waits while the budget is spent, except the owner's. */
    canStart: () => !paused(),
    status(db: DB): QuotaStatus {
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
  return {
    ...store,
    mutate<T>(fn: (db: DB) => T): Promise<T> {
      const run = chain.then(async () => {
        let finished: Job[] = [];
        let charges: [StarterBucket, number][] = [];
        const out = await store.mutate((db) => {
          const before = new Map(db.jobs.map((j) => [j.id, { kind: j.kind, state: j.state, lookId: j.lookId, variantId: j.variantId, lookVersion: j.lookVersion }] as const));
          const result = fn(db);
          const pendingCharges: [StarterBucket, number][] = [];
          quota.trim(db, before, pendingCharges);
          charges = pendingCharges;
          finished = db.jobs.filter((j) => j.state === 'done' && before.has(j.id) && before.get(j.id)!.state !== 'done');
          return result;
        });
        // Charged only after store.mutate validates and writes db.json cleanly, and before the next write enters the lock.
        if (charges.length) quota.commitOnboardingCharges(charges);
        for (const j of finished) quota.finished(quotaKind(j));
        return out;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
