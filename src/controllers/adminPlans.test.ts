import type { Request, Response } from 'express';
import { query } from '../config/database.config';
import { AppUser } from '../entity/User';
import { FIXED_RESET_DATE, planDetails } from '../plans';
import { publishedSubscription, SignupError } from '../utils/acceptThis';
import { inTransaction } from '../utils/transaction';
import admin from '../routes/adminRoutes';
import { getAllUsers, getUserDetails, setUserLimits, setUserPlan } from './adminController';
import { getMyProfile, updateMyProfile } from './userProfileController';

jest.mock('../config/database.config', () => ({ query: jest.fn() }));
jest.mock('../utils/cloudinaryUtils', () => ({}));
jest.mock('../utils/deleteAccount', () => ({}));
jest.mock('jsonwebtoken', () => ({ verify: () => ({ id: 'caller' }) }));
jest.mock('../utils/transaction', () => ({ inTransaction: jest.fn() }));
jest.mock('../utils/acceptThis', () => ({
  ...jest.requireActual('../utils/acceptThis'), publishedSubscription: jest.fn(),
}));

const db = query as jest.Mock;
const subscription = { kind: 'subscription', version: 2, emailRequired: true };
const receipt = { ...subscription, id: 'private-receipt', stamp: 1000 };
const proof = { reference: 'private-reference', receipts: [receipt] };
const account = {
  id: 'recipient', role: 'guest', plan_id: 'plus', special_occasion_credits: 2,
  current_messages_this_month: 8, reactions_received_this_month: 22,
  max_messages_per_month: 10, max_reactions_per_month: 30, max_reactions_per_message: 5,
  last_usage_reset_date: new Date(),
} as AppUser;

const request = (body: unknown = {}) => ({
  params: { userId: account.id }, body, user: account,
} as unknown as Request);
const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response);
const data = (...rows: object[]) => ({ rows, rowCount: rows.length });

beforeEach(() => {
  jest.resetAllMocks();
  (inTransaction as jest.Mock).mockImplementation(work => work({ query: db }));
  (publishedSubscription as jest.Mock).mockResolvedValue(subscription);
});

describe.each([
  ['PUT', '/users/recipient/plan'],
  ['GET', '/email-communications/overview'],
  ['POST', '/email-communications/search'],
])('%s %s', (method, url) => {
  it.each([['unauthenticated', 401], ['guest', 403], ['user', 403]] as const)(
    'blocks a %s caller before loading admin data', async (role, status) => {
      const headers = role === 'unauthenticated' ? {} : { authorization: 'Bearer test' };
      db.mockResolvedValue(data({ role }));
      const req = { method, url, headers, body: { plan: 'creator' } };
      const res = response();
      await new Promise<void>((resolve, reject) => {
        (res.json as jest.Mock).mockImplementation(() => resolve());
        admin(req as unknown as Request, res, (err?: unknown) => reject(err ?? new Error('Missing admin route')));
      });
      expect(res.status).toHaveBeenCalledWith(status);
      expect(db).toHaveBeenCalledTimes(status === 401 ? 0 : 1);
  });
});

it.each([
  ['free', 3, 9, 3], ['plus', 10, 30, 5], ['creator', 40, 150, 20],
] as const)('sets server limits for %s without modifying roles or credit balances', async (plan, messages, reactions, cap) => {
  db.mockResolvedValueOnce(data({ plan_id: 'free', signup_agreements: proof }))
    .mockResolvedValueOnce(data({ ...account, plan_id: plan }));
  const res = response();
  await setUserPlan(request({ plan }), res);
  expect(db).toHaveBeenCalledTimes(2);
  expect(db).toHaveBeenNthCalledWith(1, expect.stringContaining('FOR UPDATE'), [account.id]);
  expect(publishedSubscription).toHaveBeenCalledTimes(plan === 'free' ? 0 : 1);
  const [sql, values] = db.mock.calls[1];
  expect(sql).toContain('CASE WHEN last_usage_reset_date >= $6');
  expect(sql).not.toMatch(/\b(role|special_occasion_credits)\s*=/);
  expect(values).toEqual([account.id, plan, messages, reactions, cap, expect.any(Date),
    plan === 'free' ? FIXED_RESET_DATE : expect.any(Date)]);
  expect(res.json).toHaveBeenCalledWith({ user: expect.objectContaining({
    planId: plan, role: 'guest', specialOccasionCredits: 2, currentMessagesThisMonth: 8,
  }) });
  expect(JSON.stringify((res.json as jest.Mock).mock.calls)).not.toContain('private-');
});

it.each([
  ['free', { plan: 'plus' }, null],
  ['plus', { plan: 'creator' }, { ...proof, receipts: [{ ...receipt, version: 1 }] }],
  ['custom', { plan: 'creator' }, { ...proof, receipts: [{ ...receipt, kind: 'terms' }] }],
  ['creator', { plan: 'special-occasion', expectedCredits: 2 }, { ...proof, receipts: [{ ...receipt, emailRequired: false }] }],
] as const)('checks the target account receipt before changing %s to %j', async (current, body, signup_agreements) => {
  db.mockResolvedValueOnce(data({ plan_id: current, signup_agreements }));
  const res = response();
  await setUserPlan(request(body), res);
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'SUBSCRIPTION_AGREEMENT_REQUIRED' }));
  expect(db).toHaveBeenCalledTimes(1);
});

