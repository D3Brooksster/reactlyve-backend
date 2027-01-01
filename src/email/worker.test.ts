/** @jest-environment ./scripts/postgres-test-environment.cjs */
declare const PGlite: typeof import('@electric-sql/pglite').PGlite;
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import type { Server } from 'node:http';
import { query } from '../config/database.config';
import { acceptThisSite } from '../utils/acceptThis';
import { brevoEvents, emailLinks, emailPreferences } from './routes';
import { blockedBySender, getDeliveryOutcome, getSenderSuppressionSummary } from './brevo';
import { emailConsentReport, emailReport } from './reporting';
import { recipientKey, reminderPermission } from './permissions';
import { checkDeliveryReceipt, runEmailBatch } from './worker';

jest.mock('../config/database.config', () => ({ query: jest.fn() }));
jest.mock('./brevo', () => ({ ...jest.requireActual('./brevo'), blockedBySender: jest.fn(),
  getDeliveryOutcome: jest.fn(), getSenderSuppressionSummary: jest.fn() }));
const blocks = jest.mocked(blockedBySender);
jest.setTimeout(90_000);
const db = new PGlite();
const originalEnv = process.env;
const originalFetch = global.fetch;
// Don't reuse a potentially idle connection between database-backed test cases.
const http = (url: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set('Connection', 'close');
  return originalFetch(url, { ...init, headers });
};
const outbound = jest.fn();
const user = randomUUID(), message = randomUUID(), reaction = randomUUID();
const email = 'Owner@example.org';
const webhook = 'a'.repeat(64);
const hour = 3600000;
const grant = (hoursAgo = 48) => ({ site: acceptThisSite, form: 4, privacy: 7, purpose: 'reminders',
  allowed: true, grantedAt: Date.now() - hoursAgo * hour });
let server: Server;
let base: string;
const sent = () => outbound.mock.calls.filter(([url]) => url.includes('brevo.com')).map(([, init]) => JSON.parse(init.body));
const optOut = () => new URL(sent()[0].headers['List-Unsubscribe'].slice(1, -1)).pathname;
async function event(type: string, tags: string[] = [], auth = webhook) {
  return http(base + '/api/webhooks/brevo', { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: 'Bearer ' + auth },
    body: JSON.stringify({ email: email.toLowerCase(), event: type, tags }) });
}
async function preferences(value?: unknown) {
  return http(base + '/api/auth/email-preferences', value === undefined ? {} : {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value)
  });
}
const deliveries = async () => (await db.query('SELECT status, kind, permission FROM email_deliveries')).rows;
const report = async () => (await http(base + '/report')).json();
const lookup = (ids: string[]) => http(base + '/report/consent', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
});

it('reports explicit opt-outs once and keeps complaints and bounces separate', async () => {
  await preferences({ reactionReady: true });
  await preferences({ reactionReady: false });
  await preferences({ reactionReady: false });
  await preferences({ marketingSuppressed: true });
  await preferences({ marketingSuppressed: true });
  await event('hard_bounce');
  const result = await http(base + '/report');
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toContain('no-store');
  const data = await result.json();
  expect(data.unsubscribes).toEqual({ marketing: 1, alerts: 1 });
  expect(data.accounts).toMatchObject([{ id: user, alertSince: null, restriction: 'all' }]);
  expect(data.provider).toBeNull();
  expect(JSON.stringify(data)).not.toContain(email);
  expect(JSON.stringify(data)).not.toContain(recipientKey(email));
});

it('never counts a provider block alone as a marketing unsubscribe', async () => {
  await event('hard_bounce');
  expect((await report()).unsubscribes).toEqual({ marketing: 0, alerts: 0 });
});

it('looks up verified decisions only for existing accounts and preserves unknown status', async () => {
  expect((await lookup([email])).status).toBe(400);
  expect((await lookup(Array.from({ length: 11 }, () => randomUUID()))).status).toBe(400);
  const result = await (await lookup([user, randomUUID()])).json();
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(result.decisions).toEqual({ [user]: { consent: 'verified', grantedAt: expect.any(Number) } });
  outbound.mockResolvedValueOnce(Response.json({ ...grant(), allowed: false, grantedAt: null }));
  expect((await (await lookup([user])).json()).decisions[user].consent).toBe('none');
  outbound.mockResolvedValueOnce(Response.json({ ...grant(), form: 22 }));
  expect((await (await lookup([user])).json()).decisions[user].consent).toBe('unknown');
  await db.exec('UPDATE reminder_permission_budget SET checks = 120');
  expect((await (await lookup([user])).json()).limited).toBe(true);
  expect(outbound).toHaveBeenCalledTimes(3);
  expect((await deliveries()).length).toBe(0);
});

