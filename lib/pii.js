/**
 * PII masking + CSV helpers. Full Aadhaar / WhatsApp numbers never leave the
 * server in API responses or exports — only the last 4 digits.
 */
function maskWa(wa) { return wa ? '••••••' + String(wa).slice(-4) : '—'; }
function maskAadhar(a) { return a && String(a).length === 12 ? 'XXXX XXXX ' + String(a).slice(-4) : '—'; }

function publicGuest(g) {
  if (!g) return g;
  const { aadhar, wa, ...rest } = g;
  return { ...rest, wa_masked: maskWa(wa), aadhar_masked: maskAadhar(aadhar) };
}

function publicGuestListEntry(e) {
  if (!e) return e;
  const { wa, ...rest } = e;
  return { ...rest, wa_masked: maskWa(wa) };
}

// CSV cell: quote, escape quotes, and neutralise spreadsheet formula injection
function csvCell(c) {
  let v = String(c ?? '');
  if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;
  return '"' + v.replace(/"/g, '""') + '"';
}

module.exports = { maskWa, maskAadhar, publicGuest, publicGuestListEntry, csvCell };
