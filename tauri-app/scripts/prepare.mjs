// Collects everything the installer contains in stage/: the server and its
// modules, the built client, the MinIO client and the Node.js that runs it all.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE_VERSION = '22.23.4';
const NODE_ZIP_SHA256 = 'cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20';

// A list of what to include, so that local data, logs and .env files stay out.
const SERVER_FILES = ['index.js', 'package.json', 'package-lock.json', 'routes', 'services'];

const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.join(appDir, '..');
const stage = path.join(appDir, 'stage');
const downloads = path.join(appDir, 'downloads');
// The license, source and checksums of the MinIO client.
const mcliLicense = path.join(repoDir, 'third_party', 'mcli');
const MCLI_SHA256 = readFileSync(path.join(mcliLicense, 'SHA256SUMS'), 'utf8').match(/^(\w+)  mcli-windows-amd64$/m)[1];

function check(content, sha256, name) {
  const actual = createHash('sha256').update(content).digest('hex');
  if (actual !== sha256) {
    throw new Error(`${name} does not match its checksum: ${actual}`);
  }
  return content;
}

async function unpackNode() {
  const name = `node-v${NODE_VERSION}-win-x64`;
  const zip = path.join(downloads, `${name}.zip`);
  mkdirSync(downloads, { recursive: true });
  if (!existsSync(zip)) {
    console.log(`Downloading ${name}.zip`);
    const response = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${name}.zip`);
    if (!response.ok) {
      throw new Error(`Node.js could not be downloaded: ${response.status}`);
    }
    writeFileSync(`${zip}.partial`, Buffer.from(await response.arrayBuffer()));
    renameSync(`${zip}.partial`, zip);
  }
  check(readFileSync(zip), NODE_ZIP_SHA256, zip);

  const dir = path.join(downloads, name);
  rmSync(dir, { recursive: true, force: true });
  // The tar that comes with Windows reads zip files. Others on the PATH may not.
  execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', zip, '-C', downloads]);
  return dir;
}

if (process.platform !== 'win32' || process.arch !== 'x64') {
  throw new Error('This package can only be built on 64-bit Windows for now');
}

const nodeDir = await unpackNode();
const node = path.join(nodeDir, 'node.exe');
// Windows may spell it Path, and two spellings of one variable would clash.
process.env.PATH = `${nodeDir}${path.delimiter}${process.env.PATH}`;
const npm = (cwd, ...args) => execFileSync(
  node,
  [path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...args],
  { cwd, stdio: 'inherit' }
);

const clientDir = path.join(repoDir, 'client');
npm(clientDir, 'ci');
npm(clientDir, 'run', 'build');

rmSync(stage, { recursive: true, force: true });
const serverDir = path.join(stage, 'server');
mkdirSync(serverDir, { recursive: true });
for (const file of SERVER_FILES) {
  cpSync(path.join(repoDir, 'server', file), path.join(serverDir, file), { recursive: true });
}
// Installed with the bundled Node.js, so the native module fits it.
npm(serverDir, 'ci', '--omit=dev');
// The SQLite sources are only needed to compile the module.
for (const dir of ['deps', 'src']) {
  rmSync(path.join(serverDir, 'node_modules', 'better-sqlite3', dir), { recursive: true, force: true });
}

cpSync(path.join(clientDir, 'build'), path.join(stage, 'client', 'build'), { recursive: true });
writeFileSync(path.join(stage, 'mcli.exe'), check(readFileSync(path.join(repoDir, 'mcli.exe')), MCLI_SHA256, 'mcli.exe'));
cpSync(mcliLicense, path.join(stage, 'mcli-license'), { recursive: true });
cpSync(node, path.join(stage, 'node', 'node.exe'));
cpSync(path.join(nodeDir, 'LICENSE'), path.join(stage, 'node', 'LICENSE'));

// Fail here instead of on the user's computer if the pieces do not fit.
execFileSync(path.join(stage, 'node', 'node.exe'), ['-e', "new (require('better-sqlite3'))(':memory:')"], { cwd: serverDir, stdio: 'inherit' });
console.log('The app files are ready in stage/');