it('checks a newly accepted message without replaying it, limits polling and records a terminal failure', async () => {
  process.env.REACTLYVE_BREVO_POLL_ONLY = 'true';
  delete process.env.REACTLYVE_REMINDERS_FROM;
  await preferences({ reactionReady: true });
  await newReaction('approved');
  const messageId = '<receipt@relay.example.org>';
  outbound.mockResolvedValueOnce(Response.json({ messageId }, { status: 201 }));
  await runEmailBatch();
  expect((await report()).deliveries).toMatchObject([{ sent: 1, delivered: 0, failed: 0 }]);
  await db.exec('UPDATE email_deliveries SET next_check_at = now()');
  const check = jest.mocked(getDeliveryOutcome);
  check.mockImplementationOnce(async (id, matches) => {
    expect(id).toBe(messageId);
    expect(matches(email)).toBe(true);
    expect(matches('other@example.org')).toBe(false);
    return null;
  });
  await checkDeliveryReceipt();
  await db.exec('UPDATE email_deliveries SET next_check_at = now()');
  await checkDeliveryReceipt();
  expect(check).toHaveBeenCalledTimes(1);
  await db.exec('UPDATE reminder_permission_budget SET next_delivery_poll = NULL');
  check.mockResolvedValueOnce('failed');
  await checkDeliveryReceipt();
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  const stats = await report();
  expect(stats.deliveries).toMatchObject([{ kind: 'reaction_ready', sent: 1, failed: 1, delivered: 0 }]);
  expect(stats.accounts).toMatchObject([{ sent: 1, failures: 1 }]);
  expect(JSON.stringify(stats)).not.toContain(messageId);
});
async function newReaction(status = 'pending') {
  await db.query('INSERT INTO messages VALUES ($1, $2)', [message, user]);
  await db.query('INSERT INTO reactions(id, messageid, videourl, moderation_status) VALUES ($1,$2,$3,$4)',
    [reaction, message, 'private-video', status]);
}

