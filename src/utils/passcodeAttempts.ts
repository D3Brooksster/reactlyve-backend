import { createHmac } from 'node:crypto';
import type { Request } from 'express';
import type { PoolClient } from 'pg';
import pool from '../config/database.config';

// Use the reaction transaction when one exists so failed attempts commit
// without redeeming a link. A standalone check uses one atomic statement.
export async function checkMessagePasscode(
  req: Request, messageId: string, expected: string | null, db: Pick<PoolClient, 'query'> = pool
) {
  const invalid = { status: 403, body: { error: 'Invalid passcode', verified: false } };
  if (!expected) return invalid;

  const key = process.env.JWT_SECRET;
  if (!key) throw new Error('Missing passcode throttling key');
  const client = createHmac('sha256', key).update('passcode-client\0').update(req.ip || 'unknown').digest('hex');
  const failed = expected !== req.body?.passcode;
  const { rows: [{ delay }] } = await db.query<{ delay: number }>(
    'SELECT passcode_attempt_delay($1, $2, $3) AS delay', [client, 'message:' + messageId, failed]
  );
  if (delay > 0) {
    return {
      status: 429,
      body: { error: 'Too many passcode attempts. Please try again later.', verified: false, retryAfterSeconds: delay }
    };
  }
  return failed ? invalid : null;
}
