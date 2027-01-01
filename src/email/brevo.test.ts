import {
  blockedBySender, brevoConfigured, getDeliveryOutcome, getSenderSuppressionReport, getSenderSuppressionSummary,
  sendBrevo, type EmailKind,
} from './brevo';
import { acceptThisSite } from '../utils/acceptThis';
import { escapeHtml, renderEmail } from './templates';

const delivery = {
  kind: 'reaction_ready' as EmailKind,
  email: 'sender+alerts@example.com',
  deliveryId: '0080efeb-d7ec-4b02-8b89-2ac44398223a',
  unsubscribeUrl: 'https://api.reactlyve.com/api/email/unsubscribe/' + 'cd'.repeat(32),
};
const env = process.env;
const key = 'test-only-local-brevo-key';
const from = 'alerts@mail.reactlyve.com';

beforeEach(() => {
  process.env = { ...env, REACTLYVE_BREVO_API_KEY: key, REACTLYVE_EMAIL_FROM: from };
  delete process.env.REACTLYVE_BREVO_CLIENT_ID;
  delete process.env.REACTLYVE_BREVO_CLIENT_SECRET;
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ messageId: 'test-message' }, { status: 201 }));
});
afterEach(() => {
  jest.restoreAllMocks();
  process.env = env;
});

