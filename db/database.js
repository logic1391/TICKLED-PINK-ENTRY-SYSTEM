const crypto = require('crypto');
const { Pool, types } = require('pg');
const { getEventDate } = require('../lib/event');

// Return DATE columns as 'YYYY-MM-DD' strings instead of JS Dates at local
// midnight — avoids timezone shifts when comparing event dates.
types.setTypeParser(1082, v => v);

let pool = null;
let initPromise = null;

/**
 * Lazily connect + initialise schema exactly once (also on Vercel, where
 * server.js never calls this at startup). Concurrent callers share one promise;
 * a failed attempt is retried on the next call.
 */
function getDb() {
  if (!initPromise) {
    initPromise = connect().catch(err => {
      initPromise = null;
      if (pool) { pool.end().catch(() => {}); pool = null; }
      throw err;
    });
  }
  return initPromise;
}

async function connect() {

  if (!process.env.DATABASE_URL) {
    console.error('\n╔═════════════════════════════════════════════════════════════╗');
    console.error('║                      DATABASE ERROR                         ║');
    console.error('╠═════════════════════════════════════════════════════════════╣');
    console.error('║ DATABASE_URL is not set in .env                             ║');
    console.error('║ Please create a Supabase Postgres database and add its URL. ║');
    console.error('║ The application cannot start without a database.            ║');
    console.error('╚═════════════════════════════════════════════════════════════╝\n');
    throw new Error('DATABASE_URL is missing. Check .env');
  }

  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 60000,
    connectionTimeoutMillis: 30000
  });

  try {
    const client = await pool.connect();
    client.release();
  } catch (err) {
    console.error(`[DB] Failed to connect to PostgreSQL: ${err.message}`);
    throw err;
  }

  await initSchema();
  return pool;
}

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS guests (
      id               SERIAL PRIMARY KEY,
      token            VARCHAR(6)  UNIQUE NOT NULL,
      name             TEXT        NOT NULL,
      wa               VARCHAR(10) NOT NULL,
      aadhar           VARCHAR(12),
      type             VARCHAR(20) NOT NULL,
      type_name        VARCHAR(20) NOT NULL,
      party            INTEGER     NOT NULL DEFAULT 1,
      ages             JSONB       NOT NULL DEFAULT '[]',
      price_per_person INTEGER     NOT NULL,
      price_total      INTEGER     NOT NULL,
      payment_id       TEXT,
      order_id         TEXT,
      scanned          BOOLEAN     NOT NULL DEFAULT false,
      kicked_out       BOOLEAN     NOT NULL DEFAULT false,
      scan_time        TIMESTAMPTZ,
      event_date       DATE        NOT NULL DEFAULT CURRENT_DATE,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query('ALTER TABLE guests ADD COLUMN IF NOT EXISTS kicked_out BOOLEAN NOT NULL DEFAULT false;');
  await pool.query('ALTER TABLE guests ALTER COLUMN aadhar DROP NOT NULL;');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS guest_list (
      id            SERIAL PRIMARY KEY,
      name          TEXT        NOT NULL,
      wa            VARCHAR(10) UNIQUE NOT NULL,
      party_allowed INTEGER     NOT NULL DEFAULT 1,
      other_guests  JSONB       NOT NULL DEFAULT '[]',
      status        VARCHAR(20) NOT NULL DEFAULT 'waiting',
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query('ALTER TABLE guest_list ADD COLUMN IF NOT EXISTS other_guests JSONB NOT NULL DEFAULT \'[]\';');

  // Server-side record of every Razorpay order: amount is computed by the server,
  // and a paid order can be redeemed for exactly one check-in.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id          SERIAL PRIMARY KEY,
      order_id    TEXT        UNIQUE NOT NULL,
      payment_id  TEXT,
      amount      INTEGER     NOT NULL,
      ticket_type VARCHAR(20) NOT NULL,
      party       INTEGER     NOT NULL,
      wa          VARCHAR(10) NOT NULL,
      status      VARCHAR(20) NOT NULL DEFAULT 'created',
      used        BOOLEAN     NOT NULL DEFAULT false,
      mock        BOOLEAN     NOT NULL DEFAULT false,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id         SERIAL PRIMARY KEY,
      action     VARCHAR(50) NOT NULL,
      details    JSONB,
      role       VARCHAR(20),
      ip         TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_guests_token ON guests(token)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_guests_wa ON guests(wa)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_guests_aadhar ON guests(aadhar)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_guests_eventdate ON guests(event_date)');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_guestlist_wa ON guest_list(wa)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action)');
  await pool.query('CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at)');

  // Demo guest-list entries are only seeded in dev mode — in production they would
  // reappear after every "clear guest list" + cold start and bypass payment.
  const res = await pool.query('SELECT COUNT(*) as c FROM guest_list');
  if (process.env.DEV_MODE === 'true' && parseInt(res.rows[0].c) === 0) {
    await pool.query(`
      INSERT INTO guest_list (name, wa, party_allowed) VALUES
        ('Arjun Mehta', '9876543210', 2),
        ('Priya Singh', '9123456789', 1),
        ('Rahul Verma', '9988776655', 3)
      ON CONFLICT (wa) DO NOTHING;
    `);
  }
}

