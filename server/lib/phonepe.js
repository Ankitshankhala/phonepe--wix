import fetch from 'node-fetch';

// ── Base URLs ───────────────────────────────────────────────────────────────
const UAT_BASE  = 'https://api-preprod.phonepe.com/apis/pg-sandbox';
const PROD_BASE = 'https://api.phonepe.com/apis/hermes';

// ── In-memory token cache: Map<instanceId, { token, expiresAt }> ────────────
const tokenCache = new Map();

const FETCH_TIMEOUT_MS = 15_000; // 15 seconds

function baseUrl(isProduction) {
  return isProduction ? PROD_BASE : UAT_BASE;
}

/**
 * Fetch with a hard 15-second timeout using AbortController.
 */
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ── Token management ────────────────────────────────────────────────────────

/**
 * Obtain (or return cached) an OAuth access token for a given instanceId.
 * Refreshes 5 minutes before expiry.
 */
export async function getToken(instanceId, { merchantId, saltKey, isProduction }) {
  const cached = tokenCache.get(instanceId);
  if (cached && cached.expiresAt - Date.now() > 300_000) {
    return cached.token;
  }

  const url = `${baseUrl(isProduction)}/v1/oauth/token`;
  const body = new URLSearchParams({
    client_id: merchantId,
    client_secret: saltKey,
    client_version: '1',
    grant_type: 'client_credentials',
  });

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  if (res.status === 401) {
    tokenCache.delete(instanceId);
    throw new Error(
      'Invalid PhonePe credentials — check client_id and client_secret. ' +
      'Ensure you are using V2 OAuth credentials from PhonePe Dashboard → Developer Settings, NOT the old salt key.'
    );
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`PhonePe token request failed (${res.status}): ${text}`);
  }

  const data = await res.json();
  // expires_at is a Unix timestamp in seconds
  const expiresAt = data.expires_at ? data.expires_at * 1000 : Date.now() + 3_600_000;

  tokenCache.set(instanceId, { token: data.access_token, expiresAt });
  return data.access_token;
}

/**
 * Validate credentials by attempting to fetch a token.
 * Returns true on success, throws a descriptive error on failure.
 */
export async function validateCredentials(instanceId, creds) {
  await getToken(instanceId, creds);
  return true;
}

/**
 * Clear the cached token for an instanceId (called on disconnect).
 */
export function clearTokenCache(instanceId) {
  tokenCache.delete(instanceId);
}

// ── Payment operations ──────────────────────────────────────────────────────

/**
 * Create a PhonePe checkout order.
 * Returns { phonePeOrderId, redirectUrl }
 */
export async function createOrder(token, isProduction, { wixTxnId, amount, redirectUrl }) {
  const url = `${baseUrl(isProduction)}/v2/checkout/order`;

  const payload = {
    merchantOrderId: wixTxnId,
    amount,                    // in paise
    expireAfter: 1200,         // 20 minutes
    paymentFlow: {
      type: 'PG_CHECKOUT',
      message: 'Complete your payment',
      merchantUrls: {
        redirectUrl,
      },
    },
  };

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `O-Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error('[PhonePe] createOrder failed — raw response:', text);
    throw new Error(`PhonePe createOrder failed (${res.status}): ${text}`);
  }

  const data = await res.json();
  return {
    phonePeOrderId: data.orderId,
    redirectUrl: data.redirectUrl,
  };
}

/**
 * Get the status of a PhonePe order.
 * Returns { state: 'COMPLETED'|'FAILED'|'PENDING', phonePeOrderId }
 */
export async function getOrderStatus(token, isProduction, merchantOrderId) {
  const url = `${baseUrl(isProduction)}/checkout/v2/order/${encodeURIComponent(merchantOrderId)}/status`;

  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: { 'Authorization': `O-Bearer ${token}` },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`PhonePe getOrderStatus failed (${res.status}): ${text}`);
  }

  const data = await res.json();

  // Normalise PhonePe states to our internal states
  let state;
  switch (data.state) {
    case 'COMPLETED': state = 'COMPLETED'; break;
    case 'FAILED':
    case 'CANCELLED': state = 'FAILED';    break;
    default:          state = 'PENDING';
  }

  return {
    state,
    phonePeOrderId: data.orderId || merchantOrderId,
  };
}

/**
 * Initiate a refund for a completed PhonePe order.
 * Returns { refundId }
 */
export async function initiateRefund(token, isProduction, { phonePeOrderId, wixTxnId, amount }) {
  const url = `${baseUrl(isProduction)}/v2/checkout/order/${encodeURIComponent(phonePeOrderId)}/refund`;

  const payload = {
    merchantRefundId: `refund-${wixTxnId}-${Date.now()}`,
    amount,
  };

  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `O-Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text();
    console.error('[PhonePe] initiateRefund failed — raw response:', text);
    throw new Error(`PhonePe initiateRefund failed (${res.status}): ${text}`);
  }

  const data = await res.json();
  return { refundId: data.refundId || data.merchantRefundId };
}
