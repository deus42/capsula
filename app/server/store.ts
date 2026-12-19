import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DB } from './schema.ts';
import { validateDb } from './schema.ts';
import { hasLegacyVariants, migrateLookVariants } from './variants.ts';
import { reconcileUploadBatches, reviewFingerprints } from './upload-batch.ts';

export class HttpError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * `starterWake`: this write may wake a starter try-on parked for its picture or for queue room after an early exit
 * (the runner's own writes and a cancellation that opens queue room). Writes from a person's edits never do.
 */
export interface MutateOpts { starterWake?: boolean }

export interface Store {
  dataDir: string;
  read(): DB;
  mutate<T>(fn: (db: DB) => T, opts?: MutateOpts): Promise<T>;
  /** True when the last load fell back to the previous valid copy. */
  recovered(): boolean;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export const STORE_LOCK_FILE = 'db.lock.sqlite';
const SQLITE_BUSY = 5, SQLITE_LOCKED = 6;
const LOCK_WAIT_MS = 10_000;

export interface StoreLock {
  release(): void;
  /** The lock file this holder locked is still the one in place (nobody removed or replaced it). */
  intact(): boolean;
}

const unavailable = () => new HttpError(503, 'Сховище зайняте іншим процесом');
const brokenLock = () => new HttpError(503, 'Замок сховища пошкоджений');

/**
 * Cross-process lock through the operating system: an exclusive SQLite transaction on an empty `db.lock.sqlite`
 * (`node:sqlite`, built in; POSIX byte-range locks on macOS and Linux). The kernel releases it the moment its process
 * exits or crashes, so there is no stale lock to detect, no pid to trust and no timeout after which a lock could be
 * taken from a live writer: a frozen writer keeps it, and the others wait (503 after 10 s). Within one process every
 * store on the same folder shares one queue (`inProcess`), so requests never contend for the file among themselves.
 * The file is never written (it stays 0 bytes) and never removed while in use.
 */
function lockFileInode(file: string): number | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw brokenLock();
    try {
      fs.closeSync(fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600));
    } catch (e2) {
      if ((e2 as NodeJS.ErrnoException).code === 'EEXIST') return null; // another process created it: look again
      throw brokenLock();
    }
    st = fs.lstatSync(file);
  }
  // Never replace or unlink the lock path: a valid store lock is always an empty regular file.
  // Symlinks, directories, devices, and non-empty files (e.g. corrupt/WAL databases) fail closed immediately.
  if (!st.isFile() || st.size !== 0) throw brokenLock();
  return st.ino;
}

/** One attempt; never blocks. */
export function tryStoreLock(dataDir: string): StoreLock | null {
  const file = path.join(dataDir, STORE_LOCK_FILE);
  const ino = lockFileInode(file);
  if (ino === null) return null;
  let conn: DatabaseSync;
  try {
    conn = new DatabaseSync(file, { timeout: 0 });
  } catch {
    throw brokenLock();
  }
  try {
    conn.exec('BEGIN EXCLUSIVE');
  } catch (e) {
    conn.close();
    const code = (e as { errcode?: number }).errcode;
    if (code === SQLITE_BUSY || code === SQLITE_LOCKED) return null;
    throw brokenLock();
  }
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    try {
      conn.exec('ROLLBACK');
    } finally {
      conn.close();
    }
  };
  const intact = () => {
    try {
      const st = fs.lstatSync(file);
      return held && st.isFile() && st.size === 0 && st.ino === ino;
    } catch {
      return false;
    }
  };
  // The name may have been swapped between the check and the open: only a lock on the file in place counts.
  if (!intact()) {
    release();
    return null;
  }
  return { release, intact };
}

/** Waits for the lock without blocking the event loop (503 after 10 s). */
export async function acquireStoreLock(dataDir: string, waitMs = LOCK_WAIT_MS): Promise<StoreLock> {
  const started = Date.now();
  for (;;) {
    const lock = tryStoreLock(dataDir);
    if (lock) return lock;
    if (Date.now() - started > waitMs) throw unavailable();
    await wait(25);
  }
}

