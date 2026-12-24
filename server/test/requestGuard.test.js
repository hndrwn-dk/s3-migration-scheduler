const assert = require('assert');
const http = require('http');
const test = require('node:test');
const express = require('express');
const WebSocket = require('ws');

const { createRequestGuard, parseAllowedOrigins, resolveListenHost } = require('../services/requestGuard');
const { initializeWebSocket } = require('../services/websocket');

const guard = createRequestGuard({ allowedOrigins: parseAllowedOrigins('http://localhost:3000, https://app.example.com/') });

async function withServer(run) {
  const app = express();
  app.use(guard.middleware);
  app.all('*', (req, res) => res.json({ reached: true }));
  const server = http.createServer(app);
  const wss = initializeWebSocket(server, { verifyClient: guard.verifyClient });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await run(server.address().port);
  } finally {
    wss.clients.forEach((client) => client.terminate());
    wss.close();
    server.closeAllConnections();
    server.close();
  }
}

function status(port, { method = 'GET', path = '/api/x', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

test('listens on loopback unless HOST is set', () => {
  assert.strictEqual(resolveListenHost({}), '127.0.0.1');
  assert.strictEqual(resolveListenHost({ HOST: ' ' }), '127.0.0.1');
  assert.strictEqual(resolveListenHost({ HOST: '0.0.0.0' }), '0.0.0.0');
});

test('parseAllowedOrigins normalises a comma separated list', () => {
  assert.deepStrictEqual(parseAllowedOrigins(' http://a.test:80/ ,https://b.test/path'), ['http://a.test', 'https://b.test']);
  assert.deepStrictEqual(parseAllowedOrigins(undefined), ['http://localhost:3000']);
});

test('requests from other sites are refused', async () => {
  await withServer(async (port) => {
    for (const origin of ['https://other.example', 'null', 'http://localhost:9999']) {
      assert.strictEqual(await status(port, { method: 'POST', headers: { Origin: origin } }), 403, origin);
      assert.strictEqual(await status(port, { headers: { Origin: origin } }), 403, origin);
    }
    assert.strictEqual(await status(port, { headers: { 'Sec-Fetch-Site': 'cross-site' } }), 403);
  });
});

test('the app itself, configured origins and command line clients are allowed', async () => {
  await withServer(async (port) => {
    assert.strictEqual(await status(port, { method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` } }), 200);
    assert.strictEqual(await status(port, { method: 'POST', headers: { Origin: 'http://localhost:3000', 'Sec-Fetch-Site': 'same-site' } }), 200);
    assert.strictEqual(await status(port, { method: 'POST', headers: { Origin: 'https://app.example.com' } }), 200);
    assert.strictEqual(await status(port, { method: 'POST' }), 200);
    assert.strictEqual(await status(port, { headers: { 'Sec-Fetch-Site': 'same-origin' } }), 200);
  });
});

test('a link from another site can still open the app page', async () => {
  await withServer(async (port) => {
    assert.strictEqual(await status(port, { path: '/', headers: { 'Sec-Fetch-Site': 'cross-site' } }), 200);
  });
});

test('unknown host names are refused, known ones and IP addresses are allowed', async () => {
  await withServer(async (port) => {
    assert.strictEqual(await status(port, { headers: { Host: `other.example:${port}`, Origin: `http://other.example:${port}` } }), 403);
    for (const host of [`localhost:${port}`, 'app.example.com', `192.168.1.5:${port}`, `[::1]:${port}`]) {
      assert.strictEqual(await status(port, { headers: { Host: host } }), 200, host);
    }
  });
});

test('websocket connections follow the same rules', async () => {
  await withServer(async (port) => {
    const connect = (origin) => new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
      ws.on('open', () => resolve('open'));
      ws.on('error', () => resolve('refused'));
    });
    assert.strictEqual(await connect('https://other.example'), 'refused');
    assert.strictEqual(await connect('http://localhost:3000'), 'open');
  });
});

test('the migration stream does not opt in to every origin', () => {
  const source = require('fs').readFileSync(require.resolve('../routes/migration'), 'utf8');
  assert.doesNotMatch(source, /Access-Control-Allow-Origin/);
});
