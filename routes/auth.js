const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { signToken, isProduction } = require('../middleware/auth');
const db = require('../db/database');
const event = require('../lib/event');

const router = express.Router();

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Check a PIN against one role's configured credential.
 * Prefers the bcrypt hash; falls back to the plain PIN; the built-in
 * default PIN is only accepted outside production.
 */
async function matchesRole(pin, hashVar, plainVar, devDefault) {
  if (process.env[hashVar]) return bcrypt.compare(pin, process.env[hashVar]);
  if (process.env[plainVar]) return safeEqual(pin, process.env[plainVar]);
  if (!isProduction()) return safeEqual(pin, devDefault);
  return false;
}

/**
 * POST /api/auth/verify
 * Body: { pin: "1234" }
 * Returns: { token, role } or 401
 */
router.post('/verify', async (req, res) => {
  const { pin } = req.body || {};
  if (!pin) return res.status(400).json({ error: 'PIN required' });
  const p = pin.toString().trim();

  try {
    const isAdmin = await matchesRole(p, 'ADMIN_PIN_HASH', 'ADMIN_PIN', '1234');
    const isBouncer = !isAdmin && await matchesRole(p, 'BOUNCER_PIN_HASH', 'BOUNCER_PIN', '9999');

    if (!isAdmin && !isBouncer) {
      try { await db.logAction('auth_fail', { ip: req.ip }, null, req.ip); } catch (_) {}
      return res.status(401).json({ error: 'Incorrect PIN' });
    }

    const role = isAdmin ? 'admin' : 'bouncer';
    const token = signToken(role);
    try { await db.logAction('auth_success', { role }, role, req.ip); } catch (_) {}
    return res.json({ token, role });
  } catch (e) {
    console.error('[AUTH]', e.message);
    return res.status(500).json({ error: 'Server auth is not configured' });
  }
});

/**
 * GET /api/auth/config
 * Returns public config (no secrets)
 */
router.get('/config', (req, res) => {
  res.json({
    clubName: process.env.CLUB_NAME || 'VOIDCLUB',
    eventName: process.env.EVENT_NAME || 'NEON NIGHT — SATURDAY',
    maxCapacity: event.maxCapacity(),
    maxPartySize: event.maxPartySize(),
    devMode: process.env.DEV_MODE === 'true',
    doorsOpen: event.doorsOpen(),
    doorsClose: event.doorsClose(),
    timezone: event.timezone(),
    razorpayKeyId: process.env.RAZORPAY_KEY_ID || '',
    tickets: event.getTickets()
  });
});

module.exports = router;
