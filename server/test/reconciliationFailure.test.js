const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

// Stand in for mc with Node itself: a preloaded script looks up the reply for
// the command and path it was given, so these tests run real child processes.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-reconcile-'));
const preload = path.join(tmpDir, 'fake-mc.js').replace(/\\/g, '/');
const repliesFile = path.join(tmpDir, 'replies.json');
fs.writeFileSync(preload, `
  const fs = require('fs');
  const path = require('path');
  const args = process.argv.slice(1);
  const command = path.basename(args[0]);
  const replies = JSON.parse(fs.readFileSync(process.env.FAKE_MC_REPLIES, 'utf8'));
  const key = args.includes('--summarize') ? 'summarize' : command + ' ' + args[1];
  const reply = replies[key] || replies[command] || {};
  if (reply.stdout) fs.writeFileSync(1, reply.stdout);
  if (reply.stderr) fs.writeFileSync(2, reply.stderr);
  process.exit(reply.code || 0);
`);

// Keep the real database file out of these tests.
const databaseFile = require.resolve('../services/database');
require.cache[databaseFile] = {
  id: databaseFile,
  filename: databaseFile,
  loaded: true,
  exports: {
    dbPath: path.join(tmpDir, 'migrations.db'),
    importFromJSON: () => 0,
    cleanupInvalidMigrations() {},
    getAllMigrations: () => [],
    getMigration: () => null,
    insertMigration() {},
    updateMigration() {}
  }
};

process.env.MC_PATH = process.execPath;
process.env.FAKE_MC_REPLIES = repliesFile;
process.env.NODE_OPTIONS = `--require "${preload}"`;

const minioClient = require('../services/minioClient');
const database = require('../services/database');

const SOURCE = 'source-aws/bucket';
const DESTINATION = 'target-aws/bucket';

const toLines = (...items) => items.map((item) => JSON.stringify(item) + '\n').join('');
const file = (key, size) => ({ status: 'success', type: 'file', key, size });
const mcError = (message, cause, type) => ({
  status: 'error',
  error: { message, cause: { message: cause, error: {} }, type }
});
const ACCESS_DENIED = toLines(mcError('Unable to list folder.', 'Access Denied.', 'error'));
const ONE_DIFFERENCE = toLines({
  status: 'success',
  first: 'https://s3.example.com/bucket/a.txt',
  second: '',
  diff: 5
});

test.beforeEach((t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  minioClient.estimationCache = undefined;
});
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

async function reconcile(replies) {
  fs.writeFileSync(repliesFile, JSON.stringify(replies));
  const migration = {
    id: 'm1',
    status: 'completed',
    startTime: new Date().toISOString(),
    errors: [],
    stats: { totalObjects: 0, transferredObjects: 0 },
    config: { source: SOURCE, destination: DESTINATION }
  };
  await minioClient.startReconciliation(migration);
  return migration;
}

function assertFailed(migration, message) {
  assert.strictEqual(migration.status, 'failed');
  assert.strictEqual(migration.reconciliation.status, 'failed');
  assert.match(migration.reconciliation.error, message);
  assert.ok(migration.reconciliation.endTime);
  assert.strictEqual(migration.errors.length, 1);
  assert.match(migration.errors[0], message);
}

test('a fatal mc diff error fails the reconciliation with the mc message', async () => {
  const migration = await reconcile({
    ls: { stdout: toLines(file('a.txt', 2)) },
    diff: {
      code: 1,
      stdout: toLines(mcError("Unable to stat 'target-aws/bucket'.", 'Bucket does not exist.', 'fatal'))
    }
  });
  assertFailed(migration, /Unable to stat 'target-aws\/bucket'\. Bucket does not exist\./);
});

test('an mc diff error line fails the reconciliation even with exit code 0', async () => {
  const migration = await reconcile({
    ls: { stdout: toLines(file('a.txt', 2)) },
    diff: { stdout: toLines(mcError('Unable to list comparison retrying..', 'Access Denied.', 'error')) }
  });
  assertFailed(migration, /Access Denied\./);
});

test('an error after some differences still fails the comparison', async () => {
  const migration = await reconcile({
    ls: { stdout: toLines(file('a.txt', 2)) },
    diff: { code: 1, stdout: ONE_DIFFERENCE + ACCESS_DENIED }
  });
  assertFailed(migration, /Access Denied\./);
});

test('mc diff failing without any output fails the reconciliation', async () => {
  const migration = await reconcile({ diff: { code: 1 } });
  assertFailed(migration, /Directory comparison failed/);
});

test('mc diff failing with plain text on stderr reports that text', async () => {
  const migration = await reconcile({ diff: { code: 1, stderr: 'connection refused' } });
  assertFailed(migration, /connection refused/);
});

for (const [name, bucket] of [['source', SOURCE], ['destination', DESTINATION]]) {
  test(`a failed ${name} listing fails the reconciliation with the mc message`, async () => {
    const migration = await reconcile({ [`ls ${bucket}`]: { code: 1, stdout: ACCESS_DENIED } });
    assertFailed(migration, /Unable to list folder\. Access Denied\./);
    assert.ok(migration.reconciliation.error.includes(bucket));
  });
}

test('exit code 1 with real differences is reported as differences', async () => {
  const migration = await reconcile({
    ls: { stdout: toLines(file('a.txt', 2)) },
    diff: { code: 1, stdout: ONE_DIFFERENCE }
  });
  assert.strictEqual(migration.status, 'completed_with_differences');
  assert.strictEqual(migration.reconciliation.status, 'completed');
  assert.strictEqual(migration.reconciliation.missingFiles.length, 1);
  assert.deepStrictEqual(migration.errors, []);
});

