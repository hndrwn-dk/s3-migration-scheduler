const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findClient, findConfigDir } = require('../services/mcLocation');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-location-'));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function folder(name, ...files) {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), '{}');
  }
  return dir;
}

test('MC_PATH decides which client is used', () => {
  assert.strictEqual(findClient({ env: { MC_PATH: '"/opt/my client"' }, cwd: tmpDir }), '/opt/my client');
});

test('the mcli next to the server folder is used', () => {
  const project = folder('project', 'mcli', 'server/index.js');
  assert.strictEqual(
    findClient({ env: {}, platform: 'linux', cwd: path.join(project, 'server') }),
    path.join(project, 'mcli')
  );
});

test('mcli on the PATH is used before mc', () => {
  const both = folder('both', 'mc', 'mcli');
  const only = folder('only', 'mc');
  const cwd = folder('elsewhere/server');

  assert.strictEqual(findClient({ env: { PATH: [only, both].join(path.delimiter) }, platform: 'linux', cwd }), 'mcli');
  assert.strictEqual(findClient({ env: { PATH: only }, platform: 'linux', cwd }), 'mc');
  assert.strictEqual(findClient({ env: {}, platform: 'linux', cwd }), 'mcli');
});

test('the connections that mc saved are kept', () => {
  const linux = folder('linux-home', '.mc/config.json', '.mcli/config.json');
  const windows = folder('windows-home', 'mc/config.json');

  assert.strictEqual(findConfigDir({ env: {}, platform: 'linux', home: linux }), path.join(linux, '.mc'));
  assert.strictEqual(findConfigDir({ env: {}, platform: 'win32', home: windows }), path.join(windows, 'mc'));
});

test('without connections of mc, mcli uses its own folder', () => {
  const home = folder('new-home', 'mc');
  assert.strictEqual(findConfigDir({ env: {}, platform: 'win32', home }), undefined);
  assert.strictEqual(findConfigDir({ env: {}, platform: 'linux', home }), undefined);
});

test('MC_CONFIG_DIR decides where the connections are', () => {
  const home = folder('set-home', '.mc/config.json');
  assert.strictEqual(findConfigDir({ env: { MC_CONFIG_DIR: '/data/mc' }, platform: 'linux', home }), '/data/mc');
});
