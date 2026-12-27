import type { Request, Response } from 'express';
import pool, { query } from '../config/database.config';
import { confirmPolicy, publishedPolicies, SignupError } from '../utils/acceptThis';
import { googleAccount, signupHash } from '../utils/signup';
import { inTransaction } from '../utils/transaction';
import { googleCallback, signup } from './authController';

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
    clearCookie: jest.fn(), cookie: jest.fn(),
  } as unknown as Response;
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
  tx.mockResolvedValueOnce(stored).mockResolvedValueOnce(stored).mockResolvedValueOnce(result())
    .mockResolvedValueOnce(result(profile)).mockResolvedValueOnce(result({ id: 'created' }));
  const res = response();
  await signup(request(), res);
  expect((confirmPolicy as jest.Mock).mock.calls).toEqual([
    [policies[0], challenge], [policies[1], challenge], [policies[1], challenge],
  ]);
  expect(tx).toHaveBeenLastCalledWith(expect.stringContaining('INSERT INTO users'),
    expect.arrayContaining([{ reference: challenge, receipts }]));
  expect(res.clearCookie).toHaveBeenCalledWith('pending_signup', expect.any(Object));
  expect(res.cookie).toHaveBeenCalledWith('token', expect.any(String), expect.objectContaining({ httpOnly: true }));
  expect(res.json).toHaveBeenCalledWith({ success: true });
});
