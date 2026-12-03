// Tenants: every account has its own folder with the same
// locked JSON store, media and job folders the single-user site uses. Local mode keeps one tenant — the owner's
// existing data in the project — exactly as before; accounts mode opens `<data>/users/<userId>/` per signed-in user.
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from './schema.ts';
import { MEASURE_KEYS, SCHEMA_VERSION } from './schema.ts';
import { HttpError, createStore, now, type Store } from './store.ts';
import { createRunner, type Limiter } from './runner.ts';
import type { OpenAIEngine } from './openai-engine.ts';
import { ACCOUNT_LIMITS } from './media.ts';
import { accountQuota, grandfatherExistingAccounts, meteredStore, paywallError, type AccountQuota, type QuotaConfig, type QuotaKind, type StarterBucket, type Usage } from './quota.ts';
import type { Ctx } from './routes.ts';

export type Runner = ReturnType<typeof createRunner>;
export interface Tenant {
  id: string;
  /** Root that stored media paths are relative to. */
  root: string;
  store: Store;
  runner: Runner;
  ctx: Ctx;
  /** Accounts mode: this account's monthly allowances. */
  quota?: AccountQuota;
}

/** Every API call's cost goes to the account's ledger. */
export const meteredEngine = (engine: OpenAIEngine, cost: (usd: number) => void): OpenAIEngine => ({
  ...engine,
  async json(req) {
    const out = await engine.json(req);
    if (out.usage) cost(out.usage.costUsd);
    return out;
  },
  async image(req) {
    const out = await engine.image(req);
    if (out.usage) cost(out.usage.costUsd);
    return out;
  },
});

/** A new account's wardrobe: empty, valid, nothing seeded from anyone else's data. */
export function emptyDb(): DB {
  const at = now();
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 1,
    updatedAt: at,
    photos: [], items: [], needs: [], products: [], looks: [], variants: [], capsules: [], jobs: [], results: [], comparisons: [],
    profile: {
      rev: 1,
      basePhotoIds: [],
      measurements: Object.fromEntries(MEASURE_KEYS.map((k) => [k, { value: null }])) as DB['profile']['measurements'],
      knownSizes: [],
      preferences: { comfort: '', materials: '', fit: '', branding: '' },
    },
    settings: { codexModel: 'gpt-6.1-sol', reasoningEffort: 'medium', tailscaleLogin: '' },
  } as DB;
}

export const AI_OWNER_ONLY = 'AI поки працює лише для власника сайту';

/** Account ids come from the auth database; anything else is refused before it can name a folder. */
const SAFE_ID = /^[A-Za-z0-9_-]{6,64}$/;

