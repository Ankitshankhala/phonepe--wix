import http from 'node:http';
import { safeEqual, sha256 } from './crypto.js';

const MAX_BODY = 256 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseObject(raw) {
  let value;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Invalid JSON');
  return value;
}

export function createServer({ payments, site, app, webhookAuth, log = console }) {
  const actions = {
    'connect-account': payments.connect,
    'create-transaction': payments.createTransaction,
    'refund-transaction': payments.refundTransaction,
  };
  const expectedWebhook = webhookAuth && sha256(`${webhookAuth.user}:${webhookAuth.password}`);

  async function handle(req) {
    const { pathname } = new URL(req.url, 'http://localhost');
    const [, area, name, extra] = pathname.split('/');
    if (extra !== undefined) throw new HttpError(404, 'Not found');

    if (req.method === 'GET' && pathname === '/health') return { json: { status: 'ok' } };

    if (req.method === 'GET' && area === 'return' && name) {
      const location = await payments.finishCheckout(name);
      if (!location) throw new HttpError(404, 'Unknown payment');
      return { location };
    }

    if (req.method !== 'POST') throw new HttpError(404, 'Not found');
    const raw = await readBody(req);

    if (pathname === '/webhooks/phonepe') {
      const given = String(req.headers.authorization || '').toLowerCase();
      if (expectedWebhook && !safeEqual(given, expectedWebhook)) throw new HttpError(401, 'Unauthorized');
      await payments.handleWebhook(parseObject(raw)).catch((err) => log.error(`[webhook] ${err.message}`));
      return { json: {} };
    }

    const action = Object.hasOwn(actions, name ?? '') ? actions[name] : null;
    if (action && area === 'site') {
      const tenant = site.authenticate(req.headers);
      if (!tenant) throw new HttpError(401, 'Unauthorized');
      return { json: await action(tenant, parseObject(raw)) };
    }
    if (action && area === 'app' && app) {
      if (!app.authenticate(req.headers, raw)) throw new HttpError(401, 'Unauthorized');
      const body = parseObject(raw);
      // Refund requests do not carry wixMerchantId; they are matched by payment id.
      if (name === 'refund-transaction') return { json: await action({ channel: 'app' }, body) };
      if (!body.wixMerchantId) throw new HttpError(400, 'wixMerchantId is required');
      return { json: await action({ id: `app:${body.wixMerchantId}`, channel: 'app' }, body) };
    }
    throw new HttpError(404, 'Not found');
  }

  return http.createServer(async (req, res) => {
    try {
      const { json, location } = await handle(req);
      if (location) res.writeHead(302, { location, 'cache-control': 'no-store' }).end();
      else res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(json));
    } catch (err) {
      if (!err.status) log.error('[server]', err);
      const headers = { 'content-type': 'application/json; charset=utf-8', ...(err.status === 413 && { connection: 'close' }) };
      res.writeHead(err.status || 500, headers).end(JSON.stringify({ error: err.status ? err.message : 'Internal error' }));
    }
  });
}
