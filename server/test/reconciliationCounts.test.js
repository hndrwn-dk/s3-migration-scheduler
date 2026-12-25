const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const Database = require('better-sqlite3');
const { DatabaseService } = require('../services/database');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconciliation-counts-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
test.beforeEach((t) => t.mock.method(console, 'log', () => {}));

const migration = {
  id: 'm1',
  config: { source: 'a/bucket', destination: 'b/bucket' },
  status: 'completed',
  progress: 100,
  startTime: new Date().toISOString(),
  logFile: ''
};
const counts = { total: 2500, missing: 2500, extra: 0, size: 0 };
const reconciliation = { status: 'completed', differences: [], counts, differencesTruncated: true };

test('exact totals are stored with a shortened list', () => {
  const db = new DatabaseService(path.join(dir, 'new.db'));
  db.insertMigration(migration);
  db.updateMigration('m1', { reconciliation: { status: 'running', differences: [] } });
  assert.strictEqual(db.getMigration('m1').reconciliation.counts, undefined);
  db.updateMigration('m1', { reconciliation });
  assert.deepStrictEqual(db.getMigration('m1').reconciliation.counts, counts);
  assert.strictEqual(db.getMigration('m1').reconciliation.differencesTruncated, true);
  db.close();
});

test('a database from an earlier version gets the new column and keeps its rows', () => {
  const file = path.join(dir, 'old.db');
  const db = new DatabaseService(file);
  db.insertMigration(migration);
  db.close();
  const old = new Database(file);
  old.exec('ALTER TABLE migrations DROP COLUMN reconciliation_counts');
  old.close();

  const upgraded = new DatabaseService(file);
  upgraded.updateMigration('m1', { reconciliation });
  assert.deepStrictEqual(upgraded.getMigration('m1').reconciliation.counts, counts);
  upgraded.close();
});
