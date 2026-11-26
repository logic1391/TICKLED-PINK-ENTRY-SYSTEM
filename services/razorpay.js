/**
 * Razorpay integration
 * Creates orders and verifies payment signatures.
 * Falls back to mock mode if credentials are not configured.
 */

const crypto = require('crypto');

const KEY_ID = process.env.RAZORPAY_KEY_ID || '';
const KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET || '';

let razorpayInstance = null;

function isConfigured() {
  return !!(KEY_ID && !KEY_ID.includes('XXXXXXXXXX') &&
         KEY_SECRET && KEY_SECRET !== 'your_razorpay_secret_here');
}

function isWebhookConfigured() {
  return !!WEBHOOK_SECRET;
}

// Constant-time comparison of two hex HMAC digests
function safeEqualHex(expected, actual) {
  if (typeof actual !== 'string' || actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function getInstance() {
  if (!razorpayInstance && isConfigured()) {
    const Razorpay = require('razorpay');
    razorpayInstance = new Razorpay({
      key_id: KEY_ID,
      key_secret: KEY_SECRET
    });
  }
  return razorpayInstance;
}

async function createOrder(amount, receipt, notes) {
  if (!isConfigured()) {
    // Mock order for dev mode
    const mockId = 'order_mock_' + Date.now();
    console.log(`[RAZORPAY-MOCK] Created order ${mockId} for ₹${amount}`);
    return {
      id: mockId,
      amount: amount * 100, // paise
      currency: 'INR',
      receipt,
      status: 'created',
      mock: true
    };
  }

  const instance = getInstance();
  const order = await instance.orders.create({
    amount: amount * 100, // Razorpay uses paise
    currency: 'INR',
    receipt,
    notes: notes || {}
  });
  return order;
}

function verifySignature(orderId, paymentId, signature) {
  // Never "verify" anything without a secret — mock orders are handled by the route
  if (!isConfigured()) return false;

  const body = orderId + '|' + paymentId;
  const expected = crypto
    .createHmac('sha256', KEY_SECRET)
    .update(body)
    .digest('hex');

  return safeEqualHex(expected, signature);
}

// Razorpay signs webhooks with the webhook secret set in the dashboard
// (NOT the API key secret), over the raw request body.
function verifyWebhookSignature(body, signature) {
  if (!isWebhookConfigured()) return false;

  const expected = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(body)
    .digest('hex');

  return safeEqualHex(expected, signature);
}

function getKeyId() {
  return KEY_ID;
}

module.exports = {
  isConfigured,
  isWebhookConfigured,
  createOrder,
  verifySignature,
  verifyWebhookSignature,
  getKeyId
};
