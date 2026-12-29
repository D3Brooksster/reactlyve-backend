/** @jest-environment ./scripts/postgres-test-environment.cjs */
declare const PGlite: typeof import('@electric-sql/pglite').PGlite;
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { checkPasscodeKey, migratePasscodes, readPasscode, sealPasscode } from './messagePasscodes';
import { updateMessage } from '../controllers/messageController';

jest.mock('../config/database.config', () => ({
  __esModule: true, default: { connect: jest.fn(), query: jest.fn() }, query: jest.fn(),
}));

jest.setTimeout(60_000);
const db = new PGlite();
const id = '2de8e172-3297-46fb-b813-470628fc73b8';
const sender = '38de1e4b-c5a0-4397-8f16-cab0e550a797';
const originalEnv = process.env;

beforeAll(async () => {
  const run = (sql: string, params?: unknown[]) => db.query(sql, params);
  (pool.query as jest.Mock).mockImplementation(run);
  (pool.connect as jest.Mock).mockResolvedValue({ query: run, release: jest.fn() });
  (query as jest.Mock).mockImplementation(run);
  await db.exec(`
    CREATE TABLE messages (
      id uuid PRIMARY KEY, senderid uuid, passcode text, reaction_length integer,
      createdat timestamptz DEFAULT now(), updatedat timestamptz DEFAULT now()
    );
    CREATE TABLE message_links (message_id uuid, passcode text);
  `);
  const sql = readFileSync(join(__dirname, '../../migrations/202612291215_message_passcodes.sql'), 'utf8');
  await db.exec(sql);
  await db.exec(sql);
});

beforeEach(async () => {
  process.env = { ...originalEnv, MESSAGE_PASSCODE_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') };
  await db.exec('TRUNCATE messages, message_links');
  await db.query('INSERT INTO messages (id, senderid, passcode) VALUES ($1, $2, $3)', [id, sender, '旧 code']);
  await db.query('INSERT INTO message_links VALUES ($1, $2), ($1, $2)', [id, '旧 code']);
});

afterAll(async () => {
  process.env = originalEnv;
  await db.close();
});

const stored = async () => (await db.query('SELECT * FROM messages')).rows[0] as Record<string, unknown>;

it('migrates legacy codes exactly once and removes duplicate link copies', async () => {
  expect(readPasscode(await stored())).toBe('旧 code');
  await migratePasscodes();
  const row = await stored();
  expect(row.passcode_encrypted).toBe(true);
  expect(row.passcode).not.toBe('旧 code');
  expect(readPasscode(row)).toBe('旧 code');
  expect((await db.query('SELECT passcode FROM message_links')).rows).toEqual([{ passcode: null }, { passcode: null }]);
  await migratePasscodes();
  expect(await stored()).toEqual(row);
  await checkPasscodeKey();
  process.env.MESSAGE_PASSCODE_ENCRYPTION_KEY = Buffer.alloc(32, 2).toString('base64');
  await expect(checkPasscodeKey()).rejects.toThrow();
});

it('rejects a changed ciphertext or a code from a different message', () => {
  const passcode = sealPasscode(id, 'a code')!;
  expect(sealPasscode(id, 'a code')).not.toBe(passcode);
  const bytes = Buffer.from(passcode, 'base64');
  bytes[12] ^= 1;
  expect(() => readPasscode({ id, passcode_encrypted: true, passcode: bytes.toString('base64') })).toThrow();
  expect(() => readPasscode({ id: sender, passcode_encrypted: true, passcode })).toThrow();
});

it('keeps editing and removal owner-only and never restores a link copy', async () => {
  await migratePasscodes();
  const edit = async (body: object, owner = sender) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await updateMessage({ params: { id }, user: { id: owner }, body } as unknown as Request, res as unknown as Response);
    return res;
  };
  expect((await edit({ passcode: 'new' }, id)).status).toHaveBeenCalledWith(403);
  expect((await edit({ passcode: ['new'] })).status).toHaveBeenCalledWith(400);
  expect(readPasscode(await stored())).toBe('旧 code');
  const result = await edit({ passcode: 'new code' });
  expect(result.json).toHaveBeenCalledWith(expect.objectContaining({ passcode: 'new code' }));
  expect((await stored()).passcode).not.toBe('new code');
  await edit({ reaction_length: 15 });
  expect(readPasscode(await stored())).toBe('new code');
  expect((await db.query('SELECT * FROM message_links WHERE passcode IS NOT NULL')).rows).toHaveLength(0);
  await edit({ passcode: null });
  expect(await stored()).toMatchObject({ passcode: null, passcode_encrypted: false });
});
