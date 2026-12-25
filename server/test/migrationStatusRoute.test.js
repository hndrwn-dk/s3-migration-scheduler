const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const express = require('express');

// The services open their files when they load, so choose a temporary folder first.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-status-'));
process.env.DB_PATH = path.join(dir, 'migrations.db');
process.env.LOG_PATH = path.join(dir, 'logs');

const migrationRoutes = require('../routes/migration');

async function get(route) {
  const app = express();
  app.use('/api/migration', migrationRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/migration${route}`);
    return { status: response.status, body: await response.json() };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('the status route returns migration totals', async () => {
  const { status, body } = await get('/status');

  assert.strictEqual(status, 200, body.error);
  assert.strictEqual(body.success, true);
  assert.strictEqual(body.data.total, 0);
  assert.strictEqual(body.data.success_rate, 0);
});

test('an unknown migration id is still reported as not found', async () => {
  const { status, body } = await get('/no-such-migration');

  assert.strictEqual(status, 404);
  assert.strictEqual(body.error, 'Migration not found');
});
