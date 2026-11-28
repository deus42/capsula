// Moves every wardrobe onto LookVariants (28.11) before the new image serves it: legacy `variantOf` links and the
// near-copies the site used to fold at render time become variants under their look. The server migrates only
// databases that still have `variantOf` on load, so a wardrobe with near-copies alone needs this explicit run.
//
//   node scripts/migrate-variants.ts [--data-dir <dir>] [--dry-run] [--force]
//
// <dir> holds db.json (local mode) or users/<id>/db.json (accounts mode); default CAPSULA_DATA_DIR. Each changed
// wardrobe is backed up next to it as db.json.pre-variants-<timestamp> and replaced atomically under the store's
// lock. A wardrobe with a running job is refused (exit 1) unless --force. --dry-run writes nothing.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DB } from '../app/server/schema.ts';
import { validateDb } from '../app/server/schema.ts';
import { hasLegacyVariants, migrateLookVariants } from '../app/server/variants.ts';

export interface WardrobeReport {
  file: string;
  status: 'migrated' | 'unchanged' | 'would-migrate' | 'refused' | 'invalid';
  migrated: number;
  backup?: string;
  reason?: string;
}

/** Every wardrobe under a data folder: its own db.json, or one per account under users/. */
export function wardrobeFiles(dataDir: string): string[] {
  const own = path.join(dataDir, 'db.json');
  const users = path.join(dataDir, 'users');
  const accounts = fs.existsSync(users)
    ? fs.readdirSync(users, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(users, d.name, 'db.json')).filter((f) => fs.existsSync(f)).sort()
    : [];
  return [...(fs.existsSync(own) ? [own] : []), ...accounts];
}

/** The store's own cross-process lock (db.lock beside db.json), so a running server never writes in between. */
function lock(file: string): () => void {
  const lockFile = path.join(path.dirname(file), 'db.lock');
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => fs.rmSync(lockFile, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (Date.now() - started > 10_000) throw new Error(`${lockFile} is held by another process`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

export function migrateWardrobe(file: string, opts: { dryRun?: boolean; force?: boolean; stamp?: string } = {}): WardrobeReport {
  const release = opts.dryRun ? () => undefined : lock(file);
  try {
    const db = JSON.parse(fs.readFileSync(file, 'utf8')) as DB;
    const running = (db.jobs ?? []).filter((j) => j.state === 'running');
    if (running.length && !opts.force) return { file, status: 'refused', migrated: 0, reason: `${running.length} running job(s): ${running.map((j) => j.id).join(', ')}` };
    const legacy = hasLegacyVariants(db);
    const { migrated } = migrateLookVariants(db);
    const err = validateDb(db);
    if (err) return { file, status: 'invalid', migrated, reason: err };
    if (!migrated && !legacy) return { file, status: 'unchanged', migrated: 0 };
    if (opts.dryRun) return { file, status: 'would-migrate', migrated };
    const backup = `${file}.pre-variants-${opts.stamp ?? new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, backup);
    db.revision += 1;
    db.updatedAt = new Date().toISOString();
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, `${JSON.stringify(db, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    return { file, status: 'migrated', migrated, backup };
  } finally {
    release();
  }
}

export function main(argv: string[]): number {
  const flag = (name: string) => argv.includes(name);
  const at = argv.indexOf('--data-dir');
  const dataDir = at >= 0 ? argv[at + 1] : process.env.CAPSULA_DATA_DIR;
  if (!dataDir) {
    console.error('Usage: node scripts/migrate-variants.ts --data-dir <dir> [--dry-run] [--force] (or set CAPSULA_DATA_DIR)');
    return 2;
  }
  const files = wardrobeFiles(dataDir);
  if (!files.length) {
    console.error(`No db.json under ${dataDir}`);
    return 2;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reports = files.map((file) => {
    try {
      return migrateWardrobe(file, { dryRun: flag('--dry-run'), force: flag('--force'), stamp });
    } catch (e) {
      return { file, status: 'invalid', migrated: 0, reason: (e as Error).message } satisfies WardrobeReport;
    }
  });
  for (const r of reports) console.log(JSON.stringify({ ...r, file: path.relative(dataDir, r.file) || r.file, ...(r.backup ? { backup: path.relative(dataDir, r.backup) } : {}) }));
  return reports.some((r) => r.status === 'refused' || r.status === 'invalid') ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
