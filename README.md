# PhonePe for Wix

Adds PhonePe (UPI, cards, net banking) to Wix checkout, with refunds from the Wix dashboard.

One server handles payments for all your client sites. Each site gets a small plugin that connects to it. The same server can later power an installable Wix app.

```
Buyer ── Wix checkout ── plugin (velo/) ──┐
                                          ├── payment server (src/) ── PhonePe
Later:   Wix checkout ── Wix app ─────────┘
```

- **Payments are confirmed with PhonePe directly.** A webhook or a returning buyer only prompts a check.
- **Slow payments stay pending** and are re-checked until PhonePe gives a final result.
- **Results are saved before they are sent to Wix**, and resent until Wix accepts them.
- **Each site has its own key** and cannot reach another site's payments. PhonePe credentials are encrypted.

## 1. Deploy the server (once)

You need a host that runs a Docker container over HTTPS with a **persistent disk**. The code has no npm dependencies.

1. Deploy this repository using the `Dockerfile`, with a persistent volume mounted at `/data`.
2. Set `MASTER_KEY` and `PUBLIC_URL` (see `.env.example`). Store a copy of `MASTER_KEY` somewhere safe: if it is lost, every site has to be reconnected.
3. Check that `https://<your-server>/health` returns `{"status":"ok"}`.

Run **one instance** only: the database is a file on that disk. Back up `/data`.

## 2. Add a client site

1. Create the site's key on your computer (Node 22.15+), using the server's `MASTER_KEY`. Enter the site's final published address, exactly as it appears after any redirect:

   ```bash
   MASTER_KEY=... npm run site-key -- https://www.client.com
   ```

   Save the **site id** it prints. The **site key** is a secret.
2. In the Wix editor, turn on Dev Mode. Under **Public & Backend > Service Plugins**, add a **Payment** plugin named `phonepe`.
3. Replace its two files with `velo/phonepe-config.js` and `velo/phonepe.js`.
4. Add `velo/http-functions.js` to **Backend**. If the site already has that file, merge the imports and the function into it.
5. In the site dashboard's **Secrets Manager**, add:
   - `phonepe_server_url`: your server's address
   - `phonepe_site_key`: the site key
6. Publish the site. In **Accept Payments > See More Payment Options**, find PhonePe, click **Connect** and enter the client's PhonePe credentials. The site currency must be INR.

Optional, for faster updates: in the client's PhonePe dashboard, add the webhook `https://<your-server>/webhooks/phonepe` for order and refund events. To require webhook credentials, choose SHA256 authentication and use the same username and password that you set on the server.

### Before going live

Connect with **Sandbox** credentials first and check each of these on the published site:

- [ ] A successful payment shows as paid in Wix Orders
- [ ] A failed or cancelled payment returns the buyer to Wix
- [ ] A partial and a full refund work from Wix Orders

Then reconnect with **Production** credentials and make and refund one small real payment.

### Changing or removing a site

- **New address:** issue a new key with the old site id, `npm run site-key -- https://new.example <site id>`, update the secret, publish, and reconnect PhonePe. Keeping the id keeps old payments refundable.
- **Block a site:** add its site id to `REVOKED_SITES` and restart. To give it access again, issue a key without the old id.

## 3. Installable Wix app (later)

The plugin is only for sites you work on; Wix does not allow it in the App Market. For an app that any merchant can install, Wix must first [approve you as a payment provider](https://www.wix-providerplatform.com/) and grant your app the `CASHIER.GET_ACCESS` permission.

Then set `WIX_APP_ID`, `WIX_APP_SECRET` and `WIX_APP_PUBLIC_KEY`, and configure the app's payment provider extension:

| Endpoint | URL |
|---|---|
| Connect account | `https://<your-server>/app/connect-account` |
| Create transaction | `https://<your-server>/app/create-transaction` |
| Refund transaction | `https://<your-server>/app/refund-transaction` |

Use the credential field names `clientId`, `clientSecret`, `clientVersion` and `environment` (`sandbox` or `production`), and a hosted-page payment method.

## Good to know

- INR only. The minimum payment or refund is ₹1.
- Wix has no "pending" state for refunds. If PhonePe accepts a refund but has not finished it, Wix shows it as created. If it fails later, the server tells Wix.
- Log lines starting with `[event]` mean a site is not accepting results. Usually its address changed, or the secret or `http-functions.js` is missing.

## Development

```bash
npm test
```

The tests run the real server and plugin files against a simulated PhonePe and Wix.

| Path | Purpose |
|---|---|
| `src/payments.js` | Payment engine: connect, pay, refund, re-check, report |
| `src/phonepe.js` | PhonePe Standard Checkout v2 client |
| `src/channels/` | How requests arrive and results return: `site.js` (plugin), `app.js` (Wix app) |
| `velo/` | Files to paste into a client site |
