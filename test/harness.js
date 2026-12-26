// Runs the real server and the real Velo plugin. Only PhonePe, Wix and the
// public internet are simulated, by routing fetch() on hostname.
import crypto from 'node:crypto';
import { registerHooks } from 'node:module';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

export const SITE_URL = 'https://shop.example/store';
const PUBLIC_URL = 'https://pay.example';
const realFetch = globalThis.fetch;
const json = (status, body) => new Response(JSON.stringify(body), { status });

const state = (globalThis.__wix = {});
const stubs = {
  'wix-fetch': 'export const fetch = (...a) => globalThis.fetch(...a);',
  'wix-secrets-backend': 'export default { getSecret: async (n) => globalThis.__wix.secrets[n] };',
  'wix-payment-provider-backend': 'export default { submitEvent: async (e) => globalThis.__wix.submitEvent(e) };',
  'wix-http-functions': `const r = (status) => (o) => ({ status, ...o });
    export const ok = r(200), forbidden = r(403), serverError = r(500);`,
};
registerHooks({
  resolve: (name, ctx, next) =>
    stubs[name] ? { url: `data:text/javascript,${encodeURIComponent(stubs[name])}`, shortCircuit: true } : next(name, ctx),
});
const plugin = await import('../velo/phonepe.js');
const siteFunctions = await import('../velo/http-functions.js');

const appKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

