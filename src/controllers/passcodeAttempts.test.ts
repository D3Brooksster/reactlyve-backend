/** @jest-environment ./scripts/postgres-test-environment.cjs */
declare const PGlite: typeof import('@electric-sql/pglite').PGlite;
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { initReaction, verifyMessagePasscode } from './messageController';
import { checkMessagePasscode } from '../utils/passcodeAttempts';

jest.mock('../config/database.config', () => ({
  __esModule: true, default: { connect: jest.fn(), query: jest.fn() }, query: jest.fn()
}));

jest.setTimeout(60_000);
const db = new PGlite();
const originalEnv = process.env;
const read = query as jest.Mock;
const tx = jest.fn();
const message = { id: 'message', passcode: 'pin', onetime: true, viewed: false, createdat: new Date() };
const request = (ip: string, passcode = 'wrong', id = 'link') => ({
  ip, params: { id, messageId: message.id }, body: { linkId: id, sessionid: 'session', passcode }
} as unknown as Request);
const response = () => ({
  status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn()
} as unknown as Response);

beforeAll(async () => {
  process.env = { ...originalEnv, JWT_SECRET: 'test-only-passcode-key' };
  const sql = readFileSync(join(__dirname, '../../migrations/202612291200_passcode_attempts.sql'), 'utf8');
  await db.exec(sql);
  await db.exec(sql);
});

afterAll(async () => {
  process.env = originalEnv;
  await db.close();
});

beforeEach(async () => {
  jest.resetAllMocks();
  await db.exec('TRUNCATE passcode_attempts');
  read.mockResolvedValue({ rows: [message] });
  (pool.query as jest.Mock).mockImplementation((sql: string, args: unknown[]) => db.query(sql, args));
  (pool.connect as jest.Mock).mockResolvedValue({ query: tx, release: jest.fn() });
  tx.mockImplementation(async (sql: string, args: unknown[]) => {
    if (sql.includes('FROM messages')) return { rows: [message] };
    if (sql.includes('FROM message_links')) return { rows: [{ onetime: true, viewed: false }] };
    return db.query(sql, args);
  });
});

async function advance(seconds: number) {
  await db.query(`UPDATE passcode_attempts
    SET retry_at = retry_at - $1 * interval '1 second', expires_at = expires_at - $1 * interval '1 second'`,
    [seconds]);
}

function expectLimited(res: Response, seconds: number, countingDown = false) {
  expect(res.status).toHaveBeenLastCalledWith(429);
  const headers = (res.setHeader as jest.Mock).mock.calls;
  const retry = headers[headers.length - 1]?.[1];
  if (countingDown) {
    // The database uses its own clock, including time spent on the next call.
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(seconds);
  } else {
    expect(retry).toBe(seconds);
  }
  expect(res.setHeader).toHaveBeenLastCalledWith('Retry-After', retry);
  expect(res.json).toHaveBeenLastCalledWith({
    error: expect.any(String), verified: false, retryAfterSeconds: retry
  });
}

it('counts client failures across messages and both routes without spending a one-time link', async () => {
  const res = response();
  const client = '192.0.2.1';
  for (let i = 0; i < 4; i++) {
    read.mockResolvedValueOnce({ rows: [{ ...message, id: 'other-' + i }] });
    await verifyMessagePasscode(request(client), res);
    expect(res.status).toHaveBeenLastCalledWith(403);
  }
  await initReaction(request(client), res);
  expectLimited(res, 15);
  await advance(4.5);
  await verifyMessagePasscode(request(client, 'pin'), res);
  expectLimited(res, 11, true);
  await initReaction(request(client, 'pin'), res);
  expectLimited(res, 11, true);
  expect(tx).toHaveBeenLastCalledWith('COMMIT');
  expect(tx.mock.calls.some(([sql]) => /INSERT INTO|UPDATE message_links|UPDATE users/.test(sql))).toBe(false);
  await advance(10.5);
  await verifyMessagePasscode(request(client), res);
  expectLimited(res, 30);
  await advance(30);
  await verifyMessagePasscode(request(client, 'pin'), res);
  expect(res.status).toHaveBeenLastCalledWith(200);
});

it('shares a message budget across recipients, link aliases and reaction initialisation', async () => {
  const res = response();
  const target = { ...message, id: 'shared' };
  read.mockResolvedValue({ rows: [target] });
  for (let i = 1; i <= 9; i++) {
    await verifyMessagePasscode(request('198.51.100.' + i, 'wrong', 'link-' + i), res);
    expect(res.status).toHaveBeenLastCalledWith(403);
  }
  tx.mockImplementation(async (sql: string, args: unknown[]) => {
    if (sql.includes('FROM messages')) return { rows: [target] };
    if (sql.includes('FROM message_links')) return { rows: [{ onetime: true, viewed: false }] };
    return db.query(sql, args);
  });
  const req = request('198.51.100.10');
  req.params.messageId = target.id;
  await initReaction(req, res);
  expectLimited(res, 15);
  await verifyMessagePasscode(request('198.51.100.11', 'pin'), res);
  expectLimited(res, 15, true);
  await advance(15 * 60);
  await verifyMessagePasscode(request('198.51.100.11'), res);
  expect(res.status).toHaveBeenLastCalledWith(403);
});

it('ignores valid passcodes and caps successive delays at five minutes', async () => {
  read.mockResolvedValue({ rows: [{ ...message, id: 'cap' }] });
  const res = response();
  const client = '203.0.113.1';
  for (let i = 0; i < 10; i++) {
    await verifyMessagePasscode(request(client, 'pin'), res);
    expect(res.status).toHaveBeenLastCalledWith(200);
  }
  for (let i = 0; i < 4; i++) await verifyMessagePasscode(request(client), res);
  for (const seconds of [15, 30, 60, 120, 240, 300, 300]) {
    await verifyMessagePasscode(request(client), res);
    expectLimited(res, seconds);
    await advance(seconds);
  }
});

it('shares counters with a fresh module instance and never sends the IP or code to the store', async () => {
  const req = request('192.0.2.72', 'private-attempt');
  for (let i = 0; i < 4; i++) {
    expect((await checkMessagePasscode(req, message.id, 'pin'))?.status).toBe(403);
  }
  await jest.isolateModulesAsync(async () => {
    const fresh = await import('../utils/passcodeAttempts');
    expect((await fresh.checkMessagePasscode(req, 'other', 'pin', pool))?.status).toBe(429);
  });
  expect(pool.query).toHaveBeenLastCalledWith(expect.any(String), [
    expect.stringMatching(/^[a-f0-9]{64}$/), 'message:other', true
  ]);
  expect(await checkMessagePasscode(request('192.0.2.99', 'pin'), 'unrelated', 'pin')).toBeNull();
});

it('fails closed for a valid code when the shared store is unavailable', async () => {
  (pool.query as jest.Mock).mockRejectedValueOnce(new Error('offline'));
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const res = response();
    await verifyMessagePasscode(request('192.0.2.80', 'pin'), res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Failed to verify passcode' });
  } finally {
    log.mockRestore();
  }
});
