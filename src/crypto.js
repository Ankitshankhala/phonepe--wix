import crypto from 'node:crypto';

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest('hex');

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const derive = (masterKey, purpose) =>
  Buffer.from(crypto.hkdfSync('sha256', masterKey, 'phonepe-wix', purpose, 32));

/** AES-256-GCM encryption for credentials at rest. */
export function createVault(masterKey) {
  const key = derive(masterKey, 'credentials');
  return {
    seal(value) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    open(sealed) {
      const raw = Buffer.from(sealed, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
    },
  };
}

/**
 * A site key holds the site's id and URL plus our signature. The server can
 * check one, and re-create it, without storing it. Each client has its own.
 */
export function createSiteKeys(masterKey) {
  const key = derive(masterKey, 'site-keys');
  const encode = (site) => {
    const body = Buffer.from(JSON.stringify([site.id, site.url])).toString('base64url');
    return `${body}.${hmac(key, body)}`;
  };
  return {
    encode,
    /** Pass the old id when a site changes address, so its past payments stay refundable. */
    issue(rawUrl, id = crypto.randomBytes(8).toString('hex')) {
      const url = new URL(rawUrl);
      if (url.protocol !== 'https:' || url.search || url.hash || url.username) {
        throw new Error('Use the plain https:// address of the published site');
      }
      if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('Invalid site id');
      const site = { id, url: url.href.replace(/\/+$/, '') };
      return { ...site, key: encode(site) };
    },
    verify(siteKey) {
      const [body, signature] = String(siteKey || '').split('.');
      if (!body || !signature || !safeEqual(signature, hmac(key, body))) return null;
      const [id, url] = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return { id, url };
    },
  };
}
