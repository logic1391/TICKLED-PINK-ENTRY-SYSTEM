const express = require('express');
const db = require('../db/database');
const { verifyToken, requireRole, asyncHandler } = require('../middleware/auth');
const whatsapp = require('../services/whatsapp');
const event = require('../lib/event');
const { validateRegistration } = require('../lib/registration');
const { maskWa, publicGuest, maskAadhar, csvCell } = require('../lib/pii');

const router = express.Router();

/**
 * POST /api/guests/checkin
 * Public — creates a guest record after payment verification.
 * Price and ticket name come from the server's ticket config; for a paid tier
 * the orderId must belong to a verified, unused payment for this exact
 * ticket/party/WhatsApp (one payment = one pass).
 */
router.post('/checkin', async (req, res) => {
  let claimedOrder = null;
  try {
    const v = await validateRegistration(req.body);
    if (v.error) return res.status(v.status).json({ error: v.error });
    const d = v.data;
    const orderId = req.body.orderId || null;

    let paymentId = null;
    if (d.priceTotal > 0) {
      if (!orderId) return res.status(402).json({ error: 'Payment required.' });
      const payment = await db.claimPayment(orderId, { ticketType: d.ticket.id, party: d.party, wa: d.wa });
      if (!payment) {
        await db.logAction('payment_claim_failed', `Order ${orderId} not paid/already used/mismatch`, null, req.ip);
        return res.status(402).json({ error: 'Payment not verified for this booking.' });
      }
      if (payment.amount !== d.priceTotal) {
        await db.releasePayment(orderId);
        return res.status(402).json({ error: 'Paid amount does not match ticket price.' });
      }
      claimedOrder = orderId;
      paymentId = payment.payment_id;
    }

    if (d.glEntry) await db.markGuestListArrived(d.glEntry.id);

    const guest = await db.createGuest({
      name: d.name, wa: d.wa, aadhar: d.aadhar,
      type: d.ticket.id, typeName: d.ticket.name, party: d.party,
      ages: d.members,
      pricePerPerson: d.pricePerPerson,
      priceTotal: d.priceTotal,
      paymentId,
      orderId: claimedOrder
    });
    claimedOrder = null; // guest created — payment is now consumed for good

    await db.logAction('checkin', `${d.name} (${d.ticket.name}, ${d.party} pax, ₹${d.priceTotal})`, null, req.ip);
    const waResult = await whatsapp.sendEntryPass(guest);

    res.json({
      success: true, guest: publicGuest(guest),
      waStatus: waResult.mock ? 'mock' : waResult.success ? 'sent' : 'failed'
    });
  } catch (e) {
    console.error('[CHECKIN]', e);
    if (claimedOrder) { try { await db.releasePayment(claimedOrder); } catch (_) {} }
    res.status(500).json({ error: 'Server error during check-in.' });
  }
});

/**
 * GET /api/guests/availability
 * Public — is registration open right now? (entry window + capacity auto-close)
 */
router.get('/availability', asyncHandler(async (req, res) => {
  const stats = await db.getStats();
  const maxCap = event.maxCapacity();
  const devMode = process.env.DEV_MODE === 'true';
  res.json({
    open: devMode || event.isWithinEntryWindow(),
    full: stats.capacityUsed >= maxCap,
    remaining: Math.max(0, maxCap - stats.capacityUsed),
    doorsOpen: event.doorsOpen(),
    doorsClose: event.doorsClose(),
    eventDate: event.getEventDate()
  });
}));

/**
 * GET /api/guests/stats
 * Admin — dashboard statistics
 * NOTE: Must be before /:token routes
 */
router.get('/stats', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const stats = await db.getStats();
    stats.dupCount = await db.getDupCount();
    stats.maxCapacity = event.maxCapacity();
    res.json(stats);
  } catch (e) {
    console.error('[STATS]', e);
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

/**
 * GET /api/guests
 * Admin — all guest records with optional search
 * NOTE: Must be before /:token routes
 */
router.get('/', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const search = req.query.q || '';
    const guests = await db.getAllGuests(search);
    res.json(guests.map(publicGuest));
  } catch (e) {
    console.error('[GUESTS]', e);
    res.status(500).json({ error: 'Failed to fetch guests' });
  }
});

