import { cachedPolicies, confirmPolicy, publishedPolicies, publishedSubscription, signupEnabled } from './acceptThis';

const original = process.env.ACCEPTTHIS_SIGNUP_POLICIES;
const originalMode = process.env.NODE_ENV;
const originalFetch = global.fetch;
const remote = jest.fn();
const policy = { kind: 'terms', version: 3 } as const;
const reference = '8f000000-0000-4000-8000-000000000002';
const stamp = 1798230200000;
const api = (route: string) => `https://api.acceptthis.co.uk/${route}/3b7e89a8-3c94-4bbd-a228-fb6d2475bdfb`;

beforeEach(() => {
  global.fetch = remote.mockReset();
  process.env.ACCEPTTHIS_SIGNUP_POLICIES = 'terms,acceptable';
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
  if (originalMode === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalMode;
  if (original === undefined) delete process.env.ACCEPTTHIS_SIGNUP_POLICIES;
  else process.env.ACCEPTTHIS_SIGNUP_POLICIES = original;
});

const config = (terms: number) => Response.json({
  site: { domain: 'reactlyve.com' }, versions: { terms, acceptable: 1 },
});

it('shares concurrent checks for at most one minute and refreshes on a config switch', async () => {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1_000);
  remote.mockImplementation(() => config(3));
  const initial = await publishedPolicies();
  clock.mockReturnValue(60_999);
  expect(await cachedPolicies()).toEqual(initial);
  expect(remote).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(61_000);
  await Promise.all([cachedPolicies(), cachedPolicies()]);
  expect(remote).toHaveBeenCalledTimes(2);
  process.env.ACCEPTTHIS_SIGNUP_POLICIES = 'terms';
  expect(await cachedPolicies()).toEqual([policy]);
  expect(remote).toHaveBeenCalledTimes(3);
});

it('never restores an older response when a forced check completes first', async () => {
  let release!: (response: Response) => void;
  remote.mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; }))
    .mockResolvedValueOnce(config(4));
  const slow = publishedPolicies();
  const fresh = await publishedPolicies();
  release(config(3));
  expect(await slow).toEqual(fresh);
  expect((await cachedPolicies())[0].version).toBe(4);
  expect(remote).toHaveBeenCalledTimes(2);
});

it('drops cached editions on refresh failures and stale agreement responses', async () => {
  remote.mockResolvedValueOnce(config(3))
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce(config(4))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(config(5));
  await publishedPolicies();
  await expect(publishedPolicies()).rejects.toMatchObject({ status: 503 });
  const [current] = await cachedPolicies();
  expect(current.version).toBe(4);
  await expect(confirmPolicy(current, reference)).rejects.toMatchObject({ status: 409 });
  expect((await cachedPolicies())[0].version).toBe(5);
});

it.each(['', '  ', 'acceptable', 'terms,terms', 'terms,privacy'])('rejects missing or invalid configuration %j', async value => {
  process.env.ACCEPTTHIS_SIGNUP_POLICIES = value;
  expect(signupEnabled()).toBe(Boolean(value.trim()));
  await expect(publishedPolicies()).rejects.toMatchObject({ status: 503 });
  expect(remote).not.toHaveBeenCalled();
});

it.each([undefined, '', ' ', 'terms', 'acceptable', 'terms,terms', 'terms,acceptable,privacy'])(
  'requires both policies in production even when the setting is %j', async value => {
    process.env.NODE_ENV = 'production';
    if (value === undefined) delete process.env.ACCEPTTHIS_SIGNUP_POLICIES;
    else process.env.ACCEPTTHIS_SIGNUP_POLICIES = value;
    expect(signupEnabled()).toBe(true);
    await expect(publishedPolicies()).rejects.toMatchObject({ status: 503 });
    await expect(cachedPolicies()).rejects.toMatchObject({ status: 503 });
    expect(remote).not.toHaveBeenCalled();
  }
);

it('uses only the two current production agreements, including after a switch from local test mode', async () => {
  remote.mockImplementation(() => config(3));
  process.env.NODE_ENV = 'development';
  delete process.env.ACCEPTTHIS_SIGNUP_POLICIES;
  expect(signupEnabled()).toBe(false);
  process.env.ACCEPTTHIS_SIGNUP_POLICIES = 'terms';
  await expect(publishedPolicies()).resolves.toEqual([policy]);
  process.env.NODE_ENV = 'production';
  await expect(cachedPolicies()).rejects.toMatchObject({ status: 503 });
  process.env.ACCEPTTHIS_SIGNUP_POLICIES = 'terms,acceptable';
  await expect(publishedPolicies()).resolves.toEqual([policy, { kind: 'acceptable', version: 1 }]);
});

it('returns only the configured published editions for this site', async () => {
  remote.mockImplementation(() => Response.json({
    site: { domain: 'reactlyve.com' }, versions: { terms: 3, acceptable: 1, privacy: 4 },
  }));
  await expect(publishedPolicies()).resolves.toEqual([policy, { kind: 'acceptable', version: 1 }]);
  process.env.ACCEPTTHIS_SIGNUP_POLICIES = 'terms';
  await expect(publishedPolicies()).resolves.toEqual([policy]);
  expect(remote).toHaveBeenCalledWith(api('config'), expect.objectContaining({ method: 'GET', cache: 'no-store' }));
});

const edition = { area: '*', source: 3, versions: { en: 3 }, requireEmail: true };

