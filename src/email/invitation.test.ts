/** @jest-environment ./scripts/postgres-test-environment.cjs */
declare const PGlite: typeof import('@electric-sql/pglite').PGlite;
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { query } from '../config/database.config';
import { generateToken } from '../controllers/authController';
import type { AppUser } from '../entity/User';
import authRoutes from '../routes/authRoutes';
import { acceptThisSite } from '../utils/acceptThis';
import { requestAcceptThisSignup } from '../utils/acceptThisTokens';
import { googleSessionProof } from '../utils/googleEmail';
import { blockedBySender } from './brevo';
import { currentReminderDecision, PermissionDeferred, recipientKey } from './permissions';

jest.mock('../config/database.config', () => ({ query: jest.fn() }));
jest.mock('../utils/acceptThisTokens', () => ({ requestAcceptThisSignup: jest.fn() }));
jest.mock('./brevo', () => ({ brevoConfigured: () => true, blockedBySender: jest.fn() }));
jest.setTimeout(180_000);

const db = new PGlite();
const env = process.env;
const localFetch = global.fetch;
const permissions = jest.fn();
const signup = jest.mocked(requestAcceptThisSignup);
const provider = jest.mocked(blockedBySender);
const account = { id: randomUUID(), email: 'owner@gmail.com', google_id: 'subject' } as AppUser;
const label = 'Email me personalised reminders.';
const snapshot = { domain: 'reactlyve.com', form: 5, privacy: 6, days: 365,
  labels: { reminders: label, email: 'News', updates: 'Updates', sms: 'SMS' } };
const decision = { site: acceptThisSite, purpose: 'reminders', allowed: false, form: 5, privacy: 6,
  grantedAt: null, initial: true, reviewAt: null };
const paused = { ...decision, initial: false, reviewAt: Date.parse('2026-06-01') };
const review = { action: 'review', form: 5, privacy: 6 };
const displays = async () => (await db.query('SELECT user_id, privacy::int FROM email_reminder_reviews')).rows;
const choice = { action: 'subscribe', form: 5, privacy: 6, reminders: true };
const writes = () => signup.mock.calls.filter(([request]) => request.method === 'POST');
const outcome = async () => (await db.query('SELECT status FROM email_invitations')).rows;
let server: Server;
let url: string;
let token: string;
function request(input?: unknown, session = token) {
  return localFetch(url, {
    method: input === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', Connection: 'close',
      ...(session && { Authorization: 'Bearer ' + session }) },
    body: JSON.stringify(input),
  });
}

