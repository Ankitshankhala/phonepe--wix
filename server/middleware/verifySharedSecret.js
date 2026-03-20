import crypto from 'crypto';

/**
 * Middleware: verify the x-shared-secret header using a timing-safe comparison.
 * Attaches req.instanceId from req.body.instanceId if present.
 */
export function verifySharedSecret(req, res, next) {
  const provided = req.headers['x-shared-secret'];
  const expected = process.env.SHARED_SECRET;

  if (!provided || !expected) {
    return res.status(401).json({ error: 'Missing shared secret' });
  }

  // Ensure both buffers are the same length before timingSafeEqual
  // (different lengths would immediately reveal a mismatch via error — pad to match)
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);

  let match = false;
  if (a.length === b.length) {
    match = crypto.timingSafeEqual(a, b);
  }

  if (!match) {
    return res.status(401).json({ error: 'Invalid shared secret' });
  }

  // Attach instanceId from body (POST) or query (GET/DELETE)
  req.instanceId = req.body?.instanceId || req.query?.instanceId || null;

  next();
}
