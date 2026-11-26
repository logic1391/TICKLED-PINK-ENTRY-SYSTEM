/**
 * Event configuration + timezone-aware date/entry-window helpers.
 *
 * Servers (e.g. Vercel) usually run in UTC, so every "tonight" / "doors open"
 * calculation is done in the venue timezone (TIMEZONE, default Asia/Kolkata).
 *
 * The "event date" of a night that runs past midnight (e.g. 21:00–03:00) is the
 * date the doors opened: a scan at 01:30 on Sunday belongs to Saturday's event.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function timezone() {
  return process.env.TIMEZONE || 'Asia/Kolkata';
}

function parseHM(str, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec((str || '').trim());
  const [h, min] = m ? [Number(m[1]), Number(m[2])] : fallback;
  return h * 60 + min;
}

function doorsOpen() { return process.env.DOORS_OPEN || '21:00'; }
function doorsClose() { return process.env.DOORS_CLOSE || '03:00'; }

// Wall-clock date + minutes-since-midnight in the venue timezone
function zonedNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone(),
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const o = {};
  for (const p of parts) o[p.type] = p.value;
  return { date: `${o.year}-${o.month}-${o.day}`, minutes: Number(o.hour) * 60 + Number(o.minute) };
}

function windowMinutes() {
  return {
    openM: parseHM(doorsOpen(), [21, 0]),
    closeM: parseHM(doorsClose(), [3, 0])
  };
}

/** True if `date` falls inside the DOORS_OPEN–DOORS_CLOSE window (venue time). */
function isWithinEntryWindow(date = new Date()) {
  const { minutes } = zonedNow(date);
  const { openM } = windowMinutes();
  let { closeM } = windowMinutes();
  if (closeM < openM) closeM += 1440;
  const adjNow = minutes < openM ? minutes + 1440 : minutes;
  return adjNow >= openM && adjNow <= closeM;
}

/** YYYY-MM-DD of the event night `date` belongs to (venue time). */
function getEventDate(date = new Date()) {
  const { date: today, minutes } = zonedNow(date);
  const { openM, closeM } = windowMinutes();
  // Overnight event and we're in the after-midnight part → previous day's event
  if (closeM < openM && minutes <= closeM) {
    return new Date(Date.parse(today + 'T00:00:00Z') - DAY_MS).toISOString().slice(0, 10);
  }
  return today;
}

function maxCapacity() { return parseInt(process.env.MAX_CAPACITY) || 300; }
function maxPartySize() { return parseInt(process.env.MAX_PARTY_SIZE) || 5; }

function price(envName, fallback) {
  const v = parseInt(process.env[envName]);
  return Number.isInteger(v) && v >= 0 ? v : fallback;
}

/** Ticket tiers — the single source of truth for prices (never trust the client). */
function getTickets() {
  return [
    { id: 'general', name: 'General', desc: 'Standard entry', price: price('PRICE_GENERAL', 500), color: '#D1D1D6' },
    { id: 'vip', name: 'VIP', desc: 'Priority lane + drinks', price: price('PRICE_VIP', 1500), color: '#FFD700' },
    { id: 'guestlist', name: 'Guest List', desc: 'Pre-approved guests only', price: price('PRICE_GUESTLIST', 0), color: '#30D158' }
  ];
}

function getTicket(id) {
  return getTickets().find(t => t.id === id) || null;
}

module.exports = {
  timezone,
  doorsOpen,
  doorsClose,
  isWithinEntryWindow,
  getEventDate,
  maxCapacity,
  maxPartySize,
  getTickets,
  getTicket
};
