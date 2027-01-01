import type { Request, Response as ExpressResponse } from 'express';
import pool, { query } from '../config/database.config';
import { confirmPolicy, publishedPolicies, SignupError } from '../utils/acceptThis';
import { googleAccount, signupHash } from '../utils/signup';
import { inTransaction } from '../utils/transaction';
import { requestAcceptThisSignup } from '../utils/acceptThisTokens';
import { googleCallback, signup, signupPreferences } from './authController';

jest.mock('../utils/acceptThisTokens', () => ({ requestAcceptThisSignup: jest.fn() }));
jest.mock('../config/database.config', () => ({
  __esModule: true, default: { query: jest.fn() }, query: jest.fn(),
}));
jest.mock('../utils/transaction', () => ({ inTransaction: jest.fn() }));
jest.mock('../utils/acceptThis', () => ({
  ...jest.requireActual('../utils/acceptThis'), confirmPolicy: jest.fn(), publishedPolicies: jest.fn(),
}));

const db = query as jest.Mock;
const tx = jest.fn();
const origin = 'https://reactlyve.com';
const profile = { google_id: 'google-user', email: 'test@example.com', name: 'Example' };
const token = 'a'.repeat(64);
const challenge = 'a4474533-fe45-475b-a816-323cc2205b3a';
const policies = [{ kind: 'terms', version: 1 }, { kind: 'acceptable', version: 4 }];
const agreements = policies.map(policy => ({ ...policy, agreed: true }));
const receipts = policies.map((policy, i) => ({ ...policy, id: 'receipt-' + i, stamp: Date.now() }));
const result = (...rows: object[]) => ({ rows });
const env = process.env;

function request(method = 'POST', body: unknown = { agreements, challenge }, from = origin) {
  return {
    body, method, get: () => from, is: () => true, cookies: { pending_signup: token },
  } as unknown as Request;
}
function response() {
  return {
    status: jest.fn().mockReturnThis(), json: jest.fn(), redirect: jest.fn(), set: jest.fn(),
    clearCookie: jest.fn(), cookie: jest.fn(), end: jest.fn(),
  } as unknown as ExpressResponse;
}

beforeEach(() => {
  process.env = {
    ...env, FRONTEND_URL: origin, ACCEPTTHIS_SIGNUP_POLICIES: 'terms,acceptable',
    JWT_SECRET: 'test-only', JWT_EXPIRES_IN: '7d',
  };
  jest.resetAllMocks();
  db.mockResolvedValue(result({ reference: challenge }));
  (inTransaction as jest.Mock).mockImplementation(work => work({ query: tx }));
  (publishedPolicies as jest.Mock).mockResolvedValue(policies);
});
afterEach(() => { process.env = env; });

const form = {
  domain: 'reactlyve.com', form: 7, privacy: 2, days: 365,
  labels: { email: 'Send offers', updates: 'Send updates', sms: 'Send SMS' },
};
const choices = { email: false, updates: true, sms: false };
const preferences = { form: form.form, privacy: form.privacy, choices };
const marketing = requestAcceptThisSignup as jest.Mock;
const fetchOriginal = global.fetch;
const evidence = { reference: challenge, authority: 'workspace' };

