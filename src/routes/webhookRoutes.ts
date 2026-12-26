import { isUtf8 } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { v2 as cloudinary } from 'cloudinary';
import { raw, Router, type RequestHandler } from 'express';
import { handleCloudinaryModeration } from '../controllers/cloudinaryWebhookController';

const router = Router();
const MAX_AGE_SECONDS = 2 * 60 * 60; // Cloudinary's recommended webhook retry window
const CLOCK_SKEW_SECONDS = 60;

const verifyCloudinary: RequestHandler = (req, res, next) => {
  const secret = process.env.CLOUDINARY_WEBHOOK_SECRET ?? process.env.CLOUDINARY_API_SECRET;
  if (!secret) {
    res.status(503).json({ error: 'Webhook verification unavailable' });
    return;
  }

  const signature = req.get('X-Cld-Signature') ?? '';
  const timestampHeader = req.get('X-Cld-Timestamp') ?? '';
  const timestamp = Number(timestampHeader);
  const age = Math.floor(Date.now() / 1000) - timestamp;
  if (!Buffer.isBuffer(req.body) || !req.body.length || !isUtf8(req.body) ||
      !/^\d{10}$/.test(timestampHeader) || age < -CLOCK_SKEW_SECONDS || age > MAX_AGE_SECONDS ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(signature)) {
    res.status(401).json({ error: 'Invalid webhook signature' });
    return;
  }

  const body = req.body.toString('utf8');
  // Support both Cloudinary signature formats without changing the shared uploader config.
  const expected = cloudinary.utils.webhook_signature(body, timestamp, {
    api_secret: secret,
    signature_algorithm: signature.length === 64 ? 'sha256' : 'sha1',
  });
  if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) {
    res.status(401).json({ error: 'Invalid webhook signature' });
    return;
  }

  try {
    req.body = JSON.parse(body);
  } catch {
    res.status(400).json({ error: 'Invalid webhook payload' });
    return;
  }
  next();
};

router.post('/cloudinary', raw({ type: 'application/json', inflate: false }), verifyCloudinary, handleCloudinaryModeration);

export default router;

