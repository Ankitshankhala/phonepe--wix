// Creates the key for one client site: npm run site-key -- https://www.client.com
// If a site changes address, add its old site id: npm run site-key -- <new url> <site id>
import fs from 'node:fs';
import { createSiteKeys } from '../src/crypto.js';

if (fs.existsSync('.env')) process.loadEnvFile('.env');
const { MASTER_KEY } = process.env;

try {
  if ((MASTER_KEY || '').length < 32) throw new Error('Set MASTER_KEY to the same value the server uses');
  if (!process.argv[2]) throw new Error('Usage: npm run site-key -- https://www.client.com [existing site id]');
  const site = createSiteKeys(MASTER_KEY).issue(process.argv[2], process.argv[3]);
  console.log(`Site:     ${site.url}\nSite id:  ${site.id}   (keep this: needed to revoke or replace the key)\nSite key: ${site.key}`);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
