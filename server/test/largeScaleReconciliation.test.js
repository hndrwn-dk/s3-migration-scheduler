const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const Database = require('better-sqlite3');

// Stand in for mc with Node itself, as in reconciliationFailure.test.js. The
// summary reports 200,000 objects, so that runs take the large-scale path,
// unless a test provides its own.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-large-scale-'));
const dataDir = path.join(tmpDir, 'data');
const preload = path.join(tmpDir, 'fake-mc.js').replace(/\\/g, '/');
fs.mkdirSync(dataDir);
fs.writeFileSync(preload, `
  const fs = require('fs');
  const path = require('path');
  const args = process.argv.slice(1);
  if (args.includes('--summarize')) {
    const summary = path.join(process.env.FAKE_MC_DIR, 'summary');
    fs.writeFileSync(1, fs.existsSync(summary)
      ? fs.readFileSync(summary)
      : '\\nTotal Size: 1 GiB\\nTotal Objects: 200000\\n');
  } else {
    const side = args[1].startsWith('source-aws/') ? 'source' : 'destination';
    fs.writeFileSync(1, fs.readFileSync(path.join(process.env.FAKE_MC_DIR, side)));
  }
  process.exit(0);
`);

// Keep the real database file out of these tests.
const databaseFile = require.resolve('../services/database');
require.cache[databaseFile] = {
  id: databaseFile,
  filename: databaseFile,
  loaded: true,
  exports: {
    dbPath: path.join(dataDir, 'migrations.db'),
    importFromJSON: () => 0,
    cleanupInvalidMigrations() {},
    getAllMigrations: () => [],
    insertMigration() {},
    updateMigration() {}
  }
};

process.env.MC_PATH = process.execPath;
process.env.FAKE_MC_DIR = tmpDir;
process.env.NODE_OPTIONS = `--require "${preload}"`;

const minioClient = require('../services/minioClient');
const streamingReconciliation = require('../services/streamingReconciliation');

const ID = '3f2b8c1e-5d47-4a90-9c1b-0e6f7a8b9c0d';
const HASH_A = 'a'.repeat(32);
const HASH_B = 'b'.repeat(32);

const file = (key, size = 2, etag = HASH_A) => ({ status: 'success', type: 'file', key, size, etag });
const toLines = (items) => items.map((item) => JSON.stringify(item) + '\n').join('');
const numbered = (count) => Array.from({ length: count }, (_, i) => file(`folder/object-${i}.txt`));

test.beforeEach((t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  minioClient.estimationCache = undefined;
  fs.rmSync(path.join(tmpDir, 'summary'), { force: true });
});
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

async function reconcile(source, destination, logFile) {
  fs.writeFileSync(path.join(tmpDir, 'source'), typeof source === 'string' ? source : toLines(source));
  fs.writeFileSync(path.join(tmpDir, 'destination'), typeof destination === 'string' ? destination : toLines(destination));
  const migration = {
    id: ID,
    status: 'completed',
    logFile,
    startTime: new Date().toISOString(),
    errors: [],
    stats: { totalObjects: 0, transferredObjects: 0 },
    config: { source: 'source-aws/bucket', destination: 'target-aws/bucket' }
  };
  await minioClient.startReconciliation(migration);
  return migration;
}

function assertVerified(migration) {
  assert.deepStrictEqual(migration.errors, []);
  assert.deepStrictEqual(migration.reconciliation.differences, []);
  assert.strictEqual(migration.status, 'verified');
  assert.strictEqual(migration.reconciliation.status, 'completed');
}

function assertFailed(migration, message) {
  assert.strictEqual(migration.status, 'failed');
  assert.strictEqual(migration.reconciliation.status, 'failed');
  assert.match(migration.reconciliation.error, message);
}

test('matching listings of more than 100,000 objects verify', async () => {
  const count = 100500;
  const listing = toLines(numbered(count));
  const migration = await reconcile(listing, listing);
  assertVerified(migration);
  const stats = { objectCount: count, totalSize: count * 2 };
  assert.deepStrictEqual(migration.reconciliation.sourceStats, stats);
  assert.deepStrictEqual(migration.reconciliation.destStats, stats);
  assert.deepStrictEqual(migration.reconciliation.summary, {
    objectCountMatch: true,
    totalSizeMatch: true,
    differencesFound: false
  });
  assert.strictEqual(migration.reconciliation.stats.perfectMatches, count);
});