/** `aiOwnerOnly`: AI runs on the owner's own subscription, so only the owner and their test accounts may queue or start AI work. */
export function createTenants(opts: { projectRoot: string; dataDir: string; seed: () => DB; limiter?: Limiter; codexBin?: string; engine?: OpenAIEngine; quota?: { cfg: QuotaConfig; usage: Usage }; aiOwnerOnly?: boolean }) {
  const cache = new Map<string, Tenant>();
  // Once, before any request: wardrobes in use before plans existed keep their monthly allowances.
  if (opts.quota) grandfatherExistingAccounts(opts.dataDir, opts.quota.usage);

  function open(id: string, root: string, dataDir: string, seed: () => DB, account?: { owner: boolean; test?: boolean }): Tenant {
    const raw = createStore(dataDir, seed);
    const quota = account && opts.quota ? accountQuota(opts.quota.cfg, opts.quota.usage, id, account.owner) : undefined;
    const store = quota ? meteredStore(raw, quota) : raw;
    const engine = quota && opts.engine ? meteredEngine(opts.engine, quota.cost) : opts.engine;
    const noAI = Boolean(opts.aiOwnerOnly && account && !account.owner && !account.test);
    // Invited and test accounts start try-ons explicitly, preserving their monthly allowance.
    const autoTryOn = !account || account.owner;
    // The free setup's starter try-ons (accounts mode), read inside the write that queues them; the write counts
    // them. Without plans the setup queues up to six.
    const starter = quota ? { tryonsLeft: () => quota.starterTryonsLeft() } : undefined;
    // Try-ons waiting for a garment picture start again once it arrives: always where try-ons start by themselves,
    // and for an account while its free setup runs or it is on `pro` (never behind the paywall or without AI).
    // No wardrobe is passed on purpose: after an early exit the setup's own waiting try-ons still wake (see quota.trim).
    const resumeTryOns = autoTryOn ? () => true : () => Boolean(quota && !noAI && !quota.paywallRequired());
    // An early-exited setup closes by itself once its starter work settles: the account then moves to the paywall.
    // The same hook heals a ledger that missed a close the wardrobe already saved (idempotent).
    const onOnboardingComplete = quota ? () => void quota.completeOnboarding() : undefined;
    const reconcileOnboarding = quota ? () => void quota.reconcileOnboarding(store.read()) : undefined;
    const runner = createRunner(store, root, opts.codexBin, { limiter: opts.limiter, engine, canStart: noAI ? () => false : quota?.canStart, autoTryOn, resumeTryOns, starter, onOnboardingComplete, reconcileOnboarding });
    // Opening the account heals the ledger first: a setup the wardrobe closed, and starter charges saved with their
    // jobs but never receipted (a crash between the two writes).
    if (quota && fs.existsSync(path.join(dataDir, 'db.json'))) {
      try {
        const db = store.read();
        quota.reconcileOnboarding(db);
        quota.reconcileCharges(db);
      } catch {
        /* the paywall follows the wardrobe meanwhile; recover and the next write try again */
      }
    }
    const admit = noAI
      ? () => { throw new HttpError(403, AI_OWNER_ONLY); }
      : quota ? (kind: QuotaKind, n?: number) => quota.admit(store.read(), kind, n) : undefined;
    // Free-plan closure and paywall checks hold whenever plans exist — even in owner-only mode so an existing
    // signed-in Free account cannot reset its closed setup or slip a duplicate upload past 402.
    const plans = quota ? {
      paywallRequired: (db?: DB) => quota.paywallRequired(db ?? store.read()),
      paywall: () => { if (quota.paywallRequired(store.read())) throw paywallError(); },
      admitUpload: (starter: boolean, n?: number) => quota.admitUpload(store.read(), starter, n),
      completeOnboarding: () => void quota.completeOnboarding(),
      reconcileOnboarding: () => void quota.reconcileOnboarding(store.read()),
      ...(noAI ? {} : {
        admitStarter: (bucket: StarterBucket, n?: number) => quota.admitOnboarding(store.read(), bucket, n),
        spendStarter: (bucket: StarterBucket, n?: number) => quota.spendOnboarding(bucket, n),
        admitRerender: () => quota.admitRerender(store.read()),
      }),
    } : {};
    const limits = account && !account.owner ? ACCOUNT_LIMITS : undefined;
    const tenant: Tenant = { id, root, store, runner, quota, ctx: { store, projectRoot: root, drain: () => void runner.drain(), admit, ...plans, limits, autoTryOn, resumeTryOns } };
    // A run stopped by a restart continues when its account is opened again; an account's queue resumes too
    // (it may have waited for the budget). The owner's local site keeps its queue as it was left.
    void runner.recover().then((n) => (n > 0 || account ? runner.drain() : undefined)).catch(() => undefined);
    return tenant;
  }

  /** The owner's single local site: the project folder and its existing data. */
  function local(): Tenant {
    let t = cache.get('local');
    if (!t) cache.set('local', (t = open('local', opts.projectRoot, opts.dataDir, opts.seed)));
    return t;
  }

  const userRoot = (userId: string) => {
    if (!SAFE_ID.test(userId)) throw new Error('Unsafe account id');
    return path.join(opts.dataDir, 'users', userId);
  };

  /** `test`: one of the owner's test accounts, with an ordinary account's allowances. */
  function forUser(userId: string, owner = false, test = false): Tenant {
    let t = cache.get(userId);
    if (t && !fs.existsSync(t.root)) {
      t.runner.stop();
      cache.delete(userId);
      t = undefined;
    }
    if (!t) {
      const root = userRoot(userId);
      // A new folder is a new account: `free`, in its free setup, recorded before anything is written.
      if (opts.quota && !owner && !fs.existsSync(path.join(root, 'db.json'))) opts.quota.usage.ensurePlan(userId, 'free', null);
      cache.set(userId, (t = open(userId, root, root, emptyDb, { owner, test })));
    }
    return t;
  }

  /** What an account holds, for the admin: read from its file without opening it, so no queue starts. */
  function summary(userId: string): { photos: number; items: number; looks: number; capsules: number } | null {
    try {
      const db = JSON.parse(fs.readFileSync(path.join(userRoot(userId), 'db.json'), 'utf8')) as DB;
      return { photos: db.photos.length, items: db.items.length, looks: db.looks.length, capsules: db.capsules.length };
    } catch {
      return null;
    }
  }

  /** Account deletion: the queue stops, the whole folder goes and its counts are forgotten. */
  function remove(userId: string) {
    const root = userRoot(userId);
    cache.get(userId)?.runner.stop();
    cache.delete(userId);
    fs.rmSync(root, { recursive: true, force: true });
    opts.quota?.usage.forget(userId);
  }

  /** Stops every open tenant's runner and background timers (graceful shutdown). */
  function stopAll() {
    for (const t of cache.values()) t.runner.stop();
  }

  return { local, forUser, remove, userRoot, summary, stopAll };
}
