import { createPublicKey, verify } from 'node:crypto';
import { raw, type Express } from 'express';
import { acceptThisSite as site } from './acceptThis';
import * as store from './acceptThisTokenStore';

export const ACCEPTTHIS_SIGNUP_URL = `https://api.acceptthis.co.uk/v1/signup/${site}`;
const receiver = '/.well-known/acceptthis/tokens';
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const tokenPattern = /^[a-f0-9]{64}$/;
const lifetime = 90 * 86_400_000;
type SignupRequest = { method: 'GET' | 'POST'; body?: string; signal?: AbortSignal };

function send(token: string, { method, body, signal }: SignupRequest) {
  const timeout = AbortSignal.timeout(5000);
  return fetch(ACCEPTTHIS_SIGNUP_URL, {
    method, body, credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
}

async function probe(token: string) {
  const response = await send(token, { method: 'GET' });
  await response.body?.cancel();
  return response.status;
}

// No per-instance credential cache. Only a definitive authentication rejection
// permits repeating a POST. Delivery failures may already have saved consent.
export async function requestAcceptThisSignup(options: SignupRequest): Promise<Response> {
  try {
    const active = await store.activeCredential();
    const response = await send(active.token, options);
    if (response.status !== 401) return response;
    const current = await store.activeCredential();
    const changed = !active.encrypted.equals(current.encrypted);
    const retryToken = changed ? current.token : current.previous();
    if (!retryToken) return response;
    await response.body?.cancel();
    const retry = await send(retryToken, options);
    if (retry.ok && !changed) {
      try {
        // During the 204 round trip AcceptThis permits a candidate GET but
        // refuses POST. Only restore on definitive invalidation of that token.
        if (options.method === 'GET' || await probe(active.token) === 401) {
          await store.restore(active.encrypted);
        }
      } catch {
        // Preserve the successful result. The scheduled GET can recover later.
      }
    }
    return retry;
  } catch {
    throw new Error('AcceptThis signup is unavailable');
  }
}

function validDelivery(value: unknown, now: number): value is store.Delivery {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  return message.type === 'acceptthis.token' && message.site === site && message.scope === 'signup' &&
    typeof message.rotation === 'string' && uuid.test(message.rotation) &&
    typeof message.token === 'string' && tokenPattern.test(message.token) &&
    typeof message.stamp === 'number' && Number.isSafeInteger(message.stamp) &&
    Math.abs(now - message.stamp) <= 300_000 &&
    typeof message.expires === 'number' && Number.isSafeInteger(message.expires) && message.expires > now &&
    message.expires <= message.stamp + lifetime;
}

async function deliver(bytes: Buffer, signature: string, deadline: number) {
  let message: unknown;
  try {
    const jwk = JSON.parse(process.env.ACCEPTTHIS_ROTATION_PUBLIC_JWK!);
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || jwk.d !== undefined) return 503;
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    const signed = Buffer.from(signature, 'base64');
    if (signed.length !== 64 || signed.toString('base64') !== signature ||
        !verify('sha256', bytes, { key, dsaEncoding: 'ieee-p1363' }, signed)) return 401;
  } catch {
    return 503;
  }
  try {
    message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return 400;
  }
  if (!validDelivery(message, Date.now())) return 400;
  if (!await store.stage(message, deadline)) return 409;
  if (Date.now() >= deadline) return 503;
  if (await probe(message.token) !== 200) return 502;
  if (Date.now() >= deadline) return 503;
  return await store.promote(message.rotation) ? 204 : 409;
}

export function registerAcceptThisReceiver(app: Express) {
  const read = raw({ type: 'application/json', inflate: false, limit: 2048 });
  app.use(receiver, (req, res) => {
    res.set('Cache-Control', 'no-store');
    // Leave a margin for both network hops inside AcceptThis's 12s deadline.
    const deadline = Date.now() + 9500;
    const timer = setTimeout(() => reply(503), 9500);
    function reply(status: number) {
      clearTimeout(timer);
      if (!res.writableEnded && !res.destroyed) res.status(status).end();
    }
    if (!req.secure || req.originalUrl !== receiver) return reply(404);
    if (req.method !== 'POST') return reply(405);
    if (!req.is('application/json')) return reply(415);
    if (!process.env.ACCEPTTHIS_ROTATION_PUBLIC_JWK || !process.env.ACCEPTTHIS_TOKEN_ENCRYPTION_KEY) {
      return reply(503);
    }
    const signature = req.get('AcceptThis-Signature');
    if (!signature || signature.length !== 88) return reply(401);
    // Handle parser errors locally. Some parser errors carry raw input.
    read(req, res, error => {
      if (error) return reply(error.status === 413 ? 413 : error.status === 415 ? 415 : 400);
      if (res.writableEnded || res.destroyed || !Buffer.isBuffer(req.body)) return reply(400);
      deliver(req.body, signature, deadline).then(reply, () => reply(503));
    });
  });
}

export async function bootstrapAcceptThisToken() {
  const token = process.env.ACCEPTTHIS_SIGNUP_TOKEN;
  if (!token) return;
  const rawExpiry = process.env.ACCEPTTHIS_SIGNUP_TOKEN_EXPIRES_AT || '';
  const expires = /^\d{13}$/.test(rawExpiry) ? Number(rawExpiry) : Date.parse(rawExpiry);
  const now = Date.now();
  if (expires <= now) return; // A stale bootstrap must never override a rotation.
  if (!tokenPattern.test(token) || !Number.isSafeInteger(expires) || expires > now + lifetime + 300_000) {
    throw new Error('Invalid signup credential configuration');
  }
  if (await store.seed(token, expires, async () => await probe(token) === 200)) {
    console.info('AcceptThis signup token verified and installed.');
  }
}

export async function maintainAcceptThisTokens() {
  const active = await store.expireAndClaimCheck();
  if (!active) return;
  const response = await requestAcceptThisSignup({ method: 'GET' });
  await response.body?.cancel();
  if (response.status === 200) await store.checked(active);
}

export function startAcceptThisTokenMaintenance() {
  if (!process.env.ACCEPTTHIS_TOKEN_ENCRYPTION_KEY && !process.env.ACCEPTTHIS_SIGNUP_TOKEN) return;
  void bootstrapAcceptThisToken().catch(() => console.error('Could not install AcceptThis signup token.'));
  const run = () => maintainAcceptThisTokens().catch(() => console.error('AcceptThis token maintenance failed.'));
  void run();
  setInterval(run, 60_000).unref();
}
