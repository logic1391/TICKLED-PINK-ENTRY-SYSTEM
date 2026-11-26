require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const db = require('./db/database');
const { isProduction } = require('./middleware/auth');

const app = express();
const PORT = process.env.PORT || 3000;

if (isProduction() && !process.env.JWT_SECRET) {
  console.error('[CONFIG] JWT_SECRET is not set — staff login is disabled until it is configured.');
}

// Behind Vercel / a reverse proxy: use X-Forwarded-For for req.ip (rate limits, audit log)
app.set('trust proxy', 1);

// ── Middleware ──
app.use(helmet({
  contentSecurityPolicy: false,
}));
app.use(cors({
  origin: process.env.NODE_ENV === 'production'
    ? process.env.ALLOWED_ORIGIN || '*'
    : '*'
}));
// Razorpay webhook signatures are computed over the raw body, so this route
// must get a Buffer — mounted BEFORE express.json() (which then skips it).
app.use('/api/payments/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));

// ── Static files (frontend) ──
app.use(express.static(path.join(__dirname, 'public')));

// ── Rate limits ──
const limiter = (windowMs, max, error) => rateLimit({
  windowMs, max, message: { error }, standardHeaders: true, legacyHeaders: false
});
app.use('/api/auth/verify', limiter(60 * 1000, 5, 'Too many PIN attempts. Wait 1 minute.'));
// Public endpoints that touch PII / send WhatsApp messages / create orders
app.use('/api/guestlist/verify', limiter(10 * 60 * 1000, 10, 'Too many attempts. Try again later.'));
app.use('/api/guests/resend', limiter(10 * 60 * 1000, 3, 'Too many resend requests. Try again later.'));
app.use('/api/guests/checkin', limiter(10 * 60 * 1000, 20, 'Too many requests. Try again later.'));
app.use('/api/payments/create-order', limiter(10 * 60 * 1000, 20, 'Too many requests. Try again later.'));

// ── Ensure DB is connected (lazy — also works on Vercel where app.listen never runs) ──
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/auth/config') return next();
  db.getDb().then(() => next()).catch(err => {
    console.error('[DB]', err.message);
    res.status(503).json({ error: 'Database unavailable' });
  });
});

// ── API Routes ──
app.use('/api/auth', require('./routes/auth'));
app.use('/api/guests', require('./routes/guests'));
app.use('/api/guestlist', require('./routes/guestlist'));
app.use('/api/payments', require('./routes/payments'));

// ── Health check ──
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    time: new Date().toISOString(),
    club: process.env.CLUB_NAME || 'TICKLED PINK',
    devMode: process.env.DEV_MODE === 'true'
  });
});

// ── Unknown API routes → JSON 404 (not the SPA) ──
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ── Catch-all → serve frontend ──
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Error handler ──
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status < 500) return res.status(status).json({ error: 'Bad request' }); // e.g. malformed JSON
  console.error('[SERVER ERROR]', err.stack);
  res.status(500).json({ error: 'Internal server error' });
});

// ── CRITICAL: Export app for Vercel serverless ──
// Vercel imports this file as a module — it needs module.exports = app
// app.listen() must NOT be called at module load time on Vercel
module.exports = app;

// ── Local dev only: init DB then start listening ──
// require.main === module is true only when run via: node server.js
if (require.main === module) {
  (async () => {
    try {
      await db.getDb();
    } catch (e) {
      console.error('[STARTUP] Could not initialise database:', e.message);
      process.exit(1);
    }
    app.listen(PORT, () => {
      console.log(`\n╔════════════════════════════════════════╗`);
      console.log(`║   🎵 ${process.env.CLUB_NAME || 'TICKLED PINK'} — BACKEND RUNNING   ║`);
      console.log(`╠════════════════════════════════════════╣`);
      console.log(`║   URL:  http://localhost:${PORT}          ║`);
      console.log(`║   Mode: ${process.env.DEV_MODE === 'true' ? 'DEVELOPMENT' : 'PRODUCTION '}              ║`);
      console.log(`║   DB:   PostgreSQL (Supabase)          ║`);
      console.log(`╚════════════════════════════════════════╝\n`);
    });
  })();
}