test.each([
  ['reaction_ready', 'Your reaction is ready to watch', 'Open my dashboard', 'https://reactlyve.com/dashboard'],
  ['getting_started', 'Need inspiration for your first surprise?', 'Make this idea my own', 'https://reactlyve.com/create?idea=birthday-1'],
  ['next_surprise', 'Who would you surprise next?', 'Write my invitation', 'https://reactlyve.com/create?idea=long-distance-2'],
] as const)('%s posts one branded message with equivalent HTML, text and scoped controls', async (kind, subject, action, url) => {
  const alert = kind === 'reaction_ready';
  const sender = alert ? from : 'hello@reactlyve.com';
  process.env.REACTLYVE_EMAIL_FROM = sender;
  expect(brevoConfigured()).toBe(true);
  expect(await sendBrevo({ ...delivery, kind })).toBe('sent');
  expect(fetch).toHaveBeenCalledTimes(1);
  const [endpoint, request] = jest.mocked(fetch).mock.calls[0];
  expect(endpoint).toBe('https://api.brevo.com/v3/smtp/email');
  expect(request).toMatchObject({
    method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
    headers: { 'api-key': key, 'Content-Type': 'application/json' },
  });
  const payload = JSON.parse(String(request?.body));
  expect(payload).toEqual({
    sender: { name: 'Reactlyve', email: sender },
    replyTo: { name: 'Reactlyve', email: 'support@reactlyve.com' },
    to: [{ email: delivery.email, contactPixelTrackingConsent: false, removeTrackingPixel: true }],
    subject, htmlContent: expect.any(String), textContent: expect.any(String),
    tags: ['reactlyve-' + kind, 'delivery-' + delivery.deliveryId],
    headers: {
      'List-Unsubscribe': '<' + delivery.unsubscribeUrl + '>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      idempotencyKey: delivery.deliveryId,
    },
  });
  const { htmlContent: html, textContent: text } = payload;
  const reason = alert ? 'You asked Reactlyve to email you when a reaction is ready.'
    : 'You chose to receive personalised emails based on your Reactlyve activity.';
  const stop = alert ? 'Turn off reaction alerts' : 'Unsubscribe from marketing emails';
  const preferences = 'https://acceptthis.co.uk/#preferences/' + acceptThisSite;
  expect(text.split('\n\n')).toEqual([
    'Reactlyve', subject, expect.stringMatching(/^\S[^\n]+$/), ...(alert ? [] : [expect.stringMatching(/^“.+”$/)]),
    `${action}\n${url}`, reason, `${stop}\n${delivery.unsubscribeUrl}`,
    ...(alert ? [] : [`Manage contact preferences\n${preferences}`]), 'support@reactlyve.com',
  ]);
  expect(html).toContain(`<title>${subject}</title>`);
  expect(html).toMatch(/<h1\b[^>]*>[^<]+<\/h1>/);
  expect(html).toContain('max-width:560px');
  expect(html).toContain('color:#b91a43');
  expect(html).not.toMatch(/<(?:img|script|link|style|iframe)\b|\bsrc=|url\(/i);
  expect([...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(match => match.slice(1))).toEqual([
    [url, action], [delivery.unsubscribeUrl, stop],
    ...(alert ? [] : [[preferences, 'Manage contact preferences']]),
    ['mailto:support@reactlyve.com', 'support@reactlyve.com'],
  ]);
  // Compare every visible word, including the fixed example, in reading order.
  const visible = html.slice(html.indexOf('<body')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  expect(visible).toBe(escapeHtml(text.replace(/^https:\/\/.*$/gm, '').replace(/\s+/g, ' ').trim()));
  for (const body of [text, html]) {
    expect(body).not.toMatch(/\/view\/|passcode|private-video|utm_|_se=/i);
    expect(body).not.toContain(delivery.email);
    expect(body).not.toContain(key);
    if (alert) expect(body).not.toMatch(/acceptthis|create|pricing|offer|marketing/i);
    else expect(body).not.toContain('Turn off reaction alerts');
  }
});

test('escapes HTML text and quoted attributes without treating markup as content', () => {
  expect(escapeHtml(`A&B <"test" 'value'>`)).toBe('A&amp;B &lt;&quot;test&quot; &#39;value&#39;&gt;');
});

test('keeps a long address in the envelope alone', async () => {
  const email = 'a'.repeat(64) + '@' + ('b'.repeat(58) + '.').repeat(3) + 'example.test';
  expect(await sendBrevo({ ...delivery, email })).toBe('sent');
  const { to, ...message } = JSON.parse(String(jest.mocked(fetch).mock.calls[0][1]?.body));
  expect(to[0].email).toBe(email);
  expect(JSON.stringify(message)).not.toContain(email);
});

test.each(['?utm_source=test', '#fragment', '" onclick="test', '\r\nBcc: test@example.org', '/extra'])(
  'rejects additions to a valid opt-out before rendering or requesting credentials (%#)', async suffix => {
    oauth('invalid-link');
    const unsubscribeUrl = delivery.unsubscribeUrl + suffix;
    expect(renderEmail(delivery.kind, unsubscribeUrl)).toBeNull();
    expect(await sendBrevo({ ...delivery, unsubscribeUrl })).toBe('rejected');
    expect(fetch).not.toHaveBeenCalled();
  }
);

test.each([
  ['', from], ['bad key\r\n', from], [key, ''], [key, 'hi@reactlyve.com.fake.test'],
  [key, 'hi@example.com'], [key, 'a@evilreactlyve.com'], [key, 'a@.reactlyve.com'],
  [key, 'sender@reactlyve.com\r\ncc:someone@example.com'],
])('skips delivery with missing or invalid credentials (%#)', async (keyValue, fromValue) => {
  process.env.REACTLYVE_BREVO_API_KEY = keyValue;
  process.env.REACTLYVE_EMAIL_FROM = fromValue;
  expect(brevoConfigured()).toBe(false);
  expect(await sendBrevo(delivery)).toBe('rejected');
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  { unsubscribeUrl: 'https://reactlyve.com@other.example/unsubscribe' },
  { unsubscribeUrl: 'https://api.reactlyve.com/unsubscribe>\r\nAnother: header' },
  { unsubscribeUrl: 'http://reactlyve.com/unsubscribe' },
  { deliveryId: '123\nabc' },
  { email: 'sender@example.com,b@example.com' },
])('rejects unsafe delivery metadata before contacting Brevo (%#)', async input => {
  expect(await sendBrevo({ ...delivery, ...input })).toBe('rejected');
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  [400, 'rejected'], [401, 'rejected'], [429, 'rejected'],
  [408, 'unknown'], [500, 'unknown'], [201, 'unknown'], [200, 'unknown'],
])('handles HTTP %i without retrying or assuming acceptance', async (status, expected) => {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status }));
  expect(await sendBrevo(delivery)).toBe(expected);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('an ambiguous timeout is never retried', async () => {
  jest.mocked(fetch).mockRejectedValueOnce(new Error('timeout'));
  expect(await sendBrevo(delivery)).toBe('unknown');
  expect(fetch).toHaveBeenCalledTimes(1);
});

const tokenUrl = 'https://api.brevo.com/realms/partner/oauth/token';
const read = 'transactional.email:read';
const write = 'transactional.email:write';
const clientSecret = 'local+fixture&=%';
function oauth(name: string) {
  process.env.REACTLYVE_BREVO_CLIENT_ID = name;
  process.env.REACTLYVE_BREVO_CLIENT_SECRET = clientSecret;
}
function grant(scope: string, token: string) {
  return Response.json({ token_type: 'Bearer', access_token: token, expires_in: 3600, scope });
}
const empty = () => Response.json({ contacts: [], count: 0 });
const page = Array.from({ length: 100 }, (_, i) => ({ email: `member${i}@example.org`, senderEmail: from }));

test('uses separate, scoped credentials for sender reads and sends and never shares secret material', async () => {
  oauth('read-write');
  delete process.env.REACTLYVE_BREVO_API_KEY;
  expect(brevoConfigured()).toBe(true);
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(grant(read, 'read-token')).mockResolvedValueOnce(empty())
    .mockResolvedValueOnce(grant(write, 'write-token'));
  expect(await blockedBySender()).toEqual(new Set());
  expect(await sendBrevo(delivery)).toBe('sent');
  expect(mock).toHaveBeenCalledTimes(4);
  for (const [index, scope, token] of [[0, read, 'read-token'], [2, write, 'write-token']] as const) {
    const [endpoint, options] = mock.mock.calls[index];
    expect(endpoint).toBe(tokenUrl);
    expect(options).toMatchObject({
      method: 'POST', cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    expect(Object.fromEntries(new URLSearchParams(String(options?.body)))).toEqual({
      grant_type: 'client_credentials', scope, client_id: 'read-write', client_secret: clientSecret,
    });
    const request = mock.mock.calls[index + 1][1];
    expect(request?.headers).toHaveProperty('Authorization', 'Bearer ' + token);
    expect(request?.headers).not.toHaveProperty('api-key');
    expect(JSON.stringify(request)).not.toContain(clientSecret);
  }
});

test('partial or reused credentials disable both operations, even with a valid API key', async () => {
  oauth('partial');
  for (const value of ['', ' ', 'partial', key, 'b'.repeat(64)]) {
    process.env.REACTLYVE_EMAIL_HASH_KEY = 'b'.repeat(64);
    process.env.REACTLYVE_BREVO_CLIENT_SECRET = value;
    expect(brevoConfigured()).toBe(false);
    expect(await sendBrevo(delivery)).toBe('rejected');
    expect(await blockedBySender()).toBeNull();
  }
  delete process.env.REACTLYVE_BREVO_CLIENT_SECRET;
  expect(brevoConfigured()).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

test('no API key fallback on malformed, failed, over-scoped or short grants', async () => {
  oauth('invalid');
  const mock = jest.mocked(fetch);
  mock.mockRejectedValueOnce(new Error(clientSecret))
    .mockResolvedValueOnce(new Response('', { status: 400 }))
    .mockResolvedValueOnce(new Response('malformed'))
    .mockResolvedValueOnce(grant(write + ' contacts:read', 'broad'))
    .mockResolvedValueOnce(grant(write, 'bad\nvalue'))
    .mockResolvedValueOnce(Response.json({ token_type: 'Bearer', access_token: 'test', expires_in: 15 }));
  for (let i = 0; i < 6; i++) expect(await sendBrevo(delivery)).toBe('rejected');
  expect(mock.mock.calls.map(([url]) => url)).toEqual(Array(6).fill(tokenUrl));
});

test('concurrent reads share token renewal but each obtains fresh suppressions', async () => {
  oauth('concurrent');
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(grant(read, 'first')).mockResolvedValueOnce(empty()).mockResolvedValueOnce(empty());
  expect(await Promise.all([blockedBySender(), blockedBySender()])).toEqual([new Set(), new Set()]);
  expect(mock).toHaveBeenCalledTimes(3);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3590_000);
  mock.mockResolvedValueOnce(grant(read, 'renewed')).mockResolvedValueOnce(empty());
  expect(await blockedBySender()).toEqual(new Set());
  expect(mock.mock.calls[4][1]?.headers).toEqual({ Authorization: 'Bearer renewed' });
  process.env.REACTLYVE_BREVO_CLIENT_SECRET = 'rotated';
  mock.mockResolvedValueOnce(grant(read, 'rotated')).mockResolvedValueOnce(empty());
  expect(await blockedBySender()).toEqual(new Set());
  expect(mock.mock.calls[6][1]?.headers).toEqual({ Authorization: 'Bearer rotated' });
});

test('a rejected bearer token is discarded for the next delivery without replaying the first', async () => {
  oauth('revoked');
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(grant(write, 'old')).mockResolvedValueOnce(new Response('', { status: 401 }))
    .mockResolvedValueOnce(grant(write, 'fresh'));
  expect(await sendBrevo(delivery)).toBe('rejected');
  expect(mock).toHaveBeenCalledTimes(2);
  expect(await sendBrevo({ ...delivery, deliveryId: 'ef71b61a-1c76-4aee-9e2d-db8e1878997f' })).toBe('sent');
  expect(mock.mock.calls[3][1]?.headers).toHaveProperty('Authorization', 'Bearer fresh');
});

test('filters every page by the app sender and normalises addresses', async () => {
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(Response.json({ contacts: page, count: 101 }))
    .mockResolvedValueOnce(Response.json({ contacts: [{ senderEmail: from.toUpperCase(), email: ' USER@EXAMPLE.ORG ' }], count: 101 }));
  expect(await blockedBySender()).toEqual(new Set([...page.map(row => row.email), 'user@example.org']));
  expect(mock).toHaveBeenCalledTimes(2);
  mock.mock.calls.forEach(([endpoint, options], i) => {
    const url = new URL(String(endpoint));
    expect(url.origin + url.pathname).toBe('https://api.brevo.com/v3/smtp/blockedContacts');
    expect(Object.fromEntries(url.searchParams)).toEqual({ senders: from, limit: '100', offset: String(i * 100) });
    expect(options).toMatchObject({
      method: 'GET', headers: { 'api-key': key }, redirect: 'error', cache: 'no-store', signal: expect.any(AbortSignal),
    });
  });
});

test.each([
  {}, { contacts: [], count: -1 }, { contacts: page, count: 1 }, { contacts: [], count: 1 },
  { contacts: [{ email: 'bad', senderEmail: from }], count: 1 },
  { contacts: [{ email: delivery.email, senderEmail: 'another@reactlyve.com' }], count: 1 },
  { contacts: [{ email: delivery.email }], count: 1 },
])('skips the batch on malformed data or a cross-sender result (%#)', async body => {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json(body));
  expect(await blockedBySender()).toBeNull();
});

test('a changed total, second-page failure or timeout discards the entire list', async () => {
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(Response.json({ contacts: page, count: 101 }))
    .mockResolvedValueOnce(Response.json({ contacts: page.slice(0, 2), count: 102 }))
    .mockResolvedValueOnce(Response.json({ contacts: page, count: 101 }))
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockRejectedValueOnce(new Error('timeout'));
  for (let i = 0; i < 3; i++) expect(await blockedBySender()).toBeNull();
  expect(mock).toHaveBeenCalledTimes(5);
});

test('the admin breakdown counts distinct addresses and only explicit email opt-outs', async () => {
  const asOf = '2026-12-31T12:00:00.000Z';
  const since = '2026-12-01T12:00:00.000Z';
  const older = '2026-12-01T11:59:59Z';
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(asOf));
  const row = (local: string, code: string, blockedAt: string) => ({
    email: local + '@example.org', senderEmail: from, blockedAt, reason: { code, message: 'Unsubscribed' },
  });
  const contacts = [
    row('a', 'unsubscribedViaEmail', since), row('A', 'unsubscribedViaEmail', since),
    row('b', 'hardBounce', older), row('c', 'contactFlaggedAsSpam', asOf),
    row('d', 'unsubscribedViaApi', '2026-12-01T15:00:00+02:00'),
    row('e', 'unsubscribedViaMA', '2026-11-31T12:00:00Z'), row('f', 'adminBlocked', '2027-01-01T00:00:00Z'),
    row('g', 'unknown', older),
    row('h', 'unsubscribedViaEmail', older), row('h', 'hardBounce', asOf),
  ];
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ contacts, count: contacts.length }));
  const report = await getSenderSuppressionSummary();
  expect(report).toEqual({
    sender: from, asOf, since, coverage: 'current-suppressions', undated: 3,
    current: { total: 8, unsubscribedViaEmail: 1, hardBounce: 1, complaint: 1, other: 5 },
    recent: { total: 3, unsubscribedViaEmail: 1, hardBounce: 0, complaint: 1, other: 1 },
  });
  expect(JSON.stringify(report)).not.toContain('example.org');
});

