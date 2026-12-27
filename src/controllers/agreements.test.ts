import type { Request, Response } from 'express';
import { query } from '../config/database.config';
import { requireAuth, requireSession } from '../middlewares/middleware';
import { cachedPolicies, confirmPolicy, publishedPolicies, publishedSubscription, SignupError } from '../utils/acceptThis';
import { inTransaction } from '../utils/transaction';
import { agreements, subscriptionAgreement } from './authController';
import { getMyProfile } from './userProfileController';

jest.mock('../config/database.config', () => ({ query: jest.fn() }));
jest.mock('../utils/deleteAccount', () => ({}));
jest.mock('../utils/transaction', () => ({ inTransaction: jest.fn() }));
jest.mock('jsonwebtoken', () => ({ verify: () => ({ id: 'account' }) }));
jest.mock('../utils/acceptThis', () => ({
  ...jest.requireActual('../utils/acceptThis'),
  cachedPolicies: jest.fn(), publishedPolicies: jest.fn(), publishedSubscription: jest.fn(), confirmPolicy: jest.fn(),
}));

const env = process.env;
const origin = 'https://reactlyve.com';
const challenge = 'a4474533-fe45-475b-a816-323cc2205b3a';
const terms = { kind: 'terms', version: 3 };
const acceptable = { kind: 'acceptable', version: 1 };
const accepted = { ...acceptable, id: 'receipt-one', stamp: 1000 };
const renewed = { ...terms, id: 'receipt-two', stamp: 2000 };
const stale = { ...renewed, id: 'receipt-old', version: 2 };
const agree = { ...terms, agreed: true };
const tx = jest.fn();

function request(method = 'GET', body?: unknown, receipts = [accepted, stale]) {
  return {
    method, body, headers: {}, cookies: { token: 'signed-in' }, is: () => true, get: () => origin,
    user: { id: 'account', signup_agreements: { reference: challenge, receipts } },
  } as unknown as Request;
}
const response = () => ({
  set: jest.fn().mockReturnThis(), status: jest.fn().mockReturnThis(), json: jest.fn(),
} as unknown as Response);

beforeEach(() => {
  process.env = { ...env, FRONTEND_URL: origin, ACCEPTTHIS_SIGNUP_POLICIES: 'terms,acceptable' };
  jest.resetAllMocks();
  (cachedPolicies as jest.Mock).mockResolvedValue([terms, acceptable]);
  (publishedPolicies as jest.Mock).mockResolvedValue([terms, acceptable]);
  (inTransaction as jest.Mock).mockImplementation(work => work({ query: tx }));
  tx.mockResolvedValue({ rows: [{ signup_agreements: { reference: challenge, receipts: [accepted, stale] } }], rowCount: 1 });
  (query as jest.Mock).mockResolvedValue({ rows: [request().user] });
});
afterEach(() => { process.env = env; });

it('returns just the missing or revised editions, excluding private receipts', async () => {
  const res = response();
  for (const receipts of [[accepted], [accepted, stale]]) {
    await agreements(request('GET', undefined, receipts), res);
    expect(res.json).toHaveBeenLastCalledWith({ challenge, policies: [terms] });
  }
  await agreements(request('GET', undefined, [accepted, renewed]), res);
  expect(res.json).toHaveBeenLastCalledWith({ policies: [] });
  expect(confirmPolicy).not.toHaveBeenCalled();
});

it('gives an account without previous agreements a stable opaque reference on its first review', async () => {
  const req = request();
  req.user = { id: 'account' } as Request['user'];
  const res = response();
  await agreements(req, res);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('COALESCE(signup_agreements'), [
    'account', { reference: expect.stringMatching(/^[0-9a-f-]{36}$/), receipts: [] },
  ]);
  expect(res.json).toHaveBeenCalledWith({ challenge, policies: [terms, acceptable] });
  expect(confirmPolicy).not.toHaveBeenCalled();
});

it('does not record a second receipt when another tab has already confirmed the same edition', async () => {
  tx.mockResolvedValueOnce({ rows: [{ signup_agreements: { reference: challenge, receipts: [accepted, renewed] } }] });
  const res = response();
  await agreements(request('POST', { challenge, agreements: [agree] }), res);
  expect(confirmPolicy).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledWith({ success: true });
});

it.each([
  [{ challenge, agreements: [{ ...agree, agreed: false }] }, 400],
  [{ challenge, agreements: [{ ...agree, version: 2 }] }, 409],
  [{ challenge: 'changed', agreements: [agree] }, 409],
])('rejects invalid confirmation %j without sending a receipt', async (body, status) => {
  const res = response();
  await agreements(request('POST', body), res);
  expect(res.status).toHaveBeenCalledWith(status);
  expect(confirmPolicy).not.toHaveBeenCalled();
});

