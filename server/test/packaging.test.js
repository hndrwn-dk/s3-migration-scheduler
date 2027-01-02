const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Minimatch } = require('minimatch');

const repoRoot = path.join(__dirname, '..', '..');

const LOCAL_FILES = [
  'data/migrations.db',
  'data/migrations.db-wal',
  'data/migrations.db-shm',
  'data/reconciliation_report_1.json',
  'logs/migration-1.log',
  'logs/migrations.json',
  '.env',
  '.env.local',
  '.env.production',
  'config/.env',
  'copy.db',
  'copy.db-journal',
  'copy.sqlite',
  'copy.sqlite3',
  '.omc/state/session.json',
  '.claude/settings.local.json'
];

const RUNTIME_FILES = [
  'index.js',
  'package.json',
  'routes/ai.js',
  'services/database.js'
];

// Installed by npm ci inside the image, but copied as is into the desktop app.
const RUNTIME_MODULES = [
  'node_modules/better-sqlite3/package.json',
  'node_modules/better-sqlite3/lib/database.js',
  'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
  'node_modules/example/lib/sqlite3-binding.js',
  'node_modules/mime-db/db.json',
  'node_modules/example/data/table.json',
  'node_modules/example/logs/index.js'
];

// The last matching line wins, and a match on a parent folder covers its content.
function dockerContextIncludes(file) {
  const lines = fs.readFileSync(path.join(repoRoot, '.dockerignore'), 'utf8')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const parts = file.split('/');
  const candidates = parts.map((_, index) => parts.slice(0, index + 1).join('/'));

  let included = true;
  for (const line of lines) {
    const negated = line.startsWith('!');
    const matcher = new Minimatch(negated ? line.slice(1) : line, { dot: true, nonegate: true });
    if (candidates.some((candidate) => matcher.match(candidate))) {
      included = negated;
    }
  }
  return included;
}

// Same evaluation order as electron-builder: a negated pattern only narrows an
// earlier match, and a plain pattern only widens an earlier miss.
function builderIncludes(patterns, file) {
  let included = false;
  for (const pattern of patterns) {
    const matcher = new Minimatch(pattern, { dot: true });
    if (included === matcher.negate) {
      included = matcher.match(file);
    }
  }
  return included;
}

const { build } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'electron-app', 'package.json'), 'utf8'));

// scripts/beforePack.js prepares this folder for each system.
const STAGE = 'stage/${os}-${arch}';

// electron-builder skips the node_modules folder at the top of every source
// folder, so the server modules need an entry of their own.
function desktopIncludes(file, source = `../server/${file}`) {
  return build.extraResources.some(({ from, to, filter }) => {
    if (!source.startsWith(`${from}/`)) {
      return false;
    }
    const relative = source.slice(from.length + 1);
    return `${to}/${relative}` === `server/${file}`
      && !relative.startsWith('node_modules/')
      && builderIncludes(filter, relative);
  });
}

test('the Docker build context leaves out local server files', () => {
  const included = LOCAL_FILES.filter((file) => dockerContextIncludes(`server/${file}`));
  assert.deepStrictEqual(included, []);
});

test('the Docker build context leaves out local tool files and the desktop apps', () => {
  const files = ['.omc/state/session.json', 'client/.omc/state/session.json', '.claude/settings.local.json', 'electron-app/main.js', 'tauri-app/package.json'];
  assert.deepStrictEqual(files.filter(dockerContextIncludes), []);
});

test('the Docker build context keeps the server source', () => {
  const missing = RUNTIME_FILES.filter((file) => !dockerContextIncludes(`server/${file}`));
  assert.deepStrictEqual(missing, []);
});

test('the desktop package leaves out local server files', () => {
  const included = LOCAL_FILES.filter((file) => desktopIncludes(file));
  assert.deepStrictEqual(included, []);
});

test('the desktop package keeps the server source and its modules', () => {
  const missing = [
    ...RUNTIME_FILES.filter((file) => !desktopIncludes(file)),
    ...RUNTIME_MODULES.filter((file) => !desktopIncludes(file, `${STAGE}/server/${file}`))
  ];
  assert.deepStrictEqual(missing, []);
});

test('the desktop package leaves out the modules installed for the Node.js of this computer', () => {
  assert.deepStrictEqual(RUNTIME_MODULES.filter((file) => desktopIncludes(file)), []);
});

