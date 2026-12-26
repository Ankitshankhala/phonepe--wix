import crypto from 'node:crypto';

// Wix reason codes:
// https://dev.wix.com/docs/api-reference/business-management/payments/payment-service-provider-service-plugin/reason-codes
const REASON = {
  ACCESS: 1002,
  TECHNICAL: 1003,
  MISSING_FIELDS: 1004,
  REFUND_TECHNICAL: 1013,
  ACCOUNT_INVALID: 2002,
  ACCOUNT_CURRENCY: 2009,
  AMOUNT: 3001,
  CURRENCY: 3003,
  REFUND_NOT_ALLOWED: 3022,
  PENDING: 5005,
  GENERAL: 6000,
};
const MIN_AMOUNT = 100; // paise; PhonePe's minimum for payments and refunds
const CHECKOUT_SECONDS = 20 * 60;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const failure = (reasonCode, errorCode, errorMessage) => ({ reasonCode, errorCode, errorMessage });
const newId = (prefix) => prefix + crypto.randomUUID().replaceAll('-', '');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const parseAmount = (value) => (/^[1-9]\d{0,14}$/.test(String(value)) ? Number(value) : null);
const isHttps = (value) => typeof value === 'string' && value.startsWith('https://');

function nextCheckDelay(age) {
  if (age < 5 * MINUTE) return 30_000;
  if (age < HOUR) return 2 * MINUTE;
  if (age < 48 * HOUR) return HOUR;
  return 6 * HOUR;
}

function readAccount(credentials = {}, mode) {
  const text = (key) => String(credentials[key] ?? '').trim();
  const environment = text('environment').toLowerCase() || { live: 'production', sandbox: 'sandbox' }[mode];
  const account = {
    clientId: text('clientId'),
    clientSecret: text('clientSecret'),
    clientVersion: text('clientVersion') || '1',
    environment,
  };
  const valid = account.clientId && account.clientSecret && ['sandbox', 'production'].includes(environment);
  return valid ? account : null;
}

/**
 * The payment engine. It knows nothing about how a request arrived: channels
 * authenticate the caller, pass a tenant in, and deliver events back to Wix.
 * `connect`, `createTransaction` and `refundTransaction` take and return the
 * bodies defined by Wix's payment provider contract.
 */
