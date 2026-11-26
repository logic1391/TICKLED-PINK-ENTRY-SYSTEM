/**
 * Validates a public registration. Used both before payment
 * (/api/payments/create-order) and at check-in (/api/guests/checkin), so a
 * guest is never charged for a registration that would then be rejected.
 *
 * Returns { error, status } on failure, or { data } with the normalised fields,
 * the server-side ticket (price) and the matching guest-list entry, if any.
 */
const db = require('../db/database');
const event = require('./event');

async function validateRegistration(body = {}) {
  const fail = (error, status = 400) => ({ error, status });
  const { name, wa, aadhar, type, party, ages } = body;

  if (!name || !String(name).trim()) return fail('Enter your full name.');
  if (!wa || !/^\d{10}$/.test(String(wa))) return fail('Enter a valid 10-digit WhatsApp number.');
  if (!aadhar || !/^[2-9]\d{11}$/.test(String(aadhar))) return fail('Invalid Aadhaar — 12 digits, first digit 2-9.');

  const ticket = event.getTicket(type);
  if (!ticket) return fail('Select a ticket type.');

  const sz = parseInt(party) || 1;
  const maxParty = event.maxPartySize();
  if (sz < 1 || sz > maxParty) return fail(`Party size must be 1–${maxParty}.`);

  const guestList = Array.isArray(ages) ? ages : [];
  if (guestList.length !== sz) return fail('Guest details do not match party size.');
  const members = [];
  for (let i = 0; i < sz; i++) {
    const { name: pName, age } = guestList[i] || {};
    if (i > 0 && (!pName || !String(pName).trim())) return fail(`Enter full name for person ${i + 1}.`);
    const v = Number(age);
    if (!Number.isInteger(v) || v < 1) return fail(`Enter a valid age for person ${i + 1}.`);
    if (v < 18) return fail(`Person ${i + 1} must be 18+. Entire group denied.`);
    if (v > 99) return fail(`Age cannot exceed 99 for person ${i + 1}.`);
    members.push({ name: i === 0 ? String(name).trim() : String(pName).trim(), age: v });
  }

  // Guest list: must be pre-approved and within the allowed party size.
  let glEntry = null;
  if (ticket.id === 'guestlist') {
    glEntry = await db.verifyGuestList(wa, String(name).trim());
    if (!glEntry) return fail('Not on the guest list.');
    if (glEntry.status === 'checked-in') return fail('Guest list entry already used.');
    if (sz > glEntry.party_allowed) return fail(`Party of ${sz} exceeds allowed ${glEntry.party_allowed}.`);
  }

  // Use the name exactly as the admin entered it on the guest list (case may differ)
  if (glEntry) members[0].name = glEntry.name;

  // Capacity (auto-closes registration when full). A guest-list entry's spots
  // are already reserved in capacityUsed, so they don't count twice.
  const stats = await db.getStats();
  const maxCap = event.maxCapacity();
  const reserved = glEntry ? glEntry.party_allowed : 0;
  if (stats.capacityUsed - reserved + sz > maxCap) {
    return fail(`Venue at capacity — cannot add ${sz} more.`);
  }

  const foundWa = await db.findGuestByWa(wa);
  if (foundWa) {
    await db.logDuplicate(`Duplicate WA: ••••••${String(wa).slice(-4)}`);
    return fail('This WhatsApp is already checked in.');
  }
  const foundAadhar = await db.findGuestByAadhar(aadhar);
  if (foundAadhar) {
    await db.logDuplicate(`Duplicate Aadhaar: ${String(aadhar).slice(-4)}`);
    return fail('This Aadhaar is already checked in.');
  }

  return {
    data: {
      name: glEntry ? glEntry.name : String(name).trim(),
      wa: String(wa),
      aadhar: String(aadhar),
      party: sz,
      members,
      ticket,
      pricePerPerson: ticket.price,
      priceTotal: ticket.price * sz,
      glEntry
    }
  };
}

module.exports = { validateRegistration };
