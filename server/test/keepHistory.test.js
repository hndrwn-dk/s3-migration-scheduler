const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { keepHistory } = require('../../electron-app/keepHistory');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keep-history-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = {
    oldData: path.join(root, 'app', 'data'),
    oldLogs: path.join(root, 'app', 'logs'),
    newData: path.join(root, 'user', 'data'),
    newLogs: path.join(root, 'user', 'logs')
  };
  Object.values(dirs).forEach((dir) => fs.mkdirSync(dir, { recursive: true }));
  return dirs;
}

function rows(file) {
  const db = new Database(file);
  try {
    return db.prepare('SELECT id FROM migrations ORDER BY id').all().map((row) => row.id);
  } finally {
    db.close();
  }
}

test('history from the app folder is copied, including changes still in the WAL file', (t) => {
  const dirs = setup(t);
  const old = new Database(path.join(dirs.oldData, 'migrations.db'));
  old.pragma('journal_mode = WAL');
  old.pragma('wal_autocheckpoint = 0');
  old.exec("CREATE TABLE migrations (id TEXT); INSERT INTO migrations VALUES ('a'), ('b')");
  fs.writeFileSync(path.join(dirs.oldLogs, 'migration-a.log'), 'log a');

  let copied;
  try {
    copied = keepHistory(dirs);
  } finally {
    old.close();
  }

  assert.strictEqual(copied, true);
  assert.deepStrictEqual(rows(path.join(dirs.newData, 'migrations.db')), ['a', 'b']);
  assert.strictEqual(fs.readFileSync(path.join(dirs.newLogs, 'migration-a.log'), 'utf8'), 'log a');
  assert.ok(fs.existsSync(path.join(dirs.oldData, 'migrations.db')));
});

test('history that is already in the new folder is left alone', (t) => {
  const dirs = setup(t);
  fs.writeFileSync(path.join(dirs.oldData, 'migrations.db'), 'old');
  fs.writeFileSync(path.join(dirs.newData, 'migrations.db'), 'new');

  assert.strictEqual(keepHistory(dirs), false);
  assert.strictEqual(fs.readFileSync(path.join(dirs.newData, 'migrations.db'), 'utf8'), 'new');
});

test('nothing is created when there is no earlier history', (t) => {
  const dirs = setup(t);

  assert.strictEqual(keepHistory(dirs), false);
  assert.deepStrictEqual(fs.readdirSync(dirs.newData), []);
});

test('a copy that fails leaves no database behind, so the next start tries again', (t) => {
  const dirs = setup(t);
  fs.writeFileSync(path.join(dirs.oldData, 'migrations.db'), 'old');
  // A folder in place of the WAL file makes the copy fail.
  fs.mkdirSync(path.join(dirs.oldData, 'migrations.db-wal'));

  assert.throws(() => keepHistory(dirs));
  assert.strictEqual(fs.existsSync(path.join(dirs.newData, 'migrations.db')), false);
});
