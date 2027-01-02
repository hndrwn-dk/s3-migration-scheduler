const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const express = require('express');

// Stand in for mc with Node itself: a preloaded script prints the arguments it
// received and exits, so these tests run real child processes.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-args-'));
const preload = path.join(tmpDir, 'fake-mc.js').replace(/\\/g, '/');
const argsFile = path.join(tmpDir, 'args.jsonl');
fs.writeFileSync(preload, `
  const path = require('path');
  const args = process.argv.slice(1);
  if (args.length) args[0] = path.basename(args[0]);
  // The alias lookup is answered here and left out of the recorded calls.
  if (args.join(' ') === 'alias list --json') {
    if (process.env.FAKE_MC_ALIAS_LIST === 'fail') process.exit(1);
    if (process.env.FAKE_MC_ALIAS_LIST === 'garbled') {
      process.stdout.write('not json\\n');
      process.exit(0);
    }
    for (const alias of ['source-aws', 'target-aws']) {
      process.stdout.write(JSON.stringify({ status: 'success', alias, secretKey: 'LIST-MARKER' }) + '\\n');
    }
    process.exit(0);
  }
  require('fs').appendFileSync(process.env.FAKE_MC_ARGS_FILE, JSON.stringify(args) + '\\n');
  if (process.env.FAKE_MC_FAIL) process.exit(1);
  if (process.env.FAKE_MC_TEXT) {
    process.stdout.write(process.env.FAKE_MC_TEXT);
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ status: 'same', key: 'bucket-a/', type: 'folder', size: 7 }) + '\\n');
  process.exit(0);
`);

// Keep the real database file out of these tests.
const databaseFile = require.resolve('../services/database');
require.cache[databaseFile] = {
  id: databaseFile,
  filename: databaseFile,
  loaded: true,
  exports: {
    importFromJSON: () => 0,
    cleanupInvalidMigrations() {},
    getAllMigrations: () => [],
    insertMigration() {},
    updateMigration() {}
  }
};

process.env.MC_PATH = process.execPath;
process.env.FAKE_MC_ARGS_FILE = argsFile;
process.env.NODE_OPTIONS = `--require "${preload}"`;

const minioClient = require('../services/minioClient');
const streamingReconciliation = require('../services/streamingReconciliation');
const bucketRoutes = require('../routes/buckets');
const { assertS3Path } = require('../services/mcCommand');

const SHELL_TEXT = '$(echo x) & echo y; `echo z` "q" %PATH%';

test.beforeEach(() => fs.rmSync(argsFile, { force: true }));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function recordedCalls() {
  if (!fs.existsSync(argsFile)) return [];
  return fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
}

