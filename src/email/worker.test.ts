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
import { blockedBySender, getDeliveryOutcome, getSenderSuppressionReport } from './brevo';
import { searchEmailAccounts, emailReport } from './reporting';
import { recipientKey, reminderPermission } from './permissions';
import { checkDeliveryReceipt, runEmailBatch } from './worker';

jest.mock('../config/database.config', () => ({ query: jest.fn() }));
jest.mock('./brevo', () => ({ ...jest.requireActual('./brevo'), blockedBySender: jest.fn(),
  getDeliveryOutcome: jest.fn(), getSenderSuppressionReport: jest.fn() }));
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
function optOutPath(label: string) {
  const { headers, htmlContent, textContent } = sent()[0];
  expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  expect(headers['List-Unsubscribe']).toMatch(/^<https:\/\/api\.reactlyve\.com\/api\/email\/unsubscribe\/[a-f0-9]{64}>$/);
  const url = headers['List-Unsubscribe'].slice(1, -1);
  expect(htmlContent).toContain(`href="${url}">${label}</a>`);
  expect(textContent.split('\n\n')).toContain(`${label}\n${url}`);
  return new URL(url).pathname;
}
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
const lookup = (query = '', status = 'all', page = 1) => http(base + '/report/search', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query, status, page }),
});
const matches = async (query = '', status = 'all', page = 1) => (await lookup(query, status, page)).json();
const available = (blocked = false) => {
  const current = { total: blocked ? 1 : 0, hardBounce: blocked ? 1 : 0, complaint: 0, unsubscribedViaEmail: 0, other: 0 };
  jest.mocked(getSenderSuppressionReport).mockResolvedValue({
    summary: { sender: 'sender@example.org', coverage: 'current-suppressions', current, recent: current,
      asOf: new Date().toISOString(), since: new Date(Date.now() - 720 * hour).toISOString(), undated: 0 },
    isBlocked: () => blocked,
  });
};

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
  expect(data.unsubscribes).toEqual({ marketing: 1, alerts: 1, total: 1 });
  expect(data.statuses.blocked).toBe(1);
  expect(data).not.toHaveProperty('accounts');
  expect(JSON.stringify(data)).not.toContain(user);
  expect((await matches('', 'blocked')).accounts).toMatchObject([{ id: user, alertSince: null, restriction: 'all' }]);
  expect(data.provider).toBeNull();
  expect(JSON.stringify(data)).not.toContain(email);
  expect(JSON.stringify(data)).not.toContain(recipientKey(email));
});

it('leaves the combined opt-out total unknown when overlap cannot be checked', async () => {
  await preferences({ reactionReady: true });
  await preferences({ reactionReady: false });
  await preferences({ marketingSuppressed: true });
  delete process.env.REACTLYVE_EMAIL_HASH_KEY;
  const snapshot = await report();
  expect(snapshot).toMatchObject({ enabled: false, unsubscribes: { marketing: 1, alerts: 1, total: null } });
  expect(snapshot.statuses.unknown).toBe(1);
  expect(snapshot).not.toHaveProperty('accounts');
});

it('never counts a provider block alone as a marketing unsubscribe', async () => {
  await event('hard_bounce');
  expect((await report()).unsubscribes).toEqual({ marketing: 0, alerts: 0, total: 0 });
});

it('looks up verified decisions only for existing accounts and preserves unknown status', async () => {
  available();
  expect((await lookup('   ')).status).toBe(400);
  expect((await lookup('', 'bad')).status).toBe(400);
  expect((await lookup('q', 'all', 0)).status).toBe(400);
  expect((await matches('not-found@example.org')).accounts).toHaveLength(0);
  expect(outbound).not.toHaveBeenCalled();
  const response = await lookup('owner');
  expect(response.headers.get('cache-control')).toContain('no-store');
  const result = await response.json();
  expect(outbound).toHaveBeenCalledTimes(1);
  expect(result.accounts).toMatchObject([{ id: user, consent: 'verified', status: 'on', grantedAt: expect.any(Number) }]);
  outbound.mockResolvedValueOnce(Response.json({ ...grant(), allowed: false, grantedAt: null }));
  expect((await matches('', 'off')).accounts[0].consent).toBe('none');
  outbound.mockResolvedValueOnce(Response.json({ ...grant(), form: 22 }));
  expect((await matches('', 'unknown')).accounts[0].consent).toBe('unknown');
  await db.exec('UPDATE reminder_permission_budget SET checks = 120');
  expect((await matches(email)).limited).toBe(true);
  expect(outbound).toHaveBeenCalledTimes(3);
  expect((await deliveries()).length).toBe(0);
});