test('concurrent dashboard reads share only the sender aggregate, never the worker blocklist', async () => {
  process.env.REACTLYVE_EMAIL_FROM = 'updates@reactlyve.com';
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(empty()).mockResolvedValueOnce(empty()).mockResolvedValueOnce(empty());
  const [first, second] = await Promise.all([getSenderSuppressionSummary(), getSenderSuppressionSummary()]);
  expect(first?.current.total).toBe(0);
  expect(first).toEqual(second);
  expect(await getSenderSuppressionSummary()).toEqual(first);
  expect(mock).toHaveBeenCalledTimes(1);
  expect(await blockedBySender()).toEqual(new Set());
  expect(mock).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(now + 61_000);
  expect((await getSenderSuppressionSummary())?.asOf).not.toEqual(first?.asOf);
  expect(mock).toHaveBeenCalledTimes(3);
  process.env.REACTLYVE_EMAIL_FROM = from;
  mock.mockResolvedValueOnce(Response.json({ contacts: page, count: 101 }))
    .mockResolvedValueOnce(Response.json({ contacts: [{ ...page[0], senderEmail: 'another@example.com' }], count: 101 }));
  expect(await getSenderSuppressionSummary()).toBeNull();
  expect(await getSenderSuppressionSummary()).toBeNull();
  expect(mock).toHaveBeenCalledTimes(5);
  clock.mockReturnValue(now + 77_000);
  mock.mockResolvedValueOnce(empty());
  expect((await getSenderSuppressionSummary())?.sender).toEqual(from);
});

