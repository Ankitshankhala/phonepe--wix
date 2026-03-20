# Wix PhonePe Payment Provider SPI

A native PhonePe payment option that appears in Wix checkout exactly like Razorpay, built for agency resale across multiple client sites.

## Architecture

```
Buyer Browser
    │  clicks "Place Order"
    ▼
Wix Checkout (Velo SPI)
    │  createTransaction() → POST /phonepe/create-order
    ▼
Railway Server  ← multi-tenant Node.js + SQLite
    │  encrypts creds at rest, calls PhonePe V2 OAuth API
    ▼
PhonePe Checkout Page
    │  buyer completes payment
    ▼  redirect to /_functions/phonepecallback
Wix http-functions.js
    │  calls submitEvent() ← ONLY place this can be called
    ▼
Wix Order Dashboard → PAID
```

**Key design decisions:**
- `submitEvent()` can only be called from Wix backend (Velo) — never from the Railway server
- Credentials stored AES-256-GCM encrypted in SQLite, keyed per `instanceId` (Wix site)
- All Velo↔Server calls authenticated via `x-shared-secret` header with timing-safe comparison
- PhonePe V2 OAuth tokens cached in-memory with 5-minute early-refresh buffer

---

## Repository Structure

```
server/
├── index.js                   Entry point — mounts all routes
├── db.js                      SQLite layer (tenants + transactions)
├── package.json
├── nixpacks.toml              Railway build config (required for better-sqlite3)
├── .env.example
├── .gitignore
├── routes/
│   ├── health.js              GET  /health
│   ├── provision.js           POST /provision, DELETE /provision
│   ├── createOrder.js         POST /phonepe/create-order
│   ├── status.js              GET  /phonepe/status
│   └── refund.js              POST /phonepe/refund
├── lib/
│   ├── phonepe.js             PhonePe V2 API client (OAuth, orders, refunds)
│   └── crypto.js              AES-256-GCM encrypt/decrypt
└── middleware/
    └── verifySharedSecret.js  x-shared-secret auth middleware

velo/
├── phonePe-config.js          Wix SPI config (credentials fields, payment method)
├── phonePe.js                 Wix SPI plugin (connectAccount, createTransaction, refundTransaction)
└── http-functions.js          Wix backend HTTP functions (callback + webhook → submitEvent)
```

---

## Phase 1 — One-Time Setup

### 1. PhonePe Merchant Account