beforeAll(async () => {
  (query as jest.Mock).mockImplementation((text, args) => db.query(text, args));
  await db.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY, email text, google_id text, blocked boolean DEFAULT false, created_at timestamptz);
    CREATE TABLE messages(id uuid PRIMARY KEY, senderid uuid);
    CREATE TABLE reactions(id uuid PRIMARY KEY, messageid uuid, videourl text, moderation_status text);
  `);
  for (const file of ['202612311800_engagement_email.sql', '202701010300_email_invitation.sql',
    '202701010800_email_review.sql']) {
    const migration = readFileSync(join(__dirname, '../../migrations', file), 'utf8');
    await db.exec(migration);
    await db.exec(migration);
  }
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', error => error ? reject(error) : resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test port');
  url = 'http://127.0.0.1:' + address.port + '/api/auth/email-invitation';
});

beforeEach(async () => {
  process.env = { ...env, REACTLYVE_EMAIL_ENABLED: 'true', REACTLYVE_BREVO_POLL_ONLY: 'true',
    REACTLYVE_EMAIL_HASH_KEY: 'a'.repeat(64), REACTLYVE_REMINDERS_FROM: '2026-04-01T00:00:00Z',
    ACCEPTTHIS_REMINDER_TOKEN: 'c'.repeat(64), ACCEPTTHIS_REMINDER_FORM: '5', ACCEPTTHIS_REMINDER_PRIVACY: '6',
    JWT_SECRET: 'test-only', JWT_EXPIRES_IN: '7d' };
  delete process.env.REACTLYVE_EMAIL_TEST_RECIPIENT;
  token = generateToken(account, true);
  global.fetch = permissions.mockReset().mockImplementation(async () => Response.json(decision));
  provider.mockReset().mockResolvedValue(new Set());
  signup.mockReset().mockImplementation(async request => request.method === 'GET' ? Response.json(snapshot)
    : Response.json({ id: 'first', stamp: Date.now(), revision: 1, expires: null }, { status: 201 }));
  await db.exec(`TRUNCATE users, email_invitations, email_suppressions, email_deliveries, email_reminder_reviews;
    UPDATE reminder_permission_budget SET checks = 0, bucket = date_trunc('hour', now(), 'UTC'), paused_until = NULL`);
  await db.query(`INSERT INTO users(id, email, google_id, created_at) VALUES($1,$2,$3,'2026-03-01')`,
    [account.id, account.email, account.google_id]);
});

afterAll(async () => {
  global.fetch = localFetch;
  process.env = env;
  server?.close();
  await db.close();
});

it('requires a session, pre-launch Google account, enabled reminder configuration and no local stops', async () => {
  expect((await request(undefined, '')).status).toBe(401);
  expect((await request(choice, '')).status).toBe(401);
  process.env.REACTLYVE_EMAIL_TEST_RECIPIENT = 'other@example.org';
  expect((await request()).status).toBe(204);
  delete process.env.REACTLYVE_EMAIL_TEST_RECIPIENT;
  process.env.REACTLYVE_EMAIL_ENABLED = 'false';
  expect((await request()).status).toBe(204);
  process.env.REACTLYVE_EMAIL_ENABLED = 'true';
  for (const updates of ["created_at = '2026-03-01', blocked = true",
    'blocked = false, google_id = NULL']) {
    await db.exec('UPDATE users SET ' + updates);
    expect((await request()).status).toBe(204);
  }
  await db.exec("UPDATE users SET google_id = 'subject'");
  await db.query('INSERT INTO email_suppressions(recipient_key, all_mail) VALUES($1, false)', [recipientKey(account.email)]);
  expect((await request()).status).toBe(204);
  expect(provider).not.toHaveBeenCalled();
  expect(permissions).not.toHaveBeenCalled();
  expect(signup).not.toHaveBeenCalled();
  await db.exec("TRUNCATE email_suppressions; UPDATE users SET created_at = '2026-04-01'");
  expect((await request()).status).toBe(204);
  expect(signup).not.toHaveBeenCalled();
});

it('hides on provider stops, uncertain decisions, existing grants and unreviewed versions', async () => {
  provider.mockResolvedValueOnce(null).mockResolvedValueOnce(new Set([account.email]));
  expect((await request()).status).toBe(204);
  expect((await request()).status).toBe(204);
  for (const overrides of [{ allowed: true, grantedAt: Date.now() }, { form: 4 }, { privacy: 7 },
    { purpose: 'email' }, { allowed: false, grantedAt: 1 }]) {
    permissions.mockResolvedValueOnce(Response.json({ ...decision, ...overrides }));
    expect((await request()).status).toBe(204);
  }
  signup.mockResolvedValueOnce(Response.json({ ...snapshot, form: 6 }));
  expect((await request()).status).toBe(204);
  expect(await outcome()).toEqual([]);
  expect(writes()).toHaveLength(0);
});

it('offers only the reviewed wording and accepts one explicit decision across concurrent tabs', async () => {
  const response = await request();
  expect(await response.json()).toEqual({ form: 5, privacy: 6, days: 365, label });
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(writes()).toHaveLength(0);
  const results = await Promise.all([request(choice), request(choice)]);
  const statuses = await Promise.all(results.map(r => r.json()));
  expect(statuses).toEqual(expect.arrayContaining([{ status: 'confirmed' }, { status: 'unchanged' }]));
  expect(await outcome()).toEqual([{ status: 'confirmed' }]);
  expect(writes()).toHaveLength(1);
  expect(JSON.parse(writes()[0][0].body!)).toEqual({ email: account.email, confirmed: true, form: 5, privacy: 6,
    choices: { reminders: true, email: false, updates: false, sms: false } });
  expect((await request()).status).toBe(204);
  expect(permissions).toHaveBeenCalledTimes(2);
  await db.exec('DELETE FROM users');
  expect(await outcome()).toEqual([]);
});

it('never accepts a direct write or client-supplied identity, evidence or additional purposes', async () => {
  expect(await (await request(choice)).json()).toEqual({ status: 'unchanged' });
  await request();
  for (const extra of [{ reminders: false }, { reminders: 1 }, { email: 'another@example.org' },
    { confirmed: true }, { updates: true }, { form: '5' }]) {
    expect((await request({ ...choice, ...extra })).status).toBe(400);
  }
  expect(await (await request({ ...choice, privacy: 4 })).json()).toEqual({ status: 'unchanged' });
  expect(writes()).toHaveLength(0);
});

it('persists a dismissal during a provider outage, independently of reminder and alert settings', async () => {
  await request();
  provider.mockResolvedValue(null);
  expect(await (await request({ action: 'dismiss' })).json()).toEqual({ status: 'dismissed' });
  expect((await request()).status).toBe(204);
  expect(await (await request(choice)).json()).toEqual({ status: 'unchanged' });
  expect(await outcome()).toEqual([{ status: 'dismissed' }]);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(writes()).toHaveLength(0);
  expect((await db.query('SELECT reaction_alerts_since FROM users')).rows).toEqual([{ reaction_alerts_since: null }]);
});

it.each(['legacy', 'expired', 'changed'])('requires a matching fresh Google session (%s)', async kind => {
  token = kind === 'legacy' ? generateToken(account) : kind === 'changed'
    ? generateToken({ ...account, email: 'different@gmail.com' }, true)
    : jwt.sign({ id: account.id, verifiedGoogle: googleSessionProof(account), iat: Math.floor(Date.now()/1000) - 601 },
      process.env.JWT_SECRET!, { expiresIn: '7d' });
  expect((await request()).status).toBe(200);
  expect(await (await request(choice)).json()).toEqual({ status: 'unchanged' });
  expect(writes()).toHaveLength(0);
});

it.each(['provider', 'local', 'changed', 'granted'])('rechecks live eligibility before writing (%s)', async kind => {
  await request();
  if (kind === 'provider') provider.mockResolvedValue(null);
  if (kind === 'local') await db.query('INSERT INTO email_suppressions(recipient_key, all_mail) VALUES ($1,true)',
    [recipientKey(account.email)]);
  if (kind === 'changed') signup.mockResolvedValueOnce(Response.json({ ...snapshot, labels: { reminders: 'Different' } }));
  if (kind === 'granted') permissions.mockResolvedValueOnce(Response.json({ ...decision, allowed: true, grantedAt: Date.now() }));
  expect(['unchanged', 'unavailable']).toContain((await (await request(choice)).json()).status);
  expect(writes()).toHaveLength(0);
});

it.each([409, 503])('never retries a retained or uncertain AcceptThis decision (%s)', async status => {
  await request();
  signup.mockResolvedValueOnce(Response.json(snapshot)).mockResolvedValueOnce(new Response(null, { status }));
  expect(await (await request(choice)).json()).toEqual({ status: status === 409 ? 'unchanged' : 'unavailable' });
  await request(choice);
  expect(writes()).toHaveLength(1);
  expect((await request()).status).toBe(204);
});

it('claims a paused review once across tabs and sessions, separately from the prior invitation', async () => {
  await request();
  expect(await (await request(choice)).json()).toEqual({ status: 'confirmed' });
  await db.exec("UPDATE email_invitations SET privacy = 5; UPDATE users SET reaction_alerts_since = now()");
  const alerts = async () => (await db.query('SELECT reaction_alerts_since::text FROM users')).rows;
  const originalAlerts = await alerts();
  permissions.mockImplementation(async () => Response.json(paused));
  signup.mockClear();
  const offer = await request();
  expect(offer.headers.get('cache-control')).toContain('no-store');
  expect(await offer.json()).toEqual({ review: true, form: 5, privacy: 6 });
  expect(JSON.parse(permissions.mock.calls.at(-1)![1].body)).toEqual({
    email: account.email, purpose: 'reminders', review: true,
  });
  expect(await displays()).toEqual([]);
  expect(await (await request({ ...review, privacy: 7 })).json()).toEqual({ status: 'unchanged' });
  const results = await Promise.all([request(review), request(review)]);
  const statuses = await Promise.all(results.map(r => r.json()));
  expect(statuses).toEqual(expect.arrayContaining([{ status: 'review' }, { status: 'unchanged' }]));
  expect(await displays()).toEqual([{ user_id: account.id, privacy: 6 }]);
  expect((await request(undefined, generateToken(account, true))).status).toBe(204);
  expect(await (await request(review)).json()).toEqual({ status: 'unchanged' });
  expect(await outcome()).toEqual([{ status: 'confirmed' }]);
  expect(await alerts()).toEqual(originalAlerts);
  expect(signup).not.toHaveBeenCalled();
  await db.exec('DELETE FROM users');
  expect(await displays()).toEqual([]);
});

it('also reviews later signups with a matching Google login without granting direct enrolment', async () => {
  const matched = generateToken(account, false, true);
  await request(undefined, matched);
  expect(await (await request(choice, matched)).json()).toEqual({ status: 'unchanged' });
  expect(writes()).toHaveLength(0);
  await db.exec("DELETE FROM email_invitations; UPDATE users SET created_at = '2026-05-01'");
  permissions.mockImplementation(async () => Response.json(paused));
  expect((await request(undefined, matched)).status).toBe(200);
  expect(await (await request(review, matched)).json()).toEqual({ status: 'review' });
  expect(await outcome()).toEqual([]);
  expect(writes()).toHaveLength(0);
});

it('never interprets a missing or withdrawn decision as an invitation or a review', async () => {
  for (const extra of [{ initial: false }, { initial: undefined, reviewAt: undefined },
    { initial: true, reviewAt: paused.reviewAt }, { ...paused, privacy: 4 },
    { ...paused, reviewAt: Date.parse('2025-01-01') }, { ...paused, reviewAt: Date.now() + 60000 },
    { ...paused, grantedAt: paused.reviewAt, allowed: true }, { ...paused, site: randomUUID() }]) {
    permissions.mockImplementation(async () => Response.json({ ...decision, ...extra }));
    expect((await request()).status).toBe(204);
    expect(await (await request(review)).json()).toEqual({ status: 'unchanged' });
  }
  expect(await outcome()).toEqual([]);
  expect(await displays()).toEqual([]);
  expect(signup).not.toHaveBeenCalled();
});

it('does not reveal past preferences to a stale or mismatched login, or accept an arbitrary identity', async () => {
  permissions.mockImplementation(async () => Response.json(paused));
  expect((await request(review, '')).status).toBe(401);
  for (const extra of [{ email: account.email }, { reminders: true }, { privacy: '6' }, { form: 0 }]) {
    expect((await request({ ...review, ...extra })).status).toBe(400);
  }
  for (const session of [generateToken(account), generateToken({ ...account, email: 'other@example.org' }, true),
    jwt.sign({ id: account.id, verifiedGoogle: googleSessionProof(account), iat: Math.floor(Date.now()/1000) - 601 },
      process.env.JWT_SECRET!, { expiresIn: '7d' })]) {
    expect((await request(undefined, session)).status).toBe(204);
    expect(await (await request(review, session)).json()).toEqual({ status: 'unchanged' });
  }
  expect(await displays()).toEqual([]);
});

it.each(['withdrawn', 'renewed', 'sender', 'stop', 'dismissed', 'unavailable'])(
  'rechecks before a claim and never silently enrols anyone (%s)', async kind => {
    await request();
    permissions.mockImplementation(async () => Response.json(paused));
    expect(await (await request()).json()).toEqual({ review: true, form: 5, privacy: 6 });
    if (kind === 'withdrawn') permissions.mockImplementation(async () => Response.json({ ...paused, reviewAt: null }));
    if (kind === 'renewed') permissions.mockImplementation(async () =>
      Response.json({ ...paused, allowed: true, grantedAt: Date.now(), reviewAt: null }));
    if (kind === 'sender') provider.mockResolvedValue(new Set([account.email]));
    if (kind === 'stop') await db.query('INSERT INTO email_suppressions(recipient_key, all_mail) VALUES ($1,false)',
      [recipientKey(account.email)]);
    if (kind === 'dismissed') await request({ action: 'dismiss' });
    if (kind === 'unavailable') permissions.mockRejectedValue(new Error('offline'));
    expect((await (await request(review)).json()).status).not.toBe('review');
    expect((await request()).status).toBe(204);
    expect(await displays()).toEqual([]);
    expect(writes()).toHaveLength(0);
  });

it('limits optional reporting while leaving shared capacity for sign-in and delivery', async () => {
  await db.exec('UPDATE reminder_permission_budget SET checks = 119');
  expect(await currentReminderDecision(account.email, true)).toMatchObject({ allowed: false, grantedAt: null });
  await expect(currentReminderDecision(account.email, true)).rejects.toBeInstanceOf(PermissionDeferred);
  expect(await currentReminderDecision(account.email)).toMatchObject({ allowed: false });
  expect(permissions).toHaveBeenCalledTimes(2);
});
