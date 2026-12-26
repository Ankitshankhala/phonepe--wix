import { createAppChannel } from './channels/app.js';
import { createSiteChannel } from './channels/site.js';
import { createSiteKeys, createVault } from './crypto.js';
import { createPayments } from './payments.js';
import { createPhonePe } from './phonepe.js';
import { createServer } from './server.js';
import { openStore } from './store.js';

/** Wires everything together. */
export function createApp(config, { log = console, pollMs } = {}) {
  const store = openStore(config.dbPath);
  const siteKeys = createSiteKeys(config.masterKey);
  const site = createSiteChannel({ siteKeys, revokedSites: config.revokedSites });
  const app = config.wixApp && createAppChannel(config.wixApp);
  const channels = { site, app };

  const payments = createPayments({
    store,
    vault: createVault(config.masterKey),
    phonepe: createPhonePe(),
    publicUrl: config.publicUrl,
    pollMs,
    log,
    async deliver(tenant, body) {
      if (!channels[tenant.channel]) throw new Error('The Wix app is not configured');
      await channels[tenant.channel].deliver(tenant, body);
    },
  });

  return { store, siteKeys, payments, server: createServer({ payments, site, app, webhookAuth: config.webhookAuth, log }) };
}
