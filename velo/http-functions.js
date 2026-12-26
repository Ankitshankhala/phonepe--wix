// Backend > http-functions.js
//
// If the site already has this file, add these imports and this function to it.
// The payment server calls it with final payment and refund results.

import crypto from 'crypto';
import { ok, forbidden, serverError } from 'wix-http-functions';
import wixPaymentProviderBackend from 'wix-payment-provider-backend';
import wixSecretsBackend from 'wix-secrets-backend';

const MAX_AGE_MS = 5 * 60 * 1000;

export async function post_phonepeEvent(request) {
  try {
    const body = await request.body.text();
    const timestamp = String(request.headers['x-phonepe-timestamp'] || '');
    const signature = Buffer.from(String(request.headers['x-phonepe-signature'] || ''));
    const siteKey = (await wixSecretsBackend.getSecret('phonepe_site_key')).trim();
    const expected = Buffer.from(crypto.createHmac('sha256', siteKey).update(`${timestamp}.${body}`).digest('hex'));

    const isFresh = Math.abs(Date.now() - Number(timestamp)) < MAX_AGE_MS;
    const isSigned = signature.length === expected.length && crypto.timingSafeEqual(signature, expected);
    if (!isFresh || !isSigned) return forbidden({ body: { error: 'Invalid signature' } });

    await wixPaymentProviderBackend.submitEvent(JSON.parse(body));
    return ok({ body: {} });
  } catch (error) {
    // The payment server retries until it gets a 200.
    console.error('PhonePe event failed:', error.message);
    return serverError({ body: { error: 'Event was not saved' } });
  }
}