// ── Event date helper (venue timezone, overnight-aware — see lib/event.js) ──
function getLocalDateStr() {
  return getEventDate();
}

// ── Token Generation ──
async function generateToken() {
  const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let tok, attempts = 0;
  do {
    tok = Array.from({ length: 6 }, () => CHARS[crypto.randomInt(CHARS.length)]).join('');
    attempts++;
    const res = await pool.query('SELECT COUNT(*) FROM guests WHERE token = $1', [tok]);
    if (parseInt(res.rows[0].count) === 0) return tok;
  } while (attempts < 200);
  throw new Error('Token generation failed');
}

// ── Guest Operations ──
async function createGuest({ name, wa, aadhar, type, typeName, party, ages, pricePerPerson, priceTotal, paymentId, orderId }) {
  const token = await generateToken();
  const eventDate = getLocalDateStr();

  await pool.query(`
    INSERT INTO guests (token, name, wa, aadhar, type, type_name, party, ages, price_per_person, price_total, payment_id, order_id, event_date)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
  `, [token, name, wa, aadhar, type, typeName, party, JSON.stringify(ages), pricePerPerson, priceTotal, paymentId || null, orderId || null, eventDate]);

  return getGuestByToken(token);
}

async function getGuestByToken(token) {
  const res = await pool.query('SELECT * FROM guests WHERE token = $1', [token]);
  return res.rows[0] || null;
}

async function findGuestByWa(wa) {
  const today = getLocalDateStr();
  const res = await pool.query('SELECT * FROM guests WHERE wa = $1 AND event_date = $2', [wa, today]);
  return res.rows[0] || null;
}

async function findGuestByAadhar(aadhar) {
  const today = getLocalDateStr();
  const res = await pool.query('SELECT * FROM guests WHERE aadhar = $1 AND event_date = $2', [aadhar, today]);
  return res.rows[0] || null;
}

async function markScanned(token) {
  await pool.query('UPDATE guests SET scanned = true, scan_time = NOW(), updated_at = NOW() WHERE token = $1', [token]);
  return getGuestByToken(token);
}

async function forceCheckIn(token) {
  await pool.query('UPDATE guests SET scanned = true, kicked_out = false, scan_time = NOW(), updated_at = NOW() WHERE token = $1', [token]);
  return getGuestByToken(token);
}

async function kickOutGuest(token) {
  await pool.query('UPDATE guests SET kicked_out = true, updated_at = NOW() WHERE token = $1', [token]);
  return getGuestByToken(token);
}

async function getAllGuests(search) {
  const today = getLocalDateStr();
  if (search) {
    const q = `%${search}%`;
    const res = await pool.query('SELECT * FROM guests WHERE event_date = $1 AND (name ILIKE $2 OR token ILIKE $3 OR wa ILIKE $4) ORDER BY created_at DESC', [today, q, q, q]);
    return res.rows;
  } else {
    const res = await pool.query('SELECT * FROM guests WHERE event_date = $1 ORDER BY created_at DESC', [today]);
    return res.rows;
  }
}