/** For one-off scripts (migrations): waits synchronously. */
export function lockStoreSync(dataDir: string, waitMs = LOCK_WAIT_MS): StoreLock {
  const started = Date.now();
  for (;;) {
    const lock = tryStoreLock(dataDir);
    if (lock) return lock;
    if (Date.now() - started > waitMs) throw unavailable();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}

/** One write queue per folder for the whole process, however many stores are opened on it. */
const inProcess = new Map<string, Promise<unknown>>();
function serialize<T>(dataDir: string, job: () => Promise<T>): Promise<T> {
  const key = path.resolve(dataDir);
  const run = (inProcess.get(key) ?? Promise.resolve()).then(job);
  const tail = run.catch(() => undefined);
  inProcess.set(key, tail);
  void tail.then(() => {
    if (inProcess.get(key) === tail) inProcess.delete(key);
  });
  return run;
}

/**
 * File store: one JSON document, cross-process lock, atomic replace and a
 * previous-valid backup. Every mutation reloads from disk inside the lock, so
 * concurrent writers (site and agent tooling) never overwrite each other blindly.
 */
export function createStore(dataDir: string, seed: () => DB): Store {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'db.json');
  const prev = path.join(dataDir, 'db.prev.json');
  let fellBack = false;
  let cache: { key: string; db: DB } | null = null;
  /** The seed served before it could be saved, so unlocked reads stay the same until the first locked write. */
  let unsaved: DB | null = null;

  function statKey(f: string): string | null {
    try {
      const s = fs.statSync(f);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return null;
    }
  }

  function parseValid(f: string): DB | null {
    try {
      const db = JSON.parse(fs.readFileSync(f, 'utf8')) as DB;
      // A database from before 28.11 names variants with `variantOf`: they become LookVariants on load (written back on the next change).
      if (hasLegacyVariants(db)) migrateLookVariants(db);
      return validateDb(db) ? null : db;
    } catch {
      return null;
    }
  }

  function writeAtomic(db: DB, lock: StoreLock) {
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, `${JSON.stringify(db, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      const existingKey = statKey(file);
      if (existingKey && ((cache && cache.key === existingKey) || parseValid(file))) fs.copyFileSync(file, prev);
      // Fence immediately before publish: if the lock file was replaced or removed meanwhile, never rename over db.json.
      if (!lock.intact()) throw unavailable();
      fs.renameSync(tmp, file);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* temp file may already be gone */
      }
      throw e;
    }
    const nextKey = statKey(file);
    cache = nextKey ? { key: nextKey, db: structuredClone(db) } : null;
  }

  function freshSeed(): DB {
    if (!unsaved) {
      const db = seed();
      const err = validateDb(db);
      if (err) throw new Error(`Початкові дані невалідні: ${err}`);
      unsaved = db;
    }
    return structuredClone(unsaved);
  }

  /** `lock`: when provided, the caller holds the store lock, so a missing database may be created. Unlocked loads never write. */
  function load(lock: StoreLock | null): DB {
    const key = statKey(file);
    if (key && cache && cache.key === key) {
      fellBack = false;
      return structuredClone(cache.db);
    }
    if (!key && !fs.existsSync(prev)) {
      if (!lock) {
        // Save the seed only under the lock; while another process holds it, serve the seed from memory.
        const acquired = tryStoreLock(dataDir);
        if (!acquired) {
          fellBack = false;
          return freshSeed();
        }
        try {
          return load(acquired);
        } finally {
          acquired.release();
        }
      }
      const db = freshSeed();
      writeAtomic(db, lock);
      unsaved = null;
      fellBack = false;
      return db;
    }
    const current = key ? parseValid(file) : null;
    if (current) {
      fellBack = false;
      cache = key ? { key, db: current } : null;
      return structuredClone(current);
    }
    cache = null;
    const backup = fs.existsSync(prev) ? parseValid(prev) : null;
    if (backup) {
      fellBack = true;
      return backup;
    }
    throw new Error('db.json пошкоджений і валідної резервної копії немає — дані не перезаписано');
  }

  return {
    dataDir,
    read: () => load(null),
    recovered: () => fellBack,
    mutate<T>(fn: (db: DB) => T): Promise<T> {
      return serialize(dataDir, async () => {
        const lock = await acquireStoreLock(dataDir);
        try {
          const db = load(lock);
          // The review fingerprints before the change: a change made elsewhere (a piece confirmed in the wardrobe, a
          // duplicate target taken out) moves the revision of a ready review.
          const reviews = reviewFingerprints(db);
          const out = fn(db);
          // After the change (and an account's trim, which runs inside fn), before validation: never queues work.
          reconcileUploadBatches(db, reviews);
          db.revision += 1;
          db.updatedAt = new Date().toISOString();
          const err = validateDb(db);
          if (err) throw new HttpError(422, err);
          writeAtomic(db, lock);
          fellBack = false;
          return out;
        } finally {
          lock.release();
        }
      });
    },
  };
}

export function now() {
  return new Date().toISOString();
}

export function newId(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Optimistic concurrency for editable entities. */
export function bump<T extends { rev: number; updatedAt?: string }>(entity: T, expectedRev: unknown) {
  if (typeof expectedRev === 'number' && expectedRev !== entity.rev) {
    throw new HttpError(409, 'Запис уже змінено в іншому місці — оновіть сторінку', entity);
  }
  entity.rev += 1;
  if ('updatedAt' in entity) entity.updatedAt = now();
}

export function findOr404<T extends { id: string }>(list: T[], id: string, label: string): T {
  const found = list.find((e) => e.id === id);
  if (!found) throw new HttpError(404, `${label} не знайдено`);
  return found;
}
