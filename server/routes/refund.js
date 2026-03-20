import { Router } from 'express';
import { verifySharedSecret } from '../middleware/verifySharedSecret.js';
import { decrypt } from '../lib/crypto.js';
import { getTenant, getTransaction, updateTransactionStatus } from '../db.js';
import { getToken, initiateRefund } from '../lib/phonepe.js';

const router = Router();

// POST /phonepe/refund — initiate a refund for a completed transaction
router.post('/phonepe/refund', verifySharedSecret, async (req, res) => {
  const { instanceId, wixTransactionId, amount } = req.body;

  if (!instanceId || !wixTransactionId || !amount) {
    return res.status(400).json({
      errorCode: 'MISSING_FIELDS',
      errorMessage: 'instanceId, wixTransactionId, and amount are required.',
    });
  }

  if (!Number.isInteger(amount) || amount <= 0) {
    return res.status(400).json({
      errorCode: 'INVALID_AMOUNT',
      errorMessage: 'amount must be a positive integer (paise).',
    });
  }

  const tenant = getTenant(instanceId);
  if (!tenant) {
    return res.status(404).json({
      errorCode: 'TENANT_NOT_FOUND',
      errorMessage: `No PhonePe credentials found for instanceId "${instanceId}".`,
    });
  }

  // Look up the original transaction to get the PhonePe order ID
  const txn = getTransaction(wixTransactionId);
  if (!txn || !txn.phonePeOrderId) {
    return res.status(404).json({
      errorCode: 'TRANSACTION_NOT_FOUND',
      errorMessage: `Transaction "${wixTransactionId}" not found or missing PhonePe order ID.`,
    });
  }

  try {
    const saltKey = decrypt(tenant.saltKey);
    const token = await getToken(instanceId, {
      merchantId: tenant.merchantId,
      saltKey,
      isProduction: tenant.isProduction,
    });

    const { refundId } = await initiateRefund(token, tenant.isProduction, {
      phonePeOrderId: txn.phonePeOrderId,
      wixTxnId: wixTransactionId,
      amount,
    });

    updateTransactionStatus(wixTransactionId, 'REFUNDED');

    return res.json({ pluginRefundId: refundId });
  } catch (err) {
    console.error('[refund] Error:', err.message);
    return res.status(500).json({
      errorCode: 'REFUND_FAILED',
      errorMessage: err.message,
    });
  }
});

export default router;
