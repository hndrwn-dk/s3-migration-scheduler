const fs = require('fs');
const os = require('os');
const path = require('path');

// mcli is a fork of the MinIO client (mc) with the same commands.
// See third_party/mcli/README.md.

function isOnPath(name, env) {
  const folders = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  return folders.some((folder) => fs.existsSync(path.join(folder, name)));
}

function findClient({ env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  if (env.MC_PATH) {
    return env.MC_PATH.replace(/^"(.*)"$/, '$1');
  }

  const suffix = platform === 'win32' ? '.exe' : '';
  // The server runs in the server folder, one level below the project.
  const project = path.join(cwd, '..');
  const included = [project, cwd, path.join(project, 'bin')]
    .map((folder) => path.join(folder, `mcli${suffix}`))
    .find((file) => fs.existsSync(file));
  if (included) {
    return included;
  }

  // An installed mc still works for people who run the server from source.
  const installed = [`mcli${suffix}`, `mc${suffix}`].find((name) => isOnPath(name, env));
  return installed || `mcli${suffix}`;
}

// The client names its settings folder after itself, so mcli would not see the
// connections that earlier versions of this app saved with mc.
function findConfigDir({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  if (env.MC_CONFIG_DIR) {
    return env.MC_CONFIG_DIR;
  }
  const earlier = path.join(home, platform === 'win32' ? 'mc' : '.mc');
  return fs.existsSync(path.join(earlier, 'config.json')) ? earlier : undefined;
}

const mcPath = findClient();
const configDir = findConfigDir();
if (configDir) {
  // Every client that the server starts inherits this.
  process.env.MC_CONFIG_DIR = configDir;
}

module.exports = { mcPath, findClient, findConfigDir };