it('reads fresh Subscription Terms independently of the signup policy list and cache', async () => {
  remote.mockResolvedValueOnce(config(2))
    .mockResolvedValueOnce(Response.json({
      site: { domain: 'reactlyve.com' }, versions: { subscription: 3 }, policyEditions: { subscription: edition },
    }))
    .mockResolvedValueOnce(config(4));
  const signup = await publishedPolicies();
  const subscription = await publishedSubscription();
  expect(subscription).toEqual({ kind: 'subscription', version: 3, emailRequired: true });
  await expect(publishedSubscription()).rejects.toMatchObject({ status: 503 });
  await expect(cachedPolicies()).resolves.toEqual(signup);
  expect(remote).toHaveBeenCalledTimes(3);
});

it('only allows subscription confirmations as a separate review, including for legacy accounts', async () => {
  delete process.env.ACCEPTTHIS_SIGNUP_POLICIES;
  reply();
  const subscription = { kind: 'subscription', version: 3, emailRequired: true } as const;
  await expect(confirmPolicy(subscription, 'person@example.com', 'signup')).rejects.toMatchObject({ status: 503 });
  const result = await confirmPolicy(subscription, 'person@example.com', 'review');
  expect(remote).toHaveBeenCalledTimes(1);
  expect(result).toEqual({ ...subscription, id: expect.any(String), stamp });
  expect(JSON.parse(remote.mock.calls[0][1].body)).toEqual({
    id: result.id, kind: 'subscription', version: 3, agreed: true, item: 'review',
    area: '*', language: 'en', source: 3, email: 'person@example.com',
  });
});

it('exposes email linking only for policies requiring it, independently of publication', async () => {
  remote.mockResolvedValue(Response.json({
    site: { domain: 'reactlyve.com' }, versions: { terms: 3, acceptable: 1 },
    policyEditions: {
      terms: edition, acceptable: { area: '*', source: 1, versions: { en: 1 }, requireEmail: false },
    },
  }));
  await expect(publishedPolicies()).resolves.toEqual([
    { ...policy, emailRequired: true }, { kind: 'acceptable', version: 1 },
  ]);
});

it.each([{ area: 'GB' }, { source: 2 }, { versions: { en: 4 } }, { versions: { fr: 3 } },
  { requireEmail: 'true' }])('declines an incompatible policy edition %j', async changes => {
  process.env.ACCEPTTHIS_SIGNUP_POLICIES = 'terms';
  remote.mockResolvedValue(Response.json({
    site: { domain: 'reactlyve.com' }, versions: { terms: 3 },
    policyEditions: { terms: { ...edition, ...changes } },
  }));
  await expect(publishedPolicies()).rejects.toMatchObject({ status: 503 });
});

it.each([undefined, 0, -1, '2', 2.5])('fails closed when the required edition is %j', async version => {
  remote.mockResolvedValue(Response.json({ site: { domain: 'reactlyve.com' }, versions: { terms: 3, acceptable: version } }));
  await expect(publishedPolicies()).rejects.toMatchObject({ status: 503 });
});

function reply(overrides: object = {}) {
  remote.mockImplementation((_url, options) => {
    const { id, kind, version, item } = JSON.parse(options.body);
    return Response.json({ id, kind, version, item, action: 'accepted', stamp, ...overrides }, { status: 201 });
  });
}

it('sends just the agreement and opaque reference, and keeps the validated receipt fields', async () => {
  reply();
  const receipt = await confirmPolicy(policy, reference);
  expect(receipt).toEqual({ ...policy, id: expect.stringMatching(/^[0-9a-f-]{36}$/), stamp });
  const [url, options] = remote.mock.calls[0];
  expect(url).toBe(api('agreement'));
  expect(options).toMatchObject({
    headers: { Origin: 'https://reactlyve.com', 'Content-Type': 'application/json' },
    method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
  });
  expect(JSON.parse(options.body)).toEqual({
    id: receipt.id, ...policy, agreed: true, item: 'signup', reference, source: 3, language: 'en', area: '*',
  });
});

it('sends just the account email for email-linked policies and stores only the mode on the receipt', async () => {
  reply();
  const receipt = await confirmPolicy({ ...policy, emailRequired: true }, ' Person@Example.com ', 'review');
  expect(receipt).toEqual({ id: expect.any(String), ...policy, stamp, emailRequired: true });
  expect(JSON.parse(remote.mock.calls[0][1].body)).toEqual({
    id: receipt.id, ...policy, agreed: true, item: 'review', area: '*', language: 'en', source: 3,
    email: 'person@example.com',
  });
});

it('never falls back to email or a reference when the requested identifier is unavailable', async () => {
  await expect(confirmPolicy(policy, 'person@example.com')).rejects.toMatchObject({ status: 503 });
  await expect(confirmPolicy({ ...policy, emailRequired: true }, reference)).rejects.toMatchObject({ status: 503 });
  expect(remote).not.toHaveBeenCalled();
});

it.each([{ id: 'foreign' }, { kind: 'acceptable' }, { version: 2 }, { item: 'checkout' },
  { area: 'GB' }, { language: 'fr' }, { source: 2 },
  { action: 'acknowledged' }, { stamp: null }])('rejects a mismatched receipt %j', async overrides => {
  reply(overrides);
  await expect(confirmPolicy(policy, reference)).rejects.toMatchObject({ status: 503 });
});

it('distinguishes stale editions from failures and never retries automatically', async () => {
  remote.mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockRejectedValueOnce(new Error('Timeout'));
  for (const status of [409, 503, 503]) {
    await expect(confirmPolicy(policy, reference)).rejects.toMatchObject({ status });
  }
  expect(remote).toHaveBeenCalledTimes(3);
});