export function createPayments({ store, vault, phonepe, publicUrl, deliver, pollMs = 1000, log = console }) {
  const inFlight = new Map();

  /** Runs one task at a time per key; concurrent callers share its result. */
  function once(key, task) {
    if (!inFlight.has(key)) inFlight.set(key, task().finally(() => inFlight.delete(key)));
    return inFlight.get(key);
  }

  const getPayment = (id) => store.get('SELECT * FROM payments WHERE id = ?', id);
  const getRefund = (id) => store.get('SELECT * FROM refunds WHERE id = ?', id);
  const accountOf = (payment) =>
    vault.open(store.get('SELECT sealed FROM accounts WHERE id = ?', payment.account_id).sealed);

  function saveAccount(tenant, account) {
    store.run(
      `INSERT INTO tenants (id, channel, site_id, url) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET url = excluded.url`,
      tenant.id, tenant.channel, tenant.siteId ?? null, tenant.url ?? null,
    );
    return store.get(
      `INSERT INTO accounts (tenant_id, ref, sealed) VALUES (?, ?, ?)
       ON CONFLICT (tenant_id, ref) DO UPDATE SET sealed = excluded.sealed RETURNING id`,
      tenant.id, `${account.environment}:${account.clientId}`, vault.seal(account),
    ).id;
  }

  // ── Results ───────────────────────────────────────────────────────────────

  const paymentResult = (p) => ({ pluginTransactionId: p.id, ...(p.error && JSON.parse(p.error)) });
  const refundResult = (r) => ({ pluginRefundId: r.id, ...(r.error && JSON.parse(r.error)) });

  function queueEvent(dedupeKey, paymentId, event, interim = 0) {
    store.run(
      `INSERT INTO events (dedupe_key, payment_id, interim, body, next_attempt_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      dedupeKey, paymentId, interim, JSON.stringify({ event }), Date.now(),
    );
  }

  /** Records a final result and queues the event for Wix in one step. The first result wins. */
  function settlePayment(id, status, error = null) {
    store.tx(() => {
      const { changes } = store.run(
        `UPDATE payments SET status = ?, error = ? WHERE id = ? AND status = 'PENDING'`,
        status, error && JSON.stringify(error), id,
      );
      if (!changes) return;
      const payment = getPayment(id);
      queueEvent(`payment:${id}`, id, {
        transaction: { wixTransactionId: payment.wix_id, ...paymentResult(payment) },
      });
    });
    return getPayment(id);
  }

  function settleRefund(id, status, error = null) {
    store.tx(() => {
      const { changes } = store.run(
        `UPDATE refunds SET status = ?, error = ? WHERE id = ? AND status = 'PENDING'`,
        status, error && JSON.stringify(error), id,
      );
      if (!changes) return;
      const refund = getRefund(id);
      queueEvent(`refund:${id}`, refund.payment_id, {
        refund: {
          wixTransactionId: getPayment(refund.payment_id).wix_id,
          wixRefundId: refund.wix_id,
          amount: String(refund.amount),
          ...refundResult(refund),
        },
      });
    });
    return getRefund(id);
  }

  // ── Asking PhonePe ────────────────────────────────────────────────────────

  const syncPayment = (id) => once(`payment:${id}`, async () => {
    const payment = getPayment(id);
    if (!payment || payment.status !== 'PENDING') return payment;
    const age = Date.now() - payment.created_at;
    store.run('UPDATE payments SET next_check_at = ? WHERE id = ?', Date.now() + nextCheckDelay(age), id);

    let order;
    try {
      order = await phonepe.orderStatus(accountOf(payment), id);
    } catch (err) {
      // The order never reached PhonePe, so nobody can have paid it.
      if (err.rejected && !payment.checkout_url && age > CHECKOUT_SECONDS * 1000) {
        return settlePayment(id, 'FAILED', failure(REASON.TECHNICAL, 'ORDER_NOT_CREATED', 'The payment could not be started.'));
      }
      throw err;
    }

    if (order.state === 'COMPLETED') {
      if (order.amount !== undefined && Number(order.amount) !== payment.amount) {
        throw new Error(`Payment ${id}: PhonePe reports amount ${order.amount}, expected ${payment.amount}`);
      }
      return settlePayment(id, 'PAID');
    }
    if (order.state === 'FAILED') {
      const code = order.errorCode || order.paymentDetails?.at(-1)?.errorCode || 'PAYMENT_FAILED';
      return settlePayment(id, 'FAILED', failure(REASON.GENERAL, String(code), 'The PhonePe payment was not completed.'));
    }
    return payment;
  });

  async function submitRefund(refund) {
    const payment = getPayment(refund.payment_id);
    try {
      await phonepe.refund(accountOf(payment), { refundId: refund.id, orderId: payment.id, amount: refund.amount });
    } catch (err) {
      if (!err.rejected) throw err;
      settleRefund(refund.id, 'FAILED', failure(REASON.REFUND_TECHNICAL, err.code, err.message));
    }
    return getRefund(refund.id);
  }

  const syncRefund = (id) => once(`refund:${id}`, async () => {
    const refund = getRefund(id);
    if (!refund || refund.status !== 'PENDING') return refund;
    const age = Date.now() - refund.created_at;
    store.run('UPDATE refunds SET next_check_at = ? WHERE id = ?', Date.now() + nextCheckDelay(age), id);

    let result;
    try {
      result = await phonepe.refundStatus(accountOf(getPayment(refund.payment_id)), id);
    } catch (err) {
      // PhonePe never got it. Resending with the same id cannot refund twice.
      if (err.rejected) return submitRefund(refund);
      throw err;
    }
    if (result.state === 'COMPLETED') return settleRefund(id, 'REFUNDED');
    if (result.state === 'FAILED') {
      const code = result.errorCode || result.paymentDetails?.at(-1)?.errorCode || 'REFUND_FAILED';
      return settleRefund(id, 'FAILED', failure(REASON.REFUND_TECHNICAL, String(code), 'PhonePe could not complete the refund.'));
    }
    return refund;
  });

  // ── Wix contract ──────────────────────────────────────────────────────────

  async function connect(tenant, body) {
    const account = readAccount(body.credentials, body.mode);
    if (!account) {
      return failure(REASON.ACCOUNT_INVALID, 'MISSING_CREDENTIALS', 'Enter the PhonePe client ID and client secret, and choose sandbox or production.');
    }
    if (body.currency && body.currency !== 'INR') {
      return failure(REASON.ACCOUNT_CURRENCY, 'CURRENCY_NOT_SUPPORTED', 'PhonePe only accepts Indian rupees (INR). Change the site currency first.');
    }
    try {
      await phonepe.checkCredentials(account);
    } catch (err) {
      log.warn(`[connect] ${tenant.id}: ${err.message}`);
      return err.rejected || err.unauthorized
        ? failure(REASON.ACCOUNT_INVALID, 'INVALID_CREDENTIALS', 'PhonePe rejected these credentials. Check the client ID, client secret, client version and environment.')
        : failure(REASON.TECHNICAL, 'PHONEPE_UNAVAILABLE', 'Could not reach PhonePe. Please try again.');
    }
    saveAccount(tenant, account);
    return {
      credentials: account,
      accountId: `${account.environment}:${account.clientId}`,
      accountName: account.environment === 'sandbox' ? `${account.clientId} (sandbox)` : account.clientId,
    };
  }

  const createTransaction = (tenant, body) =>
    once(`create:${tenant.id}:${body.wixTransactionId}`, async () => {
      const { wixTransactionId, order } = body;
      const { totalAmount, currency } = order?.description ?? {};
      const urls = order?.returnUrls ?? {};
      if (!wixTransactionId || typeof wixTransactionId !== 'string') {
        return failure(REASON.MISSING_FIELDS, 'MISSING_FIELDS', 'wixTransactionId is required.');
      }

      let payment = store.get('SELECT * FROM payments WHERE tenant_id = ? AND wix_id = ?', tenant.id, wixTransactionId);
      if (!payment) {
        const account = readAccount(body.merchantCredentials, body.mode);
        if (!account) return failure(REASON.ACCESS, 'MISSING_CREDENTIALS', 'Reconnect PhonePe in the site dashboard.');
        if (currency !== 'INR') return failure(REASON.CURRENCY, 'CURRENCY_NOT_SUPPORTED', 'PhonePe only accepts INR.');
        const amount = parseAmount(totalAmount);
        if (!amount || amount < MIN_AMOUNT) return failure(REASON.AMOUNT, 'INVALID_AMOUNT', 'The minimum PhonePe payment is ₹1.');
        if (!['successUrl', 'errorUrl', 'pendingUrl'].every((key) => isHttps(urls[key]))) {
          return failure(REASON.MISSING_FIELDS, 'MISSING_FIELDS', 'Return URLs are required.');
        }
        const now = Date.now();
        const id = newId('WP');
        store.run(
          `INSERT INTO payments (id, tenant_id, account_id, wix_id, amount, return_urls, created_at, next_check_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          id, tenant.id, saveAccount(tenant, account), wixTransactionId, amount,
          JSON.stringify({ success: urls.successUrl, error: urls.errorUrl, pending: urls.pendingUrl }), now, now + 30_000,
        );
        payment = getPayment(id);
      }

      if (payment.status !== 'PENDING') return paymentResult(payment);
      if (!payment.checkout_url) {
        try {
          const { redirectUrl } = await phonepe.pay(accountOf(payment), {
            orderId: payment.id,
            amount: payment.amount,
            redirectUrl: `${publicUrl}/return/${payment.id}`,
            expireAfter: CHECKOUT_SECONDS,
          });
          if (!isHttps(redirectUrl)) throw new Error('PhonePe did not return a checkout address');
          store.run('UPDATE payments SET checkout_url = ? WHERE id = ?', redirectUrl, payment.id);
          payment = getPayment(payment.id);
        } catch (err) {
          log.error(`[create] ${payment.id}: ${err.message}`);
          // The buyer never receives a checkout link, so this attempt cannot be paid.
          return paymentResult(settlePayment(payment.id, 'FAILED', err.unauthorized
            ? failure(REASON.ACCESS, err.code, 'PhonePe rejected the store credentials.')
            : failure(REASON.TECHNICAL, err.code || 'PHONEPE_ERROR', 'The PhonePe payment could not be started. Please try again.')));
        }
      }
      return { pluginTransactionId: payment.id, redirectUrl: payment.checkout_url };
    });

  async function refundTransaction(scope, body) {
    const [wixTransactionId, pluginTransactionId, wixRefundId] = [body.wixTransactionId, body.pluginTransactionId, body.wixRefundId]
      .map((value) => (typeof value === 'string' ? value : ''));
    const amount = parseAmount(body.refundAmount);
    if (!wixTransactionId || !pluginTransactionId || !wixRefundId) {
      return failure(REASON.MISSING_FIELDS, 'MISSING_FIELDS', 'Transaction and refund ids are required.');
    }
    if (!amount || amount < MIN_AMOUNT) return failure(REASON.AMOUNT, 'INVALID_AMOUNT', 'The minimum PhonePe refund is ₹1.');

    let payment = store.get(
      `SELECT p.* FROM payments p JOIN tenants t ON t.id = p.tenant_id
       WHERE p.id = ? AND p.wix_id = ? AND t.channel = ? AND (? IS NULL OR t.id = ?)`,
      pluginTransactionId, wixTransactionId, scope.channel, scope.id ?? null, scope.id ?? null,
    );
    if (!payment) return failure(REASON.REFUND_NOT_ALLOWED, 'PAYMENT_NOT_FOUND', 'This payment was not found.');

    let refund = store.get('SELECT * FROM refunds WHERE payment_id = ? AND wix_id = ?', payment.id, wixRefundId);
    if (!refund) {
      if (payment.status === 'PENDING') payment = await syncPayment(payment.id).catch(() => payment);
      if (payment.status !== 'PAID') return failure(REASON.REFUND_NOT_ALLOWED, 'PAYMENT_NOT_COMPLETED', 'Only completed payments can be refunded.');

      const id = newId('WR');
      const created = store.tx(() => {
        const { used } = store.get(
          `SELECT COALESCE(SUM(amount), 0) AS used FROM refunds WHERE payment_id = ? AND status != 'FAILED'`, payment.id,
        );
        if (used + amount > payment.amount) return false;
        const now = Date.now();
        store.run(
          `INSERT INTO refunds (id, payment_id, wix_id, amount, created_at, next_check_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (payment_id, wix_id) DO NOTHING`,
          id, payment.id, wixRefundId, amount, now, now + 30_000,
        );
        return true;
      });
      refund = store.get('SELECT * FROM refunds WHERE payment_id = ? AND wix_id = ?', payment.id, wixRefundId);
      if (!created && !refund) {
        return failure(REASON.REFUND_NOT_ALLOWED, 'REFUND_EXCEEDS_PAYMENT', 'This is more than the amount left to refund.');
      }

      if (refund.id === id) {
        try {
          refund = await once(`refund:${id}`, () => submitRefund(refund));
          for (let i = 0; i < 3 && refund.status === 'PENDING'; i++) {
            await sleep(pollMs);
            refund = await syncRefund(id);
          }
        } catch (err) {
          // It may have gone through, so leave it pending; reconcile() finds out.
          log.error(`[refund] ${id}: ${err.message}`);
          refund = getRefund(id);
        }
      }
    }
    // Wix has no pending refund. An accepted one is reported as created, and an
    // event follows with the final result.
    return refundResult(refund);
  }

  // ── Buyer returning, webhooks, background work ────────────────────────────

  /** Returns the Wix address to send the buyer to, or null for an unknown payment. */
  async function finishCheckout(id) {
    let payment = getPayment(id);
    if (!payment) return null;
    for (let i = 0; i < 3 && payment.status === 'PENDING'; i++) {
      if (i) await sleep(pollMs);
      try {
        payment = await syncPayment(id);
      } catch (err) {
        log.error(`[return] ${id}: ${err.message}`);
      }
    }
    if (payment.status === 'PENDING') {
      queueEvent(`pending:${id}`, id, {
        transaction: { wixTransactionId: payment.wix_id, pluginTransactionId: id, reasonCode: REASON.PENDING },
      }, 1);
    }
    // Give Wix the result before the buyer lands on the thank-you page.
    await Promise.race([deliverEvents(id), sleep(5000)]);
    const urls = JSON.parse(payment.return_urls);
    return { PAID: urls.success, FAILED: urls.error, PENDING: urls.pending }[payment.status];
  }

  /** A webhook is only a hint to look. Its contents are never trusted. */
  async function handleWebhook(body) {
    const { merchantRefundId, merchantOrderId } = body?.payload ?? {};
    if (merchantRefundId && getRefund(String(merchantRefundId))) await syncRefund(String(merchantRefundId));
    else if (merchantOrderId && getPayment(String(merchantOrderId))) await syncPayment(String(merchantOrderId));
    else return;
    await deliverEvents();
  }

  const deliverEvents = (paymentId = null) => once(`events:${paymentId ?? 'all'}`, async () => {
    const due = store.all(
      `SELECT * FROM events WHERE done = 0 AND next_attempt_at <= ? AND (? IS NULL OR payment_id = ?) ORDER BY id LIMIT 100`,
      Date.now(), paymentId, paymentId,
    );
    await Promise.all(
      Object.values(Object.groupBy(due, (event) => event.payment_id)).map(async (events) => {
        for (const event of events) await once(`event:${event.payment_id}`, () => deliverEvent(event.id));
      }),
    );
  });

  async function deliverEvent(id) {
    const event = store.get('SELECT * FROM events WHERE id = ? AND done = 0', id);
    if (!event) return;
    const payment = getPayment(event.payment_id);
    // Wix must not hear "pending" once a payment is settled.
    if (!(event.interim && payment.status !== 'PENDING')) {
      try {
        await deliver(store.get('SELECT * FROM tenants WHERE id = ?', payment.tenant_id), event.body);
      } catch (err) {
        const attempts = event.attempts + 1;
        log.error(`[event] ${event.dedupe_key} attempt ${attempts}: ${err.message}`);
        store.run('UPDATE events SET attempts = ?, next_attempt_at = ? WHERE id = ?',
          attempts, Date.now() + Math.min(HOUR, 5000 * 2 ** Math.min(attempts, 12)), id);
        return;
      }
    }
    store.run('UPDATE events SET done = 1 WHERE id = ?', id);
  }

  /** Catches everything missed by the return page and webhooks. Safe to run at any time. */
  const reconcile = () => once('reconcile', async () => {
    const due = (table) =>
      store.all(`SELECT id FROM ${table} WHERE status = 'PENDING' AND next_check_at <= ? ORDER BY next_check_at LIMIT 25`, Date.now());
    const jobs = [
      ...due('payments').map(({ id }) => [id, syncPayment]),
      ...due('refunds').map(({ id }) => [id, syncRefund]),
    ];
    await Promise.all(jobs.map(([id, sync]) => sync(id).catch((err) => log.error(`[reconcile] ${id}: ${err.message}`))));
    await deliverEvents();
  });

  return { connect, createTransaction, refundTransaction, finishCheckout, handleWebhook, deliverEvents, reconcile };
}
