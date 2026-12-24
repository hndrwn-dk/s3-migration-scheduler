const net = require('net');

const DEFAULT_ORIGIN = 'http://localhost:3000';

function parseUrl(value) {
  try {
    return new URL(value);
  } catch (error) {
    return null;
  }
}

// FRONTEND_URL may hold one origin or a comma separated list.
function parseAllowedOrigins(value) {
  return (value || DEFAULT_ORIGIN)
    .split(',')
    .map((item) => parseUrl(item.trim()))
    .filter(Boolean)
    .map((url) => url.origin);
}

// The API has no login, so only this machine can reach it unless HOST says otherwise.
function resolveListenHost(env = process.env) {
  return (env.HOST || '').trim() || '127.0.0.1';
}

function createRequestGuard({ allowedOrigins }) {
  const allowedHostnames = new Set(['localhost', ...allowedOrigins.map((origin) => new URL(origin).hostname)]);

  // Names must be known so that a foreign domain pointed at this server is
  // refused. IP addresses cannot be repointed, so they are always accepted.
  function isKnownHost(url) {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    return allowedHostnames.has(hostname) || net.isIP(hostname) !== 0;
  }

  function isAllowed(req, { checkOrigin }) {
    const host = req.headers.host && parseUrl(`http://${req.headers.host}`);
    if (!host || !isKnownHost(host)) return false;
    if (!checkOrigin) return true;

    const { origin } = req.headers;
    if (origin !== undefined) {
      const url = parseUrl(origin);
      if (!url) return false;
      return allowedOrigins.includes(url.origin) || url.host === req.headers.host.toLowerCase();
    }

    // Browsers may leave Origin out of simple requests but still label them.
    // Command line clients send neither header.
    const site = req.headers['sec-fetch-site'];
    return !site || site === 'same-origin' || site === 'none';
  }

  return {
    middleware(req, res, next) {
      if (isAllowed(req, { checkOrigin: /^\/api(\/|$)/i.test(req.path) })) return next();
      res.status(403).json({ success: false, error: 'Request origin is not allowed' });
    },
    verifyClient: ({ req }) => isAllowed(req, { checkOrigin: true })
  };
}

module.exports = {
  createRequestGuard,
  parseAllowedOrigins,
  resolveListenHost
};
