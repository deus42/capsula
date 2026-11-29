// The owner's test accounts from the command line, for agents and scripts with shell access to the host (the same
// accounts the owner manages in Profile → «Адмін»). It works on the auth database the running server uses.
//
//   node scripts/test-account.ts list
//   node scripts/test-account.ts create [name]   a new test account and its first one-time sign-in link
//   node scripts/test-account.ts link <name|id>   a one-time sign-in link (single use, valid 10 minutes)
//   node scripts/test-account.ts plan <name|id> <free|pro>   the account's plan: free (setup, then paywall) or pro
//   node scripts/test-account.ts delete <id>      deletes ONE test account by its exact id (refuses any other account)
//
// Reads CAPSULA_DATA_DIR (the folder holding app.sqlite) and BETTER_AUTH_URL (the site address for the link),
// as the server does. In the container: docker exec capsula-capsula-1 node /srv/capsula/scripts/test-account.ts …
// «Адмін» removes a test account too (and stops its queue). `delete` is for agents and the E2E run: it checks the
// id against the test accounts only, then removes that account's sign-in records, its folder and its counts.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TEST_LINK_MINUTES, testAccounts } from '../app/server/test-accounts.ts';
import { createUsage } from '../app/server/quota.ts';

const [command, ...rest] = process.argv.slice(2);
const dataDir = process.env.CAPSULA_DATA_DIR;
const base = process.env.BETTER_AUTH_URL ? new URL(process.env.BETTER_AUTH_URL).origin : null;
const file = dataDir ? path.join(dataDir, 'app.sqlite') : '';
if (!dataDir || !base || !fs.existsSync(file)) {
  console.error('Set CAPSULA_DATA_DIR (with app.sqlite, created by the server in accounts mode) and BETTER_AUTH_URL.');
  process.exit(2);
}
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 5000');
const tests = testAccounts(db);
const linkOf = (id: string) => `${base}/t/${tests.link(id)}`;
/** Account ids as the server accepts them for a folder name (tenants.ts SAFE_ID). */
const SAFE_ID = /^[A-Za-z0-9_-]{6,64}$/;

if (command === 'list') {
  for (const a of tests.list()) console.log(`${a.name}\t${a.id}\t${a.createdAt}`);
} else if (command === 'create') {
  const account = tests.create(rest.join(' ') || undefined);
  // A new account is `free` in its free setup, recorded at once (never inferred later from its wardrobe).
  const usage = createUsage(path.join(dataDir, 'usage.sqlite'));
  usage.ensurePlan(account.id, 'free', null);
  usage.close();
  console.log(`${account.name}\t${account.id}`);
  console.log(linkOf(account.id));
} else if (command === 'link' && rest.length) {
  const account = tests.find(rest.join(' '));
  if (!account) {
    console.error('No such test account.');
    process.exit(1);
  }
  console.log(linkOf(account.id));
  console.error(`Single use, valid ${TEST_LINK_MINUTES} minutes.`);
} else if (command === 'plan' && rest.length >= 2 && (rest.at(-1) === 'free' || rest.at(-1) === 'pro')) {
  // A test account by name or id; any other account by its exact id (the owner's operators).
  const who = rest.slice(0, -1).join(' ');
  const id = tests.find(who)?.id ?? (db.prepare('SELECT id FROM user WHERE id = ?').get(who) as { id: string } | undefined)?.id;
  if (!id) {
    console.error('No such account.');
    process.exit(1);
  }
  const usage = createUsage(path.join(dataDir, 'usage.sqlite'));
  const row = usage.setPlan(id, rest.at(-1) as 'free' | 'pro');
  usage.close();
  console.log(`${row.userId}\t${row.plan}${row.onboardingCompletedAt ? '\tsetup finished' : ''}`);
} else if (command === 'delete' && rest.length === 1) {
  // Only an exact id that is a test account (never a name, never a real or the owner's account).
  const id = rest[0];
  if (!SAFE_ID.test(id) || !tests.isTest(id)) {
    console.error(`Refusing to delete ${JSON.stringify(id)}: not a test account.`);
    db.close();
    process.exit(1);
  }
  const root = path.join(dataDir, 'users', id);
  if (!tests.remove(id)) {
    console.error(`Refusing to delete ${id}: not a test account.`);
    db.close();
    process.exit(1);
  }
  fs.rmSync(root, { recursive: true, force: true });
  if (fs.existsSync(path.join(dataDir, 'usage.sqlite'))) {
    const usage = createUsage(path.join(dataDir, 'usage.sqlite'));
    usage.forget(id);
    usage.close();
  }
  console.log(`${id}\tdeleted`);
} else {
  console.error('Usage: node scripts/test-account.ts list | create [name] | link <name|id> | plan <name|id> <free|pro> | delete <id>');
  process.exit(2);
}
db.close();
