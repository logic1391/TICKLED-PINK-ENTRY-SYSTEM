const express = require('express');
const razorpay = require('../services/razorpay');
const db = require('../db/database');
const { validateRegistration } = require('../lib/registration');
const { isProduction } = require('../middleware/auth');

const router = express.Router();

/**
 * POST /api/payments/create-order
 * Public — validate the registration and create a Razorpay order.
 * The amount is computed server-side from the ticket tier and party size;
 * any client-supplied amount is ignored.
 * Body: { name, wa, aadhar, ticketType, party, ages }
 */
router.post('/create-order', async (req, res) => {
  try {
    const { ticketType } = req.body;
    const v = await validateRegistration({ ...req.body, type: ticketType });
    if (v.error) return res.status(v.status).json({ error: v.error });
    const { data } = v;

    if (data.priceTotal <= 0) {
      // Free tier — no payment needed, client goes straight to /api/guests/checkin
      return res.json({ free: true, amount: 0 });
    }

    // Mock payments hand out free passes — never allow them silently in production
    if (!razorpay.isConfigured() && isProduction() && process.env.DEV_MODE !== 'true') {
      console.error('[PAYMENTS] Razorpay is not configured in production');
      return res.status(503).json({ error: 'Payments are temporarily unavailable.' });
    }

    const receipt = `vc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const order = await razorpay.createOrder(data.priceTotal, receipt, {
      ticketType: data.ticket.id,
      party: String(data.party),
      name: data.name
    });

    await db.createPaymentRecord({
      orderId: order.id,
      amount: data.priceTotal,
      ticketType: data.ticket.id,
      party: data.party,
      wa: data.wa,
      mock: !!order.mock
    });

    res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency || 'INR',
      keyId: razorpay.getKeyId(),
      mock: order.mock || false
    });
  } catch (e) {
    console.error('[PAYMENTS]', e);
    res.status(500).json({ error: 'Failed to create order' });
  }
});

/**
 * POST /api/payments/verify
 * Public — verify Razorpay payment signature and mark the order paid
 * Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
 */
router.post('/verify', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id) return res.status(400).json({ error: 'Missing payment details' });

    const record = await db.getPayment(razorpay_order_id);
    if (!record) return res.status(404).json({ error: 'Unknown order' });

    // Mock orders are only accepted while Razorpay is NOT configured
    if (record.mock) {
      if (razorpay.isConfigured()) {
        await db.logAction('payment_failed', `Mock order rejected in live mode: ${razorpay_order_id}`, null, req.ip);
        return res.status(400).json({ error: 'Payment verification failed' });
      }
      await db.markPaymentPaid(razorpay_order_id, razorpay_payment_id || `pay_mock_${Date.now()}`);
      await db.logAction('payment_mock', `Mock payment for order ${razorpay_order_id}`, null, req.ip);
      return res.json({ verified: true, mock: true });
    }

    if (!razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment details' });
    }

    const isValid = razorpay.verifySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature);
    if (!isValid) {
      await db.markPaymentFailed(razorpay_order_id);
      await db.logAction('payment_failed', `Signature mismatch: ${razorpay_order_id}`, null, req.ip);
      return res.status(400).json({ error: 'Payment verification failed' });
    }

    await db.markPaymentPaid(razorpay_order_id, razorpay_payment_id);
    await db.logAction('payment_verified', `${razorpay_payment_id} for ${razorpay_order_id}`, null, req.ip);
    res.json({ verified: true, paymentId: razorpay_payment_id });
  } catch (e) {
    console.error('[VERIFY]', e);
    res.status(500).json({ error: 'Verification error' });
  }
});

/**
 * POST /api/payments/webhook
 * Razorpay webhook — backup verification (e.g. if the browser closed after paying).
 * server.js mounts express.raw() for this path BEFORE express.json(), so
 * req.body is the exact raw Buffer that Razorpay signed.
 */
router.post('/webhook', async (req, res) => {
  try {
    if (!razorpay.isWebhookConfigured()) {
      return res.status(503).json({ error: 'Webhook not configured' });
    }
    const signature = req.headers['x-razorpay-signature'];
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';

    if (!body || !razorpay.verifyWebhookSignature(body, signature)) {
      await db.logAction('webhook_rejected', 'Invalid webhook signature', null, req.ip);
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const evt = JSON.parse(body);
    const payment = evt.payload?.payment?.entity;
    const orderId = payment?.order_id || evt.payload?.order?.entity?.id;
    console.log('[WEBHOOK]', evt.event, payment?.id);

    if (orderId && (evt.event === 'payment.captured' || evt.event === 'order.paid')) {
      await db.markPaymentPaid(orderId, payment?.id);
    } else if (orderId && evt.event === 'payment.failed') {
      await db.markPaymentFailed(orderId);
    }

    await db.logAction('webhook', `${evt.event}: ${payment?.id || 'unknown'}`, null, req.ip);
    res.json({ status: 'ok' });
  } catch (e) {
    console.error('[WEBHOOK]', e);
    res.status(500).json({ error: 'Webhook error' });
  }
});

module.exports = router;
