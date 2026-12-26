import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { initReaction, verifyMessagePasscode } from './messageController';

jest.mock('../config/database.config', () => ({
  __esModule: true, default: { connect: jest.fn() }, query: jest.fn()
}));

const read = query as jest.Mock;
const tx = jest.fn();
const message = { id: 'message', passcode: 'pin', onetime: true, viewed: false, createdat: new Date() };
const request = (ip: string, passcode = 'wrong', id = 'link') => ({
  ip, params: { id, messageId: message.id }, body: { linkId: id, sessionid: 'session', passcode }
} as unknown as Request);
const response = () => ({
  status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn()
} as unknown as Response);

beforeEach(() => {
  jest.resetAllMocks();
  jest.useFakeTimers();
  read.mockResolvedValue({ rows: [message] });
  (pool.connect as jest.Mock).mockResolvedValue({ query: tx, release: jest.fn() });
  tx.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM messages')) return { rows: [message] };
    if (sql.includes('FROM message_links')) return { rows: [{ onetime: true, viewed: false }] };
    return { rows: [] };
  });
});

afterEach(() => { jest.useRealTimers(); });

function expectLimited(res: Response, seconds: number) {
  expect(res.status).toHaveBeenLastCalledWith(429);
  expect(res.setHeader).toHaveBeenLastCalledWith('Retry-After', seconds);
  expect(res.json).toHaveBeenLastCalledWith({
    error: expect.any(String), verified: false, retryAfterSeconds: seconds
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
  jest.advanceTimersByTime(4_500);
  await verifyMessagePasscode(request(client, 'pin'), res);
  expectLimited(res, 11);
  await initReaction(request(client, 'pin'), res);
  expectLimited(res, 11);
  expect(tx.mock.calls.some(([sql]) => /INSERT INTO|UPDATE message_links|UPDATE users/.test(sql))).toBe(false);
  jest.advanceTimersByTime(10_500);
  await verifyMessagePasscode(request(client), res);
  expectLimited(res, 30);
  jest.advanceTimersByTime(30_000);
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
  tx.mockImplementation(async (sql: string) => ({ rows: sql.includes('FROM messages') ? [target] : [{}] }));
  const req = request('198.51.100.10');
  req.params.messageId = target.id;
  await initReaction(req, res);
  expectLimited(res, 15);
  await verifyMessagePasscode(request('198.51.100.11', 'pin'), res);
  expectLimited(res, 15);
  jest.advanceTimersByTime(15 * 60_000);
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
    jest.advanceTimersByTime(seconds * 1000);
  }
});
