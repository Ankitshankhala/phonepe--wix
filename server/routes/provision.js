import { Router } from 'express';
import { verifySharedSecret } from '../middleware/verifySharedSecret.js';
import { encrypt } from '../lib/crypto.js';
import { upsertTenant, deleteTenant } from '../db.js';
import { validateCredentials, clearTokenCache } from '../lib/phonepe.js';

const router = Router();

// POST /provision — store merchant PhonePe credentials
router.post('/provision', verifySharedSecret, async (req, res) => {
  const { instanceId, merchantId, saltKey, saltIndex = 1, isProduction = false } = req.body;

  if (!instanceId || !merchantId || !saltKey) {
    return res.status(400).json({
      success: false,
      errorCode: 'MISSING_FIELDS',
      errorMessage: 'instanceId, merchantId, and saltKey are required.',
    });
  }

  try {
    // Validate credentials against PhonePe before storing
    await validateCredentials(instanceId, { merchantId, saltKey, isProduction });
  } catch (err) {
    const message = err.message || 'Credential validation failed';
    const is401 = message.includes('401') || message.includes('Invalid PhonePe credentials');
    return res.status(400).json({
      success: false,
      errorCode: 'INVALID_CREDENTIALS',
      errorMessage: is401
        ? 'PhonePe rejected credentials. Ensure you are using V2 credentials (client_id/client_secret) from PhonePe Dashboard → Developer Settings, NOT the old salt key.'
        : message,
    });
  }

  // Encrypt saltKey at rest
  const encryptedSaltKey = encrypt(saltKey);

  upsertTenant({ instanceId, merchantId, saltKey: encryptedSaltKey, saltIndex, isProduction });

  return res.json({
    success: true,
    accountName: `PhonePe — ${merchantId}`,
  });
});

// DELETE /provision — remove merchant credentials
router.delete('/provision', verifySharedSecret, (req, res) => {
  const instanceId = req.body?.instanceId || req.query?.instanceId;

  if (!instanceId) {
    return res.status(400).json({ success: false, errorMessage: 'instanceId is required.' });
  }

  clearTokenCache(instanceId);
  deleteTenant(instanceId);

  return res.json({ success: true });
});

export default router;