async function getStats() {
  const today = getLocalDateStr();
  
  // Every pass type (incl. guest list) counts towards people inside / yet to enter.
  const [totalRes, scannedRes, vipRes, genRes, glInRes, glWaitRes, bookRes, revRes, waitRes, kickedRes] = await Promise.all([
    pool.query('SELECT COALESCE(SUM(party), 0) as s FROM guests WHERE event_date = $1', [today]),
    pool.query('SELECT COALESCE(SUM(party), 0) as s FROM guests WHERE event_date = $1 AND scanned = true AND kicked_out = false', [today]),
    pool.query("SELECT COALESCE(SUM(party), 0) as s FROM guests WHERE event_date = $1 AND type = 'vip'", [today]),
    pool.query("SELECT COALESCE(SUM(party), 0) as s FROM guests WHERE event_date = $1 AND type = 'general'", [today]),
    pool.query("SELECT COALESCE(SUM(party), 0) as s FROM guests WHERE event_date = $1 AND type = 'guestlist'", [today]),
    pool.query("SELECT COALESCE(SUM(party_allowed), 0) as s FROM guest_list WHERE status = 'waiting'", []),
    pool.query('SELECT COUNT(*) as s FROM guests WHERE event_date = $1', [today]),
    pool.query('SELECT COALESCE(SUM(price_total), 0) as s FROM guests WHERE event_date = $1', [today]),
    pool.query('SELECT COALESCE(SUM(party), 0) as s FROM guests WHERE event_date = $1 AND scanned = false AND kicked_out = false', [today]),
    pool.query('SELECT COUNT(*) as s FROM guests WHERE event_date = $1 AND kicked_out = true', [today])
  ]);

  const n = r => parseInt(r.rows[0].s);
  const glWaiting = n(glWaitRes);
  return {
    totalPeople: n(totalRes),
    scannedIn: n(scannedRes),
    vip: n(vipRes),
    general: n(genRes),
    guestlist: n(glInRes) + glWaiting,
    guestlistWaiting: glWaiting,
    bookings: n(bookRes),
    revenue: n(revRes),
    waiting: n(waitRes),
    kickedOut: n(kickedRes),
    // Capacity = every pass issued tonight (incl. guest list) + guest-list spots still reserved
    capacityUsed: n(totalRes) + glWaiting
  };
}

async function getDupCount() {
  const res = await pool.query("SELECT COUNT(*) FROM audit_log WHERE action = 'duplicate_attempt' AND created_at > NOW() - INTERVAL '24 hours'");
  return parseInt(res.rows[0].count);
}

async function logDuplicate(details) {
  await logAction('duplicate_attempt', JSON.stringify({ message: details }), null, null);
}

// Clears tonight's check-ins only. The guest list has its own "clear" action and
// the audit log is never wiped (it is the record of who cleared what).
// Guest-list entries whose pass is deleted go back to 'waiting' so they can register again.
async function clearTodayGuests() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const del = await client.query('DELETE FROM guests WHERE event_date = $1 RETURNING wa', [getLocalDateStr()]);
    const was = del.rows.map(r => r.wa);
    if (was.length) {
      await client.query("UPDATE guest_list SET status = 'waiting', updated_at = NOW() WHERE wa = ANY($1)", [was]);
    }
    await client.query('COMMIT');
    return del.rowCount;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ── Guest List Operations ──
// Includes tonight's pass (token / inside) for entries that already registered
async function getGuestList() {
  const res = await pool.query(`
    SELECT gl.*, g.token AS pass_token, g.scanned AS pass_scanned, g.kicked_out AS pass_kicked_out
    FROM guest_list gl
    LEFT JOIN guests g ON g.wa = gl.wa AND g.event_date = $1
    ORDER BY gl.created_at DESC
  `, [getLocalDateStr()]);
  return res.rows;
}

async function addToGuestList({ name, wa, partyAllowed, otherGuests }) {
  await pool.query('INSERT INTO guest_list (name, wa, party_allowed, other_guests) VALUES ($1, $2, $3, $4)', 
    [name, wa, partyAllowed, JSON.stringify(otherGuests || [])]);
  const res = await pool.query('SELECT * FROM guest_list WHERE wa = $1', [wa]);
  return res.rows[0];
}

async function removeFromGuestList(id) {
  const gl = await pool.query('SELECT * FROM guest_list WHERE id = $1', [id]);
  const entry = gl.rows[0];
  if (!entry) return { error: 'Not found' };
  if (entry.status === 'checked-in') return { error: 'Cannot remove checked-in guest' };
  await pool.query('DELETE FROM guest_list WHERE id = $1', [id]);
  return { success: true };
}

