/** @jest-environment ./scripts/postgres-test-environment.cjs */
declare const PGlite: typeof import('@electric-sql/pglite').PGlite;
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import express from 'express';
import { acceptThisSite as site } from './acceptThis';
import {
  bootstrapAcceptThisToken, maintainAcceptThisTokens, registerAcceptThisReceiver,
  requestAcceptThisSignup, ACCEPTTHIS_SIGNUP_URL,
} from './acceptThisTokens';
import * as store from './acceptThisTokenStore';

jest.mock('../config/database.config', () => ({ query: (...args: [string, unknown[]]) => mockQuery(...args) }));
jest.setTimeout(30_000);
const db = new PGlite();
// Exercise the production migration and SQL in an isolated PostgreSQL instance.
// Convert bytea and row counts to the node-postgres representation.
const mockQuery = jest.fn(async (text: string, params: unknown[]) => {
  const { rows, affectedRows } = await db.query<Record<string, unknown>>(text, params);
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (ArrayBuffer.isView(value)) row[key] = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    }
  }
  return { rows, rowCount: affectedRows };
});

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const initial = randomBytes(32).toString('hex');
const originalEnv = process.env;
const realFetch = global.fetch;
const api = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const body = (stamp = Date.now()) => ({
  type: 'acceptthis.token', site, scope: 'signup', rotation: randomUUID(),
  stamp, expires: stamp + 90 * 86_400_000, token: randomBytes(32).toString('hex'),
});
let server: Server;
let url: string;
let firstExpiry: number;
const status = (code: number) => new Response(null, { status: code });

async function deliver(data: unknown, overrides: Record<string, string> = {}, alter = '') {
  // Whitespace is signed too. Re-serializing the JSON would invalidate it.
  const json = JSON.stringify(data, null, 2);
  const signature = sign('sha256', Buffer.from(json), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const response = await realFetch(url, {
    method: 'POST', body: json + alter, redirect: 'error', headers: {
      'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json; charset=utf-8',
      'AcceptThis-Signature': signature.toString('base64'), ...overrides,
    },
  });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.text()).toBe('');
  return response.status;
}