beforeAll(async () => {
  (query as jest.Mock).mockImplementation((text, args) => db.query(text, args));
  await db.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY, email text, google_id text, blocked boolean DEFAULT false, created_at timestamp);
    CREATE TABLE messages(id uuid PRIMARY KEY, senderid uuid);
    CREATE TABLE reactions(id uuid PRIMARY KEY, messageid uuid, videourl text, moderation_status text);
  `);
  const migration = readFileSync(join(__dirname, '../../migrations/202612311800_engagement_email.sql'), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
  for (const file of ['202701010300_email_invitation', '202701010301_email_reporting']) {
    const sql = readFileSync(join(__dirname, '../../migrations/' + file + '.sql'), 'utf8');
    await db.exec(sql);
    await db.exec(sql);
  }
  const app = express();
  app.use('/api/email', emailLinks);
  app.use('/api/webhooks', brevoEvents);
  app.use(express.json());
  app.get('/report', emailReport);
  app.post('/report/consent', emailConsentReport);
  app.use('/api/auth/email-preferences', (req, _res, next) => {
    req.user = { id: user, email, google_id: 'google' } as Express.User;
    next();
  }, emailPreferences);
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', error => error ? reject(error) : resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing test port');
  base = 'http://127.0.0.1:' + address.port;
});
beforeEach(async () => {
  process.env = { ...originalEnv, REACTLYVE_EMAIL_ENABLED: 'true',
    REACTLYVE_BREVO_API_KEY: 'test'.repeat(10), REACTLYVE_EMAIL_FROM: 'hello@mail.reactlyve.com',
    REACTLYVE_BREVO_WEBHOOK_TOKEN: webhook, REACTLYVE_EMAIL_HASH_KEY: 'b'.repeat(64),
    ACCEPTTHIS_REMINDER_TOKEN: 'c'.repeat(64), ACCEPTTHIS_REMINDER_FORM: '4', ACCEPTTHIS_REMINDER_PRIVACY: '7',
    REACTLYVE_REMINDERS_FROM: '2020-01-01T00:00:00Z' };
  delete process.env.REACTLYVE_EMAIL_TEST_RECIPIENT;
  delete process.env.REACTLYVE_BREVO_CLIENT_ID;
  delete process.env.REACTLYVE_BREVO_CLIENT_SECRET;
  delete process.env.REACTLYVE_BREVO_POLL_ONLY;
  blocks.mockReset().mockResolvedValue(new Set());
  jest.mocked(getSenderSuppressionSummary).mockReset().mockResolvedValue(null);
  jest.mocked(getDeliveryOutcome).mockReset().mockResolvedValue(null);
  (query as jest.Mock).mockClear();
  outbound.mockReset().mockImplementation(async (url: string) => url.includes('brevo.com')
    ? Response.json({ messageId: 'test' }, { status: 201 }) : Response.json(grant()));
  global.fetch = outbound;
  await db.exec(`TRUNCATE email_deliveries, email_suppressions, users, messages, reactions CASCADE;
    UPDATE reminder_permission_budget SET checks = 0, bucket = date_trunc('hour', now(), 'UTC'),
      paused_until = NULL, next_delivery_poll = NULL`);
  await db.query("INSERT INTO users (id, email, google_id, created_at) VALUES ($1,$2,'google',now()-interval '49 hours')", [user, email]);
});
afterAll(async () => {
  process.env = originalEnv;
  global.fetch = originalFetch;
  server?.close();
  await db.close();
});

it('defaults off and will not backfill pre-launch signups or send with incomplete settings', async () => {
  delete process.env.REACTLYVE_EMAIL_ENABLED;
  expect((await preferences({ reactionReady: true })).status).toBe(409);
  await runEmailBatch();
  process.env.REACTLYVE_EMAIL_ENABLED = 'true';
  process.env.REACTLYVE_REMINDERS_FROM = new Date().toISOString().slice(0, 19) + 'Z';
  await runEmailBatch();
  delete process.env.ACCEPTTHIS_REMINDER_TOKEN;
  await runEmailBatch();
  expect(outbound).not.toHaveBeenCalled();
  expect(await deliveries()).toEqual([]);
});

it('requires separate alert opt-in and approval, claims once, and permits scanner-safe opt-out', async () => {
  delete process.env.REACTLYVE_REMINDERS_FROM;
  expect(await (await preferences()).json()).toEqual({ available: true, reactionReady: false, marketingSuppressed: false });
  expect((await preferences({ reactionReady: true, other: true })).status).toBe(400);
  await newReaction();
  expect((await preferences({ reactionReady: true })).status).toBe(200);
  await runEmailBatch();
  await db.exec("UPDATE reactions SET moderation_status = 'rejected'");
  await runEmailBatch();
  expect(outbound).not.toHaveBeenCalled();
  await db.exec("UPDATE reactions SET moderation_status = 'approved'");
  await Promise.all([runEmailBatch(), runEmailBatch()]);
  await db.exec("UPDATE reactions SET moderation_status = 'approved'");
  await runEmailBatch();
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(sent()[0]).toMatchObject({ subject: 'Your reaction is ready to watch' });
  expect(JSON.stringify(sent())).not.toContain('private-video');
  expect(await deliveries()).toEqual([{ kind: 'reaction_ready', status: 'sent', permission: null }]);
  const path = optOut();
  expect((await http(base + path)).status).toBe(200);
  expect((await (await preferences()).json()).reactionReady).toBe(true);
  expect((await http(base + path, { method: 'POST', body: 'List-Unsubscribe=One-Click' })).status).toBe(200);
  expect(await (await preferences()).json()).toMatchObject({ reactionReady: false, marketingSuppressed: false });
  await preferences({ reactionReady: true });
  expect((await event('unsubscribed', sent()[0].tags)).status).toBe(204);
  expect((await (await preferences()).json()).reactionReady).toBe(false);
});

it('excludes previously ready, missing, blocked and deleted reactions', async () => {
  delete process.env.REACTLYVE_REMINDERS_FROM;
  await newReaction('not_required');
  await runEmailBatch();
  await preferences({ reactionReady: true });
  await runEmailBatch();
  await db.exec("UPDATE users SET blocked=true, reaction_alerts_since=now()-interval '1 day'");
  await runEmailBatch();
  await db.exec('UPDATE users SET blocked=false; UPDATE reactions SET videourl=NULL');
  await runEmailBatch();
  await db.exec('DELETE FROM reactions');
  await runEmailBatch();
  expect(outbound).not.toHaveBeenCalled();
});

it('checks the reviewed grant at 48h, records delivery and keeps an unsubscribe beyond account deletion', async () => {
  await runEmailBatch();
  await runEmailBatch();
  const [url, init] = outbound.mock.calls[0];
  expect(url).toBe('https://api.acceptthis.co.uk/v1/permissions/' + acceptThisSite);
  expect(JSON.parse(init.body)).toEqual({ email, purpose: 'reminders' });
  expect(init.headers.Authorization).toBe('Bearer ' + 'c'.repeat(64));
  expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' });
  expect(outbound.mock.calls.map(([target]) => target)).toEqual([url, url, 'https://api.brevo.com/v3/smtp/email']);
  expect(blocks).toHaveBeenCalledTimes(1);
  expect(sent()).toHaveLength(1);
  expect(await deliveries()).toMatchObject([{ kind: 'getting_started', status: 'sent', permission: { form: 4, privacy: 7 } }]);
  expect((await event('delivered', sent()[0].tags)).status).toBe(204);
  expect(await deliveries()).toMatchObject([{ status: 'delivered' }]);
  expect((await http(base + optOut(), { method: 'POST' })).status).toBe(200);
  expect((await (await preferences()).json()).marketingSuppressed).toBe(true);
  await db.exec('DELETE FROM users');
  expect(await deliveries()).toEqual([]);
  expect((await db.query('SELECT recipient_key FROM email_suppressions')).rows).toEqual([{ recipient_key: recipientKey(email) }]);
});

it('skips early, stale and deleted-first-message reminders', async () => {
  for (const hours of [47, 73]) {
    await db.query("UPDATE users SET created_at=now()-$1*interval '1 hour'", [hours]);
    await runEmailBatch();
  }
  expect(outbound).not.toHaveBeenCalled();
  await db.exec("UPDATE users SET created_at=now()-interval '49 hours', last_surprise_at=now()");
  await runEmailBatch();
  await runEmailBatch();
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(sent()).toHaveLength(0);
  expect(await deliveries()).toMatchObject([{ status: 'skipped' }]);
});

it('does not inspect activity or repeatedly check an account when permission is denied', async () => {
  outbound.mockResolvedValueOnce(Response.json({ ...grant(), allowed: false, grantedAt: null }));
  await runEmailBatch();
  await runEmailBatch();
  expect(outbound).toHaveBeenCalledTimes(1);
  expect((query as jest.Mock).mock.calls.some(([sql]) => sql.includes('email_candidates'))).toBe(false);
  expect(await deliveries()).toMatchObject([{ status: 'skipped' }]);
  expect(sent()).toHaveLength(0);
});

it('rechecks activity after the second external permission lookup', async () => {
  outbound.mockResolvedValueOnce(Response.json(grant())).mockImplementationOnce(async () => {
    await db.exec('UPDATE users SET last_surprise_at=now()');
    return Response.json(grant());
  });
  await runEmailBatch();
  expect(sent()).toHaveLength(0);
  expect(await deliveries()).toMatchObject([{ status: 'skipped' }]);
});

it('stops on a withdrawal at the second check and never reuses the first permission', async () => {
  outbound.mockResolvedValueOnce(Response.json(grant()))
    .mockResolvedValueOnce(Response.json({ ...grant(), allowed: false, grantedAt: null }));
  await runEmailBatch();
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(sent()).toHaveLength(0);
  expect(await deliveries()).toEqual([{ kind: 'getting_started', status: 'skipped', permission: null }]);
});

it('keeps a shared 429 backoff across ticks without losing an unattempted delivery', async () => {
  outbound.mockResolvedValueOnce(Response.json(grant()))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '7200' } }));
  await runEmailBatch();
  await runEmailBatch();
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(blocks).toHaveBeenCalledTimes(1);
  expect(await deliveries()).toEqual([]);
  expect((await db.query(`SELECT checks, paused_until > now() + interval '1 hour' AS paused
    FROM reminder_permission_budget`)).rows).toEqual([{ checks: 2, paused: true }]);
  await db.exec("UPDATE reminder_permission_budget SET paused_until = NULL, bucket = now() - interval '2 hours'");
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  expect(outbound).toHaveBeenCalledTimes(5);
});

it('shares 600 checks per UTC hour even with concurrent workers and resets at the next hour', async () => {
  await db.exec('UPDATE reminder_permission_budget SET checks = 599');
  await Promise.all([runEmailBatch(), runEmailBatch()]);
  await runEmailBatch();
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(await deliveries()).toEqual([]);
  expect((await db.query('SELECT checks FROM reminder_permission_budget')).rows).toEqual([{ checks: 600 }]);
  await db.exec("UPDATE reminder_permission_budget SET bucket = now() - interval '2 hours'");
  await runEmailBatch();
  expect((await db.query('SELECT checks FROM reminder_permission_budget')).rows).toEqual([{ checks: 2 }]);
  expect(sent()).toHaveLength(1);
});

it('filters both streams at discovery and again at dispatch for a single test recipient', async () => {
  await preferences({ reactionReady: true });
  await newReaction('approved');
  for (const test of ['', 'two@example.org,one@example.org', 'different@example.org']) {
    process.env.REACTLYVE_EMAIL_TEST_RECIPIENT = test;
    await runEmailBatch();
  }
  expect(blocks).not.toHaveBeenCalled();
  expect(await deliveries()).toEqual([]);
  process.env.REACTLYVE_EMAIL_TEST_RECIPIENT = email.toLowerCase();
  blocks.mockImplementationOnce(async () => {
    process.env.REACTLYVE_EMAIL_TEST_RECIPIENT = 'different@example.org';
    return new Set();
  });
  await runEmailBatch();
  expect(outbound).not.toHaveBeenCalled();
  process.env.REACTLYVE_EMAIL_TEST_RECIPIENT = email.toLowerCase();
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  expect(sent()[0].to[0].email).toBe(email);
});

it('checks the sender list once for both streams, pauses on failure and retains stops', async () => {
  delete process.env.REACTLYVE_BREVO_WEBHOOK_TOKEN;
  process.env.REACTLYVE_BREVO_POLL_ONLY = 'true';
  expect((await preferences({ reactionReady: true })).status).toBe(200);
  await newReaction('approved');
  blocks.mockResolvedValueOnce(null).mockResolvedValueOnce(new Set([email.toLowerCase()]));
  await runEmailBatch();
  expect(await deliveries()).toEqual([]);
  await runEmailBatch();
  await runEmailBatch();
  expect(blocks).toHaveBeenCalledTimes(2);
  expect(outbound).not.toHaveBeenCalled();
  expect(await deliveries()).toHaveLength(2);
  expect((await db.query('SELECT all_mail FROM email_suppressions')).rows).toEqual([{ all_mail: true }]);
});

it('stops reminders independently in Profile without turning off requested alerts', async () => {
  expect((await preferences({ reactionReady: true })).status).toBe(200);
  expect((await preferences({ marketingSuppressed: true })).status).toBe(200);
  expect((await preferences({ marketingSuppressed: false })).status).toBe(400);
  expect(await (await preferences()).json()).toMatchObject({ marketingSuppressed: true, reactionReady: true });
  await newReaction('approved');
  await runEmailBatch();
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(sent()[0]).toMatchObject({ subject: 'Your reaction is ready to watch' });
});

it('advances past denied addresses without repeating checks or starving the next batch', async () => {
  await db.exec(`INSERT INTO users(id, email, google_id, created_at)
    SELECT gen_random_uuid(), n::text || '@example.org', n::text, now() - interval '52 hours'
    FROM generate_series(1,5) AS n`);
  for (let n = 0; n < 5; n++) {
    outbound.mockResolvedValueOnce(Response.json({ ...grant(), allowed: false, grantedAt: null }));
  }
  await runEmailBatch();
  await runEmailBatch();
  await runEmailBatch();
  expect(outbound).toHaveBeenCalledTimes(8);
  expect(sent()).toHaveLength(1);
  expect(sent()[0].to[0].email).toBe(email);
});

it('respects a simultaneous unsubscribe during a permission check', async () => {
  outbound.mockResolvedValueOnce(Response.json(grant())).mockImplementationOnce(async () => {
    await event('unsubscribe');
    return Response.json(grant());
  });
  await runEmailBatch();
  expect(sent()).toHaveLength(0);
  expect(await deliveries()).toMatchObject([{ status: 'skipped' }]);
});

it('does not exceed two promotional attempts per address within 30 days', async () => {
  await db.query(`INSERT INTO email_deliveries
    (id, user_id, kind, event_id, recipient_key, unsubscribe_hash, attempted_at, status)
    SELECT gen_random_uuid(), $1, 'next_surprise', gen_random_uuid(), $2, gen_random_uuid()::text, now(), 'sent'
    FROM generate_series(1, 2)`, [user, recipientKey(email)]);
  await runEmailBatch();
  expect(outbound).not.toHaveBeenCalled();
});

it('sends just one seven-day suggestion even if more reactions arrive', async () => {
  await db.exec("UPDATE users SET created_at=now()-interval '10 days'");
  await db.query('INSERT INTO messages VALUES ($1,$2)', [message, user]);
  await db.query(`INSERT INTO reactions(id, messageid, videourl, moderation_status, first_ready_at)
    VALUES ($1,$2,'private-video','approved',now()-interval '169 hours')`, [reaction, message]);
  outbound.mockResolvedValueOnce(Response.json(grant(192))).mockResolvedValueOnce(Response.json(grant(192)));
  await runEmailBatch();
  await db.query(`INSERT INTO reactions(id, messageid, videourl, moderation_status, first_ready_at)
    VALUES (gen_random_uuid(),$1,'other-video','approved',now()-interval '168 hours')`, [message]);
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  expect(await deliveries()).toMatchObject([{ kind: 'next_surprise', status: 'sent' }]);
});

it('fails closed on wrong purpose, version, site, unverifiable time or unavailable permission', async () => {
  const created = Date.now() - 49 * hour, latest = created + 48 * hour;
  for (const override of [{ allowed: 1 }, { purpose: 'email' }, { privacy: 3 }, { form: 1 }, { site: 'other' },
    { grantedAt: null }, { grantedAt: Date.now() + hour }, { grantedAt: created - 1 }, { grantedAt: latest + 1 }]) {
    outbound.mockResolvedValueOnce(Response.json({ ...grant(), ...override }));
    expect(await reminderPermission(email, created, latest)).toBeNull();
  }
  outbound.mockRejectedValueOnce(new Error('offline'));
  expect(await reminderPermission(email, created, latest)).toBeNull();
  for (const grantedAt of [created, latest]) {
    outbound.mockResolvedValueOnce(Response.json({ ...grant(), grantedAt }));
    expect(await reminderPermission(email, created, latest)).toMatchObject({ grantedAt });
  }
});

it('authenticates provider events, blocks before lookup, and never downgrades a hard bounce', async () => {
  expect((await event('unsubscribed', [], 'invalid')).status).toBe(401);
  expect((await event('unsubscribe')).status).toBe(204);
  await runEmailBatch();
  expect(outbound).not.toHaveBeenCalled();
  expect((await event('hard_bounce')).status).toBe(204);
  await event('unsubscribe');
  expect((await preferences({ reactionReady: true })).status).toBe(409);
});

it('pauses both channels on an unscoped transactional unsubscribe', async () => {
  expect((await event('unsubscribed')).status).toBe(204);
  expect(await (await preferences()).json()).toMatchObject({ available: false, marketingSuppressed: true });
  await runEmailBatch();
  expect(outbound).not.toHaveBeenCalled();
});

it('never retries a delivery after an ambiguous provider timeout', async () => {
  outbound.mockResolvedValueOnce(Response.json(grant())).mockResolvedValueOnce(Response.json(grant()))
    .mockRejectedValueOnce(new Error('timeout'));
  await runEmailBatch();
  await runEmailBatch();
  expect(await deliveries()).toMatchObject([{ status: 'unknown' }]);
  expect(sent()).toHaveLength(1);
});