test('account restrictions and totals share one sender snapshot without serialising the membership index', async () => {
  const senderEmail = 'status@mail.reactlyve.com';
  process.env.REACTLYVE_EMAIL_FROM = senderEmail;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:00Z'));
  const contacts = [
    { senderEmail, email: ' Owner@Example.org ', reason: { code: 'hardBounce' } },
    { senderEmail, email: 'another@example.org', reason: { code: 'unsubscribedViaEmail' } },
  ];
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(Response.json({ contacts, count: 2 })).mockResolvedValueOnce(empty());
  const [report, summary] = await Promise.all([getSenderSuppressionReport(), getSenderSuppressionSummary()]);
  expect(mock).toHaveBeenCalledTimes(1);
  expect(report?.summary).toBe(summary);
  expect(report?.summary.current).toMatchObject({ total: 2, hardBounce: 1, unsubscribedViaEmail: 1 });
  expect(report?.isBlocked('owner@example.org')).toBe(true);
  expect(report?.isBlocked(' ANOTHER@EXAMPLE.ORG ')).toBe(true);
  expect(report?.isBlocked('unrelated@example.org')).toBe(false);
  expect(JSON.parse(JSON.stringify(report))).toEqual({ summary });
  expect(JSON.stringify(report)).not.toMatch(/example\.org/i);

  clock.mockReturnValue(Date.now() + 61_000);
  const fresh = await getSenderSuppressionReport();
  expect(fresh?.isBlocked('owner@example.org')).toBe(false);
  expect(fresh?.summary.current.total).toBe(0);
  expect(mock).toHaveBeenCalledTimes(2);

  process.env.REACTLYVE_EMAIL_FROM = from;
  mock.mockResolvedValueOnce(Response.json({ contacts, count: 2 }));
  expect(await getSenderSuppressionReport()).toBeNull();
  expect(await getSenderSuppressionSummary()).toBeNull();
  expect(mock).toHaveBeenCalledTimes(3);
});

