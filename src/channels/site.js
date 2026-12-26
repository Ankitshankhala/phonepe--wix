import { hmac } from '../crypto.js';

/** Channel for the plugin pasted into one Wix site (see /velo). */
export function createSiteChannel({ siteKeys, revokedSites = new Set(), timeoutMs = 10_000 }) {
  return {
    authenticate(headers) {
      const site = siteKeys.verify(headers['x-site-key']);
      if (!site || revokedSites.has(site.id)) return null;
      return { id: `site:${site.id}`, channel: 'site', siteId: site.id, url: site.url };
    },

    /** Only the site's own code may update its orders, so hand the event to it. */
    async deliver(tenant, body) {
      const key = siteKeys.encode({ id: tenant.site_id, url: tenant.url });
      const timestamp = String(Date.now());
      const res = await fetch(`${tenant.url}/_functions/phonepeEvent`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-phonepe-timestamp': timestamp,
          'x-phonepe-signature': hmac(key, `${timestamp}.${body}`),
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status !== 200) {
        const hint = res.status >= 300 && res.status < 400 ? ' (site address changed? issue a new site key)' : '';
        throw new Error(`${tenant.url} answered HTTP ${res.status}${hint}`);
      }
    },
  };
}