/**
 * GET /api/guests/export
 * Admin — CSV download (force download via Content-Disposition)
 * NOTE: Must be before /:token routes
 */
router.get('/export', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const guests = await db.getAllGuests();
    const clubName = (process.env.CLUB_NAME || 'VOIDCLUB').replace(/\s+/g, '_');
    const dateStr = event.getEventDate();
    const fmtTime = (ts) => ts ? new Date(ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: event.timezone() }) : '—';

    const rows = [['Token', 'Name', 'Party Members', 'WhatsApp', 'Aadhaar', 'Type', 'Party', 'Price/Person', 'Total Paid', 'Registered', 'Entered', 'Status', 'Kicked Out']];

    for (const g of guests) {
      rows.push([
        g.token,
        g.name,
        Array.isArray(g.ages) ? g.ages.map(p => p.name).filter(Boolean).join('; ') : '',
        maskWa(g.wa),
        maskAadhar(g.aadhar),
        g.type_name,
        g.party,
        g.price_per_person,
        g.price_total,
        fmtTime(g.created_at),
        fmtTime(g.scan_time),
        g.kicked_out ? 'Kicked Out' : (g.scanned ? 'Entered' : 'Waiting'),
        g.kicked_out ? 'YES' : 'NO'
      ]);
    }

    const csv = rows.map(r => r.map(csvCell).join(',')).join('\n');
    const filename = `checkins-${clubName}-${dateStr}.csv`;

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-cache');
    res.send('\uFEFF' + csv); // BOM for Excel compatibility
  } catch (e) {
    console.error('[EXPORT]', e);
    res.status(500).json({ error: 'Export failed' });
  }
});

/**
 * DELETE /api/guests/clear
 * Admin — clear tonight's check-in data
 * NOTE: Must be before /:token routes
 */
router.delete('/clear', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const deleted = await db.clearTodayGuests();
    await db.logAction('clear_event', `Cleared ${deleted} records`, req.user.role, req.ip);
    res.json({ success: true, deleted });
  } catch (e) {
    console.error('[CLEAR]', e);
    res.status(500).json({ error: 'Failed to clear event data' });
  }
});

/**
 * GET /api/guests/verify/:token
 * Bouncer — look up token without marking scanned
 */
router.get('/verify/:token', verifyToken, requireRole('admin', 'bouncer'), async (req, res) => {
  try {
    const guest = await db.getGuestByToken(req.params.token.toUpperCase());
    if (!guest) return res.status(404).json({ error: 'Token not found' });
    res.json({ guest: publicGuest(guest) });
  } catch (e) {
    res.status(500).json({ error: 'Lookup failed' });
  }
});

/**
 * POST /api/guests/scan/:token
 * Bouncer — mark token as scanned (entry)
 */