it('separates alerts, confirmed reminders, unknown sender coverage and provider blocks', async () => {
  await preferences({ reactionReady: true });
  expect(await report()).toMatchObject({ total: 1, alerts: 1, statuses: { on: 0, unknown: 1 } });
  available();
  expect(await report()).toMatchObject({ statuses: { on: 1, unknown: 0 } });
  available(true);
  const data = await report();
  expect(data.statuses).toEqual({ on: 0, pending: 0, off: 0, blocked: 1, unknown: 0 });
  expect(data.unsubscribes.total).toBe(0);
  expect(data.provider).toMatchObject({ current: { total: 1 } });
  expect((await matches('', 'blocked')).accounts[0].restriction).toBe('provider');
});

it('paginates matching names and excludes non-Google accounts', async () => {
  await db.exec(`INSERT INTO users (id, email, name, google_id, blocked, created_at)
    SELECT gen_random_uuid(), 'tester'||n||'@example.org', 'Team Member', n::text, true, now()
    FROM generate_series(1, 11) n;
    INSERT INTO users (id, name) VALUES (gen_random_uuid(), 'Team Member')`);
  const first = await matches('tEam');
  expect(first.total).toBe(11);
  expect(first.accounts).toHaveLength(10);
  const last = await matches('Team', 'blocked', 2);
  expect(last.accounts).toHaveLength(1);
  expect(first.accounts.map((item: {id:string}) => item.id)).not.toContain(last.accounts[0].id);
});

it('keeps restricted test sends out of activity after normal sending resumes', async () => {
  process.env.REACTLYVE_EMAIL_TEST_RECIPIENT = email;
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  delete process.env.REACTLYVE_EMAIL_TEST_RECIPIENT;
  expect((await db.query('SELECT is_test FROM email_deliveries')).rows).toEqual([{ is_test: true }]);
  const overview = await report();
  expect(overview.deliveries).toHaveLength(3);
  for (const row of overview.deliveries) expect(row).toMatchObject({ sent: 0, delivered: 0, failed: 0, rejected: 0 });
  expect((await matches(email)).accounts[0].sent).toBe(0);
});

it('checks a newly accepted message without replaying it, limits polling and records a terminal failure', async () => {
  process.env.REACTLYVE_BREVO_POLL_ONLY = 'true';
  delete process.env.REACTLYVE_REMINDERS_FROM;
  await preferences({ reactionReady: true });
  await newReaction('approved');
  const messageId = '<receipt@relay.example.org>';
  outbound.mockResolvedValueOnce(Response.json({ messageId }, { status: 201 }));
  await runEmailBatch();
  expect((await report()).deliveries[0]).toMatchObject({ sent: 1, delivered: 0, failed: 0 });
  await db.exec('UPDATE email_deliveries SET next_check_at = now()');
  const check = jest.mocked(getDeliveryOutcome);
  check.mockImplementationOnce(async (id, matches, filter) => {
    expect(id).toBe(messageId);
    expect(matches(email)).toBe(true);
    expect(matches('other@example.org')).toBe(false);
    expect(filter).toBe('delivered');
    return null;
  });
  await checkDeliveryReceipt();
  await db.exec('UPDATE email_deliveries SET next_check_at = now()');
  await checkDeliveryReceipt();
  expect(check).toHaveBeenCalledTimes(1);
  await db.exec('UPDATE reminder_permission_budget SET next_delivery_poll = NULL');
  check.mockResolvedValueOnce('failed');
  await checkDeliveryReceipt();
  expect(check.mock.calls[1][2]).toBe('hardBounces');
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  const stats = await report();
  expect(stats.deliveries[0]).toMatchObject({ kind: 'reaction_ready', sent: 1, failed: 1, delivered: 0 });
  expect((await matches(email)).accounts).toMatchObject([{ sent: 1, failures: 1 }]);
  expect(JSON.stringify(stats)).not.toContain(messageId);
  await db.exec("UPDATE email_deliveries SET attempted_at = now() - interval '31 days'");
  expect((await report()).deliveries[0]).toMatchObject({ sent: 0, failed: 0 });
  expect((await matches(email)).accounts).toMatchObject([{ sent: 0, failures: 0 }]);
});

