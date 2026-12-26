import assert from 'node:assert/strict';
import test from 'node:test';
import { hmac } from '../src/crypto.js';
import { SITE_URL, start } from './harness.js';

test('connect: checks credentials with PhonePe and stores them encrypted', async (t) => {
  const h = await start(t);
  const result = await h.plugin.connectAccount({ credentials: h.credentials, currency: 'INR' });
  assert.equal(result.accountId, 'production:M1');
  assert.ok(Object.values(result.credentials).every((v) => typeof v === 'string'));
  const { sealed } = h.store.get('SELECT sealed FROM accounts');
  assert.ok(!sealed.includes('good-secret') && !Buffer.from(sealed, 'base64').includes('good-secret'));
});

test('connect: explains bad credentials and unsupported currency', async (t) => {
  const h = await start(t);
  const bad = await h.plugin.connectAccount({ credentials: { ...h.credentials, clientSecret: 'nope' } });
  assert.equal(bad.reasonCode, 2002);
  assert.equal((await h.plugin.connectAccount({ credentials: h.credentials, currency: 'USD' })).reasonCode, 2009);
  assert.equal(h.store.get('SELECT COUNT(*) AS n FROM accounts').n, 0);
});

test('payment: buyer pays, order is marked paid once, buyer lands on success page', async (t) => {
  const h = await start(t);
  const options = h.order();
  const created = await h.plugin.createTransaction(options);
  assert.equal(created.redirectUrl, 'https://mercury.phonepe.example/checkout');
  const { request } = h.phonepe.orders.get(created.pluginTransactionId);
  assert.equal(request.amount, 50000);
  assert.equal(request.paymentFlow.merchantUrls.redirectUrl, `https://pay.example/return/${created.pluginTransactionId}`);

  h.phonepe.orders.get(created.pluginTransactionId).state = 'COMPLETED';
  assert.equal(await h.returnToShop(created.pluginTransactionId), 'https://wix.example/success');
  await h.returnToShop(created.pluginTransactionId);
  await h.tick();
  assert.deepEqual(h.wix.siteEvents, [{
    transaction: { wixTransactionId: options.wixTransactionId, pluginTransactionId: created.pluginTransactionId },
  }]);
});

test('payment: sandbox accounts use the sandbox', async (t) => {
  const h = await start(t);
  await h.plugin.createTransaction(h.order({ merchantCredentials: { ...h.credentials, environment: 'sandbox' } }));
  assert.ok(h.phonepe.calls.length > 0 && h.phonepe.calls.every((c) => c.includes('api-preprod.phonepe.com')));
});

test('payment: slow payment stays pending, then completes without the buyer', async (t) => {
  const h = await start(t);
  const { pluginTransactionId: id } = await h.plugin.createTransaction(h.order());
  assert.equal(await h.returnToShop(id), 'https://wix.example/pending');
  assert.equal(h.wix.siteEvents[0].transaction.reasonCode, 5005);
  h.phonepe.orders.get(id).state = 'COMPLETED';
  await h.tick();
  assert.equal(h.wix.siteEvents.length, 2);
  assert.equal(h.wix.siteEvents[1].transaction.reasonCode, undefined);
});

test('payment: failure goes to the error page with a reason', async (t) => {
  const h = await start(t);
  const { pluginTransactionId: id } = await h.plugin.createTransaction(h.order());
  Object.assign(h.phonepe.orders.get(id), { state: 'FAILED', errorCode: 'TXN_CANCELLED' });
  assert.equal(await h.returnToShop(id), 'https://wix.example/error');
  assert.equal(h.wix.siteEvents[0].transaction.errorCode, 'TXN_CANCELLED');
});

test('payment: repeated and simultaneous requests create one PhonePe order', async (t) => {
  const h = await start(t);
  const options = h.order();
  const results = await Promise.all([1, 2, 3].map(() => h.plugin.createTransaction(options)));
  results.push(await h.plugin.createTransaction(options));
  assert.equal(new Set(results.map((r) => r.pluginTransactionId)).size, 1);
  assert.equal(h.phonepe.orders.size, 1);
});

