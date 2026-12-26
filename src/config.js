export function loadConfig(env = process.env) {
  const problems = [];
  if ((env.MASTER_KEY || '').length < 32) problems.push('MASTER_KEY must be at least 32 characters');
  if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(env.PUBLIC_URL || '')) {
    problems.push('PUBLIC_URL must be the https:// address of this server');
  }

  const app = [env.WIX_APP_ID, env.WIX_APP_SECRET, env.WIX_APP_PUBLIC_KEY];
  if (app.some(Boolean) && !app.every(Boolean)) {
    problems.push('Set all of WIX_APP_ID, WIX_APP_SECRET and WIX_APP_PUBLIC_KEY, or none');
  }
  const { PHONEPE_WEBHOOK_USERNAME: user, PHONEPE_WEBHOOK_PASSWORD: password } = env;
  if (Boolean(user) !== Boolean(password)) {
    problems.push('Set both PHONEPE_WEBHOOK_USERNAME and PHONEPE_WEBHOOK_PASSWORD, or neither');
  }
  if (problems.length) throw new Error(`Invalid configuration:\n- ${problems.join('\n- ')}`);

  return {
    masterKey: env.MASTER_KEY,
    publicUrl: env.PUBLIC_URL.replace(/\/+$/, ''),
    port: Number(env.PORT) || 3000,
    dbPath: env.DB_PATH || './data/payments.db',
    webhookAuth: user ? { user, password } : null,
    revokedSites: new Set((env.REVOKED_SITES || '').split(',').map((s) => s.trim()).filter(Boolean)),
    wixApp: env.WIX_APP_ID
      ? { id: env.WIX_APP_ID, secret: env.WIX_APP_SECRET, publicKey: env.WIX_APP_PUBLIC_KEY.replace(/\\n/g, '\n') }
      : null,
  };
}