const messageId = '<202701.123+456@relay.example.org>';
const eventRow = { messageId, email: delivery.email.toUpperCase(), from, event: 'delivered' };
const recipientMatches = (email: string) => email === delivery.email;

test('provides only the exact accepted ID for reconciliation, without changing delivery on observer failure', async () => {
  const onAccepted = jest.fn(() => { throw new Error('test observer'); });
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ messageId }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ messageId: 'multiple,ids' }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ messageId }, { status: 400 }));
  expect(await sendBrevo({ ...delivery, onAccepted })).toBe('sent');
  expect(onAccepted).toHaveBeenCalledWith(messageId);
  expect(await sendBrevo({ ...delivery, onAccepted })).toBe('unknown');
  expect(await sendBrevo({ ...delivery, onAccepted })).toBe('rejected');
  expect(onAccepted).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test('requests delivery alone for the locally stored message ID', async () => {
  oauth('events-read');
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(grant(read, 'read-status')).mockResolvedValueOnce(Response.json({
    events: [{ ...eventRow, from: undefined }],
  }));
  expect(await getDeliveryOutcome(messageId, recipientMatches, 'delivered')).toBe('delivered');
  expect(mock).toHaveBeenCalledTimes(2);
  const [endpoint, options] = mock.mock.calls[1];
  const url = new URL(String(endpoint));
  expect(url.origin + url.pathname).toBe('https://api.brevo.com/v3/smtp/statistics/events');
  expect(Object.fromEntries(url.searchParams)).toEqual({ messageId, event: 'delivered', limit: '100', days: '30' });
  expect(options).toMatchObject({
    headers: { Authorization: 'Bearer read-status' }, redirect: 'error', method: 'GET', cache: 'no-store',
  });
});