it('replaces the old terms receipt under the same reference and preserves acceptable use', async () => {
  const res = response();
  (confirmPolicy as jest.Mock).mockResolvedValue(renewed);
  await agreements(request('POST', { challenge, agreements: [agree] }), res);
  expect(confirmPolicy).toHaveBeenCalledTimes(1);
  expect(confirmPolicy).toHaveBeenCalledWith(terms, challenge, 'review');
  expect(tx).toHaveBeenCalledWith(expect.stringContaining('UPDATE users'), [
    'account', { reference: challenge, receipts: expect.arrayContaining([renewed, accepted]) },
  ]);
  const saved = tx.mock.calls.find(([sql]) => sql.includes('UPDATE users'))![1][1];
  expect(saved.receipts).toHaveLength(2);
  expect(res.json).toHaveBeenCalledWith({ success: true });
});

it('allows a session to review policies but gates protected operations until review', async () => {
  const next = jest.fn();
  const res = response();
  await requireSession(request(), res, next);
  expect(next).toHaveBeenCalledTimes(1);
  expect(cachedPolicies).not.toHaveBeenCalled();
  await requireAuth(request(), res, next);
  expect(next).toHaveBeenCalledTimes(1);
  expect(res.status).toHaveBeenCalledWith(428);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'POLICY_REVIEW_REQUIRED' }));
  await getMyProfile(request(), res);
  expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ policyReview: 'required' }));
});

it('requests review if email linking changes without a document revision and uses the locked account email', async () => {
  const linked = { ...terms, emailRequired: true };
  const proof = { reference: challenge, receipts: [accepted, renewed] };
  (publishedPolicies as jest.Mock).mockResolvedValue([linked, acceptable]);
  (cachedPolicies as jest.Mock).mockResolvedValue([linked, acceptable]);
  const req = request('GET', undefined, proof.receipts);
  const res = response();
  await getMyProfile(req, res);
  expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ policyReview: 'required' }));
  await agreements(req, res);
  expect(res.json).toHaveBeenLastCalledWith({ challenge, policies: [linked] });
  tx.mockResolvedValueOnce({ rows: [{ signup_agreements: proof, email: 'account@example.com' }] });
  (confirmPolicy as jest.Mock).mockResolvedValue({ ...renewed, emailRequired: true });
  await agreements(request('POST', {
    challenge, agreements: [{ ...linked, agreed: true }],
  }, proof.receipts), res);
  expect(confirmPolicy).toHaveBeenCalledWith(linked, 'account@example.com', 'review');
  expect(res.json).toHaveBeenLastCalledWith({ success: true });
});

it('blocks protected actions if policy status cannot be established but still returns the profile', async () => {
  const next = jest.fn();
  const res = response();
  (cachedPolicies as jest.Mock).mockRejectedValue(new SignupError(503, 'Unavailable'));
  await requireAuth(request(), res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(503);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'POLICY_REVIEW_UNAVAILABLE' }));
  await getMyProfile(request(), res);
  expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ policyReview: 'unavailable' }));
});

it('permits a current account and never exposes the agreement reference or receipts', async () => {
  const req = request('GET', undefined, [accepted, renewed]);
  const next = jest.fn();
  const res = response();
  (query as jest.Mock).mockResolvedValue({ rows: [req.user] });
  await requireAuth(req, res, next);
  expect(next).toHaveBeenCalledTimes(1);
  await getMyProfile(req, res);
  const profile = (res.json as jest.Mock).mock.calls[0][0];
  expect(profile.policyReview).toBe('current');
  expect(JSON.stringify(profile)).not.toContain(challenge);
  expect(JSON.stringify(profile)).not.toContain(renewed.id);
});

it('leaves normal session and profile responses intact when review is disabled', async () => {
  delete process.env.ACCEPTTHIS_SIGNUP_POLICIES;
  const next = jest.fn();
  const res = response();
  await requireAuth(request(), res, next);
  expect(next).toHaveBeenCalledTimes(1);
  await getMyProfile(request(), res);
  expect((res.json as jest.Mock).mock.calls[0][0]).not.toHaveProperty('policyReview');
  await agreements(request(), res);
  expect(res.json).toHaveBeenLastCalledWith({ policies: [] });
  expect(cachedPolicies).not.toHaveBeenCalled();
  expect(publishedPolicies).not.toHaveBeenCalled();
});

