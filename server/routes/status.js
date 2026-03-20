import { Router } from 'express';
import { verifySharedSecret } from '../middleware/verifySharedSecret.js';
import { decrypt } from '../lib/crypto.js';
import { getTenant, getTransaction } from '../db.js';
import { getToken, getOrderStatus } from '../lib/phonepe.js';

const router = Router();

// GET /phonepe/status — check the current state of a PhonePe order
// Called by Wix http-functions.js (get_phonepecallback) before calling submitEvent()
router.get('/phonepe/status', verifySharedSecret, async (req, res) => {
  const { instanceId, wixTransactionId } = req.query;

  if (!instanceId || !wixTransactionId) {
    return res.status(400).json({
      errorCode: 'MISSING_PARAMS',
      errorMessage: 'instanceId and wixTransactionId are required query parameters.',
    });
  }

  const tenant = getTenant(instanceId);
  if (!tenant) {
    return res.status(404).json({
      errorCode: 'TENANT_NOT_FOUND',
      errorMessage: `No PhonePe credentials found for instanceId "${instanceId}".`,
    });
  }

  try {
    const saltKey = decrypt(tenant.saltKey);
    const token = await getToken(instanceId, {
      merchantId: tenant.merchantId,
      saltKey,
      isProduction: tenant.isProduction,
    });

    // wixTransactionId was used as merchantOrderId when creating the order
    const { state, phonePeOrderId } = await getOrderStatus(token, tenant.isProduction, wixTransactionId);

    return res.json({ state, phonePeOrderId });
  } catch (err) {
    console.error('[status] Error:', err.message);
    return res.status(500).json({
      errorCode: 'STATUS_CHECK_FAILED',
      errorMessage: err.message,
    });
  }
});

export default router;