test.each(['hardBounces', 'invalid', 'blocked', 'error'] as const)('requests only %s for the same ID', async event => {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ events: [{ ...eventRow, event }] }));
  expect(await getDeliveryOutcome(messageId, recipientMatches, event)).toBe('failed');
  expect(fetch).toHaveBeenCalledTimes(1);
  const url = new URL(String(jest.mocked(fetch).mock.calls[0][0]));
  expect(url.searchParams.getAll('event')).toEqual([event]);
  expect(url.searchParams.getAll('messageId')).toEqual([messageId]);
});

test('never requests an unfiltered or ambiguous provider report', async () => {
  for (const id of ['', ' ', 'id1,id2', '<malformed', 'a'.repeat(513), 'id\r\ncc', '?tag=x']) {
    expect(await getDeliveryOutcome(id, recipientMatches, 'delivered')).toBeNull();
  }
  for (const event of [undefined, '', 'opened', 'clicks', 'loadedByProxy', 'requests', 'bounces', 'softBounces']) {
    // Guard also applies to unexpected runtime inputs outside the TypeScript contract.
    expect(await getDeliveryOutcome(messageId, recipientMatches, event as 'delivered')).toBeNull();
  }
  expect(fetch).not.toHaveBeenCalled();
});

test('rejects cross-sender, cross-delivery, malformed, incomplete and contradictory results', async () => {
  for (const events of [
    [], null, [eventRow, { ...eventRow, from: 'other@example.org' }],
    [eventRow, { ...eventRow, messageId: '<other@example.org>' }],
    [eventRow, { ...eventRow, email: 'someone@example.org' }], [eventRow, { ...eventRow, from: null }],
    [eventRow, { ...eventRow, event: 'hardBounces' }], Array(100).fill(eventRow),
    [eventRow, { ...eventRow, event: 'opened' }], [eventRow, { ...eventRow, event: 'clicks' }],
    ['requests', 'opened', 'clicks', 'unsubscribed', 'deferred', 'softBounces', 'bounces', 'spam']
      .map(event => ({ ...eventRow, event })),
  ]) {
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({ events }));
    expect(await getDeliveryOutcome(messageId, recipientMatches, 'delivered')).toBeNull();
  }
});

test('respects provider backoff for statistics without delaying sender suppression reads', async () => {
  const start = Date.parse('2025-01-01T00:00:00Z');
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'Retry-After': '120', 'x-sib-ratelimit-reset': '150' } }))
    .mockResolvedValueOnce(empty()).mockResolvedValueOnce(Response.json({ events: [eventRow] }));
  const pause = { retryAt: new Date(start + 150_000) };
  expect(await getDeliveryOutcome(messageId, recipientMatches, 'delivered')).toEqual(pause);
  clock.mockReturnValue(start + 121_000);
  expect(await getDeliveryOutcome(messageId, recipientMatches, 'error')).toEqual(pause);
  expect(mock).toHaveBeenCalledTimes(1);
  expect(await blockedBySender()).toEqual(new Set());
  clock.mockReturnValue(start + 151_000);
  expect(await getDeliveryOutcome(messageId, recipientMatches, 'delivered')).toBe('delivered');
});