// More text than the summary command may return, as for a real large bucket.
const LONG_SUMMARY = '[2026-01-01 00:00:00 UTC]     2B STANDARD object.txt\n'.repeat(25000);

test('a bucket with too many objects to summarize takes the large-scale path', async () => {
  fs.writeFileSync(path.join(tmpDir, 'summary'), LONG_SUMMARY);
  const listing = toLines(numbered(100500));
  const migration = await reconcile(listing, listing);
  assertVerified(migration);
  assert.strictEqual(migration.reconciliation.stats?.perfectMatches, 100500);
});

test('a bucket below the limit is counted exactly', async () => {
  fs.writeFileSync(path.join(tmpDir, 'summary'), LONG_SUMMARY);
  fs.writeFileSync(path.join(tmpDir, 'source'), toLines(numbered(30000)));
  const estimate = await minioClient.estimateMigrationSize('source-aws/bucket');
  assert.strictEqual(estimate.estimatedObjects, 30000);
  assert.strictEqual(estimate.estimatedSize, 60000);
});

test('the totals come from the last lines of the summary, not from object names', async () => {
  fs.writeFileSync(path.join(tmpDir, 'summary'), [
    '[2026-01-01 00:00:00 UTC]     2B STANDARD Total: 500000 objects',
    '[2026-01-01 00:00:00 UTC] 1.5KiB STANDARD a.txt',
    '',
    'Total Size: 1.5 KiB',
    'Total Objects: 2',
    ''
  ].join('\n'));
  const estimate = await minioClient.estimateMigrationSize('source-aws/bucket');
  assert.strictEqual(estimate.estimatedObjects, 2);
  assert.strictEqual(estimate.estimatedSize, 1536);
});

const same = file('same.txt');
const cases = [
  ['a missing object', [same, file('a.txt', 5)], [same], 'missing', 'missingFiles', 5, 0],
  ['an extra object', [same], [same, file('a.txt', 5)], 'extra', 'extraFiles', 0, 5],
  ['a different size', [same, file('a.txt', 5)], [same, file('a.txt', 6)], 'size-differs', 'sizeDifferences', 5, 6],
  ['different content', [same, file('a.txt', 5)], [same, file('a.txt', 5, HASH_B)], 'differs', null, 5, 5]
];
for (const [name, source, destination, status, list, sourceSize, targetSize] of cases) {
  test(`${name} is reported as a difference`, async () => {
    const migration = await reconcile(source, destination);
    assert.strictEqual(migration.status, 'completed_with_differences');
    assert.strictEqual(migration.reconciliation.status, 'completed');
    assert.deepStrictEqual(
      migration.reconciliation.differences.map((d) => [d.path, d.status, d.sourceSize, d.targetSize]),
      [['a.txt', status, sourceSize, targetSize]]
    );
    if (list) assert.strictEqual(migration.reconciliation[list].length, 1);
  });
}

test('differences beyond the first comparison batch are found', async () => {
  const objects = numbered(12000);
  const migration = await reconcile(objects, objects.filter((o) => !/-(5|7777|11999)\.txt$/.test(o.key)));
  assert.strictEqual(migration.status, 'completed_with_differences');
  assert.strictEqual(migration.reconciliation.missingFiles.length, 3);
  assert.strictEqual(migration.reconciliation.stats.perfectMatches, 11997);
});

