/**
 * Office reservation on suitesforall.com — $50 Stripe Checkout (approved by Tony 2026-11-28).
 *
 *   - reservationCheckout — onRequest (POST from https://suitesforall.com only)
 *
 * After a tour request on suitesforall.com (6698 68th Ave N, Pinellas Park) the thank-you card offers
 * "Reserve your office — $50". The page POSTs {name, phone, email, interest, page}; this function
 * creates a one-off Stripe Checkout Session for exactly $50 (the amount is fixed here, never taken
 * from the request) and returns its URL. The visitor pays on Stripe's own page.
 *
 * Terms (owner, 2026-11-28): the office is held for 7 days; the $50 is credited toward the first
 * month's rent; it is refunded if the space is not a fit after the tour.
 *
 * Nothing is written to Firestore. The payment is a plain Checkout payment (no invoice), so the
 * existing stripeWebhook ignores it (checkout.session.completed → "ignored event type"; a refund
 * of it → handleChargeRefunded returns early because charge.invoice is empty). Name, phone, interest
 * and source page are kept in the session and payment metadata (source = suitesforall.com-reservation)
 * so the payment is easy to find in the Stripe dashboard.
 *
 * Abuse: creating a session charges nothing and it expires after 24 h; maxInstances keeps cost low.
 */
'use strict';

const {onRequest} = require('firebase-functions/v2/https');
const {defineSecret} = require('firebase-functions/params');
const logger = require('firebase-functions/logger');

const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');
const ORIGINS = ['https://suitesforall.com', 'https://www.suitesforall.com'];
const TERMS = '$50 holds your office for 7 days and is credited toward your first month\'s rent. ' +
  'If the space is not a fit after your tour, we refund it.';

function clip(v, n) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
}

exports.reservationCheckout = onRequest(
  {secrets: [STRIPE_SECRET_KEY], region: 'us-central1', memory: '256MiB', timeoutSeconds: 30, maxInstances: 3},
  async (req, res) => {
    const origin = req.get('origin') || '';
    const allowed = ORIGINS.includes(origin);
    if (allowed) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      if (!allowed) return res.status(403).send('');
      res.set('Access-Control-Allow-Methods', 'POST');
      res.set('Access-Control-Allow-Headers', 'Content-Type');
      res.set('Access-Control-Max-Age', '3600');
      return res.status(204).send('');
    }
    if (req.method !== 'POST' || !allowed) {
      return res.status(403).json({error: 'forbidden'});
    }
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const name = clip(b.name, 80);
    const phone = clip(b.phone, 30);
    const email = clip(b.email, 120);
    const interest = clip(b.interest, 60);
    const page = clip(b.page, 200);
    const meta = {source: 'suitesforall.com-reservation', building: '6698 68th Ave N, Pinellas Park', name, phone, interest, page};
    try {
      const stripe = require('stripe')(STRIPE_SECRET_KEY.value(), {apiVersion: '2024-12-18.acacia'});
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        submit_type: 'pay',
        line_items: [{
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: 5000,
            product_data: {
              name: 'Office reservation — 6698 68th Ave N, Pinellas Park',
              description: TERMS,
            },
          },
        }],
        customer_email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined,
        phone_number_collection: {enabled: true},
        custom_text: {submit: {message: TERMS}},
        metadata: meta,
        payment_intent_data: {description: 'SuitesForAll office reservation (6698 68th Ave N)', metadata: meta},
        success_url: 'https://suitesforall.com/join-now/?reserved=1',
        cancel_url: 'https://suitesforall.com/join-now/?reserve=cancelled',
      });
      logger.info('[reservationCheckout] session created', {id: session.id, page});
      return res.json({url: session.url});
    } catch (e) {
      logger.error('[reservationCheckout] stripe error', {message: e && e.message});
      return res.status(500).json({error: 'stripe'});
    }
  },
);