it.each([['creator', 'plus'], ['plus', 'plus'], ['plus', 'free'], ['custom', 'free']])(
  'leaves existing plans and downgrades available without a new agreement (%s to %s)', async (current, plan) => {
    db.mockResolvedValueOnce(data({ plan_id: current })).mockResolvedValueOnce(data({ ...account, plan_id: plan }));
    const res = response();
    await setUserPlan(request({ plan }), res);
    expect(publishedSubscription).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ user: expect.objectContaining({ planId: plan }) });
  }
);

it('does not grant a paid plan if the current edition cannot be verified', async () => {
  db.mockResolvedValueOnce(data({ plan_id: 'free', signup_agreements: proof }));
  (publishedSubscription as jest.Mock).mockRejectedValueOnce(new SignupError(503, 'Unavailable'));
  const res = response();
  await setUserPlan(request({ plan: 'plus' }), res);
  expect(res.status).toHaveBeenCalledWith(503);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'SUBSCRIPTION_AGREEMENT_UNAVAILABLE' }));
  expect(db).toHaveBeenCalledTimes(1);
});

it.each([
  {}, { plan: 'custom' }, { plan: 'constructor' }, { plan: 'plus', price: 0 },
  { plan: 'creator', max_messages_per_month: 100 }, { plan: 'special-occasion' },
  { plan: 'special-occasion', expectedCredits: -1 }, { plan: 'special-occasion', expectedCredits: '1' },
])('rejects invalid plan data %j', async body => {
  const res = response();
  await setUserPlan(request(body), res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(db).not.toHaveBeenCalled();
});

it('grants exactly one separate credit and detects a stale balance', async () => {
  const target = data({ ...account, signup_agreements: proof });
  db.mockResolvedValueOnce(target).mockResolvedValueOnce(data(account))
    .mockResolvedValueOnce(target).mockResolvedValueOnce(data());
  const req = request({ plan: 'special-occasion', expectedCredits: 1 });
  const res = response();
  await setUserPlan(req, res);
  const [sql, values] = db.mock.calls[1];
  expect(sql).toContain('special_occasion_credits = special_occasion_credits + 1');
  expect(sql).toContain('AND special_occasion_credits = $2');
  expect(values).toEqual([account.id, 1]);
  expect(res.json).toHaveBeenCalledWith({ user: expect.objectContaining({ planId: 'plus', specialOccasionCredits: 2 }) });
  await setUserPlan(req, res);
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenLastCalledWith({ error: expect.stringContaining('Credit balance has changed') });
  expect(publishedSubscription).toHaveBeenCalledTimes(2);
});

it.each([{ plan: 'creator' }, { plan: 'special-occasion', expectedCredits: 0 }])(
  'reports a missing user for %j', async body => {
    db.mockResolvedValue(data());
    const res = response();
    await setUserPlan(request(body), res);
    expect(res.status).toHaveBeenCalledWith(404);
  }
);

it('returns the assigned plan on list, detail and profile reads', async () => {
  db.mockResolvedValue(data(account));
  const res = response();
  const detail = expect.objectContaining({ planId: 'plus', specialOccasionCredits: 2 });
  await getAllUsers(request(), res);
  await getUserDetails(request(), res);
  await getMyProfile(request(), res);
  expect(res.json).toHaveBeenNthCalledWith(1, [detail]);
  expect(res.json).toHaveBeenNthCalledWith(2, detail);
  expect(res.json).toHaveBeenNthCalledWith(3, detail);
});

it('shows monthly rollover immediately and preserves fixed allowances', () => {
  const now = new Date(2027, 0, 1);
  const expired = planDetails({ ...account, last_usage_reset_date: new Date(2026, 11, 31) }, now);
  const fixed = planDetails({ ...account, plan_id: 'free', last_usage_reset_date: new Date(FIXED_RESET_DATE) }, now);
  expect(expired).toMatchObject({ currentMessagesThisMonth: 0, reactionsReceivedThisMonth: 0 });
  expect(fixed).toMatchObject({ currentMessagesThisMonth: 8, reactionsReceivedThisMonth: 22 });
});

it('excludes private agreement receipts from the legacy limits response', async () => {
  db.mockResolvedValue(data({ ...account, signup_agreements: { reference: 'private', receipts: [] } }));
  const res = response();
  await setUserLimits(request({ moderate_images: true }), res);
  expect((res.json as jest.Mock).mock.calls[0][0].user).toEqual(account);
});

it('only marks actual quota edits as custom and protects special message caps', async () => {
  db.mockResolvedValue(data(account));
  await setUserLimits(request({ moderate_images: true }), response());
  expect(db.mock.calls[0][0]).not.toContain('plan_id');
  await setUserLimits(request({ max_reactions_per_message: 8 }), response());
  expect(db.mock.calls[1][0]).toContain("plan_id = 'custom'");
  expect(db.mock.calls[2][0]).toContain('special_occasion_reactions_used IS NULL');
});

it.each([{ lastUsageResetDate: '2020-01-01' }, { planId: 'creator' }, { specialOccasionCredits: 10 }])(
  'blocks changes to entitlements from the profile endpoint', async body => {
    const res = response();
    await updateMyProfile(request(body), res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(db).not.toHaveBeenCalled();
  }
);

it('keeps profile moderation preferences editable', async () => {
  db.mockResolvedValue(data(account));
  const res = response();
  await updateMyProfile(request({ moderateVideos: false }), res);
  expect(db.mock.calls[0][1]).toEqual([null, false, account.id]);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ planId: 'plus' }));
});