async function markGuestListArrived(id, autoCreateGuest = false) {
  const gl = await pool.query('SELECT * FROM guest_list WHERE id = $1', [id]);
  const entry = gl.rows[0];
  if (!entry) return null;

  await pool.query("UPDATE guest_list SET status = 'checked-in', updated_at = NOW() WHERE id = $1", [id]);

  if (autoCreateGuest) {
    const today = getLocalDateStr();
    const existing = await pool.query('SELECT id FROM guests WHERE wa = $1 AND event_date = $2', [entry.wa, today]);
    
    if (existing.rowCount === 0) {
      const token = await generateToken();
      // Format guest names for the 'ages' JSONB field (matches check-in format)
      const partyDetails = [{ name: entry.name, age: '21' }]; // Default age if not known
      if (Array.isArray(entry.other_guests)) {
        entry.other_guests.forEach(n => partyDetails.push({ name: n, age: '21' }));
      }

      await pool.query(`
        INSERT INTO guests (token, name, wa, aadhar, type, type_name, party, ages, price_per_person, price_total, scanned, scan_time, event_date)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, NOW(), $11)
      `, [token, entry.name, entry.wa, '', 'guestlist', 'Guest List', entry.party_allowed, JSON.stringify(partyDetails), 0, 0, today]);
    } else {
      await pool.query('UPDATE guests SET scanned = true, scan_time = NOW() WHERE wa = $1 AND event_date = $2', [entry.wa, today]);
    }
  }

  const res = await pool.query('SELECT * FROM guest_list WHERE id = $1', [id]);
  return res.rows[0];
}

async function getGuestListByWa(wa) {
  const res = await pool.query('SELECT * FROM guest_list WHERE wa = $1', [wa]);
  return res.rows[0] || null;
}

async function verifyGuestList(wa, name) {
  const res = await pool.query('SELECT * FROM guest_list WHERE wa = $1 AND LOWER(name) = LOWER($2)', [wa, name]);
  return res.rows[0] || null;
}

async function getGuestListStats() {
  const [totalRes, checkRes, partyRes] = await Promise.all([
    pool.query('SELECT COUNT(*) FROM guest_list'),
    pool.query("SELECT COUNT(*) FROM guest_list WHERE status = 'checked-in'"),
    pool.query('SELECT COALESCE(SUM(party_allowed), 0) as s FROM guest_list')
  ]);
  return { 
    total: parseInt(totalRes.rows[0].count), 
    checkedIn: parseInt(checkRes.rows[0].count),
    totalPeople: parseInt(partyRes.rows[0].s)
  };
}

async function clearGuestList() {
  const res = await pool.query('DELETE FROM guest_list');
  return res.rowCount;
}

// ── Payments ──
async function createPaymentRecord({ orderId, amount, ticketType, party, wa, mock }) {
  await pool.query(`
    INSERT INTO payments (order_id, amount, ticket_type, party, wa, mock)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [orderId, amount, ticketType, party, wa, !!mock]);
}

async function getPayment(orderId) {
  const res = await pool.query('SELECT * FROM payments WHERE order_id = $1', [orderId]);
  return res.rows[0] || null;
}

async function markPaymentPaid(orderId, paymentId) {
  const res = await pool.query(`
    UPDATE payments SET status = 'paid', payment_id = COALESCE($2, payment_id), updated_at = NOW()
    WHERE order_id = $1 RETURNING *
  `, [orderId, paymentId || null]);
  return res.rows[0] || null;
}

async function markPaymentFailed(orderId) {
  await pool.query("UPDATE payments SET status = 'failed', updated_at = NOW() WHERE order_id = $1 AND status != 'paid'", [orderId]);
}

/** Atomically redeem a paid, unused order for a check-in matching what was paid for. */
async function claimPayment(orderId, { ticketType, party, wa }) {
  const res = await pool.query(`
    UPDATE payments SET used = true, updated_at = NOW()
    WHERE order_id = $1 AND status = 'paid' AND used = false
      AND ticket_type = $2 AND party = $3 AND wa = $4
    RETURNING *
  `, [orderId, ticketType, party, wa]);
  return res.rows[0] || null;
}

async function releasePayment(orderId) {
  await pool.query('UPDATE payments SET used = false, updated_at = NOW() WHERE order_id = $1', [orderId]);
}

// ── Audit ──
async function logAction(action, details, role, ip) {
  await pool.query('INSERT INTO audit_log (action, details, role, ip) VALUES ($1, $2, $3, $4)',
    [action, JSON.stringify(details) || null, role || null, ip || null]);
}

module.exports = {
  getDb,
  generateToken,
  createGuest,
  getGuestByToken,
  findGuestByWa,
  findGuestByAadhar,
  markScanned,
  forceCheckIn,
  kickOutGuest,
  getAllGuests,
  getStats,
  getDupCount,
  logDuplicate,
  clearTodayGuests,
  getGuestList,
  addToGuestList,
  removeFromGuestList,
  markGuestListArrived,
  verifyGuestList,
  getGuestListStats,
  getGuestListByWa,
  clearGuestList,
  createPaymentRecord,
  getPayment,
  markPaymentPaid,
  markPaymentFailed,
  claimPayment,
  releasePayment,
  logAction
};