async function withServer(run) {
  const app = express();
  app.use(express.json());
  app.use('/api/buckets', bucketRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    return await run(`http://127.0.0.1:${server.address().port}/api/buckets`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

test('the arbitrary command route is gone', async () => {
  await withServer(async (base) => {
    const res = await postJson(`${base}/test-command`, { command: 'echo hello' });
    assert.strictEqual(res.status, 404);
  });
});

test('listBuckets passes the alias as one argument', async () => {
  const buckets = await minioClient.listBuckets('source-aws');
  assert.strictEqual(buckets[0].name, 'bucket-a');
  assert.deepStrictEqual(recordedCalls(), [['ls', 'source-aws', '--json']]);
});

test('list route rejects a malformed alias without starting a process', async () => {
  await withServer(async (base) => {
    for (const alias of ['x || echo y', '--config-dir', 'a/b']) {
      const res = await fetch(`${base}/list/${encodeURIComponent(alias)}`);
      assert.strictEqual(res.status, 400, alias);
    }
  });
  assert.deepStrictEqual(recordedCalls(), []);
});

test('info route rejects a malformed bucket name', async () => {
  await withServer(async (base) => {
    for (const bucket of ['b & echo y', '..%2Fx', '-r']) {
      const target = bucket.includes('%') ? bucket : encodeURIComponent(bucket);
      const res = await fetch(`${base}/info/source-aws/${target}`);
      assert.strictEqual(res.status, 400, bucket);
    }
  });
  assert.deepStrictEqual(recordedCalls(), []);
});

test('alias keys reach mc unchanged, including shell characters', async () => {
  await minioClient.configureAlias('source-aws', 'https://s3.example.com', 'AKIA', SHELL_TEXT);
  assert.deepStrictEqual(recordedCalls(), [
    ['alias', 'set', 'source-aws', 'https://s3.example.com', 'AKIA', SHELL_TEXT]
  ]);
});

test('alias configuration rejects endpoints that are not plain http(s) URLs', async () => {
  for (const endpoint of ['http://', 'ftp://host', 'https://user:pass@host', 'https://host x']) {
    await assert.rejects(
      minioClient.configureAlias('source-aws', endpoint, 'AKIA', 'secret'),
      (error) => error.status === 400,
      endpoint
    );
  }
  assert.deepStrictEqual(recordedCalls(), []);
});

test('alias route keeps credentials out of logs and error responses', async (t) => {
  const lines = [];
  for (const method of ['log', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => lines.push(require('util').format(...args)));
  }
  process.env.FAKE_MC_FAIL = '1';
  try {
    await withServer(async (base) => {
      const res = await postJson(`${base}/alias`, {
        name: 'source-aws',
        endpoint: 'https://s3.example.com',
        accessKey: 'ACCESS-MARKER',
        secretKey: 'SECRET-MARKER'
      });
      assert.strictEqual(res.status, 500);
      assert.doesNotMatch(await res.text(), /-MARKER/);
    });
  } finally {
    delete process.env.FAKE_MC_FAIL;
  }
  assert.strictEqual(recordedCalls().length, 1);
  assert.doesNotMatch(lines.join('\n'), /-MARKER/);
});

test('object names from listings are passed through as plain text', async () => {
  const objectPath = `source-aws/bucket/${SHELL_TEXT}.txt`;
  assert.strictEqual(await minioClient.getFileSizeFromUrl(objectPath), 7);
  assert.deepStrictEqual(recordedCalls(), [['ls', objectPath, '--json']]);
});

test('bucket comparison and statistics pass paths as single arguments', async () => {
  const source = 'source-aws/bucket/my folder';
  await minioClient.getBucketStats(source);
  await minioClient.getBucketListing(source);
  await minioClient.getQuickBucketStats(source);
  await minioClient.compareDirectories(source, 'target-aws/bucket');
  assert.deepStrictEqual(recordedCalls(), [
    ['ls', source, '--recursive', '--json'],
    ['ls', source, '--recursive', '--summarize'],
    ['ls', source, '--recursive', '--summarize'],
    ['diff', source, 'target-aws/bucket', '--json']
  ]);
});

test('sampling and streaming inventory run mc without a shell', async (t) => {
  t.mock.method(streamingReconciliation, 'processBucketChunk', () => {});
  const source = 'source-aws/bucket/$(echo x)';
  await minioClient.performSamplingEstimation(source, 10);
  await streamingReconciliation.streamBucketInventory(
    { id: 'm1', reconciliation: { config: { chunkSize: 10 }, progress: {} } },
    'source',
    source
  );
  const expected = ['ls', source, '--recursive', '--json'];
  assert.deepStrictEqual(recordedCalls(), [expected, expected]);
});

test('mirror passes options and paths to mc as separate arguments', async () => {
  const logFile = path.join(tmpDir, 'mirror.log');
  const migration = {
    id: 'm2',
    logFile,
    errors: [],
    stats: {},
    config: {
      source: 'source-aws/bucket/my folder',
      destination: 'target-aws/bucket',
      options: { overwrite: true, exclude: ['*.tmp', 'a & b'], checksum: 'SHA256', retry: true }
    }
  };
  // Stop the post-copy reconciliation: only the mirror call matters here.
  minioClient.startReconciliation = async () => {};
  await minioClient.executeMigration(migration);
  await new Promise((resolve) => migration.process.once('close', resolve));
  assert.deepStrictEqual(recordedCalls()[0], [
    'mirror', '--json', '--summary', '--overwrite',
    '--exclude', '*.tmp', '--exclude', 'a & b',
    '--checksum', 'SHA256', '--retry',
    'source-aws/bucket/my folder', 'target-aws/bucket'
  ]);
});

test('startMigration rejects malformed paths and options', async () => {
  const good = { source: 'source-aws/bucket', destination: 'target-aws/bucket' };
  const bad = [
    { ...good, source: '--config-dir/x' },
    { ...good, source: 'source-aws/../etc' },
    { ...good, source: 'source-aws/bucket/a\\..\\..\\b' },
    { ...good, destination: 'target-aws/bucket/a/..\\b' },
    { ...good, destination: 'target-aws/buck;et' },
    { ...good, destination: 'target-aws/bucket/line\nbreak' },
    { ...good, source: ['source-aws/bucket'] },
    { ...good, options: { checksum: 'SHA256 --remove' } },
    { ...good, options: { exclude: 'not-a-list' } },
    { ...good, options: { exclude: [{}] } }
  ];
  for (const config of bad) {
    await assert.rejects(
      minioClient.startMigration(config),
      (error) => error.status === 400,
      JSON.stringify(config)
    );
  }
  assert.deepStrictEqual(recordedCalls(), []);
});

test('backslashes stay allowed inside a prefix', () => {
  const value = 'source-aws/bucket/a\\b..c';
  assert.strictEqual(assertS3Path(value), value);
});

function storedMigration(id, config) {
  return {
    id,
    logFile: path.join(tmpDir, `${id}.log`),
    status: 'starting',
    startTime: new Date().toISOString(),
    errors: [],
    stats: {},
    config: { options: {}, ...config }
  };
}

test('startMigration requires both aliases to be configured', async () => {
  for (const config of [
    { source: 'other/bucket', destination: 'target-aws/bucket' },
    { source: 'source-aws/bucket', destination: 'other/bucket' },
    { source: 'SOURCE-AWS/bucket', destination: 'target-aws/bucket' }
  ]) {
    await assert.rejects(
      minioClient.startMigration(config),
      (error) => error.status === 400 && /not configured/.test(error.message),
      JSON.stringify(config)
    );
  }
  assert.deepStrictEqual(recordedCalls(), []);
});

test('a stored migration checks its aliases again when it runs', async () => {
  const migration = storedMigration('m3', { source: 'other/bucket', destination: 'target-aws/bucket' });
  await minioClient.startScheduledMigration(migration);
  assert.strictEqual(migration.status, 'failed');
  assert.match(migration.errors.join(), /not configured/);
  assert.strictEqual(migration.process, undefined);
  assert.deepStrictEqual(recordedCalls(), []);
});

test('bucket listing and details require a configured alias', async () => {
  await withServer(async (base) => {
    for (const route of ['list/other', 'info/other/bucket', 'analyze/other/bucket']) {
      const res = await fetch(`${base}/${route}`);
      assert.strictEqual(res.status, 400, route);
    }
  });
  assert.deepStrictEqual(recordedCalls(), []);
});

test('bucket listing leaves out messages of the client itself', async (t) => {
  process.env.FAKE_MC_TEXT = ['mcli: note one', 'mcli.exe: note two', 'mc: note three', 'mcli-guide.txt'].join('\n');
  t.after(() => { delete process.env.FAKE_MC_TEXT; });

  const listing = await minioClient.getBucketListing('source-aws/messages');
  assert.doesNotMatch(listing, /note/);
  assert.match(listing, /^mcli-guide\.txt$/m);
});

test('nothing starts when the alias list cannot be read', async (t) => {
  const lines = [];
  for (const method of ['log', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => lines.push(require('util').format(...args)));
  }
  const config = { source: 'source-aws/bucket', destination: 'target-aws/bucket' };
  try {
    for (const mode of ['fail', 'garbled']) {
      process.env.FAKE_MC_ALIAS_LIST = mode;
      await assert.rejects(minioClient.startMigration({ ...config }), mode);
      await assert.rejects(minioClient.executeMigration(storedMigration(`m4-${mode}`, config)), mode);
      await assert.rejects(minioClient.listBuckets('source-aws'), mode);
    }
  } finally {
    delete process.env.FAKE_MC_ALIAS_LIST;
  }
  await minioClient.listBuckets('source-aws');
  assert.deepStrictEqual(recordedCalls(), [['ls', 'source-aws', '--json']]);
  assert.doesNotMatch(lines.join('\n'), /LIST-MARKER/);
});

test('a migration stopped before its copy begins does not start', async () => {
  for (const stop of ['pauseMigration', 'cancelMigration']) {
    const migration = storedMigration(`m5-${stop}`, { source: 'source-aws/bucket', destination: 'target-aws/bucket' });
    minioClient.activeMigrations.set(migration.id, migration);
    const running = minioClient.executeMigration(migration);
    await minioClient[stop](migration.id);
    await running;
    assert.strictEqual(migration.process, undefined, stop);
    assert.strictEqual(migration.status, stop === 'pauseMigration' ? 'paused' : 'cancelled');
  }
  assert.deepStrictEqual(recordedCalls(), []);
});
