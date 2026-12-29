import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import pool from '../config/database.config';
import { inTransaction } from './transaction';

function key() {
  const encoded = process.env.MESSAGE_PASSCODE_ENCRYPTION_KEY ?? '';
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== encoded) {
    throw new Error('Invalid MESSAGE_PASSCODE_ENCRYPTION_KEY');
  }
  return bytes;
}

const context = (id: string) => Buffer.from('reactlyve:message-passcode:v1:' + id);

// Senders can recover their codes on the authenticated message detail page.
// Bind each encrypted value to its message, even when two codes are identical.
export function sealPasscode(id: string, value: string | null | undefined) {
  if (!value) return null;
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  cipher.setAAD(context(id));
  return Buffer.concat([nonce, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

export function readPasscode(row: QueryResultRow): string | null {
  if (!row.passcode_encrypted) return row.passcode || null;
  const bytes = Buffer.from(row.passcode, 'base64');
  if (bytes.length <= 28 || bytes.toString('base64') !== row.passcode) throw new Error('Invalid encrypted passcode');
  const decipher = createDecipheriv('aes-256-gcm', key(), bytes.subarray(0, 12));
  decipher.setAAD(context(row.id));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
}

// Refuse to start with an absent or mismatched key instead of mixing keys.
export async function checkPasscodeKey() {
  key();
  const { rows } = await pool.query('SELECT id, passcode, passcode_encrypted FROM messages WHERE passcode_encrypted LIMIT 1');
  if (rows.length) readPasscode(rows[0]);
}

export async function migratePasscodes() {
  // A row lock keeps a concurrent sender edit from being overwritten.
  let count: number;
  do {
    count = await inTransaction(async client => {
      const { rows } = await client.query(
        `SELECT id, passcode FROM messages
         WHERE NOT passcode_encrypted AND passcode IS NOT NULL ORDER BY id LIMIT 100 FOR UPDATE`
      );
      for (const row of rows) {
        const encrypted = sealPasscode(row.id, row.passcode);
        await client.query(
          'UPDATE messages SET passcode = $2, passcode_encrypted = $3 WHERE id = $1',
          [row.id, encrypted, encrypted !== null]
        );
      }
      return rows.length;
    });
  } while (count === 100);
  // Verification always uses the parent message, even for legacy share links.
  await pool.query('UPDATE message_links SET passcode = NULL WHERE passcode IS NOT NULL');
}

export function schedulePasscodeMigration() {
  // Let the previous Render instance drain before rewriting existing codes.
  const run = () => migratePasscodes().catch(() => {
    console.error('Message passcode migration failed. Retrying in one minute.');
    setTimeout(run, 60_000).unref();
  });
  setTimeout(run, 120_000).unref();
}
