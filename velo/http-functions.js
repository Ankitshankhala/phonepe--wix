// backend/http-functions.js
//
// Wix Backend HTTP Functions — PhonePe payment callbacks and webhooks.
//
// CRITICAL: submitEvent() from wix-payment-provider-backend can ONLY be called
// from Wix backend code. It cannot be called from an external server.
// This file is the ONLY place submitEvent() should appear.
//
// Public URLs (replace "yoursite" with your actual Wix site):
//   GET  https://yoursite.wixsite.com/_functions/phonepecallback
//   POST https://yoursite.wixsite.com/_functions/phonepewebhook
//
// Secrets used (configure in Wix Dashboard → Secrets Manager):
//   phonepe_server_url    → https://your-app.railway.app
//   phonepe_shared_secret → the SHARED_SECRET from Railway

import { submitEvent } from 'wix-payment-provider-backend';
import { fetch } from 'wix-fetch';
import { getSecret } from 'wix-secrets-backend';
import { ok, serverError } from 'wix-http-functions';

// ── Redirect callback (GET) ───────────────────────────────────────────────────
/**
 * PhonePe redirects the buyer's browser here after payment.
 * URL pattern: /_functions/phonepecallback?wixTxnId=X&instanceId=Y
 *
 * Flow:
 *  1. Extract wixTxnId + instanceId from query params
 *  2. Ask our Railway server for the current PhonePe order status
 *  3. Call submitEvent() to notify Wix of COMPLETED or FAILED
 *  4. Redirect the buyer to the appropriate page
 */
export async function get_phonepecallback(request) {
  const { wixTxnId, instanceId } = request.query || {};

  const FAILURE_PAGE = 'https://yoursite.wixsite.com/payment-failed'; // update per site
  const SUCCESS_PAGE = 'https://yoursite.wixsite.com/thank-you';      // update per site

  if (!wixTxnId || !instanceId) {
    console.error('[phonepecallback] Missing wixTxnId or instanceId in query params');
    return {
      status: 302,
      headers: { Location: FAILURE_PAGE },
    };
  }

  try {
    const SERVER_URL    = await getSecret('phonepe_server_url');
    const SHARED_SECRET = await getSecret('phonepe_shared_secret');

    // Check payment status from our server
    let state = 'FAILED';
    let phonePeOrderId = wixTxnId;

    try {
      const statusRes = await fetch(
        `${SERVER_URL}/phonepe/status?instanceId=${encodeURIComponent(instanceId)}&wixTransactionId=${encodeURIComponent(wixTxnId)}`,
        {
          method: 'GET',
          headers: { 'x-shared-secret': SHARED_SECRET },
        }
      );
      if (statusRes.ok) {
        const statusData = await statusRes.json();
        state          = statusData.state        || 'FAILED';
        phonePeOrderId = statusData.phonePeOrderId || wixTxnId;
      } else {
        console.error('[phonepecallback] Status check failed — defaulting to FAILED to avoid order limbo');
      }
    } catch (statusErr) {
      console.error('[phonepecallback] Status check threw error — defaulting to FAILED:', statusErr);
    }

    if (state === 'COMPLETED') {
      await submitEvent({
        event: {
          transaction: {
            wixTransactionId: wixTxnId,
            pluginTransactionId: phonePeOrderId,
          },
        },
      });
      return { status: 302, headers: { Location: SUCCESS_PAGE } };
    } else {
      await submitEvent({
        event: {
          transaction: {
            wixTransactionId: wixTxnId,
            reasonCode: 3010, // Generic payment failure reason code
          },
        },
      });
      return { status: 302, headers: { Location: FAILURE_PAGE } };
    }
  } catch (err) {
    console.error('[phonepecallback] Unhandled error:', err);
    // Even on error, redirect the user — don't leave them on a blank page
    return { status: 302, headers: { Location: FAILURE_PAGE } };
  }
}

// ── Webhook (POST) ────────────────────────────────────────────────────────────
/**
 * PhonePe sends server-to-server payment status notifications here.
 * Register this URL in PhonePe Dashboard → Webhook URL.
 * URL pattern: /_functions/phonepewebhook
 *
 * Flow:
 *  1. Parse body — PhonePe sends a base64-encoded payload
 *  2. Extract the merchantTransactionId (= wixTransactionId)
 *  3. Call submitEvent() based on payment state
 *  4. Always return 200 — PhonePe retries on non-200
 *
 * Note: Wix deduplicates submitEvent() calls on wixTransactionId,
 * so calling it from both the callback and the webhook is safe.
 */
export async function post_phonepewebhook(request) {
  try {
    const body = await request.body.json();

    // PhonePe webhook payload structure (V2):
    // { response: "<base64-encoded JSON>" }
    const rawResponse = body?.response;
    if (!rawResponse) {
      console.error('[phonepewebhook] Missing response field in webhook body');
      return ok({ body: JSON.stringify({ received: true }) });
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.from(rawResponse, 'base64').toString('utf8'));
    } catch (parseErr) {
      console.error('[phonepewebhook] Failed to decode base64 payload:', parseErr);
      return ok({ body: JSON.stringify({ received: true }) });
    }

    // Extract identifiers
    // V2 webhook: payload.data.merchantOrderId (= our wixTransactionId)
    const wixTxnId     = payload?.data?.merchantOrderId;
    const phonePeState = payload?.data?.state;
    const phonePeOrderId = payload?.data?.orderId || wixTxnId;

    if (!wixTxnId) {
      console.error('[phonepewebhook] Could not extract merchantOrderId from payload:', payload);
      return ok({ body: JSON.stringify({ received: true }) });
    }

    // Process asynchronously — we already return 200 below
    const processWebhook = async () => {
      try {
        if (phonePeState === 'COMPLETED') {
          await submitEvent({
            event: {
              transaction: {
                wixTransactionId: wixTxnId,
                pluginTransactionId: phonePeOrderId,
              },
            },
          });
        } else {
          await submitEvent({
            event: {
              transaction: {
                wixTransactionId: wixTxnId,
                reasonCode: 3010,
              },
            },
          });
        }
      } catch (submitErr) {
        console.error('[phonepewebhook] submitEvent error:', submitErr);
      }
    };

    // Fire-and-forget — respond 200 immediately so PhonePe doesn't retry
    processWebhook();

    return ok({ body: JSON.stringify({ received: true }) });
  } catch (err) {
    console.error('[phonepewebhook] Unhandled error:', err);
    // Always return 200 to prevent PhonePe infinite retries
    return ok({ body: JSON.stringify({ received: true }) });
  }
}
