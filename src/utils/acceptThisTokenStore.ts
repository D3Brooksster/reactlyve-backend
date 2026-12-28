import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import pool from '../config/database.config';
import { acceptThisSite as site } from './acceptThis';

// Only the signup scope is supported. Never send the key or plaintext to Postgres.
function encryptionKey() {
  const value = process.env.ACCEPTTHIS_TOKEN_ENCRYPTION_KEY || '';
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw new Error('Invalid token key');
  return key;
}

const context = (expires: string | number) => Buffer.from(`v1:${site}:signup:${expires}`);

function seal(token: string, expires: number) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  cipher.setAAD(context(expires));
  return Buffer.concat([iv, cipher.update(token, 'ascii'), cipher.final(), cipher.getAuthTag()]);
}

function open(sealed: Buffer, expires: string) {
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), sealed.subarray(0, 12));
  decipher.setAAD(context(expires));
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString('ascii');
}

const now = 'floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint';
const clearCandidate = 'candidate = NULL, candidate_expires = NULL, candidate_until = NULL, candidate_id = NULL';
const clearPrevious = 'previous = NULL, previous_expires = NULL, previous_until = NULL, check_after = NULL';
const overlap = `previous = active, previous_expires = active_expires,
  previous_until = LEAST(active_expires, ${now} + 86400000)`;

export type Delivery = { token: string; expires: number; stamp: number; rotation: string };

export async function stage({ token, expires, stamp, rotation }: Delivery, deadline: number) {
  // The unique ID insert and the strictly increasing timestamp check are one
  // statement. Older in-flight verifications cannot promote over a newer stage.
  const result = await pool.query(`
    WITH claimed AS (
      INSERT INTO acceptthis_signup_rotations (site, rotation) VALUES ($1, $2)
      ON CONFLICT DO NOTHING RETURNING site
    )
    UPDATE acceptthis_signup_tokens SET last_stamp = $3, candidate_id = $2,
      candidate = $4, candidate_expires = $5, candidate_until = $6
    WHERE site IN (SELECT site FROM claimed) AND last_stamp < $3
      AND active IS NOT NULL AND active_expires > ${now} AND ${now} < $6
    RETURNING active, active_expires`, [site, rotation, stamp, seal(token, expires), expires, deadline]);
  if (!result.rows.length) return false;
  // A misconfigured replica must never replace the shared secret with a
  // candidate encrypted under a different key.
  open(result.rows[0].active, result.rows[0].active_expires);
  return true;
}

export async function promote(rotation: string) {
  const result = await pool.query(`
    UPDATE acceptthis_signup_tokens SET ${overlap},
      active = candidate, active_expires = candidate_expires,
      latest_expiry = GREATEST(latest_expiry, candidate_expires),
      check_after = ${now} + 660000, ${clearCandidate}
    WHERE site = $1 AND candidate_id = $2 AND candidate_until > ${now}
      AND candidate_expires > ${now} AND active_expires > ${now}`, [site, rotation]);
  return result.rowCount === 1;
}

export async function activeCredential() {
  const { rows: [row] } = await pool.query(`
    SELECT active, active_expires, previous, previous_expires, previous_until
    FROM acceptthis_signup_tokens WHERE site = $1 AND active IS NOT NULL
      AND active_expires > ${now}`, [site]);
  if (!row) throw new Error('No active token');
  return {
    encrypted: row.active as Buffer,
    token: open(row.active, row.active_expires),
    previous: () => row.previous && Number(row.previous_until) > Date.now()
      ? open(row.previous, row.previous_expires) : null,
  };
}

export async function restore(rejected: Buffer) {
  // Compare the exact rejected ciphertext, so a concurrent promotion wins.
  await pool.query(`
    UPDATE acceptthis_signup_tokens SET active = previous, active_expires = previous_expires,
      ${clearPrevious}
    WHERE site = $1 AND active = $2 AND previous IS NOT NULL
      AND previous_until > ${now}`, [site, rejected]);
}

export async function seed(token: string, expires: number, verify: () => Promise<boolean>) {
  const { rows: [saved] } = await pool.query(
    'SELECT latest_expiry FROM acceptthis_signup_tokens WHERE site = $1', [site]);
  if (saved && Number(saved.latest_expiry) >= expires) return false;
  const encrypted = seal(token, expires);
  if (!await verify()) throw new Error('Token verification failed');
  // The same bootstrap secret can be present on every instance or an older
  // release. Never reinstall it after a rotation, including after recovery.
  const result = await pool.query(`
    INSERT INTO acceptthis_signup_tokens AS saved (site, active, active_expires, latest_expiry)
    VALUES ($1, $2, $3, $3)
    ON CONFLICT (site) DO UPDATE SET previous = saved.active,
      previous_expires = saved.active_expires,
      previous_until = LEAST(saved.active_expires, ${now} + 86400000),
      active = EXCLUDED.active, active_expires = EXCLUDED.active_expires,
      latest_expiry = EXCLUDED.latest_expiry, check_after = NULL, ${clearCandidate}
    WHERE saved.latest_expiry < EXCLUDED.latest_expiry`, [site, encrypted, expires]);
  return result.rowCount === 1;
}

export async function expireAndClaimCheck() {
  // Expiry is also enforced on every read and promotion. Keep only the
  // non-secret replay history, even if no signups arrive during the overlap.
  await pool.query(`UPDATE acceptthis_signup_tokens SET ${clearCandidate}
    WHERE site = $1 AND candidate_until <= ${now}`, [site]);
  await pool.query(`UPDATE acceptthis_signup_tokens SET ${clearPrevious}
    WHERE site = $1 AND previous_until <= ${now}`, [site]);
  await pool.query(`UPDATE acceptthis_signup_tokens SET active = NULL
    WHERE site = $1 AND active IS NOT NULL AND active_expires <= ${now}`, [site]);
  // After the provider's ten-minute pending lease, detect a lost ACK even
  // with no user traffic. Only one replica probes. Retry outages in 15 minutes.
  const { rows: [row] } = await pool.query(`
    UPDATE acceptthis_signup_tokens SET check_after = ${now} + 900000
    WHERE site = $1 AND check_after <= ${now} AND previous_until > ${now}
    RETURNING active`, [site]);
  return row?.active as Buffer | undefined;
}

export async function checked(encrypted: Buffer) {
  await pool.query(`UPDATE acceptthis_signup_tokens SET check_after = NULL
    WHERE site = $1 AND active = $2`, [site, encrypted]);
}