beforeAll(async () => {
  const migration = readFileSync(join(__dirname, '../../migrations/202612281200_acceptthis_tokens.sql'), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
  const app = express();
  app.set('trust proxy', 2);
  registerAcceptThisReceiver(app);
  app.use(express.json());
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/acceptthis/tokens`;
}, 90_000);

beforeEach(async () => {
  await db.exec('TRUNCATE acceptthis_signup_tokens, acceptthis_signup_rotations');
  firstExpiry = Date.now() + 3600_000;
  process.env = {
    ...originalEnv,
    ACCEPTTHIS_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    ACCEPTTHIS_SIGNUP_TOKEN: initial,
    ACCEPTTHIS_SIGNUP_TOKEN_EXPIRES_AT: new Date(firstExpiry).toISOString(),
    ACCEPTTHIS_ROTATION_PUBLIC_JWK: JSON.stringify(publicKey.export({ format: 'jwk' })),
  };
  global.fetch = api.mockReset().mockImplementation(async () => status(200));
  await bootstrapAcceptThisToken();
  api.mockClear();
  mockQuery.mockClear();
});

afterAll(async () => {
  process.env = originalEnv;
  global.fetch = realFetch;
  server?.close();
  await db.close();
});

test('verifies the signed bytes before parsing or storing anything', async () => {
  const candidate = body();
  expect(await deliver(candidate, {}, ' ')).toBe(401);
  expect(await deliver(candidate, { 'AcceptThis-Signature': '' })).toBe(401);
  expect(await deliver(candidate, { 'X-Forwarded-Proto': 'http' })).toBe(404);
  expect(await deliver(candidate, { 'Content-Type': 'text/plain' })).toBe(415);
  expect(await deliver(candidate, { 'Content-Encoding': 'gzip' })).toBe(415);
  expect(await deliver({ ...candidate, extra: 'a'.repeat(2048) })).toBe(413);
  for (const patch of [
    { type: 'acceptthis.totals' }, { site: randomUUID() }, { scope: 'report' },
    { rotation: 'invalid' }, { token: 'invalid' }, { stamp: Date.now() - 301000 },
    { stamp: Date.now() + 330000 }, { expires: Date.now() }, { expires: candidate.expires + 1 },
  ]) expect(await deliver({ ...candidate, ...patch })).toBe(400);
  delete process.env.ACCEPTTHIS_ROTATION_PUBLIC_JWK;
  expect(await deliver(candidate)).toBe(503);
  expect(mockQuery).not.toHaveBeenCalled();
  expect(api).not.toHaveBeenCalled();
});

test('authenticates with the staged secret, promotes once and rejects replays across restarts', async () => {
  const candidate = body();
  api.mockImplementationOnce(async () => {
    expect((await store.activeCredential()).token).toBe(initial);
    return status(200);
  });
  expect(await deliver(candidate)).toBe(204);
  expect(api).toHaveBeenCalledWith(ACCEPTTHIS_SIGNUP_URL, expect.objectContaining({
    method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error',
    headers: { Authorization: 'Bearer ' + candidate.token },
  }));
  await bootstrapAcceptThisToken();
  expect(await deliver(candidate)).toBe(409);
  expect(await deliver({ ...candidate, stamp: candidate.stamp + 1 })).toBe(409);
  expect(await deliver(body(candidate.stamp))).toBe(409);
  expect(await deliver(body(candidate.stamp - 1))).toBe(409);
  expect(api).toHaveBeenCalledTimes(1);
  const active = await store.activeCredential();
  expect(active.token).toBe(candidate.token);
  expect(active.previous()).toBe(initial);
  const { rows } = await db.query<{ previous_until: string }>('SELECT previous_until FROM acceptthis_signup_tokens');
  expect(Number(rows[0].previous_until)).toBe(firstExpiry);
  expect(JSON.stringify(mockQuery.mock.calls)).not.toContain(candidate.token);
  process.env.ACCEPTTHIS_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  await expect(requestAcceptThisSignup({ method: 'GET' })).rejects.toThrow('unavailable');
  expect(await deliver(body(candidate.stamp + 2))).toBe(503);
  expect(api).toHaveBeenCalledTimes(1);
});

test('failed verification, storage and network errors keep the original and consume the stamp', async () => {
  const stamp = Date.now();
  const candidate = body(stamp);
  api.mockResolvedValueOnce(status(401));
  expect(await deliver(candidate)).toBe(502);
  expect(await deliver(candidate)).toBe(409);
  api.mockRejectedValueOnce(new Error(candidate.token));
  expect(await deliver(body(stamp + 1))).toBe(503);
  mockQuery.mockRejectedValueOnce(new Error(candidate.token));
  expect(await deliver(body(stamp + 2))).toBe(503);
  expect((await store.activeCredential()).token).toBe(initial);
  await db.exec('UPDATE acceptthis_signup_tokens SET candidate_until = 0');
  await store.expireAndClaimCheck();
  const { rows } = await db.query('SELECT candidate FROM acceptthis_signup_tokens');
  expect(rows).toEqual([{ candidate: null }]);
  expect(await deliver(body(stamp + 1))).toBe(409);
});

test('only the latest in-flight rotation can complete', async () => {
  const older = body();
  const newer = body(older.stamp + 1);
  api.mockImplementationOnce(async () => {
    expect(await deliver(newer)).toBe(204);
    return status(200);
  });
  expect(await deliver(older)).toBe(409);
  expect((await store.activeCredential()).token).toBe(newer.token);
});

test('a lost acknowledgment retries once on 401 and restores only after success, preserving the watermark', async () => {
  const candidate = body();
  expect(await deliver(candidate)).toBe(204);
  api.mockClear().mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(503));
  expect((await requestAcceptThisSignup({ method: 'GET' })).status).toBe(503);
  expect((await store.activeCredential()).token).toBe(candidate.token);
  api.mockClear().mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(200));
  expect((await requestAcceptThisSignup({ method: 'GET' })).status).toBe(200);
  expect(api.mock.calls.map(([, options]) => options?.headers)).toEqual([
    { Authorization: 'Bearer ' + candidate.token }, { Authorization: 'Bearer ' + initial },
  ]);
  expect((await store.activeCredential()).token).toBe(initial);
  expect(await deliver(body(candidate.stamp))).toBe(409);
});

test('no duplicate POST on a timeout, no rollback on a pre-acknowledgment POST rejection or expired overlap', async () => {
  const candidate = body();
  expect(await deliver(candidate)).toBe(204);
  api.mockClear().mockRejectedValueOnce(new Error('timeout'));
  const post = { method: 'POST', body: '{}' } as const;
  await expect(requestAcceptThisSignup(post)).rejects.toThrow('unavailable');
  expect(api).toHaveBeenCalledTimes(1);
  api.mockClear().mockResolvedValueOnce(status(401)).mockResolvedValueOnce(status(201));
  expect((await requestAcceptThisSignup(post)).status).toBe(201);
  expect(api.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'POST', 'GET']);
  expect((await store.activeCredential()).token).toBe(candidate.token);
  await db.exec('UPDATE acceptthis_signup_tokens SET previous_until = 0');
  api.mockClear().mockResolvedValueOnce(status(401));
  expect((await requestAcceptThisSignup(post)).status).toBe(401);
  expect(api).toHaveBeenCalledTimes(1);
  await store.expireAndClaimCheck();
  expect((await store.activeCredential()).previous()).toBeNull();
});

test('an idle site recovers a lost acknowledgment once across maintenance workers', async () => {
  expect(await deliver(body())).toBe(204);
  await db.exec('UPDATE acceptthis_signup_tokens SET check_after = 0');
  api.mockClear().mockResolvedValueOnce(status(401));
  await Promise.all([maintainAcceptThisTokens(), maintainAcceptThisTokens()]);
  expect(api).toHaveBeenCalledTimes(2);
  expect((await store.activeCredential()).token).toBe(initial);
});

test('verified manual replacement is shared and the next automatic overlap lasts at most 24 hours', async () => {
  const manual = randomBytes(32).toString('hex');
  process.env.ACCEPTTHIS_SIGNUP_TOKEN = manual;
  process.env.ACCEPTTHIS_SIGNUP_TOKEN_EXPIRES_AT = String(Date.now() + 7 * 86_400_000);
  api.mockResolvedValueOnce(status(403));
  await expect(bootstrapAcceptThisToken()).rejects.toThrow();
  expect((await store.activeCredential()).token).toBe(initial);
  await bootstrapAcceptThisToken();
  expect((await store.activeCredential()).token).toBe(manual);
  const start = Date.now();
  expect(await deliver(body())).toBe(204);
  expect((await store.activeCredential()).previous()).toBe(manual);
  const { rows } = await db.query<{ previous_until: string }>('SELECT previous_until FROM acceptthis_signup_tokens');
  expect(Number(rows[0].previous_until)).toBeGreaterThanOrEqual(start + 86_400_000);
  expect(Number(rows[0].previous_until)).toBeLessThanOrEqual(Date.now() + 86_400_000);
});
