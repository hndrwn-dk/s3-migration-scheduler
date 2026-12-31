// Runs before electron-builder packs the app. Collects the Node.js that runs the
// server, and the server modules that fit it, in stage/<system>-<arch>/.
const { execFileSync } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const path = require('path');

const NODE_VERSION = '22.23.4';
// From https://nodejs.org/dist/v22.23.4/SHASUMS256.txt
const NODE_ARCHIVES = {
  'win32-x64': { name: 'win-x64.zip', sha256: 'cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20' },
  'linux-x64': { name: 'linux-x64.tar.gz', sha256: 'b8492284c76a54baf58d61668dd0e41ee0fc98adabf9503d30f05d08f55b4406' },
  'darwin-x64': { name: 'darwin-x64.tar.gz', sha256: 'efcc2b0db6f94bf53eddb038fe2b370277a042bd29e4f19b8f8e23598795b819' },
  'darwin-arm64': { name: 'darwin-arm64.tar.gz', sha256: 'c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428' }
};
// The names electron-builder uses for ${os} and for its architecture numbers.
const OS_NAMES = { win32: 'win', linux: 'linux', darwin: 'mac' };
const ARCH_NAMES = { 1: 'x64', 3: 'arm64' };

const appDir = path.join(__dirname, '..');
const serverDir = path.join(appDir, '..', 'server');
const downloads = path.join(appDir, 'downloads');

async function downloadNode({ name, sha256 }) {
  const fileName = `node-v${NODE_VERSION}-${name}`;
  const file = path.join(downloads, fileName);
  fs.mkdirSync(downloads, { recursive: true });
  if (!fs.existsSync(file)) {
    console.log(`Downloading ${fileName}`);
    const response = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${fileName}`);
    if (!response.ok) {
      throw new Error(`Node.js could not be downloaded: ${response.status}`);
    }
    fs.writeFileSync(`${file}.partial`, Buffer.from(await response.arrayBuffer()));
    fs.renameSync(`${file}.partial`, file);
  }
  const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (actual !== sha256) {
    throw new Error(`${file} does not match its checksum: ${actual}`);
  }
  return file;
}

function unpack(archive, target) {
  fs.mkdirSync(target, { recursive: true });
  if (process.platform === 'win32') {
    // The tar that comes with Windows reads zip files. Others on the PATH may not.
    execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-xf', archive, '-C', target]);
  } else if (archive.endsWith('.zip')) {
    execFileSync('unzip', ['-q', archive, '-d', target]);
  } else {
    execFileSync('tar', ['-xf', archive, '-C', target]);
  }
  return path.join(target, fs.readdirSync(target)[0]);
}

async function prepare(platform, arch) {
  const nodeArchive = NODE_ARCHIVES[`${platform}-${arch}`];
  if (!nodeArchive) {
    throw new Error(`There is no package for ${platform} ${arch}`);
  }
  if (process.platform === 'win32' && platform !== 'win32') {
    throw new Error('Windows cannot mark files as executable, so build this package on Linux or macOS');
  }
  if (!process.env.npm_execpath) {
    throw new Error('Start the build with npm, for example: npm run build:win');
  }

  const stage = path.join(appDir, 'stage', `${OS_NAMES[platform]}-${arch}`);
  fs.rmSync(stage, { recursive: true, force: true });

  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const unpacked = unpack(await downloadNode(nodeArchive), path.join(stage, 'unpacked'));
  fs.mkdirSync(path.join(stage, 'node'));
  fs.copyFileSync(path.join(unpacked, platform === 'win32' ? '' : 'bin', nodeName), path.join(stage, 'node', nodeName));
  fs.copyFileSync(path.join(unpacked, 'LICENSE'), path.join(stage, 'node', 'LICENSE'));
  fs.rmSync(path.join(stage, 'unpacked'), { recursive: true, force: true });

  const stagedServer = path.join(stage, 'server');
  fs.mkdirSync(stagedServer);
  for (const file of ['package.json', 'package-lock.json']) {
    fs.copyFileSync(path.join(serverDir, file), path.join(stagedServer, file));
  }
  // Without install scripts, which would fit the module to the Node.js of this computer.
  execFileSync(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts'], { cwd: stagedServer, stdio: 'inherit' });
  const sqliteDir = path.join(stagedServer, 'node_modules', 'better-sqlite3');
  execFileSync(process.execPath, [
    path.join(stagedServer, 'node_modules', 'prebuild-install', 'bin.js'),
    '--runtime=node', `--target=${NODE_VERSION}`, `--platform=${platform}`, `--arch=${arch}`
  ], { cwd: sqliteDir, stdio: 'inherit' });
  // The SQLite sources are only needed to compile the module.
  for (const dir of ['deps', 'src']) {
    fs.rmSync(path.join(sqliteDir, dir), { recursive: true, force: true });
  }

  if (platform === process.platform && arch === process.arch) {
    // Fail here instead of on the user's computer if the pieces do not fit.
    execFileSync(path.join(stage, 'node', nodeName), ['-e', "new (require('better-sqlite3'))(':memory:')"], { cwd: stagedServer, stdio: 'inherit' });
  }
}

exports.default = ({ electronPlatformName, arch }) => prepare(electronPlatformName, ARCH_NAMES[arch]);
