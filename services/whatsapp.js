'use strict';

const twilio  = require('twilio');
const QRCode  = require('qrcode');

// Only initialize if credentials are present — safe to run without them (mock mode)
const client = (
  process.env.TWILIO_ACCOUNT_SID &&
  process.env.TWILIO_AUTH_TOKEN  &&
  !process.env.TWILIO_ACCOUNT_SID.includes('XXXXXXXXXX')
) ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN) : null;

/**
 * Build the entry confirmation message body
 */
function buildMessage(guest) {
  return [
    `🎉 *${process.env.CLUB_NAME || 'VOIDCLUB'} — Entry Confirmed!*`,
    ``,
    `👤 Name: ${guest.name}`,
    `🎫 Token: *${guest.token}*`,
    `🏷 Type: ${guest.type_name}`,
    `👥 Party: ${guest.party} pax`,
    Number(guest.price_total) > 0 ? `💰 Paid: ₹${Number(guest.price_total).toLocaleString('en-IN')}` : `💰 Complimentary entry`,
    `🕐 Valid: ${process.env.DOORS_OPEN || '21:00'}–${process.env.DOORS_CLOSE || '03:00'} tonight`,
    ``,
    `_Show this token or QR at the entrance. Photo ID required._`
  ].join('\n');
}

/**
 * Generate QR code as base64 PNG data URL (for display on screen)
 */
async function generateQRDataURL(tokenData) {
  return QRCode.toDataURL(JSON.stringify(tokenData), {
    width: 300,
    margin: 2,
    color: { dark: '#000000', light: '#FFFFFF' },
    errorCorrectionLevel: 'H'
  });
}

/**
 * Send entry pass to guest via WhatsApp
 * Returns { success, mock, messageId?, error? }
 * NEVER throws — WhatsApp failure must not block check-in
 */
/**
 * Generate the scanner QR (encodes just the token) as a PNG buffer.
 * Served by GET /api/guests/qr/:token.png so Twilio can attach it.
 */
async function generateQRPng(token) {
  return QRCode.toBuffer(token, { width: 400, margin: 2, errorCorrectionLevel: 'H' });
}

// Public URL of the QR image, only when PUBLIC_BASE_URL is configured
// (Twilio must be able to fetch it from the internet).
function qrMediaUrl(token) {
  const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
  return base ? `${base}/api/guests/qr/${token}.png` : null;
}

function maskTo(wa) { return '+91••••••' + String(wa).slice(-4); }

async function sendEntryPass(guest) {
  const to   = `whatsapp:+91${guest.wa}`;
  const body = buildMessage(guest);
  const media = qrMediaUrl(guest.token);

  if (!client) {
    console.log(`[WhatsApp MOCK] → ${maskTo(guest.wa)}${media ? ` (QR: ${media})` : ''}`);
    console.log(`[WhatsApp MOCK] Message:\n${body}`);
    return { success: true, mock: true };
  }

  try {
    const msg = await client.messages.create({
      from: process.env.TWILIO_WA_FROM || 'whatsapp:+14155238886',
      to,
      body,
      ...(media ? { mediaUrl: [media] } : {})
    });

    console.log(`[WhatsApp] ✓ Sent to ${maskTo(guest.wa)} — SID: ${msg.sid}`);
    return { success: true, mock: false, messageId: msg.sid };

  } catch (err) {
    // Log but do not throw — check-in must succeed even if WA fails
    console.error(`[WhatsApp] ✗ Failed for ${maskTo(guest.wa)}: ${err.message}`);
    return { success: false, mock: false, error: err.message };
  }
}

/**
 * Resend entry pass (called from /api/guests/resend/:token)
 */
async function resendEntryPass(guest) {
  return sendEntryPass(guest);
}

module.exports = { sendEntryPass, resendEntryPass, generateQRDataURL, generateQRPng };