1. Register at [https://business.phonepe.com](https://business.phonepe.com)
2. Complete KYC (proprietorship documents: Aadhaar, PAN, bank details, business proof)
3. After approval, go to **PhonePe Business Dashboard → Developer Settings** to get:
   - `client_id` (Merchant ID)
   - `client_secret`
   - `client_version` (always `1`)
4. **UAT sandbox credentials** (available immediately, no KYC needed):
   - `client_id`: `PGTESTPAYUAT`
   - `client_secret`: Obtain from PhonePe's [developer portal](https://developer.phonepe.com)
   - Base URL: `https://api-preprod.phonepe.com/apis/pg-sandbox`

> **Note:** V1 salt key credentials are deprecated. Only V2 OAuth credentials work with the V2 API.

### 2. Railway Server Deployment

1. Push this repository to GitHub
2. Create a new Railway project → **Deploy from GitHub repo** → select `server/` as root directory
3. Add all environment variables from `.env.example`:

| Variable | How to generate |
|---|---|
| `ENCRYPTION_KEY` | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `SHARED_SECRET` | `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| `SERVER_URL` | Railway-generated URL (add after first deploy) |
| `SUCCESS_PAGE` | Full URL of your Wix thank-you page |
| `FAILURE_PAGE` | Full URL of your Wix payment-failed page |

4. Railway auto-runs `npm start` via `nixpacks.toml`
5. Verify: `curl https://your-app.railway.app/health` → `{"status":"ok"}`

> **SQLite note:** Railway's filesystem is ephemeral. For production with high volume, set `DATABASE_URL` to a PostgreSQL URL (Railway add-on) and update `?` placeholders to `$1, $2...` in `db.js`.

### 3. Wix Site Setup

1. Open your site in **Wix Editor** → **Dev Mode** → toggle ON
2. Left panel → **Public & Backend → Service Plugins → + → Payment**
3. Name the plugin exactly `phonePe` (no spaces)
4. Wix auto-generates two files. **Replace their contents** with:
   - `phonePe-config.js` → contents of `velo/phonePe-config.js`
   - `phonePe.js` → contents of `velo/phonePe.js`
5. Create `backend/http-functions.js` manually and paste `velo/http-functions.js`
   - Update `SUCCESS_PAGE` and `FAILURE_PAGE` constants to match your site URLs
6. **Dashboard → Secrets Manager** → create two secrets:
   - `phonepe_server_url` → `https://your-app.railway.app`
   - `phonepe_shared_secret` → same value as Railway `SHARED_SECRET`
7. **Publish** the site

---

## Phase 2 — Connect a PhonePe Account (Per Site)

1. **Wix Dashboard → Accept Payments → PhonePe → Connect**
2. Enter:
   - Merchant ID (`client_id` from PhonePe Dashboard)
   - Client Secret (`client_secret`)
   - Toggle "Live mode" OFF for sandbox / ON for production
3. Click Connect → server validates credentials against PhonePe → stores encrypted creds
4. "Connected" status appears

---

## Checkpoint A — Server Validation

Run these tests before building the Velo side:

```bash
cd server
npm install
cp .env.example .env   # fill in test values
npm run dev

# 1. Health check
curl http://localhost:3000/health
# Expected: { "status": "ok" }

# 2. Provision with UAT creds
curl -X POST http://localhost:3000/provision \
  -H "Content-Type: application/json" \
  -H "x-shared-secret: your_shared_secret" \
  -d '{
    "instanceId": "test-site-001",
    "merchantId": "PGTESTPAYUAT",
    "saltKey": "YOUR_UAT_CLIENT_SECRET",
    "saltIndex": 1,
    "isProduction": false
  }'
# Expected: { "success": true, "accountName": "PhonePe — PGTESTPAYUAT" }

# 3. Verify DB
sqlite3 phonepe_spi.db "SELECT id, merchant_id, is_production FROM tenants;"

# 4. Clean up
curl -X DELETE http://localhost:3000/provision \
  -H "Content-Type: application/json" \
  -H "x-shared-secret: your_shared_secret" \
  -d '{ "instanceId": "test-site-001" }'
```

---

## UAT End-to-End Test Checklist

### Server Tests
- [ ] `GET /health` → `200 { "status": "ok" }`
- [ ] `POST /provision` with UAT creds → `{ "success": true }`
- [ ] SQLite: tenant row exists with encrypted saltKey
- [ ] `POST /provision` again → `{ "success": true }` (upsert works)
- [ ] `POST /phonepe/create-order` → returns `phonePeOrderId` + `redirectUrl`
- [ ] `GET /phonepe/status?instanceId=X&wixTransactionId=Y` → `{ "state": "PENDING" }`
- [ ] `DELETE /provision` → tenant row removed

### Velo Tests (Wix Editor → Test Site)
- [ ] Wix Dashboard → Accept Payments → PhonePe appears in list
- [ ] Click Connect → enter UAT creds → "Connected" status shows
- [ ] Add product to cart → go to checkout
- [ ] PhonePe appears as radio option in Payment section
- [ ] Select PhonePe → click Place Order
- [ ] Browser redirects to PhonePe UAT payment page
- [ ] Complete payment with UAT test card
- [ ] Browser redirects to `/_functions/phonepecallback`
- [ ] Wix order appears in Dashboard → Orders with status PAID
- [ ] `submitEvent()` was called (visible in Wix order timeline)

### Refund Test
- [ ] Dashboard → Orders → select paid order → Refund
- [ ] `POST /phonepe/refund` called → returns `pluginRefundId`
- [ ] Order status changes to REFUNDED in Wix Dashboard

---

## Production Go-Live Checklist

### PhonePe
- [ ] Get V2 production credentials from PhonePe Dashboard (raise support ticket if needed)
- [ ] Register webhook URL: `https://yoursite.wixsite.com/_functions/phonepewebhook`
- [ ] Set `isProduction: true` when connecting account
- [ ] Production base URL: `https://api.phonepe.com/apis/hermes`

### Railway
- [ ] Upgrade Railway plan if expecting > 500 req/month
- [ ] Set all production env vars
- [ ] `nixpacks.toml` committed and building correctly
- [ ] Test `GET /health` on production Railway URL
- [ ] Consider PostgreSQL for production (set `DATABASE_URL` to `postgres://` URL)

### Wix
- [ ] Update `phonepe_server_url` secret to production Railway URL
- [ ] Update `phonepe_shared_secret` to match Railway env var
- [ ] Publish site after all Velo changes
- [ ] Test one real ₹1 transaction before going fully live

### Security
- [ ] `SHARED_SECRET` is min 32 chars random string
- [ ] `ENCRYPTION_KEY` is exactly 64 hex chars (32 bytes)
- [ ] Both secrets rotated from any test values used during development
- [ ] `phonepe_spi.db` is NOT committed to git (`.gitignore` confirmed)

---

## Agency Resale Workflow

Your Railway server is deployed once. Each new client site takes ~45 minutes.

### Per New Client

**Get from client:**
- PhonePe `client_id` (Merchant ID)
- PhonePe `client_secret`
- Wix site URL + editor access (Contributor role minimum)

**In client's Wix site (you do this):**
1. Enable Dev Mode
2. Add Payment Service Plugin named `phonePe`
3. Paste `velo/phonePe-config.js` → `phonePe-config.js`
4. Paste `velo/phonePe.js` → `phonePe.js`
5. Create/update `backend/http-functions.js` (update `SUCCESS_PAGE`/`FAILURE_PAGE`)
6. Add Secrets in client's Wix Secrets Manager:
   - `phonepe_server_url` → **your** Railway server URL
   - `phonepe_shared_secret` → **your** `SHARED_SECRET`
7. Publish the site

**In client's Wix Dashboard:**
1. Accept Payments → PhonePe → Connect
2. Enter client's PhonePe `client_id` and `client_secret`
3. Click Connect → confirm "Connected" status

**Test:**
- Place test order → PhonePe appears in checkout
- Complete UAT payment → order marked PAID

### Economics

| Item | Value |
|---|---|
| One-time setup per client | ~45 minutes |
| Your marginal server cost | ₹0 (shared Railway instance) |
| Suggested one-time fee | ₹8,000–₹15,000 |
| Suggested monthly retainer | ₹1,000/month |

### Maintenance Advantage

When PhonePe updates their API:
- Update `server/lib/phonepe.js` on your Railway server → redeploy
- **No changes needed** to any client's Wix site
- This is why API logic lives on the server, not in Velo

---

## API Reference

| Method | Route | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | None | Health check |
| `POST` | `/provision` | x-shared-secret | Store/update PhonePe credentials |
| `DELETE` | `/provision` | x-shared-secret | Remove credentials |
| `POST` | `/phonepe/create-order` | x-shared-secret | Create PhonePe checkout order |
| `GET` | `/phonepe/status` | x-shared-secret | Check order status |
| `POST` | `/phonepe/refund` | x-shared-secret | Initiate refund |

All authenticated routes require the `x-shared-secret` header matching the `SHARED_SECRET` env var.

---

## Environment Variables Reference

| Variable | Required | Description |
|---|---|---|
| `PORT` | No (default: 3000) | HTTP server port |
| `SERVER_URL` | Yes | Public URL of this server (Railway URL) |
| `ENCRYPTION_KEY` | Yes | 64-char hex (32 bytes) for AES-256-GCM |
| `SHARED_SECRET` | Yes | Min 32 chars, shared with Wix Secrets Manager |
| `DATABASE_URL` | No | Postgres URL (leave blank for SQLite) |
| `SUCCESS_PAGE` | Yes | Buyer redirect URL on successful payment |
| `FAILURE_PAGE` | Yes | Buyer redirect URL on failed payment |