describe('optional marketing consent', () => {
  beforeEach(() => { global.fetch = jest.fn(); });
  afterEach(() => {
    global.fetch = fetchOriginal;
    jest.useRealTimers();
  });

  function account(google_email_evidence: unknown = evidence, marketing_form: unknown = form) {
    policies.forEach(() => tx.mockResolvedValueOnce(result({ receipts, email: profile.email })));
    tx.mockResolvedValueOnce(result({ ...profile, google_email_evidence, marketing_form }));
    tx.mockResolvedValueOnce(result({ id: 'created', ...profile }));
  }

  it('ties the OAuth evidence to a fresh attempt and clears it on an unverified replacement', async () => {
    db.mockResolvedValue(result());
    await googleAccount({ ...profile, authority: 'workspace' });
    const [sql, params] = db.mock.calls[1];
    expect(params[7]).toEqual({ reference: params[1], authority: 'workspace' });
    expect(sql).toContain('google_email_evidence = EXCLUDED.google_email_evidence, marketing_form = NULL');
    await googleAccount(profile);
    expect(db.mock.calls[3][1][7]).toBeNull();
    expect(db.mock.calls[3][1][1]).not.toBe(params[1]);
  });

  it('returns only public fields from the authenticated form and saves the exact snapshot', async () => {
    marketing.mockResolvedValue(Response.json({ ...form, private: 'must not pass through' }));
    db.mockResolvedValueOnce(result({ reference: challenge })).mockResolvedValueOnce({ rowCount: 1 });
    const res = response();
    await signupPreferences(request('GET'), res);
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(marketing).toHaveBeenCalledWith({ method: 'GET', signal: expect.any(AbortSignal) });
    expect(db).toHaveBeenLastCalledWith(expect.stringContaining('SET marketing_form'), [signupHash(token), challenge, form]);
    expect(res.json).toHaveBeenCalledWith(form);
  });

  it('requires the correct origin and a live pending cookie before fetching a form', async () => {
    const res = response();
    await signupPreferences(request('GET', {}, 'https://example.org'), res);
    expect(res.status).toHaveBeenCalledWith(403);
    db.mockResolvedValueOnce(result());
    await signupPreferences(request('GET'), res);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(marketing).not.toHaveBeenCalled();
  });

  it.each([
    new Response(null, { status: 409 }),
    Response.json({ ...form, domain: 'foreign.example' }),
    Response.json({ ...form, privacy: '1' }),
    Response.json({ ...form, days: -1 }),
    Response.json({ ...form, labels: { email: '', sms: 'SMS' } }),
    Response.json({ ...form, labels: { email: 'Offers', unknown: 'Unsupported' } }),
    new Response('bad json'),
    null,
  ])('omits unavailable or invalid forms without interfering with signup %#', async remote => {
    if (remote) marketing.mockResolvedValue(remote);
    else marketing.mockRejectedValue(new Error('offline'));
    const res = response();
    await signupPreferences(request('GET'), res);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(db).toHaveBeenCalledTimes(1);
    account();
    await signup(request(), res);
    expect(res.json).toHaveBeenCalledWith({ success: true });
    expect(marketing).toHaveBeenCalledTimes(1);
  });

  it('submits once after commit, with the account email only, and suppresses the legacy handoff', async () => {
    account();
    const res = response();
    marketing.mockImplementation(async () => {
      expect(res.cookie).toHaveBeenCalled();
      expect(tx).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO users'), expect.any(Array));
      return Response.json({ id: 'first', revision: 1, stamp: Date.now(), expires: null }, { status: 201 });
    });
    const body = { challenge, agreements, preferences, email: 'fake@other.org', requestSignupEmail: true };
    await signup(request('POST', body), res);
    expect(res.json).toHaveBeenCalledWith({ success: true, marketing: 'confirmed' });
    expect(JSON.parse(marketing.mock.calls[0][0].body)).toEqual({ email: profile.email, ...preferences, confirmed: true });
    db.mockResolvedValueOnce(result());
    await signup(request('POST', body), res);
    expect(res.status).toHaveBeenLastCalledWith(401);
    expect(marketing).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('accepts the independent reminder choice only on a form that offered it', async () => {
    const offered = { ...form, labels: { reminders: 'Email me personalised reminders', profiling: 'Profile' } };
    const selected = { ...preferences, choices: { reminders: true, profiling: false } };
    marketing.mockResolvedValueOnce(Response.json(offered));
    db.mockResolvedValueOnce(result({ reference: challenge })).mockResolvedValueOnce({ rowCount: 1 });
    const res = response();
    await signupPreferences(request('GET'), res);
    expect(res.json).toHaveBeenCalledWith(offered);
    account(evidence, offered);
    marketing.mockResolvedValueOnce(Response.json({ id: 'first', revision: 1, stamp: Date.now(), expires: null }, { status: 201 }));
    await signup(request('POST', { agreements, challenge, preferences: selected }), res);
    expect(JSON.parse(marketing.mock.calls[1][0].body)).toEqual({ ...selected, email: profile.email, confirmed: true });
    account(evidence, offered);
    await signup(request('POST', { agreements, challenge, preferences: {
      ...selected, choices: { reminders: true, profiling: true },
    } }), response());
    expect(marketing).toHaveBeenCalledTimes(2);
  });

  it.each([null, { reference: 'previous', authority: 'gmail' }, { reference: challenge, authority: 'other' }])(
    'requests email verification when server evidence is missing or invalid %#', async value => {
      account(value);
      (global.fetch as jest.Mock).mockResolvedValue(Response.json({}, { status: 202 }));
      const res = response();
      await signup(request('POST', {
        challenge, agreements, preferences, email: 'fake@gmail.com', confirmed: true,
        authoritative: true, email_verified: true, hd: 'example.com',
      }), res);
      expect(marketing).not.toHaveBeenCalled();
      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
      expect(url).toBe('https://api.acceptthis.co.uk/signup/3b7e89a8-3c94-4bbd-a228-fb6d2475bdfb');
      expect(init.headers).toEqual({ 'Content-Type': 'application/json', Origin: origin });
      expect(JSON.parse(init.body)).toEqual({ ...preferences, email: profile.email });
      expect(res.json).toHaveBeenCalledWith({ success: true, marketing: 'requested' });
    }
  );

  it.each([
    null,
    { ...preferences, confirmed: true },
    { ...preferences, form: 8 },
    { ...preferences, privacy: 3 },
    { ...preferences, choices: { ...choices, updates: false } },
    { ...preferences, choices: { ...choices, sms: true } },
    { ...preferences, choices: { ...choices, partners: true } },
    { ...preferences, choices: { ...choices, email: 'true' } },
    { ...preferences, choices: { updates: true } },
  ])('ignores missing, stale, unchecked or forged choices and still creates the account %#', async selection => {
    account();
    const res = response();
    await signup(request('POST', { challenge, agreements, preferences: selection }), res);
    expect(res.json).toHaveBeenCalledWith({ success: true, marketing: 'unavailable' });
    expect(res.cookie).toHaveBeenCalled();
    expect(marketing).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('does not send choices without a server-side form or if the account transaction fails', async () => {
    const body = { challenge, agreements, preferences };
    const res = response();
    account(evidence, null);
    await signup(request('POST', body), res);
    expect(res.status).toHaveBeenCalledWith(200);
    policies.forEach(() => tx.mockResolvedValueOnce(result({ receipts, email: profile.email })));
    tx.mockResolvedValueOnce(result({ ...profile, google_email_evidence: evidence, marketing_form: form }));
    tx.mockRejectedValueOnce(new Error('account creation failed'));
    await signup(request('POST', body), res);
    expect(res.status).toHaveBeenLastCalledWith(503);
    expect(marketing).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([201, 400, 401, 409, 429, 500, 0])('keeps access on delivery failure or conflict (%i) without retrying', async status => {
    account();
    if (status) marketing.mockResolvedValue(Response.json({}, { status }));
    else marketing.mockRejectedValue(new Error('offline'));
    const res = response();
    await signup(request('POST', { challenge, agreements, preferences }), res);
    expect(res.cookie).toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ success: true, marketing: status === 409 ? 'unchanged' : 'unavailable' });
    expect(marketing).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('aborts a stalled delivery and still returns the active session', async () => {
    jest.useFakeTimers();
    account();
    marketing.mockReturnValue(new Promise(() => {}));
    const res = response();
    const pending = signup(request('POST', { challenge, agreements, preferences }), res);
    await jest.advanceTimersByTimeAsync(2500);
    await pending;
    expect(marketing.mock.calls[0][0].signal.aborted).toBe(true);
    expect(res.json).toHaveBeenCalledWith({ success: true, marketing: 'unavailable' });
    expect(res.cookie).toHaveBeenCalled();
  });
});

it('retains normal sign-in for existing users and immediate signup when disabled', async () => {
  const user = { id: 'existing' };
  db.mockResolvedValueOnce(result(user)).mockResolvedValueOnce(result());
  expect(await googleAccount(profile)).toEqual(user);
  expect(pool.query).not.toHaveBeenCalled();
  delete process.env.ACCEPTTHIS_SIGNUP_POLICIES;
  (pool.query as jest.Mock).mockResolvedValueOnce(result({ id: 'new' }));
  expect(await googleAccount(profile)).toEqual({ id: 'new' });
  expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO users'),
    expect.arrayContaining([null]));
  expect(publishedPolicies).not.toHaveBeenCalled();
});

it.each([undefined, '', 'terms', 'acceptable'])(
  'never creates an account on a production callback when the policy list is %j', async value => {
    process.env.NODE_ENV = 'production';
    if (value === undefined) delete process.env.ACCEPTTHIS_SIGNUP_POLICIES;
    else process.env.ACCEPTTHIS_SIGNUP_POLICIES = value;
    db.mockResolvedValueOnce(result());
    expect(await googleAccount(profile)).toEqual({ pendingSignup: expect.any(String) });
    expect(pool.query).not.toHaveBeenCalled();
    expect(confirmPolicy).not.toHaveBeenCalled();
    expect(db.mock.calls[1][0]).toContain('INSERT INTO pending_signups');
  }
);

it('defers creation, generates a short-lived opaque cookie and redirects the new Google identity', async () => {
  db.mockResolvedValueOnce(result());
  const user = await googleAccount(profile);
  if (!('pendingSignup' in user)) throw new Error('Missing pending signup');
  expect(user.pendingSignup).toMatch(/^[a-f0-9]{64}$/);
  expect(db.mock.calls[1][1][0]).toBe(signupHash(user.pendingSignup));
  expect(pool.query).not.toHaveBeenCalled();
  const res = response();
  googleCallback({ user } as unknown as Request, res);
  expect(res.cookie).toHaveBeenCalledTimes(1);
  expect(res.cookie).toHaveBeenCalledWith('pending_signup', user.pendingSignup,
    expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/api/auth', maxAge: 600000 }));
  expect(res.redirect).toHaveBeenCalledWith(origin + '/signup');
});

it.each(['GET', 'POST', 'DELETE'])('rejects unexpected origins on %s before reading cookies', async method => {
  const res = response();
  await signup(request(method, undefined, 'https://other.example'), res);
  expect(res.status).toHaveBeenCalledWith(403);
  expect(db).not.toHaveBeenCalled();
});

it('returns the published versions and challenge without profile or receipt data', async () => {
  const res = response();
  await signup(request('GET', { requestSignupEmail: true }), res);
  expect(res.json).toHaveBeenCalledWith({ policies, challenge });
  expect(confirmPolicy).not.toHaveBeenCalled();
});

function mockPendingSignupWithReceipts() {
  // Each required policy reuses the receipt from a previous attempt.
  policies.forEach(() => tx.mockResolvedValueOnce(result({ receipts, email: profile.email })));
  tx.mockResolvedValueOnce(result(profile));
}

it.each([true, false, 'true', undefined])(
  'only returns the created account email for an explicit boolean request (%j)',
  async requestSignupEmail => {
    mockPendingSignupWithReceipts();
    tx.mockResolvedValueOnce(result({ id: 'created', ...profile }));
    const res = response();
    await signup(request('POST', {
      challenge, agreements, requestSignupEmail, email: 'forged@example.com', signupEmail: 'forged@example.com',
    }), res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.json).toHaveBeenCalledWith(requestSignupEmail === true
      ? { success: true, signupEmail: profile.email }
      : { success: true });
  }
);

it('withholds the requested email when account creation fails', async () => {
  mockPendingSignupWithReceipts();
  tx.mockRejectedValueOnce(new Error('Insert failed'));
  const res = response();
  await signup(request('POST', { challenge, agreements, requestSignupEmail: true }), res);
  expect(res.status).toHaveBeenCalledWith(503);
  expect(res.json).toHaveBeenCalledWith({ error: 'Could not complete the policy review. Please try again.' });
  expect(res.cookie).not.toHaveBeenCalled();
});

it('rejects an expired signup and allows cancellation without recording agreements', async () => {
  const res = response();
  db.mockResolvedValueOnce(result());
  await signup(request(), res);
  expect(res.status).toHaveBeenCalledWith(401);
  await signup(request('DELETE', { challenge }), res);
  expect(db).toHaveBeenLastCalledWith(expect.stringContaining('DELETE FROM pending_signups'), [signupHash(token)]);
  expect(res.clearCookie).toHaveBeenCalledWith('pending_signup', expect.any(Object));
  expect(res.json).toHaveBeenCalledWith({ success: true });
  expect(confirmPolicy).not.toHaveBeenCalled();
});

it.each([
  [{ challenge, agreements: [] }, 400],
  [{ challenge, agreements: [agreements[0], agreements[0]] }, 400],
  [{ challenge, agreements: [agreements[0], { ...agreements[1], agreed: 'true' }] }, 400],
  [{ challenge, agreements: [agreements[0], { ...agreements[1], email: 'forged@example.com' }] }, 400],
  [{ challenge, agreements: [agreements[0], { ...agreements[1], emailRequired: true }] }, 409],
  [{ challenge, agreements: [agreements[0], { ...agreements[1], version: 1 }] }, 409],
  [{ challenge: 'another-tab', agreements }, 409],
] as const)('rejects incomplete or stale choices before any confirmation (%j)', async (body, status) => {
  const res = response();
  await signup(request('POST', body), res);
  expect(res.status).toHaveBeenCalledWith(status);
  expect(confirmPolicy).not.toHaveBeenCalled();
  expect(res.cookie).not.toHaveBeenCalled();
});

it('checks the current linkage mode and uses only the pending Google identity for an email-linked signup', async () => {
  const linked = { ...policies[0], emailRequired: true };
  (publishedPolicies as jest.Mock).mockResolvedValue([linked]);
  const stale = response();
  await signup(request('POST', { challenge, agreements: [agreements[0]] }), stale);
  expect(stale.status).toHaveBeenCalledWith(409);
  expect(confirmPolicy).not.toHaveBeenCalled();
  (confirmPolicy as jest.Mock).mockResolvedValue({ ...receipts[0], emailRequired: true });
  tx.mockResolvedValueOnce(result({ receipts: [receipts[0]], email: profile.email }))
    .mockResolvedValueOnce(result()).mockResolvedValueOnce(result(profile)).mockResolvedValueOnce(result({ id: 'new' }));
  const res = response();
  await signup(request('POST', { challenge, agreements: [{ ...linked, agreed: true }] }), res);
  expect(confirmPolicy).toHaveBeenCalledWith(linked, profile.email);
  expect(res.json).toHaveBeenCalledWith({ success: true });
});

it('saves confirmed receipts across retries and only issues a session after the account is created', async () => {
  (confirmPolicy as jest.Mock).mockResolvedValueOnce(receipts[0])
    .mockRejectedValueOnce(new SignupError(503, 'Unavailable')).mockResolvedValueOnce(receipts[1]);
  tx.mockResolvedValueOnce(result({ receipts: [] })).mockResolvedValueOnce(result())
    .mockResolvedValueOnce(result({ receipts: [receipts[0]] }));
  const failed = response();
  await signup(request(), failed);
  expect(failed.status).toHaveBeenCalledWith(503);
  expect(failed.cookie).not.toHaveBeenCalled();
  expect(tx.mock.calls[1][1][1]).toBe(JSON.stringify([receipts[0]]));

  const stored = result({ receipts: [receipts[0]] });
  db.mockResolvedValue(result({ reference: challenge, receipts: [receipts[0]] }));
  const review = response();
  await signup(request('GET'), review);
  expect(review.json).toHaveBeenCalledWith({ policies: [policies[1]], approved: [policies[0]], challenge });
  tx.mockResolvedValueOnce(stored).mockResolvedValueOnce(stored).mockResolvedValueOnce(result())
    .mockResolvedValueOnce(result(profile)).mockResolvedValueOnce(result({ id: 'created' }));
  const res = response();
  await signup(request('POST', { challenge, agreements: [agreements[1]] }), res);
  expect((confirmPolicy as jest.Mock).mock.calls).toEqual([
    [policies[0], challenge], [policies[1], challenge], [policies[1], challenge],
  ]);
  expect(tx).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO users'),
    expect.arrayContaining([{ reference: challenge, receipts }]));
  expect(res.clearCookie).toHaveBeenCalledWith('pending_signup', expect.any(Object));
  expect(res.cookie).toHaveBeenCalledWith('token', expect.any(String), expect.objectContaining({ httpOnly: true }));
  expect(res.json).toHaveBeenCalledWith({ success: true });
});