router.post('/scan/:token', verifyToken, requireRole('admin', 'bouncer'), asyncHandler(async (req, res) => {
  const token = req.params.token.toUpperCase();
  const reentry = req.body && req.body.reentry === true;

  const devMode = process.env.DEV_MODE === 'true';
  if (!devMode && !event.isWithinEntryWindow()) {
    await db.logAction('scan_closed', `${token} outside entry window`, req.user.role, req.ip);
    return res.status(400).json({ error: 'closed', message: `Entry window: ${event.doorsOpen()}–${event.doorsClose()}` });
  }

  const guest = await db.getGuestByToken(token);
  if (!guest) {
    await db.logAction('scan_invalid', `Unknown token ${token}`, req.user.role, req.ip);
    return res.status(404).json({ error: 'invalid', message: 'Token not found in system' });
  }

  if (guest.kicked_out) {
    await db.logAction('scan_banned', `${guest.name} (${token}) attempted entry after kick-out`, req.user.role, req.ip);
    return res.status(403).json({ error: 'banned', message: `BANNED: This guest was kicked out and is not allowed entry.`, guest: publicGuest(guest) });
  }

  if (guest.event_date !== event.getEventDate()) {
    return res.status(400).json({ error: 'expired', message: `Pass from a different date. Tonight's passes only.` });
  }

  if (guest.scanned) {
    if (reentry) {
      await db.logAction('reentry', `${guest.name} (${token})`, req.user.role, req.ip);
      return res.json({ status: 'reentry', guest: publicGuest(guest) });
    }
    return res.status(400).json({ error: 'duplicate', message: `${guest.name} — already scanned`, guest: publicGuest(guest) });
  }

  const updated = await db.markScanned(token);
  await db.logAction('scan', `${guest.name} (${token})`, req.user.role, req.ip);
  res.json({ status: 'ok', guest: publicGuest(updated) });
}));

/**
 * GET /api/guests/qr/:token.png
 * Public — QR image of a pass token (attached to the WhatsApp pass via
 * PUBLIC_BASE_URL). Encodes only the token; no DB lookup, so it reveals
 * nothing about whether a token exists.
 */
router.get('/qr/:token.png', asyncHandler(async (req, res) => {
  const token = req.params.token.toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{6}$/.test(token)) return res.status(400).json({ error: 'Invalid token' });
  const png = await whatsapp.generateQRPng(token);
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(png);
}));

/**
 * POST /api/guests/resend/:token
 * Public — resend WhatsApp pass
 */
router.post('/resend/:token', async (req, res) => {
  try {
    const guest = await db.getGuestByToken(req.params.token.toUpperCase());
    if (!guest) return res.status(404).json({ error: 'Token not found' });
    const result = await whatsapp.resendEntryPass(guest);
    if (result && (result.success || result.mock)) {
      await db.logAction('resend_pass', `${guest.token} → ${maskWa(guest.wa)}`, null, req.ip);
      return res.json({ success: true, wa: maskWa(guest.wa), mock: !!result.mock });
    } else {
      return res.status(500).json({ error: 'Failed to send' });
    }
  } catch (e) {
    res.status(500).json({ error: 'Resend failed' });
  }
});

/**
 * POST /api/guests/:token/force-entry
 * Admin — bypass scanner, mark as entered manually
 * NOTE: Wildcard — must be AFTER all named routes
 */
router.post('/:token/force-entry', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const token = req.params.token.toUpperCase();
    const guest = await db.getGuestByToken(token);
    if (!guest) return res.status(404).json({ error: 'Token not found' });
    const updated = await db.forceCheckIn(token);
    await db.logAction('force_entry', `Manual let-in: ${guest.name} (${token})`, req.user.role, req.ip);
    res.json({ success: true, guest: publicGuest(updated) });
  } catch (e) {
    console.error('[FORCE-ENTRY]', e);
    res.status(500).json({ error: 'Failed to force entry' });
  }
});

/**
 * POST /api/guests/:token/kick-out
 * Admin — kick a guest out and ban re-entry
 * NOTE: Wildcard — must be AFTER all named routes
 */
router.post('/:token/kick-out', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const token = req.params.token.toUpperCase();
    const reason = String((req.body && req.body.reason) || 'No reason provided').slice(0, 300);
    const guest = await db.getGuestByToken(token);
    if (!guest) return res.status(404).json({ error: 'Token not found' });
    const updated = await db.kickOutGuest(token);
    await db.logAction('kicked_out', `Kicked out: ${guest.name} (${token}). Reason: ${reason}`, req.user.role, req.ip);
    res.json({ success: true, guest: publicGuest(updated) });
  } catch (e) {
    console.error('[KICK-OUT]', e);
    res.status(500).json({ error: 'Failed to kick out' });
  }
});

module.exports = router;