test('a long list of differences is shortened but counted in full', async () => {
  const logFile = path.join(tmpDir, 'migration.log');
  const extra = Array.from({ length: 2500 }, (_, i) => file(`extra-${i}`));
  const migration = await reconcile([same, file('z-missing.txt')], [same, ...extra], logFile);
  assert.strictEqual(migration.status, 'completed_with_differences');
  assert.strictEqual(migration.reconciliation.stats.missingInSource, 2500);
  assert.strictEqual(migration.reconciliation.differencesTruncated, true);
  assert.strictEqual(migration.reconciliation.extraFiles.length, 1000);
  assert.deepStrictEqual(migration.reconciliation.missingFiles.map((d) => d.path), ['z-missing.txt']);

  let log = '';
  for (let i = 0; i < 100 && !log.includes('FINAL BUCKET STATISTICS'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  }
  assert.match(log, /Total differences found: 2501, meaningful: 2501/);
  assert.match(log, /Extra files \(only in destination\): 2500/);
  assert.match(log, /first 1000 of each kind/);
});

test('an object whose name starts with "unknown-" still counts as a difference', async () => {
  const migration = await reconcile([same, file('unknown-report.txt')], [same]);
  assert.strictEqual(migration.status, 'completed_with_differences');
  assert.strictEqual(migration.reconciliation.missingFiles.length, 1);
});

test('a multipart ETag is not compared as a content hash', async () => {
  const migration = await reconcile([file('big.iso', 9, `${HASH_A}-2`)], [file('big.iso', 9, `${HASH_B}-7`)]);
  assertVerified(migration);
});

test('names with multi-byte characters survive being split between reads', async () => {
  const objects = Array.from({ length: 3000 }, (_, i) => file(`${'日本'.repeat(40)}-${i}`));
  const migration = await reconcile(objects.map((o) => ({ ...o, url: 'https://source.example.com' })), objects);
  assertVerified(migration);
});

test('the last line counts even without a newline', async () => {
  const migration = await reconcile([same, file('a.txt')], toLines([same, file('a.txt')]).trimEnd());
  assertVerified(migration);
});

test('a listing line that cannot be read fails the reconciliation', async () => {
  const listing = toLines([same]) + '{"status":"success","type":"file","key":"a.t\n';
  assertFailed(await reconcile(listing, listing), /inventory failed/);
});

for (const [name, pattern] of [['storing the inventory', /^\s*INSERT/i], ['comparing the inventory', /size-differs/]]) {
  test(`a database error while ${name} fails the reconciliation`, async (t) => {
    const prepare = Database.prototype.prepare;
    t.mock.method(Database.prototype, 'prepare', function (sql) {
      if (pattern.test(sql)) throw new Error('disk I/O error');
      return prepare.call(this, sql);
    });
    assertFailed(await reconcile([same], [same]), /disk I\/O error/);
  });
}

test('an object the database rejects fails the reconciliation', async () => {
  assertFailed(await reconcile([same, { status: 'success', type: 'file', size: 2 }], [same]), /source inventory failed/);
});

test('a run leaves no inventory file or listeners behind and can be repeated', async () => {
  await reconcile([same, file('old.txt')], [same, file('old.txt')]);
  const migration = await reconcile([same], [same]);
  assertVerified(migration);
  assert.deepStrictEqual(migration.reconciliation.sourceStats, { objectCount: 1, totalSize: 2 });
  assertFailed(await reconcile('not json\n', [same]), /source inventory failed/);
  assert.deepStrictEqual(fs.readdirSync(dataDir), [`reconciliation_report_${ID}.json`]);
  assert.strictEqual(streamingReconciliation.listenerCount('reconciliation:progress'), 0);
  assert.strictEqual(streamingReconciliation.listenerCount('reconciliation:complete'), 0);
});

test('an inventory left by an interrupted run is not reused', async () => {
  const leftover = path.join(dataDir, `reconciliation_${ID}.db`);
  fs.writeFileSync(leftover, 'left over from an earlier run');
  assertVerified(await reconcile([same], [same]));
  assert.strictEqual(fs.existsSync(leftover), false);
});

test('cleanup only accepts migration ids', async () => {
  const outside = path.join(tmpDir, 'keep.db');
  fs.writeFileSync(outside, 'keep');
  fs.mkdirSync(path.join(dataDir, 'reconciliation_x'), { recursive: true });
  await assert.rejects(streamingReconciliation.cleanupReconciliation('x/../../keep'), /not valid/);
  assert.ok(fs.existsSync(outside));
  fs.rmdirSync(path.join(dataDir, 'reconciliation_x'));
});
