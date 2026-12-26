import fs from 'node:fs';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

if (fs.existsSync('.env')) process.loadEnvFile('.env');

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const { server, payments, store } = createApp(config);
const timer = setInterval(() => payments.reconcile().catch((err) => console.error('[reconcile]', err)), 10_000);

server.listen(config.port, () => {
  console.log(`Listening on port ${config.port}. Wix app channel: ${config.wixApp ? 'on' : 'off'}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    clearInterval(timer);
    server.close(() => {
      store.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
