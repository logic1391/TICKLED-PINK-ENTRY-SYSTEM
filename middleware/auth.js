const jwt = require('jsonwebtoken');

const DEV_FALLBACK_SECRET = 'voidclub_dev_only_secret';

function isProduction() {
  return process.env.NODE_ENV === 'production' || !!process.env.VERCEL;
}

// Never fall back to a hardcoded secret in production — anyone could forge admin tokens.
function getSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (isProduction()) throw new Error('JWT_SECRET is not set');
  return DEV_FALLBACK_SECRET;
}

// Generate JWT for authenticated role
function signToken(role) {
  return jwt.sign({ role }, getSecret(), { expiresIn: '8h' });
}

// Verify JWT and attach to req
function verifyToken(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' });
  }
  let secret;
  try {
    secret = getSecret();
  } catch (e) {
    console.error('[AUTH]', e.message);
    return res.status(500).json({ error: 'Server auth is not configured' });
  }
  try {
    const decoded = jwt.verify(auth.split(' ')[1], secret);
    req.user = decoded;
    next();
  } catch (e) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Require specific role
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    next();
  };
}

// Forward rejected promises from async route handlers to the error handler (Express 4)
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

module.exports = { signToken, verifyToken, requireRole, asyncHandler, isProduction };
