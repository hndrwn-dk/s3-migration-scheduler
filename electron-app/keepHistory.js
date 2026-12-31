const fs = require('fs');
const path = require('path');

const DB_NAME = 'migrations.db';

/**
 * Earlier versions stored the history inside the app folder. Copy it to the
 * user's data folder unless there is a history there already.
 * Returns true when a history was copied.
 */
function keepHistory({ oldData, oldLogs, newData, newLogs }) {
  // The desktop app passes its own folders.
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
  const oldDb = path.join(oldData, DB_NAME);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
  const newDb = path.join(newData, DB_NAME);
  if (fs.existsSync(newDb) || !fs.existsSync(oldDb)) {
    return false;
  }

  if (fs.existsSync(oldLogs)) {
    fs.cpSync(oldLogs, newLogs, { recursive: true, force: false });
  }

  // The WAL file can hold changes that are not in the database file yet. The
  // database gets its name last, so an interrupted copy is repeated next time.
  const partial = `${newDb}.partial`;
  fs.mkdirSync(newData, { recursive: true });
  fs.rmSync(`${newDb}-wal`, { force: true });
  if (fs.existsSync(`${oldDb}-wal`)) {
    fs.copyFileSync(`${oldDb}-wal`, `${newDb}-wal`);
  }
  fs.copyFileSync(oldDb, partial);
  fs.renameSync(partial, newDb);
  return true;
}

module.exports = { keepHistory };