async function dueReceipt() {
  process.env.REACTLYVE_BREVO_POLL_ONLY = 'true';
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  await db.exec('UPDATE email_deliveries SET next_check_at = now()');
}

const advanceReceipt = () => db.exec(`
  UPDATE reminder_permission_budget SET next_delivery_poll = now();
  UPDATE email_deliveries SET next_check_at = now() WHERE next_check_at IS NOT NULL`);

it('shares one filtered request across workers, then rechecks delayed delivery after a round', async () => {
  await dueReceipt();
  const check = jest.mocked(getDeliveryOutcome);
  for (const expected of ['delivered', 'hardBounces', 'blocked', 'invalid', 'error']) {
    await advanceReceipt();
    const previous = check.mock.calls.length;
    await Promise.all([checkDeliveryReceipt(), checkDeliveryReceipt()]);
    expect(check).toHaveBeenCalledTimes(previous + 1);
    expect(check.mock.calls[previous][2]).toBe(expected);
  }
  expect((await db.query(`SELECT check_count, status, next_check_at > now() + interval '14 minutes' AS waiting
    FROM email_deliveries`)).rows).toEqual([{ status: 'sent', check_count: 5, waiting: true }]);
  await advanceReceipt();
  check.mockResolvedValueOnce('delivered');
  await checkDeliveryReceipt();
  expect(check.mock.calls[5][2]).toBe('delivered');
  await advanceReceipt();
  await checkDeliveryReceipt();
  expect(check).toHaveBeenCalledTimes(6);
  expect(await deliveries()).toMatchObject([{ status: 'delivered' }]);
  expect(sent()).toHaveLength(1);
});

it('keeps a 429 pause across workers and retries the same filter after the pause', async () => {
  await dueReceipt();
  const check = jest.mocked(getDeliveryOutcome);
  check.mockResolvedValueOnce({ retryAt: new Date(Date.now() + 2 * hour) });
  await checkDeliveryReceipt();
  expect((await db.query(`SELECT next_delivery_poll > now() + interval '1 hour' AS waiting
    FROM reminder_permission_budget`)).rows).toEqual([{ waiting: true }]);
  await db.exec('UPDATE email_deliveries SET next_check_at = now()');
  await checkDeliveryReceipt();
  expect(check).toHaveBeenCalledTimes(1);
  await advanceReceipt();
  await checkDeliveryReceipt();
  expect(check.mock.calls.map(call => call[2])).toEqual(['delivered', 'delivered']);
  expect(sent()).toHaveLength(1);
});

it('ends inconclusive polling without guessing a failure or resending', async () => {
  await dueReceipt();
  await db.exec('UPDATE email_deliveries SET check_count = 29');
  await checkDeliveryReceipt();
  expect((await db.query('SELECT status, next_check_at FROM email_deliveries')).rows)
    .toEqual([{ status: 'sent', next_check_at: null }]);
  await advanceReceipt();
  await checkDeliveryReceipt();
  expect(getDeliveryOutcome).toHaveBeenCalledTimes(1);
  expect(sent()).toHaveLength(1);
});

async function newReaction(status = 'pending') {
  await db.query('INSERT INTO messages VALUES ($1, $2)', [message, user]);
  await db.query('INSERT INTO reactions(id, messageid, videourl, moderation_status) VALUES ($1,$2,$3,$4)',
    [reaction, message, 'private-video', status]);
}