test('payment: rejects bad currency and amount, and reports PhonePe being down', async (t) => {
  const h = await start(t);
  const withDescription = (d) => { const o = h.order(); Object.assign(o.order.description, d); return o; };
  assert.equal((await h.plugin.createTransaction(withDescription({ currency: 'USD' }))).reasonCode, 3003);
  for (const totalAmount of ['99', '0', '-500', '10.5', 'abc']) {
    assert.equal((await h.plugin.createTransaction(withDescription({ totalAmount }))).reasonCode, 3001);
  }
  h.phonepe.payError = () => new Response('oops', { status: 503 });
  const down = await h.plugin.createTransaction(h.order());
  assert.equal(down.reasonCode, 1003);
  assert.equal(down.redirectUrl, undefined);
});

test('payment: an amount mismatch is never marked paid', async (t) => {
  const h = await start(t);
  const { pluginTransactionId: id } = await h.plugin.createTransaction(h.order());
  Object.assign(h.phonepe.orders.get(id), { state: 'COMPLETED', amount: 100 });
  assert.equal(await h.returnToShop(id), 'https://wix.example/pending');
});

test('webhook: a forged "paid" message changes nothing; a real one completes the order', async (t) => {
  const h = await start(t);
  const { pluginTransactionId: id } = await h.plugin.createTransaction(h.order());
  const message = { event: 'checkout.order.completed', payload: { merchantOrderId: id, state: 'COMPLETED', amount: 50000 } };
  await h.post('/webhooks/phonepe', message);
  assert.equal(h.wix.siteEvents.length, 0);
  h.phonepe.orders.get(id).state = 'COMPLETED';
  await h.post('/webhooks/phonepe', message);
  assert.equal(h.wix.siteEvents.length, 1);
});

test('webhook: configured credentials are enforced', async (t) => {
  const h = await start(t, { PHONEPE_WEBHOOK_USERNAME: 'u', PHONEPE_WEBHOOK_PASSWORD: 'p' });
  const { sha256 } = await import('../src/crypto.js');
  assert.equal((await h.post('/webhooks/phonepe', {})).status, 401);
  assert.equal((await h.post('/webhooks/phonepe', {}, { authorization: sha256('u:p') })).status, 200);
});

test('events: kept and retried while the site is down', async (t) => {
  const h = await start(t);
  h.wix.siteDown = true;
  await h.paid();
  await h.tick();
  assert.equal(h.wix.siteEvents.length, 0);
  h.wix.siteDown = false;
  await h.tick();
  await h.tick();
  assert.equal(h.wix.siteEvents.length, 1);
});

test('refund: partial refunds work up to the amount paid', async (t) => {
  const h = await start(t);
  const payment = await h.paid();
  const first = await h.refund(payment, 20000);
  assert.ok(first.pluginRefundId && !first.reasonCode);
  assert.equal((await h.refund(payment, 30001)).errorCode, 'REFUND_EXCEEDS_PAYMENT');
  assert.equal((await h.refund(payment, 30000)).reasonCode, undefined);
  await h.tick();
  const refunds = h.wix.siteEvents.filter((e) => e.refund).map((e) => e.refund.amount);
  assert.deepEqual(refunds.sort(), ['20000', '30000']);
});

test('refund: the same Wix refund is only sent once', async (t) => {
  const h = await start(t);
  const payment = await h.paid();
  const results = await Promise.all([1, 2].map(() => h.refund(payment, 10000, 'same')));
  results.push(await h.refund(payment, 10000, 'same'));
  assert.equal(new Set(results.map((r) => r.pluginRefundId)).size, 1);
  assert.equal(h.phonepe.refunds.size, 1);
});

test('refund: a lost PhonePe reply does not refund twice', async (t) => {
  const h = await start(t);
  const payment = await h.paid();
  h.phonepe.loseRefundReply = true;
  assert.ok((await h.refund(payment, 50000)).pluginRefundId);
  h.phonepe.loseRefundReply = false;
  await h.tick();
  assert.equal(h.phonepe.refunds.size, 1);
  assert.equal(h.phonepe.calls.filter((c) => c.endsWith('/payments/v2/refund')).length, 1);
  assert.equal(h.wix.siteEvents.filter((e) => e.refund).length, 1);
});

test('refund: a request that never reached PhonePe is resent', async (t) => {
  const h = await start(t);
  const payment = await h.paid();
  h.phonepe.refundError = () => new Response('', { status: 502 });
  await h.refund(payment, 50000);
  h.phonepe.refundError = null;
  await h.tick();
  await h.tick();
  assert.equal(h.phonepe.refunds.size, 1);
  assert.equal(h.wix.siteEvents.filter((e) => e.refund && !e.refund.reasonCode).length, 1);
});