test('empty buckets still verify', async () => {
  const migration = await reconcile({});
  assert.strictEqual(migration.status, 'verified');
  assert.deepStrictEqual(migration.reconciliation.sourceStats, { objectCount: 0, totalSize: 0 });
  assert.deepStrictEqual(migration.errors, []);
});

test('a listing larger than one megabyte is counted in full', async () => {
  const count = 12000;
  const listing = toLines(...Array.from({ length: count }, (_, i) => file(`${'x'.repeat(80)}-${i}`, 2)));
  assert.ok(listing.length > 1024 * 1024);
  const migration = await reconcile({ ls: { stdout: listing } });
  assert.strictEqual(migration.status, 'verified');
  assert.deepStrictEqual(migration.reconciliation.destStats, { objectCount: count, totalSize: count * 2 });
});

const differenceLines = (count, code) => toLines(...Array.from({ length: count }, (_, i) => ({
  status: 'success',
  first: `https://s3.example.com/bucket/${i}.txt`,
  second: `https://s3.example.com/copy/${i}.txt`,
  diff: code
})));

const missingWithoutSizes = (count) => Array.from({ length: count }, (_, i) => ({
  path: `${i}.txt`,
  status: 'missing',
  sourceSize: 0,
  targetSize: 0,
  sourceUrl: `https://s3.example.com/bucket/${i}.txt`,
  targetUrl: ''
}));

// Counts the size lookups that are running mc at the same time.
function trackSizeLookups(t) {
  const lookups = { active: 0, peak: 0, total: 0 };
  const runMc = minioClient.runMc.bind(minioClient);
  t.mock.method(minioClient, 'runMc', (args, options, callback) => {
    if (!/\.txt$/.test(args[1])) return runMc(args, options, callback);
    lookups.total++;
    lookups.peak = Math.max(lookups.peak, ++lookups.active);
    return runMc(args, options, (...result) => {
      lookups.active--;
      callback(...result);
    });
  });
  return lookups;
}

test('size lookups run a few at a time across reconciliations', async (t) => {
  const lookups = trackSizeLookups(t);
  const replies = {
    ls: { stdout: toLines(file('a.txt', 7)) },
    diff: { code: 1, stdout: differenceLines(12, 4) }
  };
  const migrations = await Promise.all([reconcile(replies), reconcile(replies)]);
  for (const migration of migrations) {
    assert.strictEqual(migration.status, 'completed_with_differences');
    assert.strictEqual(migration.reconciliation.sizeDifferences.length, 12);
    assert.ok(migration.reconciliation.differences.every((d) => d.sourceSize === 7 && d.targetSize === 7));
  }
  assert.strictEqual(lookups.total, 48);
  assert.ok(lookups.peak > 1 && lookups.peak <= 8, `${lookups.peak} lookups ran at once`);
});

test('updating sizes later also runs a few lookups at a time', async (t) => {
  const lookups = trackSizeLookups(t);
  fs.writeFileSync(repliesFile, JSON.stringify({ ls: { stdout: toLines(file('a.txt', 7)) } }));
  const differences = missingWithoutSizes(24);
  t.mock.method(database, 'getMigration', () => ({ id: 'm1', reconciliation: { differences } }));
  const migration = await minioClient.updateReconciliationSizes('m1');
  assert.strictEqual(migration.reconciliation.missingFiles.length, 24);
  assert.ok(migration.reconciliation.differences.every((d) => d.sourceSize === 7));
  assert.strictEqual(lookups.total, 24);
  assert.ok(lookups.peak > 1 && lookups.peak <= 8, `${lookups.peak} lookups ran at once`);
});

for (const [code, status] of [[4, 'size-differs'], [6, 'differs']]) {
  test(`every '${status}' difference is reported when only some get a size lookup`, async (t) => {
    const lookup = t.mock.method(minioClient, 'getFileSizeFromUrl', async () => 7);
    const migration = await reconcile({ diff: { code: 1, stdout: differenceLines(1500, code) } });
    const { differences } = migration.reconciliation;
    assert.strictEqual(migration.status, 'completed_with_differences');
    assert.strictEqual(differences.length, 1500);
    assert.ok(differences.every((d) => d.status === status));
    assert.strictEqual(new Set(differences.map((d) => d.path)).size, 1500);
    assert.strictEqual(lookup.mock.callCount(), 2000);
  });
}

test('updating sizes again continues with the differences that have none', async (t) => {
  const lookup = t.mock.method(minioClient, 'getFileSizeFromUrl', async () => 7);
  const differences = missingWithoutSizes(1500);
  t.mock.method(database, 'getMigration', () => ({ id: 'm1', reconciliation: { differences } }));
  const first = await minioClient.updateReconciliationSizes('m1');
  assert.strictEqual(first.reconciliation.missingFiles.length, 1500);
  assert.strictEqual(lookup.mock.callCount(), 1000);
  await minioClient.updateReconciliationSizes('m1');
  assert.strictEqual(lookup.mock.callCount(), 1500);
  assert.ok(differences.every((d) => d.sourceSize === 7));
});

test('a failed listing during large-scale reconciliation is never verified', async () => {
  const migration = await reconcile({
    summarize: { stdout: '\nTotal Size: 1 GiB\nTotal Objects: 200000\n' },
    [`ls ${DESTINATION}`]: { code: 1, stdout: ACCESS_DENIED }
  });
  assertFailed(migration, /destination inventory failed: Unable to list folder\. Access Denied\./);
});
