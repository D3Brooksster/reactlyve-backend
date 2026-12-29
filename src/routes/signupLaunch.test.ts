import express, { type RequestHandler } from 'express';
import cookieParser from 'cookie-parser';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { browserAccess } from '../middlewares/browserAccess';
import { publishedPolicies } from '../utils/acceptThis';
import { completeSignup, signupHash } from '../utils/signup';
import authRoutes from './authRoutes';

// Each journey makes several real loopback requests, including the first
// HTTP client startup on slower test machines.
jest.setTimeout(30_000);

// Exercise the actual cookie, state, policy and origin checks on loopback.
// Replace Google, AcceptThis and storage at their respective boundaries.
jest.mock('passport', () => ({
  authenticate: (_name: string, options: { state?: string }): RequestHandler => (req, res, next) => {
    if (options.state) return res.redirect('/google/callback?state=' + options.state);
    if (req.query.error) return res.redirect('/login');
    Object.assign(req, { user: req.query.returning ? { id: 'existing' } : { pendingSignup: 'a'.repeat(64) } });
    next();
  },
}));
jest.mock('../config/database.config', () => ({
  query: async () => ({ rows: [{ reference: 'pending-challenge', receipts: [] }] }),
}));
jest.mock('../utils/signup', () => ({
  ...jest.requireActual('../utils/signup'), completeSignup: jest.fn(),
}));
jest.mock('../utils/acceptThis', () => ({
  ...jest.requireActual('../utils/acceptThis'), publishedPolicies: jest.fn(),
}));

const origin = 'https://reactlyve.com';
const policies = [{ kind: 'terms', version: 5 }, { kind: 'acceptable', version: 2, emailRequired: true }];
const agreements = policies.map(policy => ({ ...policy, agreed: true }));
const prepare = '/signup/prepare';
const env = process.env;
let server: Server;
let base: string;
let cookies: Record<string, string>;

beforeAll(async () => {
  const app = express();
  app.use(cookieParser(), browserAccess(origin), express.json());
  app.use('/api/auth', authRoutes);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  base = 'http://127.0.0.1:' + address.port + '/api/auth';
});
beforeEach(() => {
  process.env = { ...env, FRONTEND_URL: origin, JWT_SECRET: 'test-only', JWT_EXPIRES_IN: '7d' };
  cookies = {};
  jest.resetAllMocks();
  (publishedPolicies as jest.Mock).mockResolvedValue(policies);
  (completeSignup as jest.Mock).mockResolvedValue({ user: { id: 'new' } });
});
afterEach(() => { process.env = env; });
afterAll(() => { server.close(); });

async function call(path: string, body?: object, method = body ? 'POST' : 'GET') {
  const cookie = Object.entries(cookies).map(([key, value]) => key + '=' + value).join('; ');
  const res = await fetch(base + path, {
    method, headers: { origin, cookie, 'Content-Type': 'application/json' },
    redirect: 'manual', body: body && JSON.stringify(body),
  });
  for (const header of res.headers.getSetCookie()) {
    const [key, value] = header.split(';')[0].split('=');
    if (value) cookies[key] = value;
    else delete cookies[key];
  }
  return res;
}

async function approve() {
  const { challenge } = await (await call(prepare)).json();
  const res = await call(prepare, { challenge, agreements });
  const { attempt } = await res.json();
  expect(attempt).toMatch(/^[a-f0-9]{32}$/);
  expect(res.headers.get('set-cookie')).toContain('HttpOnly');
  return '/google?signup=' + attempt;
}

async function launch(path: string) {
  const res = await call(path);
  return res.headers.get('location')!;
}

it('carries explicit decisions through one Google launch and waits for account creation', async () => {
  const callback = await launch(await approve());
  expect((await call(callback)).headers.get('location')).toBe(origin + '/signup');
  expect(cookies.token).toBeUndefined();
  expect(await (await call('/signup')).json()).toEqual({
    challenge: 'pending-challenge', policies: [], approved: policies,
  });
  expect(completeSignup).not.toHaveBeenCalled();
  expect((await call(callback)).status).toBe(400);
  const res = await call('/signup', { challenge: 'pending-challenge', agreements: [] });
  expect(await res.json()).toEqual({ success: true });
  expect(completeSignup).toHaveBeenCalledWith(signupHash('a'.repeat(64)), 'pending-challenge', policies);
  expect(Object.keys(cookies)).toEqual(['token']);
});

it.each(['combined', 'another launch', 'invalid signature', 'different profile'])(
  'requests both agreements on %s', async scenario => {
    const path = await approve();
    if (scenario === 'invalid signature') cookies.signup_approval += 'invalid';
    const url = scenario === 'combined' ? '/google' : scenario === 'another launch' ? path + '0' : path;
    await call(await launch(url));
    if (scenario === 'different profile') cookies.pending_signup = 'b'.repeat(64);
    expect(await (await call('/signup')).json()).toEqual({ challenge: 'pending-challenge', policies });
    expect((await call('/signup', { challenge: 'pending-challenge', agreements: [] })).status).toBe(400);
    expect(completeSignup).not.toHaveBeenCalled();
  }
);

it('requires a matching challenge and two explicit current agreements before Google', async () => {
  const { challenge } = await (await call(prepare)).json();
  expect((await call(prepare, { challenge: 'old', agreements })).status).toBe(409);
  expect((await call(prepare, { challenge, agreements: [agreements[0]] })).status).toBe(400);
  (publishedPolicies as jest.Mock).mockResolvedValue([{ ...policies[0], version: 6 }, policies[1]]);
  expect((await call(prepare, { challenge, agreements })).status).toBe(409);
  expect(cookies.signup_approval).toBeUndefined();
});

it('never accepts a signed approval as an account session or a second tab’s OAuth decision', async () => {
  const first = await approve();
  cookies.token = cookies.signup_approval;
  expect((await call('/agreements')).status).toBe(401);
  delete cookies.token;
  const abandoned = await launch(first);
  const current = await launch('/google');
  expect((await call(abandoned)).status).toBe(400);
  await call(current);
  expect((await (await call('/signup')).json()).policies).toEqual(policies);
  expect(completeSignup).not.toHaveBeenCalled();
});

it.each([{ version: 6 }, { emailRequired: true }])('reviews only the changed edition or linkage %j', async change => {
  await call(await launch(await approve()));
  const current = [{ ...policies[0], ...change }, policies[1]];
  (publishedPolicies as jest.Mock).mockResolvedValue(current);
  const challenge = 'pending-challenge';
  expect((await call('/signup', { challenge, agreements: [] })).status).toBe(409);
  expect(completeSignup).not.toHaveBeenCalled();
  expect(await (await call('/signup')).json()).toEqual({
    challenge, policies: [current[0]], approved: [current[1]],
  });
  expect((await call('/signup', { challenge, agreements: [{ ...current[0], agreed: true }] })).status).toBe(200);
  expect(completeSignup).toHaveBeenCalledWith(expect.any(String), challenge, current);
});

it('drops decisions on Google cancellation, pending cancellation and returning sign-in', async () => {
  const path = await approve();
  await call(await launch(path) + '&error=access_denied');
  expect(cookies).toEqual({});
  await call(await launch(path));
  expect((await (await call('/signup')).json()).policies).toEqual(policies);
  await call('/signup', { challenge: 'pending-challenge' }, 'DELETE');
  expect(cookies).toEqual({});
  const returning = await call(await launch(await approve()) + '&returning=1');
  expect(returning.headers.get('location')).toBe(origin + '/auth/success');
  expect(Object.keys(cookies)).toEqual(['token']);
  expect(completeSignup).not.toHaveBeenCalled();
});