describe('Subscription Terms for a manual purchase', () => {
  const policy = { kind: 'subscription', version: 2, emailRequired: true };
  const receipt = { ...policy, id: 'subscription-id', stamp: 3000 };
  const confirmation = { ...policy, agreed: true };
  const body = { challenge, agreements: [confirmation] };

  beforeEach(() => {
    (publishedSubscription as jest.Mock).mockResolvedValue(policy);
    (confirmPolicy as jest.Mock).mockResolvedValue(receipt);
  });

  it('requests only the current subscription edition on the paid path, leaving signup unchanged', async () => {
    const res = response();
    const req = request('GET', undefined, [accepted, renewed]);
    await agreements(req, res);
    expect(res.json).toHaveBeenCalledWith({ policies: [] });
    expect(publishedSubscription).not.toHaveBeenCalled();
    await subscriptionAgreement(req, res);
    expect(res.json).toHaveBeenLastCalledWith({ challenge, policies: [policy] });
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(confirmPolicy).not.toHaveBeenCalled();
  });

  it('confirms a revised edition with the locked account email, preserving other agreements and plan', async () => {
    const earlier = { ...receipt, version: 1 };
    const receipts = [accepted, renewed, earlier];
    const res = response();
    await subscriptionAgreement(request('GET', undefined, receipts), res);
    expect(res.json).toHaveBeenLastCalledWith({ challenge, policies: [policy] });
    tx.mockResolvedValueOnce({ rows: [{ signup_agreements: { reference: challenge, receipts }, email: 'account@example.com' }] });
    await subscriptionAgreement(request('POST', body, receipts), res);
    expect(confirmPolicy).toHaveBeenCalledWith(policy, 'account@example.com', 'review');
    expect(tx).toHaveBeenCalledWith('UPDATE users SET signup_agreements = $2 WHERE id = $1', [
      'account', { reference: challenge, receipts: [accepted, renewed, receipt] },
    ]);
    expect(res.json).toHaveBeenLastCalledWith({ current: true, version: 2 });
    expect(publishedSubscription).toHaveBeenCalledTimes(2);
  });

  it('an existing receipt is reusable and private, including on a duplicate confirmation', async () => {
    const receipts = [accepted, renewed, receipt];
    const res = response();
    tx.mockResolvedValueOnce({ rows: [{ signup_agreements: { reference: challenge, receipts } }] });
    await subscriptionAgreement(request('GET', undefined, receipts), res);
    await subscriptionAgreement(request('POST', body, receipts), res);
    expect(res.json).toHaveBeenNthCalledWith(1, { current: true, version: 2 });
    expect(res.json).toHaveBeenNthCalledWith(2, { current: true, version: 2 });
    expect(confirmPolicy).not.toHaveBeenCalled();
    expect(tx).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ challenge, agreements: [] }, 400],
    [{ challenge, agreements: [agree] }, 400],
    [{ ...body, challenge: 'changed' }, 409],
    [{ challenge, agreements: [{ ...confirmation, agreed: false }] }, 400],
    [{ challenge, agreements: [{ ...confirmation, email: 'other@example.com' }] }, 400],
    [{ challenge, agreements: [{ ...confirmation, version: 1 }] }, 409],
    [{ challenge, agreements: [{ ...confirmation, emailRequired: false }] }, 409],
  ] as const)('rejects invalid confirmation %j', async (payload, status) => {
    const res = response();
    await subscriptionAgreement(request('POST', payload), res);
    expect(res.status).toHaveBeenCalledWith(status);
    expect(confirmPolicy).not.toHaveBeenCalled();
  });

  it('does not record anything if the visitor is signed out, cross-origin or AcceptThis is unavailable', async () => {
    const res = response();
    const req = request('POST', body);
    req.user = undefined;
    await subscriptionAgreement(req, res);
    expect(res.status).toHaveBeenLastCalledWith(401);
    const foreign = request('POST', body);
    foreign.get = jest.fn().mockReturnValue('https://example.org');
    await subscriptionAgreement(foreign, res);
    expect(res.status).toHaveBeenLastCalledWith(403);
    expect(publishedSubscription).not.toHaveBeenCalled();
    (publishedSubscription as jest.Mock).mockRejectedValue(new SignupError(503, 'Unavailable'));
    await subscriptionAgreement(request('POST', body), res);
    expect(res.status).toHaveBeenLastCalledWith(503);
    expect(confirmPolicy).not.toHaveBeenCalled();
    expect(tx).not.toHaveBeenCalled();
  });
});