export async function start(t, env = {}) {
  const logs = [];
  const log = { error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) };
  const config = loadConfig({
    MASTER_KEY: 'm'.repeat(40), PUBLIC_URL, DB_PATH: ':memory:',
    WIX_APP_ID: 'app-id', WIX_APP_SECRET: 'app-secret',
    WIX_APP_PUBLIC_KEY: appKeys.publicKey.export({ type: 'spki', format: 'pem' }).replaceAll('\n', '\\n'),
    ...env,
  });
  const app = createApp(config, { log, pollMs: 1 });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const local = `http://127.0.0.1:${app.server.address().port}`;

  const phonepe = {
    secret: 'good-secret', orders: new Map(), refunds: new Map(), calls: [],
    refundState: 'COMPLETED', payError: null, refundError: null, loseRefundReply: false,
  };
  const wix = { siteEvents: [], appEvents: [], siteDown: false };
  const site = app.siteKeys.issue(SITE_URL);
  state.secrets = { phonepe_server_url: `${PUBLIC_URL}/`, phonepe_site_key: site.key };
  state.submitEvent = (event) => {
    if (wix.siteDown) throw new Error('site down');
    wix.siteEvents.push(event.event);
  };

  function phonepeApi(url, init) {
    const call = `${init.method} ${url.host}${url.pathname}`;
    phonepe.calls.push(call);
    const [host, authHost] = url.host === 'api.phonepe.com'
      ? ['api.phonepe.com/apis/pg', 'api.phonepe.com/apis/identity-manager']
      : Array(2).fill('api-preprod.phonepe.com/apis/pg-sandbox');
    if (call === `POST ${authHost}/v1/oauth/token`) {
      return init.body.get('client_secret') === phonepe.secret && init.body.get('client_version') === '1'
        ? json(200, { access_token: 'tok', expires_at: Date.now() / 1000 + 3600 })
        : json(401, { code: 'UNAUTHORIZED' });
    }
    if (init.headers.authorization !== 'O-Bearer tok') return json(401, {});
    const body = init.body && JSON.parse(init.body);
    if (call === `POST ${host}/checkout/v2/pay`) {
      if (phonepe.payError) return phonepe.payError();
      phonepe.orders.set(body.merchantOrderId, { state: 'PENDING', amount: body.amount, request: body });
      return json(200, { orderId: 'OMO1', state: 'PENDING', redirectUrl: 'https://mercury.phonepe.example/checkout' });
    }
    if (call === `POST ${host}/payments/v2/refund`) {
      if (phonepe.refundError) return phonepe.refundError();
      phonepe.refunds.set(body.merchantRefundId, { state: phonepe.refundState, ...body });
      if (phonepe.loseRefundReply) throw new Error('socket hang up');
      return json(200, { refundId: 'OMR1', amount: body.amount, state: 'PENDING' });
    }
    const [, kind, id] = url.pathname.match(/\/(order|refund)\/([^/]+)\/status$/) ?? [];
    const found = { order: phonepe.orders, refund: phonepe.refunds }[kind]?.get(id);
    return found ? json(200, found) : json(404, { code: 'NOT_FOUND' });
  }

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.origin === PUBLIC_URL) return realFetch(local + url.pathname, { ...init, redirect: 'manual' });
    if (url.host.endsWith('phonepe.com')) return phonepeApi(url, init);
    if (url.href === `${SITE_URL}/_functions/phonepeEvent`) {
      const { status, body } = await siteFunctions.post_phonepeEvent({
        headers: init.headers, body: { text: async () => init.body },
      });
      return json(status, body);
    }
    if (url.href === 'https://www.wixapis.com/oauth/access') {
      const { client_secret: secret } = JSON.parse(init.body);
      return secret === 'app-secret' ? json(200, { access_token: 'wix-token' }) : json(403, {});
    }
    if (url.href === 'https://www.wixapis.com/payments/v1/provider-platform-events') {
      if (init.headers.authorization !== 'wix-token') return json(403, {});
      wix.appEvents.push(JSON.parse(init.body).event);
      return json(200, {});
    }
    throw new Error(`Unexpected request to ${url}`);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    app.server.closeAllConnections();
    app.server.close();
    app.store.close();
  });

  const credentials = { clientId: 'M1', clientSecret: 'good-secret', clientVersion: '', environment: 'production' };
  const order = (over = {}) => ({
    wixTransactionId: crypto.randomUUID(),
    wixMerchantId: 'merchant-1',
    merchantCredentials: credentials,
    order: {
      description: { totalAmount: '50000', currency: 'INR' },
      returnUrls: { successUrl: 'https://wix.example/success', errorUrl: 'https://wix.example/error',
        cancelUrl: 'https://wix.example/cancel', pendingUrl: 'https://wix.example/pending' },
    },
    ...over,
  });

  return {
    ...app, plugin, phonepe, wix, site, logs, credentials, order,
    /** Makes all postponed work due now. */
    async tick() {
      app.store.run('UPDATE payments SET next_check_at = 0');
      app.store.run('UPDATE refunds SET next_check_at = 0');
      app.store.run('UPDATE events SET next_attempt_at = 0');
      await app.payments.reconcile();
    },
    post: (path, body, headers = {}) =>
      fetch(PUBLIC_URL + path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    returnToShop: async (id) => (await fetch(`${PUBLIC_URL}/return/${id}`)).headers.get('location'),
    async paid(options = order()) {
      const { pluginTransactionId: id } = await plugin.createTransaction(options);
      phonepe.orders.get(id).state = 'COMPLETED';
      await fetch(`${PUBLIC_URL}/return/${id}`);
      return { id, wixTransactionId: options.wixTransactionId };
    },
    refund: (payment, refundAmount, wixRefundId = crypto.randomUUID()) =>
      plugin.refundTransaction({
        wixTransactionId: payment.wixTransactionId, pluginTransactionId: payment.id, wixRefundId, refundAmount,
        merchantCredentials: credentials,
      }),
    /** A request signed the way Wix signs calls to an installed app. */
    async appCall(action, body, { signBody = body, exp = Date.now() / 1000 + 60 } = {}) {
      const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const digest = crypto.createHash('sha256').update(JSON.stringify(signBody)).digest('hex');
      const token = `${part({ alg: 'RS256' })}.${part({ data: { SHA256: digest }, exp })}`;
      const signature = crypto.sign('RSA-SHA256', Buffer.from(token), appKeys.privateKey).toString('base64url');
      return this.post(`/app/${action}`, body, { Digest: `JWT=${token}.${signature}` });
    },
  };
}
