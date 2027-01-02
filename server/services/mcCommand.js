const ALIAS_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,62}$/;
const BUCKET_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/;
const CHECKSUMS = ['CRC64NVME', 'CRC32', 'CRC32C', 'SHA1', 'SHA256'];
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function invalid(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function isPlainText(value) {
  return typeof value === 'string' && value.length > 0 && !CONTROL_CHARACTERS.test(value);
}

function assertAlias(alias) {
  if (typeof alias !== 'string' || !ALIAS_PATTERN.test(alias)) {
    throw invalid('Alias name can only contain letters, numbers, hyphens, and underscores (1 to 63 characters)');
  }
  return alias;
}

function assertBucketName(bucket) {
  if (typeof bucket !== 'string' || !BUCKET_PATTERN.test(bucket)) {
    throw invalid('Bucket name is not valid');
  }
  return bucket;
}

// Accepts alias/bucket with an optional prefix.
function assertS3Path(value, label = 'Path') {
  if (!isPlainText(value)) {
    throw invalid(`${label} must be in the form alias/bucket or alias/bucket/prefix`);
  }
  const [alias, bucket] = value.split('/');
  assertAlias(alias);
  assertBucketName(bucket);
  // Both separators count: mc accepts either on Windows.
  if (value.split(/[\\/]/).includes('..')) {
    throw invalid(`${label} cannot contain ".."`);
  }
  return value;
}

function assertEndpoint(endpoint) {
  let url;
  try {
    url = isPlainText(endpoint) && !/\s/.test(endpoint) ? new URL(endpoint) : null;
  } catch (error) {
    url = null;
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw invalid('Endpoint must be a valid http:// or https:// URL without credentials');
  }
  return endpoint;
}

function assertCredential(value, label) {
  // A leading hyphen would be read by mc as an option.
  if (!isPlainText(value) || value.startsWith('-')) {
    throw invalid(`${label} is not valid`);
  }
  return value;
}

function buildMirrorArgs({ source, destination, options }) {
  const settings = options || {};
  const exclude = settings.exclude || [];
  if (!Array.isArray(exclude) || !exclude.every(isPlainText)) {
    throw invalid('Exclude patterns must be a list of text values');
  }
  if (settings.checksum && !CHECKSUMS.includes(settings.checksum)) {
    throw invalid(`Checksum must be one of ${CHECKSUMS.join(', ')}`);
  }

  // JSON output and summary make parsing and reconciliation reliable.
  const args = ['mirror', '--json', '--summary'];
  if (settings.overwrite) args.push('--overwrite');
  if (settings.remove) args.push('--remove');
  exclude.forEach((pattern) => args.push('--exclude', pattern));
  if (settings.checksum) args.push('--checksum', settings.checksum);
  if (settings.preserve) args.push('--preserve');
  if (settings.retry) args.push('--retry');
  if (settings.dryRun) args.push('--dry-run');
  if (settings.watch) args.push('--watch');
  args.push(assertS3Path(source, 'Source'), assertS3Path(destination, 'Destination'));
  return args;
}

// With --json, mc reports failures as a line on stdout and usually leaves stderr
// empty. It can also exit with 0 after such a line, so check the output itself.
function readMcErrorLine(line) {
  let data;
  try {
    data = JSON.parse(line);
  } catch (error) {
    return null;
  }
  if (!data || data.status !== 'error') return null;
  const { message, cause } = data.error || {};
  return [message, cause && cause.message].filter(Boolean).join(' ') || 'mc reported an error';
}

function findMcError(stdout) {
  for (const line of (stdout || '').split('\n')) {
    const message = readMcErrorLine(line);
    if (message) return message;
  }
  return null;
}

// For logs only. The result is never executed.
function describeCommand(args) {
  return ['mcli', ...args.map((arg) => (/[\s"]/.test(arg) ? JSON.stringify(arg) : arg))].join(' ');
}

module.exports = {
  invalid,
  assertAlias,
  assertBucketName,
  assertS3Path,
  assertEndpoint,
  assertCredential,
  buildMirrorArgs,
  readMcErrorLine,
  findMcError,
  describeCommand
};
