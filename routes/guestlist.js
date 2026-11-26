const express = require('express');
const db = require('../db/database');
const { verifyToken, requireRole, asyncHandler } = require('../middleware/auth');
const event = require('../lib/event');
const { maskWa, publicGuestListEntry, csvCell } = require('../lib/pii');

const router = express.Router();

/**
 * GET /api/guestlist
 * Admin — get all guest list entries
 */
router.get('/', verifyToken, requireRole('admin'), asyncHandler(async (req, res) => {
  const list = await db.getGuestList();
  const stats = await db.getGuestListStats();
  res.json({ list: list.map(publicGuestListEntry), ...stats });
}));

/**
 * POST /api/guestlist
 * Admin — add to guest list
 */
router.post('/', verifyToken, requireRole('admin'), asyncHandler(async (req, res) => {
  const { name, wa, partyAllowed, otherGuests } = req.body;
  const maxParty = event.maxPartySize();

  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name is required.' });
  if (!wa || !/^\d{10}$/.test(String(wa))) return res.status(400).json({ error: 'Valid 10-digit WhatsApp number required.' });

  const ps = parseInt(partyAllowed) || 1;
  if (ps < 1 || ps > maxParty) return res.status(400).json({ error: `Party size must be 1–${maxParty}.` });

  // Check for duplicates
  const existing = await db.getGuestListByWa(wa);
  if (existing) return res.status(400).json({ error: 'This number is already on the list.' });

  try {
    const entry = await db.addToGuestList({ 
      name: name.trim(), 
      wa, 
      partyAllowed: ps, 
      otherGuests: Array.isArray(otherGuests) ? otherGuests.map(n => String(n).trim()).filter(Boolean) : []
    });
    await db.logAction('guestlist_add', `${name} (${maskWa(wa)})`, req.user.role, req.ip);
    res.json({ success: true, entry: publicGuestListEntry(entry) });
  } catch (e) {
    if (e.message.includes('UNIQUE') || e.message.includes('duplicate key')) return res.status(400).json({ error: 'This number is already on the list.' });
    throw e;
  }
}));

/**
 * POST /api/guestlist/verify
 * Public — verify name + wa match at check-in
 * NOTE: Must be BEFORE /:id wildcard routes
 */
router.post('/verify', asyncHandler(async (req, res) => {
  const { wa, name } = req.body;
  if (!wa || !name) return res.status(400).json({ error: 'Enter both WhatsApp and name.' });

  const entry = await db.verifyGuestList(String(wa), String(name).trim());
  if (!entry) return res.status(404).json({ error: 'No match — check exact name and number.' });
  if (entry.status === 'checked-in') return res.status(400).json({ error: 'This guest already checked in.' });

  // Public endpoint — return only what the check-in form needs
  res.json({ success: true, entry: { name: entry.name, party_allowed: entry.party_allowed } });
}));

/**
 * GET /api/guestlist/export
 * Admin — CSV download
 * NOTE: Must be BEFORE /:id wildcard routes
 */
router.get('/export', verifyToken, requireRole('admin'), asyncHandler(async (req, res) => {
  const list = await db.getGuestList();
  const rows = [['Name', 'Other Guests', 'WhatsApp', 'Party Allowed', 'Status']];

  for (const g of list) {
    rows.push([
      g.name,
      Array.isArray(g.other_guests) ? g.other_guests.join('; ') : '',
      maskWa(g.wa),
      g.party_allowed,
      g.status
    ]);
  }

  const csv = rows.map(r => r.map(csvCell).join(',')).join('\n');
  const clubName = (process.env.CLUB_NAME || 'VOIDCLUB').replace(/[^A-Za-z0-9_-]+/g, '_');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="guestlist-${clubName}-${event.getEventDate()}.csv"`);
  res.setHeader('Cache-Control', 'no-cache');
  res.send('\uFEFF' + csv);
}));

/**
 * DELETE /api/guestlist/clear
 * Admin — clear entire guest list
 */
router.delete('/clear', verifyToken, requireRole('admin'), async (req, res) => {
  try {
    const deleted = await db.clearGuestList();
    await db.logAction('guestlist_clear_all', `Cleared ${deleted} entries`, req.user.role, req.ip);
    res.json({ success: true, deleted });
  } catch (e) {
    res.status(500).json({ error: 'Failed to clear guest list' });
  }
});

/**
 * DELETE /api/guestlist/:id
 * Admin — remove from guest list
 * NOTE: Wildcard — must be AFTER all named routes
 */
router.delete('/:id', verifyToken, requireRole('admin'), asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  const result = await db.removeFromGuestList(id);
  if (result.error) return res.status(400).json(result);
  await db.logAction('guestlist_remove', `ID ${id}`, req.user.role, req.ip);
  res.json(result);
}));

/**
 * POST /api/guestlist/:id/arrive
 * Admin — mark as arrived
 * NOTE: Wildcard — must be AFTER all named routes
 */
router.post('/:id/arrive', verifyToken, requireRole('admin'), asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid id' });
  const entry = await db.markGuestListArrived(id, true);
  if (!entry) return res.status(404).json({ error: 'Not found' });
  await db.logAction('guestlist_arrive', `${entry.name}`, req.user.role, req.ip);
  res.json({ success: true, entry: publicGuestListEntry(entry) });
}));

module.exports = router;