beforeAll(async () => {
  (query as jest.Mock).mockImplementation((text, args) => db.query(text, args));
  await db.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY, email text, google_id text, blocked boolean DEFAULT false, created_at timestamp, name text);
    CREATE TABLE messages(id uuid PRIMARY KEY, senderid uuid);
    CREATE TABLE reactions(id uuid PRIMARY KEY, messageid uuid, videourl text, moderation_status text);
  `);
  const migration = readFileSync(join(__dirname, '../../migrations/202612311800_engagement_email.sql'), 'utf8');
  await db.exec(migration);
  await db.exec(migration);
  for (const file of ['202701010300_email_invitation', '202701010301_email_reporting', '202701010600_email_report_scope']) {
    const sql = readFileSync(join(__dirname, '../../migrations/' + file + '.sql'), 'utf8');
    await db.exec(sql);
    await db.exec(sql);
  }
  const app = express();
  app.use('/api/email', emailLinks);
  app.use('/api/webhooks', brevoEvents);
  app.use(express.json());
  app.get('/report', emailReport);
  app.post('/report/search', searchEmailAccounts);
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
  jest.mocked(getSenderSuppressionReport).mockReset().mockResolvedValue(null);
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
  const path = optOutPath('Turn off reaction alerts');
  const confirm = await http(base + path + '?_se=decorated');
  expect(confirm.status).toBe(200);
  expect(confirm.headers.get('referrer-policy')).toBe('no-referrer');
  const form = await confirm.text();
  expect(form).toContain('action="' + path + '"');
  expect(form).not.toContain('decorated');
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
  const path = optOutPath('Unsubscribe from marketing emails');
  expect((await http(base + path, { method: 'POST' })).status).toBe(200);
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

it('sends one seven-day suggestion despite later reactions and keeps alerts on after marketing opt-out', async () => {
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
  const path = optOutPath('Unsubscribe from marketing emails');
  expect(await (await preferences({ reactionReady: true })).json())
    .toMatchObject({ reactionReady: true, marketingSuppressed: false });
  const response = await http(base + path, {
    method: 'POST', body: new URLSearchParams({ 'List-Unsubscribe': 'One-Click' }),
  });
  expect(response.status).toBe(200);
  expect(await (await preferences()).json()).toMatchObject({ available: true, reactionReady: true, marketingSuppressed: true });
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

it('rejects stale webhook credentials in poll-only mode without changing preferences or delivery status', async () => {
  process.env.REACTLYVE_BREVO_POLL_ONLY = 'true';
  delete process.env.REACTLYVE_REMINDERS_FROM;
  await preferences({ reactionReady: true });
  await newReaction('approved');
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  const tags = sent()[0].tags;
  (query as jest.Mock).mockClear();
  expect((await event('hard_bounce')).status).toBe(401);
  expect((await event('unsubscribed', tags)).status).toBe(401);
  expect((await event('delivered', tags)).status).toBe(401);
  expect(query).not.toHaveBeenCalled();
  expect(await deliveries()).toMatchObject([{ status: 'sent' }]);
  expect(await (await preferences()).json()).toMatchObject({ reactionReady: true, marketingSuppressed: false });
  // Reactlyve's direct opt-out remains available when the webhook is closed.
  const path = optOutPath('Turn off reaction alerts');
  expect((await http(base + path, { method: 'POST' })).status).toBe(200);
  expect((await (await preferences()).json()).reactionReady).toBe(false);
});

it('never treats engagement events as delivery, an opt-in or an opt-out', async () => {
  await runEmailBatch();
  expect(sent()).toHaveLength(1);
  (query as jest.Mock).mockClear();
  for (const type of ['opened', 'unique_opened', 'click', 'loadedByProxy']) {
    expect((await event(type, sent()[0].tags)).status).toBe(204);
  }
  expect(query).not.toHaveBeenCalled();
  expect(await deliveries()).toMatchObject([{ status: 'sent' }]);
  expect(await (await preferences()).json()).toMatchObject({ reactionReady: false, marketingSuppressed: false });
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
