import 'dotenv/config';
import express from 'express';

import healthRouter    from './routes/health.js';
import provisionRouter from './routes/provision.js';
import createOrderRouter from './routes/createOrder.js';
import statusRouter    from './routes/status.js';
import refundRouter    from './routes/refund.js';

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Global middleware ────────────────────────────────────────────────────────
app.use(express.json());

// ── Routes ───────────────────────────────────────────────────────────────────
app.use(healthRouter);
app.use(provisionRouter);
app.use(createOrderRouter);
app.use(statusRouter);
app.use(refundRouter);

// ── 404 handler ──────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ── Global error handler ─────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error('[server] Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error', message: err.message });
});

// ── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`[server] Wix PhonePe SPI server listening on port ${PORT}`);
  console.log(`[server] Environment: ${process.env.NODE_ENV || 'development'}`);
});
