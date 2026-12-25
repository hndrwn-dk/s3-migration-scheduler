const fs = require('fs-extra');
const path = require('path');

const DEFAULT_DB_PATH = path.join(__dirname, '../data/migrations.db');
const DEFAULT_LOG_DIR = path.join(__dirname, '../logs');

function fromSetting(value, fallback) {
  const setting = (value || '').trim();
  return setting ? path.resolve(setting) : fallback;
}

function resolveDbPath(env = process.env) {
  return fromSetting(env.DB_PATH, DEFAULT_DB_PATH);
}

function resolveLogDir(env = process.env) {
  return fromSetting(env.LOG_PATH, DEFAULT_LOG_DIR);
}

function ensureWritableDir(dir, setting) {
  try {
    fs.ensureDirSync(dir);
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (error) {
    throw new Error(`The server cannot write to ${dir} (${error.code}). Give its user write access to that folder, or set ${setting} to another location.`);
  }
}

// Migrations record the full path of their log. After the log folder has moved,
// the file has the same name in the current one.
function findLogFile(recordedPath, logDir = resolveLogDir()) {
  if (fs.existsSync(recordedPath)) {
    return recordedPath;
  }
  const moved = path.join(logDir, path.win32.basename(recordedPath));
  return fs.existsSync(moved) ? moved : recordedPath;
}

module.exports = { ensureWritableDir, findLogFile, resolveDbPath, resolveLogDir };
