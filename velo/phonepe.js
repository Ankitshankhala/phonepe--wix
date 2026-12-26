// Service Plugins > payment-provider > phonepe > phonepe.js
//
// Passes Wix's requests to the payment server, which holds all PhonePe logic.
// Needs two secrets in the site's Secrets Manager:
//   phonepe_server_url  the address of the payment server
//   phonepe_site_key    this site's key, from `npm run site-key`

import { fetch } from 'wix-fetch';
import wixSecretsBackend from 'wix-secrets-backend';

async function callServer(action, options) {
  try {
    const [serverUrl, siteKey] = await Promise.all([
      wixSecretsBackend.getSecret('phonepe_server_url'),
      wixSecretsBackend.getSecret('phonepe_site_key'),
    ]);
    const response = await fetch(`${serverUrl.trim().replace(/\/+$/, '')}/site/${action}`, {
      method: 'post',
      headers: { 'Content-Type': 'application/json', 'X-Site-Key': siteKey.trim() },
      body: JSON.stringify(options),
    });
    if (!response.ok) throw new Error(`Payment server answered HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    console.error(`PhonePe ${action} failed:`, error.message);
    return {
      reasonCode: 1003,
      errorCode: 'PAYMENT_SERVER_ERROR',
      errorMessage: 'PhonePe is not available right now. Please try again.',
    };
  }
}

export const connectAccount = async (options) => callServer('connect-account', options);

export const createTransaction = async (options) => callServer('create-transaction', options);

export const refundTransaction = async (options) => callServer('refund-transaction', options);
