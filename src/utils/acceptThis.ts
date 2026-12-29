import { randomUUID } from 'node:crypto';

export type Policy = { kind: 'terms' | 'acceptable' | 'subscription'; version: number; emailRequired?: true };
export type Receipt = Policy & { id: string; stamp: number };

export function samePolicy(a: Policy, b: Policy): boolean {
  return a.kind === b.kind && a.version === b.version && !!a.emailRequired === !!b.emailRequired;
}

export class SignupError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const acceptThisSite = '3b7e89a8-3c94-4bbd-a228-fb6d2475bdfb';
const unavailable = () => new SignupError(503, 'Policies are temporarily unavailable.');
let cache: { setting: string; expires: number; policies: Promise<Policy[]> } | undefined;

// Only explicit development/test environments permit the legacy signup modes.
const localMode = () => process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
const policySetting = () => JSON.stringify([localMode(), process.env.ACCEPTTHIS_SIGNUP_POLICIES]);

export function signupEnabled(): boolean {
  return !localMode() || Boolean(process.env.ACCEPTTHIS_SIGNUP_POLICIES?.trim());
}

function requiredKinds(): Policy['kind'][] {
  const kinds = process.env.ACCEPTTHIS_SIGNUP_POLICIES?.split(',').map(value => value.trim());
  if (localMode() && kinds?.length === 1 && kinds[0] === 'terms') return ['terms'];
  if (kinds?.length === 2 && kinds.includes('terms') && kinds.includes('acceptable')) {
    return ['terms', 'acceptable'];
  }
  throw unavailable();
}

async function request(route: 'config' | 'agreement', body?: object) {
  try {
    const response = await fetch(`https://api.acceptthis.co.uk/${route}/${acceptThisSite}`, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: 'https://reactlyve.com', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
      redirect: 'error',
      cache: 'no-store',
    });
    // An email requirement can be enabled independently of the version between GET and POST.
    if (response.status === 409 || (route === 'agreement' && response.status === 400)) {
      if (route === 'agreement') cache = undefined;
      throw new SignupError(409, 'The policies changed. Review the latest versions.');
    }
    if (response.status !== (body ? 201 : 200)) throw unavailable();
    return await response.json();
  } catch (error) {
    if (error instanceof SignupError) throw error;
    throw unavailable();
  }
}

async function readPolicies(kinds = requiredKinds()): Promise<Policy[]> {
  const config = await request('config');
  if (config?.site?.domain !== 'reactlyve.com') throw unavailable();
  return kinds.map((kind): Policy => {
    const version = config.versions?.[kind];
    if (!Number.isSafeInteger(version) || version < 1) throw unavailable();
    // Legacy configurations predate regional editions and email linking.
    if (config.policyEditions === undefined) return { kind, version };
    const edition = config.policyEditions?.[kind];
    if (edition?.area !== '*' || edition.source !== version || edition.versions?.en !== version ||
        (edition.requireEmail !== undefined && typeof edition.requireEmail !== 'boolean')) throw unavailable();
    return edition.requireEmail ? { kind, version, emailRequired: true } : { kind, version };
  });
}

// Subscription Terms apply only to paid requests. Always check the current
// edition at review, confirmation and activation, without changing signup.
export async function publishedSubscription(): Promise<Policy> {
  const [policy] = await readPolicies(['subscription']);
  return policy;
}

// Cache the request itself so concurrent protected operations share one read.
// Signup and reacceptance explicitly refresh instead of using a cached version.
export function publishedPolicies(): Promise<Policy[]> {
  const setting = policySetting();
  const expires = Date.now() + 60_000;
  const policies: Promise<Policy[]> = readPolicies().then(result => {
    // A fresher check or stale-confirmation response may have superseded this one.
    if (!cache || cache.setting !== setting || policySetting() !== setting) {
      throw unavailable();
    }
    return cache.policies === policies ? result : cache.policies;
  }).catch(error => {
    if (cache?.policies === policies) cache = undefined;
    throw error;
  });
  cache = { setting, expires, policies };
  return policies;
}

export function cachedPolicies(): Promise<Policy[]> {
  if (cache && cache.setting === policySetting() && Date.now() < cache.expires) {
    return cache.policies;
  }
  return publishedPolicies();
}

function accountLink(emailRequired: boolean, value: string) {
  if (typeof value !== 'string') throw unavailable();
  if (emailRequired) {
    const email = value.trim().toLowerCase();
    if (email.length > 254 || email.includes('..') ||
        !/^[a-z0-9_+.%'-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) throw unavailable();
    return { email };
  }
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(value)) throw unavailable();
  return { reference: value };
}

export async function confirmPolicy(
  policy: Policy, identifier: string, item: 'signup' | 'review' = 'signup'
): Promise<Receipt> {
  const { kind, version, emailRequired } = policy;
  const allowed = kind === 'subscription' ? item === 'review' : requiredKinds().includes(kind);
  if (!allowed || !Number.isSafeInteger(version) || version < 1) throw unavailable();
  const id = randomUUID();
  const receipt = await request('agreement', {
    id, kind, version, agreed: true, item, area: '*', language: 'en', source: version,
    ...accountLink(emailRequired === true, identifier),
  });
  if (receipt?.id !== id || receipt.kind !== kind || receipt.version !== version ||
      receipt.action !== 'accepted' || receipt.item !== item ||
      (receipt.area !== undefined && receipt.area !== '*') ||
      (receipt.language !== undefined && receipt.language !== 'en') ||
      (receipt.source !== undefined && receipt.source !== version) ||
      !Number.isSafeInteger(receipt.stamp) || receipt.stamp < 1) throw unavailable();
  return { id, kind, version, stamp: receipt.stamp, ...(emailRequired && { emailRequired }) };
}
