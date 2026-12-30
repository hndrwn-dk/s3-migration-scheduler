const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');

const serverDir = path.join(__dirname, '..');

test('only a server that has its port marks unfinished migrations as failed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3ms-second-'));
  const first = http.createServer();
  let db;
  t.after(() => {
    first.close();
    if (db) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => first.listen(0, '127.0.0.1', resolve));

  const env = {
    ...process.env,
    DB_PATH: path.join(dir, 'migrations.db'),
    LOG_PATH: path.join(dir, 'logs'),
    HOST: '127.0.0.1',
    PORT: String(first.address().port)
  };
  const node = (...args) => spawnSync(process.execPath, args, { cwd: serverDir, env, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(node('-e', "require('./services/database'); process.exit(0)").status, 0);

  db = new Database(env.DB_PATH);
  const insert = db.prepare("INSERT INTO migrations (id, config_source, config_destination, config_options, status, start_time) VALUES (?, 'a/src', 'b/dst', '{}', 'running', ?)");
  insert.run('recent', new Date().toISOString());
  insert.run('long', new Date(Date.now() - 60 * 60 * 1000).toISOString());

  const second = node('index.js');
  assert.match(second.stderr, /EADDRINUSE/);
  assert.deepStrictEqual(db.prepare('SELECT DISTINCT status FROM migrations').pluck().all(), ['running']);

  // With the port, the same migrations were left behind by an earlier server.
  assert.strictEqual(node('-e', "require('./services/minioClient').failUnfinishedMigrations(); process.exit(0)").status, 0);
  assert.deepStrictEqual(db.prepare('SELECT DISTINCT status FROM migrations').pluck().all(), ['failed']);
});