test('refund: refusal, late failure and unpaid orders are reported', async (t) => {
  const h = await start(t);
  const payment = await h.paid();
  h.phonepe.refundError = () => new Response(JSON.stringify({ code: 'NO_FUNDS', message: 'No funds' }), { status: 400 });
  assert.equal((await h.refund(payment, 50000)).errorCode, 'NO_FUNDS');
  h.phonepe.refundError = null;
  h.phonepe.refundState = 'PENDING';
  const late = await h.refund(payment, 50000);
  assert.equal(late.reasonCode, undefined);
  h.phonepe.refunds.get(late.pluginRefundId).state = 'FAILED';
  await h.tick();
  assert.equal(h.wix.siteEvents.at(-1).refund.reasonCode, 1013);

  const options = h.order();
  const { pluginTransactionId: id } = await h.plugin.createTransaction(options);
  assert.equal((await h.refund({ id, wixTransactionId: options.wixTransactionId }, 100)).reasonCode, 3022);
});

test('security: sites cannot act without a valid key or touch each other', async (t) => {
  const h = await start(t);
  const payment = await h.paid();
  const body = { wixTransactionId: payment.wixTransactionId, pluginTransactionId: payment.id, wixRefundId: 'r', refundAmount: 100 };
  for (const key of ['', 'a.b', h.site.key.slice(0, -1) + 'x']) {
    assert.equal((await h.post('/site/refund-transaction', body, { 'x-site-key': key })).status, 401);
  }
  const other = h.siteKeys.issue('https://other.example');
  const res = await h.post('/site/refund-transaction', body, { 'x-site-key': other.key });
  assert.equal((await res.json()).errorCode, 'PAYMENT_NOT_FOUND');
  assert.equal(h.phonepe.refunds.size, 0);
});

test('security: a site ignores events that are unsigned or old', async (t) => {
  const h = await start(t);
  const send = (timestamp, key) => fetch(`${SITE_URL}/_functions/phonepeEvent`, {
    body: '{"event":{}}',
    headers: { 'x-phonepe-timestamp': String(timestamp), 'x-phonepe-signature': hmac(key, `${timestamp}.{"event":{}}`) },
  });
  assert.equal((await send(Date.now(), 'wrong')).status, 403);
  assert.equal((await send(Date.now() - 3_600_000, h.site.key)).status, 403);
  assert.equal((await send(Date.now(), h.site.key)).status, 200);
});

test('security: revoked sites are refused', async (t) => {
  const revoked = '00112233aabbccdd';
  const h = await start(t, { REVOKED_SITES: revoked });
  const { key } = h.siteKeys.issue('https://old.example', revoked);
  assert.equal((await h.post('/site/connect-account', {}, { 'x-site-key': key })).status, 401);
});

test('wix app: same payment engine, verified and reported the way Wix requires', async (t) => {
  const h = await start(t);
  const options = h.order();
  const { pluginTransactionId: id } = await (await h.appCall('create-transaction', options)).json();
  h.phonepe.orders.get(id).state = 'COMPLETED';
  assert.equal(await h.returnToShop(id), 'https://wix.example/success');
  assert.equal(h.wix.appEvents.length, 1);

  const refund = { wixTransactionId: options.wixTransactionId, pluginTransactionId: id, wixRefundId: 'r1', refundAmount: '50000' };
  assert.ok((await (await h.appCall('refund-transaction', refund)).json()).pluginRefundId);
  await h.tick();
  assert.equal(h.wix.appEvents[1].refund.wixRefundId, 'r1');
  assert.equal(h.wix.siteEvents.length, 0);
});

test('wix app: forged, altered or expired requests are refused', async (t) => {
  const h = await start(t);
  const options = h.order();
  assert.equal((await h.post('/app/create-transaction', options)).status, 401);
  assert.equal((await h.appCall('create-transaction', options, { signBody: {} })).status, 401);
  assert.equal((await h.appCall('create-transaction', options, { exp: 1 })).status, 401);
  assert.equal(h.phonepe.orders.size, 0);
});

test('server: basic routes', async (t) => {
  const h = await start(t);
  assert.equal((await fetch('https://pay.example/health')).status, 200);
  assert.equal((await fetch('https://pay.example/return/unknown')).status, 404);
  assert.equal((await h.post('/site/connect-account', '{', { 'x-site-key': h.site.key })).status, 400);
  assert.equal((await h.post('/webhooks/phonepe', 'x'.repeat(300_000))).status, 413);
});
