import { blockedBySender, brevoConfigured, sendBrevo, type EmailKind } from './brevo';
import { acceptThisSite } from '../utils/acceptThis';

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

test('sends only the requested alert with a signed-in dashboard link and separate opt-out', async () => {
  expect(brevoConfigured()).toBe(true);
  expect(await sendBrevo(delivery)).toBe('sent');
  expect(fetch).toHaveBeenCalledTimes(1);
  const [endpoint, request] = jest.mocked(fetch).mock.calls[0];
  expect(endpoint).toBe('https://api.brevo.com/v3/smtp/email');
  expect(request).toMatchObject({
    method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
    headers: { 'api-key': key, 'Content-Type': 'application/json' },
  });
  const payload = JSON.parse(String(request?.body));
  expect(payload).toMatchObject({
    sender: { name: 'Reactlyve', email: from },
    to: [{ email: delivery.email, contactPixelTrackingConsent: false, removeTrackingPixel: true }],
    tags: ['reactlyve-reaction_ready', 'delivery-' + delivery.deliveryId],
    headers: {
      'List-Unsubscribe': '<' + delivery.unsubscribeUrl + '>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      idempotencyKey: delivery.deliveryId,
    },
  });
  expect(payload.htmlContent).toContain(delivery.unsubscribeUrl);
  expect(payload.textContent).toContain(delivery.unsubscribeUrl);
  for (const body of [payload.textContent, payload.htmlContent]) {
    expect(body).toContain('https://reactlyve.com/dashboard');
    expect(body).toContain('Turn off reaction alerts');
    expect(body).not.toMatch(/acceptthis|create|pricing|offer|marketing|<img|\/view\/|passcode/i);
    expect(body).not.toContain(delivery.email);
    expect(body).not.toContain(key);
  }
});

test.each([
  ['getting_started', 'birthday-1', 'Need inspiration for your first surprise?'],
  ['next_surprise', 'long-distance-2', 'Who would you surprise next?'],
] as const)('%s sends an editable idea and both marketing controls', async (kind, idea, subject) => {
  process.env.REACTLYVE_EMAIL_FROM = 'hello@reactlyve.com';
  expect(await sendBrevo({ ...delivery, kind })).toBe('sent');
  const payload = JSON.parse(String(jest.mocked(fetch).mock.calls[0][1]?.body));
  expect(payload.subject).toBe(subject);
  expect(payload.tags).toEqual(['reactlyve-' + kind, 'delivery-' + delivery.deliveryId]);
  for (const body of [payload.textContent, payload.htmlContent]) {
    expect(body).toContain('https://reactlyve.com/create?idea=' + idea);
    expect(body).toContain('Unsubscribe from marketing emails');
    expect(body).toContain('https://acceptthis.co.uk/#preferences/' + acceptThisSite);
    expect(body).toContain('based on your Reactlyve activity');
    expect(body).not.toContain('Turn off reaction alerts');
  }
});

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