test('the desktop app starts its server with the Node.js in the package', () => {
  const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
  const main = read('electron-app/main.js');

  assert.deepStrictEqual(build.extraResources.find(({ to }) => to === 'node')?.from, `${STAGE}/node`);
  assert.strictEqual(build.beforePack, './scripts/beforePack.js');
  assert.match(main, /path\.join\(this\.resourcesPath, 'node',/);
  assert.match(main, /spawn\(this\.nodePath, /);
  assert.strictEqual(
    read('electron-app/scripts/beforePack.js').match(/NODE_VERSION = '(.+)'/)[1],
    read('Dockerfile').match(/^FROM node:([\d.]+)/m)[1]
  );
});

test('the desktop app files leave out environment, build and local tool files', () => {
  const included = ['.env', '.env.local', '.omc/state/session.json', 'stage/win-x64/node/node.exe', 'downloads/node.zip', 'scripts/beforePack.js'].filter((file) => builderIncludes(build.files, file));
  assert.deepStrictEqual(included, []);
  assert.strictEqual(builderIncludes(build.files, 'main.js'), true);
});

test('the Docker image stores its data in the folders that docker-compose.yml keeps', () => {
  const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
  const setting = (name) => read('Dockerfile').match(new RegExp(`^ENV ${name}=(\\S+)$`, 'm'))[1];
  const mounts = [...read('docker-compose.yml').matchAll(/^\s+- [^:\s]+:(\/app\/\S+)$/gm)].map((match) => match[1]);

  assert.ok(mounts.includes(path.posix.dirname(setting('DB_PATH'))));
  assert.ok(mounts.includes(setting('LOG_PATH')));
});

test('the desktop package keeps the history of earlier versions', () => {
  assert.ok(fs.existsSync(path.join(repoRoot, 'electron-app', build.nsis.include)));
  assert.strictEqual(builderIncludes(build.files, 'keepHistory.js'), true);
});

test('the Docker image serves the web page without extra settings', () => {
  const lines = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8').split(/\r?\n/);
  const production = lines.indexOf('ENV NODE_ENV=production');

  // Set earlier, it would leave out the packages that build the client.
  assert.ok(production > lines.indexOf('RUN cd client && npm run build'));
});

test('the desktop packages have the mcli of the release in the Docker image', () => {
  const sums = fs.readFileSync(path.join(repoRoot, 'third_party/mcli/SHA256SUMS'), 'utf8');
  const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(path.join(repoRoot, file))).digest('hex');

  assert.strictEqual(sha256('mcli'), sums.match(/^(\w+)  mcli-linux-amd64$/m)[1]);
  assert.strictEqual(sha256('mcli.exe'), sums.match(/^(\w+)  mcli-windows-amd64$/m)[1]);
});

test('every package includes the license and source details of mcli', () => {
  const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');

  assert.ok(build.extraResources.some(({ from }) => from === '../third_party/mcli'));
  assert.match(read('tauri-app/scripts/prepare.mjs'), /'third_party', 'mcli'/);
  assert.match(read('Dockerfile'), /^COPY third_party\/mcli\/ \/usr\/share\/doc\/mcli\/\r?$/m);
});

test('the Docker image has no build tools and cannot change its own files', () => {
  const image = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8').replace(/\r\n/g, '\n').split(/^FROM /m).at(-1);

  assert.doesNotMatch(image, /python3|\bmake\b|g\+\+|npm (ci|install|run)/);
  assert.doesNotMatch(image, /chown .*\/app( |$)/m);
  assert.match(image, /^USER nodejs$/m);
});

test('the health checks do not need curl', () => {
  for (const file of ['Dockerfile', 'docker-compose.yml', 'docs/docker/DOCKER_HUB_README.md']) {
    const text = fs.readFileSync(path.join(repoRoot, file), 'utf8');
    assert.ok(text.includes(`"node", "-e", "fetch('http://localhost:5000/api/health')`), file);
    assert.ok(!text.includes('"CMD", "curl"'), file);
  }
});

test('the Tauri package has the same version as the server and the Node.js version of the Docker image', () => {
  const read = (file) => fs.readFileSync(path.join(repoRoot, file), 'utf8');
  const { version } = JSON.parse(read('server/package.json'));

  assert.strictEqual(JSON.parse(read('tauri-app/package.json')).version, version);
  assert.strictEqual(read('tauri-app/src-tauri/Cargo.toml').match(/^version = "(.+)"/m)[1], version);
  assert.strictEqual(
    read('tauri-app/scripts/prepare.mjs').match(/NODE_VERSION = '(.+)'/)[1],
    read('Dockerfile').match(/^FROM node:([\d.]+)/m)[1]
  );
});

test('the page in the Tauri window has no access to the computer', () => {
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tauri-app/src-tauri/tauri.conf.json'), 'utf8'));
  assert.deepStrictEqual(config.app.security.capabilities, []);
  // With an empty list, Tauri uses every file in this folder.
  assert.strictEqual(fs.existsSync(path.join(repoRoot, 'tauri-app/src-tauri/capabilities')), false);
});
