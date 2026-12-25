const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { ensureWritableDir, findLogFile, resolveDbPath, resolveLogDir } = require('../services/dataPaths');

const serverDir = path.join(__dirname, '..');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-paths-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the data and log folders default to the server folder', () => {
  assert.strictEqual(resolveDbPath({}), path.join(serverDir, 'data', 'migrations.db'));
  assert.strictEqual(resolveLogDir({}), path.join(serverDir, 'logs'));
  assert.strictEqual(resolveDbPath({ DB_PATH: ' ' }), path.join(serverDir, 'data', 'migrations.db'));
  assert.strictEqual(resolveLogDir({ LOG_PATH: '' }), path.join(serverDir, 'logs'));
});

test('DB_PATH and LOG_PATH choose where the server stores its files', (t) => {
  const dir = tempDir(t);
  const dbPath = path.join(dir, 'new data', 'migrations.db');
  const logDir = path.join(dir, 'new logs');
  const script = `
    const database = require('./services/database');
    const minioClient = require('./services/minioClient');
    process.stdout.write('RESULT' + JSON.stringify([database.dbPath, minioClient.logDir]));
    process.exit(0);
  `;
  const run = spawnSync(process.execPath, ['-e', script], {
    cwd: serverDir,
    env: { ...process.env, DB_PATH: dbPath, LOG_PATH: logDir },
    encoding: 'utf8'
  });

  assert.strictEqual(run.status, 0, run.stderr);
  assert.deepStrictEqual(JSON.parse(run.stdout.split('RESULT')[1]), [dbPath, logDir]);
  assert.ok(fs.existsSync(dbPath));
  assert.ok(fs.existsSync(logDir));
});

test('a folder that cannot be used is reported with its setting', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, '');

  assert.throws(() => ensureWritableDir(path.join(file, 'data'), 'DB_PATH'), (error) => {
    assert.match(error.message, /DB_PATH/);
    assert.ok(error.message.includes(path.join(file, 'data')));
    return true;
  });
});

test('a log recorded in an earlier folder is found in the current one', (t) => {
  const dir = tempDir(t);
  const moved = path.join(dir, 'migration-1.log');
  fs.writeFileSync(moved, 'log');

  assert.strictEqual(findLogFile(path.join(dir, 'old', 'migration-1.log'), dir), moved);
  assert.strictEqual(findLogFile('C:\\old app\\logs\\migration-1.log', dir), moved);
  assert.strictEqual(findLogFile('/app/server/logs/migration-1.log', dir), moved);
  assert.strictEqual(findLogFile(moved, tempDir(t)), moved);

  const missing = path.join(dir, 'old', 'migration-2.log');
  assert.strictEqual(findLogFile(missing, dir), missing);
});
