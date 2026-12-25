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

async function reconcile(replies, logFile) {
  fs.writeFileSync(repliesFile, JSON.stringify(replies));
  const migration = {
    id: 'm1',
    status: 'completed',
    logFile,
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
  test(`every '${status}' difference is counted when the list is shortened`, async (t) => {
    const lookup = t.mock.method(minioClient, 'getFileSizeFromUrl', async () => 7);
    const migration = await reconcile({ diff: { code: 1, stdout: differenceLines(1500, code) } });
    const { differences, counts, differencesTruncated } = migration.reconciliation;
    assert.strictEqual(migration.status, 'completed_with_differences');
    assert.strictEqual(counts.total, 1500);
    assert.strictEqual(differencesTruncated, true);
    assert.strictEqual(differences.length, 1000);
    assert.ok(differences.every((d) => d.status === status));
    assert.strictEqual(new Set(differences.map((d) => d.path)).size, 1000);
    assert.strictEqual(lookup.mock.callCount(), 2000);
  });
}

test('a list of 1,000 differences is complete', async (t) => {
  t.mock.method(minioClient, 'getFileSizeFromUrl', async () => 7);
  const migration = await reconcile({ diff: { code: 1, stdout: differenceLines(1000, 4) } });
  assert.strictEqual(migration.reconciliation.differences.length, 1000);
  assert.strictEqual(migration.reconciliation.differencesTruncated, false);
});

test('each kind of difference has its own limit and exact total', async (t) => {
  t.mock.method(minioClient, 'getFileSizeFromUrl', async () => 7);
  const consoleLog = t.mock.method(console, 'log', () => {});
  const logFile = path.join(tmpDir, 'migration.log');
  const extra = toLines(...Array.from({ length: 2500 }, (_, i) => ({
    status: 'success', first: '', second: `https://s3.example.com/copy/extra-${i}.txt`, diff: 6
  })));
  const migration = await reconcile({ diff: { code: 1, stdout: extra + ONE_DIFFERENCE + differenceLines(3, 4) } }, logFile);
  const { counts, differences, extraFiles, missingFiles, sizeDifferences } = migration.reconciliation;
  assert.deepStrictEqual(counts, { total: 2504, missing: 1, extra: 2500, size: 3 });
  assert.deepStrictEqual(
    [differences, extraFiles, missingFiles, sizeDifferences].map((list) => list.length),
    [1004, 1000, 1, 3]
  );

  let log = '';
  for (let i = 0; i < 100 && !log.includes('FINAL BUCKET STATISTICS'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  }
  assert.match(log, /Total differences found: 2504/);
  assert.match(log, /Extra files \(only in destination\): 2500/);
  assert.match(log, /first 1000 of each kind/);

  // The number of console lines does not grow with the number of differences.
  const printed = consoleLog.mock.calls.map(({ arguments: args }) => JSON.stringify(args)).join('\n');
  assert.ok(!printed.includes('extra-'), 'differences were printed');
  assert.ok(consoleLog.mock.callCount() < 100, `${consoleLog.mock.callCount()} console lines`);

  t.mock.method(database, 'getMigration', () => migration);
  const report = await minioClient.getMigrationLogs('m1');
  assert.match(report, /Extra files: 2500/);
  assert.match(report, /Total differences: 2504/);
});

for (const [name, line, list, expectedPath] of [
  ['a missing folder marker', { first: 'https://s3.example.com/bucket/photos/', second: '', diff: 5 }, 'missingFiles', 'photos/'],
  ['an extra folder marker', { first: '', second: 'https://s3.example.com/copy/a/b/', diff: 6 }, 'extraFiles', 'b/'],
  ['a changed folder marker', { first: 'https://s3.example.com/bucket/a/', second: 'https://s3.example.com/copy/a/', diff: 4 }, 'sizeDifferences', 'a/'],
  ['a name starting with "unknown-"', { first: 'https://s3.example.com/bucket/unknown-1.txt', second: '', diff: 5 }, 'missingFiles', 'unknown-1.txt'],
  ['an object named "unknown"', { first: 'https://s3.example.com/bucket/unknown', second: '', diff: 5 }, 'missingFiles', 'unknown']
]) {
  test(`${name} as the only difference is reported`, async () => {
    const migration = await reconcile({ diff: { stdout: toLines({ status: 'success', ...line }) } });
    assert.strictEqual(migration.status, 'completed_with_differences');
    assert.deepStrictEqual(migration.reconciliation[list].map((d) => d.path), [expectedPath]);
    assert.strictEqual(migration.reconciliation.counts.total, 1);
  });
}

test('a difference without object addresses still counts', async () => {
  const migration = await reconcile({ diff: { stdout: toLines({ status: 'success', diff: 3 }) } });
  assert.strictEqual(migration.status, 'completed_with_differences');
  assert.strictEqual(migration.reconciliation.differences.length, 1);
});

for (const line of ['{"status":"success","first":"https://s3.exa', 'null', '{}']) {
  test(`a comparison line that cannot be read fails the reconciliation: ${line}`, async () => {
    const migration = await reconcile({ diff: { code: 1, stdout: `${ONE_DIFFERENCE}${line}\n` } });
    assertFailed(migration, /could not be read/);
  });
}

test('a folder marker gets no size from the objects inside the folder', async () => {
  const migration = await reconcile({
    ls: { stdout: toLines(file('photos/a.jpg', 7)) },
    diff: { code: 1, stdout: toLines({ status: 'success', first: 'https://s3.example.com/bucket/photos/', second: '', diff: 5 }) }
  });
  assert.strictEqual(migration.reconciliation.missingFiles[0].sourceSize, 0);
});

test('updating sizes keeps every listed difference and the exact totals', async (t) => {
  const lookup = t.mock.method(minioClient, 'getFileSizeFromUrl', async () => 7);
  const marker = (i) => ({
    path: `${i}/`, status: 'missing', sourceSize: 0, targetSize: 0,
    sourceUrl: `https://s3.example.com/bucket/${i}/`, targetUrl: ''
  });
  const differences = [
    ...Array.from({ length: 1000 }, (_, i) => marker(i)),
    { ...missingWithoutSizes(1)[0], path: 'unknown-1.txt' }
  ];
  const counts = { total: 5000, missing: 5000, extra: 0, size: 0 };
  t.mock.method(database, 'getMigration', () => ({ id: 'm1', reconciliation: { differences, counts } }));
  const migration = await minioClient.updateReconciliationSizes('m1');
  assert.strictEqual(migration.reconciliation.missingFiles.length, 1001);
  assert.deepStrictEqual(migration.reconciliation.counts, counts);
  assert.strictEqual(lookup.mock.callCount(), 1);
  assert.strictEqual(differences[1000].sourceSize, 7);
});

test('a message that cannot be converted to text does not stop the caller', () => {
  const { broadcast } = require('../services/websocket');
  const circular = {};
  circular.self = circular;
  assert.doesNotThrow(() => broadcast({ type: 'migration_update', data: circular }, 'migrations'));
  assert.strictEqual(console.error.mock.callCount(), 1);
});

test('an unexpected reconciliation error marks the migration failed', async (t) => {
  t.mock.method(minioClient, 'startReconciliation', async () => { throw new Error('unexpected problem'); });
  const updates = t.mock.method(database, 'updateMigration', () => {});
  const migration = { id: 'm1', status: 'completed', startTime: new Date().toISOString(), errors: [], stats: {} };
  await minioClient.reconcileAfterCopy(migration);
  assertFailed(migration, /unexpected problem/);
  assert.strictEqual(updates.mock.calls.at(-1).arguments[1].status, 'failed');
});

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
