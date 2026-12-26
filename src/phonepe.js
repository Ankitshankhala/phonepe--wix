const HOSTS = {
  sandbox: {
    auth: 'https://api-preprod.phonepe.com/apis/pg-sandbox',
    api: 'https://api-preprod.phonepe.com/apis/pg-sandbox',
  },
  production: {
    auth: 'https://api.phonepe.com/apis/identity-manager',
    api: 'https://api.phonepe.com/apis/pg',
  },
};
const TOKEN_MARGIN_MS = 5 * 60_000;

export class PhonePeError extends Error {
  constructor(message, { status = 0, code } = {}) {
    super(message);
    this.status = status;
    this.code = code || 'PHONEPE_ERROR';
  }
  /** True only when PhonePe definitely refused. Timeouts and 5xx may have gone through. */
  get rejected() {
    return this.status >= 400 && this.status < 500 && ![401, 403, 408, 429].includes(this.status);
  }
  get unauthorized() {
    return this.status === 401 || this.status === 403;
  }
}

/** PhonePe Standard Checkout v2. `account` is { clientId, clientSecret, clientVersion, environment }. */
export function createPhonePe({ timeoutMs = 15_000 } = {}) {
  const tokens = new Map();

  async function send(url, options) {
    let res;
    let text;
    try {
      res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
      text = await res.text();
    } catch (err) {
      throw new PhonePeError(`Could not reach PhonePe: ${err.message}`);
    }
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      if (res.ok) throw new PhonePeError('PhonePe sent an unreadable response');
    }
    if (!res.ok) {
      throw new PhonePeError(data?.message || `PhonePe returned HTTP ${res.status}`, {
        status: res.status,
        code: data?.code || data?.errorCode,
      });
    }
    return data;
  }

  async function getToken(account, { fresh = false } = {}) {
    const key = JSON.stringify([account.environment, account.clientId, account.clientSecret, account.clientVersion]);
    const cached = tokens.get(key);
    if (!fresh && cached && cached.expiresAt - TOKEN_MARGIN_MS > Date.now()) return cached.value;

    const data = await send(`${HOSTS[account.environment].auth}/v1/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: account.clientId,
        client_version: account.clientVersion,
        client_secret: account.clientSecret,
        grant_type: 'client_credentials',
      }),
    });
    if (!data.access_token) throw new PhonePeError('PhonePe did not return an access token');
    tokens.set(key, { value: data.access_token, expiresAt: (Number(data.expires_at) || 0) * 1000 });
    return data.access_token;
  }

  async function call(account, method, path, body) {
    const attempt = async (token) =>
      send(HOSTS[account.environment].api + path, {
        method,
        headers: { 'content-type': 'application/json', authorization: `O-Bearer ${token}` },
        body: body && JSON.stringify(body),
      });
    try {
      return await attempt(await getToken(account));
    } catch (err) {
      if (err.status !== 401) throw err;
      return attempt(await getToken(account, { fresh: true }));
    }
  }

  return {
    checkCredentials: (account) => getToken(account, { fresh: true }),

    pay: (account, { orderId, amount, redirectUrl, expireAfter }) =>
      call(account, 'POST', '/checkout/v2/pay', {
        merchantOrderId: orderId,
        amount,
        expireAfter,
        paymentFlow: { type: 'PG_CHECKOUT', merchantUrls: { redirectUrl } },
      }),

    orderStatus: (account, orderId) =>
      call(account, 'GET', `/checkout/v2/order/${encodeURIComponent(orderId)}/status?details=false&errorContext=true`),

    refund: (account, { refundId, orderId, amount }) =>
      call(account, 'POST', '/payments/v2/refund', {
        merchantRefundId: refundId,
        originalMerchantOrderId: orderId,
        amount,
      }),

    refundStatus: (account, refundId) =>
      call(account, 'GET', `/payments/v2/refund/${encodeURIComponent(refundId)}/status`),
  };
}
