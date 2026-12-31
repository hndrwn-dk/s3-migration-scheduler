const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const util = require('util');
const express = require('express');

// The services open their files when they load, so choose a temporary folder first.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logging-'));
process.env.DB_PATH = path.join(dir, 'migrations.db');
process.env.LOG_PATH = path.join(dir, 'logs');

const migrationRoutes = require('../routes/migration');
const minioClient = require('../services/minioClient');
const cronScheduler = require('../services/cronScheduler');

const ODD_ID = 'a%s\nsecond line';

// Sends one request and returns the log lines as they appear in the console.
async function logOf(t, method, route, body) {
  const lines = [];
  for (const level of ['log', 'warn', 'error']) {
    t.mock.method(console, level, (...args) => lines.push(...util.format(...args).split('\n')));
  }
  const app = express();
  app.use(express.json());
  app.use('/api/migration', migrationRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fetch(`http://127.0.0.1:${server.address().port}/api/migration${route}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body)
    });
  } finally {
    server.closeAllConnections();
    server.close();
    t.mock.restoreAll();
  }
  return lines;
}

const fail = () => { throw new Error('the reason'); };
const id = encodeURIComponent(ODD_ID);
const requests = [
  { name: 'status', method: 'GET', route: `/${id}`, service: minioClient, call: 'getMigrationStatus', stub: () => null },
  { name: 'logs', method: 'GET', route: `/${id}/logs`, service: minioClient, call: 'getMigrationLogs', stub: fail },
  { name: 'size update', method: 'POST', route: `/${id}/update-reconciliation-sizes`, service: minioClient, call: 'updateReconciliationSizes', stub: fail },
  { name: 'cancel', method: 'DELETE', route: `/scheduled/${id}`, service: cronScheduler, call: 'cancelScheduledMigration', stub: fail },
  { name: 'reschedule', method: 'PUT', route: `/scheduled/${id}`, service: cronScheduler, call: 'rescheduleMigration', stub: fail, body: { scheduledTime: '2999-01-01T00:00:00Z' } }
];

for (const { name, method, route, service, call, stub, body } of requests) {
  test(`the ${name} route logs an unusual id as it is, on one line`, async (t) => {
    t.mock.method(service, call, stub);
    const lines = await logOf(t, method, route, body);

    assert.ok(lines.some((line) => line.includes('"a%s\\nsecond line"')), lines.join('\n'));
    assert.ok(!lines.some((line) => line.startsWith('second line')), lines.join('\n'));
  });
}
