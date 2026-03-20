import { Router } from 'express';
import { verifySharedSecret } from '../middleware/verifySharedSecret.js';
import { decrypt } from '../lib/crypto.js';
import { getTenant, createTransaction } from '../db.js';
import { getToken, createOrder } from '../lib/phonepe.js';

const router = Router();

// POST /phonepe/create-order — initiate a PhonePe checkout order
router.post('/phonepe/create-order', verifySharedSecret, async (req, res) => {
  const { instanceId, wixTransactionId, amount, customerName } = req.body;

  // Input validation
  if (!instanceId) {
    return res.status(400).json({ errorCode: 'MISSING_INSTANCE_ID', errorMessage: 'instanceId is required.' });
  }
  if (!wixTransactionId || typeof wixTransactionId !== 'string' || !wixTransactionId.trim()) {
    return res.status(400).json({ errorCode: 'MISSING_TXN_ID', errorMessage: 'wixTransactionId must be a non-empty string.' });
  }
  if (!amount || !Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({ errorCode: 'INVALID_AMOUNT', errorMessage: 'amount must be a positive integer (paise).' });
  }

  // Load tenant credentials
  const tenant = getTenant(instanceId);
  if (!tenant) {
    return res.status(404).json({
      errorCode: 'TENANT_NOT_FOUND',
      errorMessage: `No PhonePe credentials found for instanceId "${instanceId}". Has the merchant connected their account?`,
    });
  }

  try {
    const saltKey = decrypt(tenant.saltKey);
    const token = await getToken(instanceId, {
      merchantId: tenant.merchantId,
      saltKey,
      isProduction: tenant.isProduction,
    });

    const SERVER_URL = process.env.SERVER_URL || 'http://localhost:3000';
    const redirectUrl = `${SERVER_URL}/phonepe/redirect?wixTxnId=${encodeURIComponent(wixTransactionId)}&instanceId=${encodeURIComponent(instanceId)}`;

    const { phonePeOrderId, redirectUrl: phonePeRedirectUrl } = await createOrder(token, tenant.isProduction, {
      wixTxnId: wixTransactionId,
      amount,
      redirectUrl,
    });

    // Persist the transaction as PENDING
    createTransaction({
      wixTxnId: wixTransactionId,
      phonePeOrderId,
      instanceId,
      amount,
    });

    return res.json({ phonePeOrderId, redirectUrl: phonePeRedirectUrl });
  } catch (err) {
    console.error('[createOrder] Error:', err.message);
    return res.status(500).json({
      errorCode: 'ORDER_CREATION_FAILED',
      errorMessage: err.message,
    });
  }
});

export default router;
