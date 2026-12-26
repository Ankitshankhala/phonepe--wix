import crypto from 'node:crypto';
import { safeEqual, sha256 } from '../crypto.js';

/** Channel for the installable Wix app. Needs approval from Wix as a payment provider. */
export function createAppChannel({ id, secret, publicKey, timeoutMs = 10_000 }) {
  const key = crypto.createPublicKey(publicKey);

  async function post(path, headers, body) {
    const res = await fetch(`https://www.wixapis.com${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'phonepe-wix/1.0.0', ...headers },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) throw new Error(`Wix answered HTTP ${res.status} for ${path}`);
    return res.json();
  }

  return {
    /** Wix signs a digest of the raw body: "Digest: JWT=<RS256 token>". */
    authenticate(headers, rawBody) {
      try {
        const [head, payload, signature] = String(headers.digest).replace(/^JWT=/, '').split('.');
        const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
        if (decode(head).alg !== 'RS256') return false;
        if (!crypto.verify('RSA-SHA256', Buffer.from(`${head}.${payload}`), key, Buffer.from(signature, 'base64url'))) return false;
        const claims = decode(payload);
        const data = typeof claims.data === 'string' ? JSON.parse(claims.data) : claims.data;
        return claims.exp > Date.now() / 1000 && safeEqual(data.SHA256.toLowerCase(), sha256(rawBody));
      } catch {
        return false;
      }
    },

    async deliver(_tenant, body) {
      // Wix asks for a new token per event.
      const { access_token: token } = await post('/oauth/access', {}, JSON.stringify({
        grant_type: 'client_credentials', scope: 'CASHIER.GET_ACCESS', client_id: id, client_secret: secret,
      }));
      await post('/payments/v1/provider-platform-events', { authorization: token }, body);
    },
  };
}
