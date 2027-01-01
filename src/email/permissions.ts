import { createHash, createHmac } from 'node:crypto';
import { query } from '../config/database.config';
import { acceptThisSite } from '../utils/acceptThis';
import { brevoConfigured } from './brevo';

export function secret(name: string): string | undefined {
  const value = process.env[name];
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

// This key must remain stable across deployments, even when sending is paused.
export function recipientKey(email: string) {
  const key = secret('REACTLYVE_EMAIL_HASH_KEY');
  if (!key) throw new Error('Email suppression key unavailable');
  return createHmac('sha256', key).update(email.trim().toLowerCase()).digest('hex');
}

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

// An absent setting allows normal operation. A blank or invalid one disables it.
export function allowedRecipient(email: string) {
  const test = process.env.REACTLYVE_EMAIL_TEST_RECIPIENT;
  return typeof email === 'string' && email.length <= 254 &&
    /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email) &&
    (test === undefined || email.toLowerCase() === test.toLowerCase());
}

export function alertsEnabled() {
  const test = process.env.REACTLYVE_EMAIL_TEST_RECIPIENT;
  return process.env.REACTLYVE_EMAIL_ENABLED === 'true' && brevoConfigured() &&
    (test === undefined || allowedRecipient(test)) &&
    !!secret('REACTLYVE_EMAIL_HASH_KEY') &&
    (process.env.REACTLYVE_BREVO_POLL_ONLY === 'true' || !!secret('REACTLYVE_BREVO_WEBHOOK_TOKEN'));
}

export function reminderConfig() {
  const token = secret('ACCEPTTHIS_REMINDER_TOKEN');
  const form = Number(process.env.ACCEPTTHIS_REMINDER_FORM);
  const privacy = Number(process.env.ACCEPTTHIS_REMINDER_PRIVACY);
  const launch = process.env.REACTLYVE_REMINDERS_FROM ?? '';
  if (!token || !Number.isSafeInteger(form) || form < 1 || !Number.isSafeInteger(privacy) || privacy < 1 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(launch) ||
      !Number.isFinite(Date.parse(launch)) || new Date(launch).toISOString() !== launch.replace('Z', '.000Z')) {
    return null;
  }
  return { token, form, privacy, launch };
}

// One row per Reactlyve database, shared across all replicas and restarts.
// Charge before every request, including failures, without caching any grants.
export class PermissionDeferred extends Error {}

async function reservePermissionCheck(reporting: boolean) {
  const result = await query(`
    UPDATE reminder_permission_budget
    SET checks = CASE WHEN bucket = date_trunc('hour', now(), 'UTC') THEN checks + 1 ELSE 1 END,
        bucket = date_trunc('hour', now(), 'UTC')
    WHERE (bucket < date_trunc('hour', now(), 'UTC') OR checks < $1)
      AND (paused_until IS NULL OR paused_until <= now())
    RETURNING checks`, [reporting ? 120 : 600]);
  if (!result.rows.length) throw new PermissionDeferred();
}

async function backOff(retry: string | null) {
  const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : NaN;
  const at = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(retry ?? '');
  const until = new Date(at);
  await query(`
    UPDATE reminder_permission_budget
    SET paused_until = greatest(paused_until, date_trunc('hour', now(), 'UTC') + interval '1 hour', $1::timestamptz)`,
    [Number.isFinite(until.getTime()) ? until.toISOString() : null]);
}

async function readReminder(email: string, mode: 'delivery' | 'report' | 'invitation') {
  const settings = reminderConfig();
  if (!settings || !allowedRecipient(email)) return null;
  await reservePermissionCheck(mode === 'report');
  let response: Response;
  try {
    response = await fetch(`https://api.acceptthis.co.uk/v1/permissions/${acceptThisSite}`, {
      method: 'POST', signal: AbortSignal.timeout(3500), redirect: 'error', cache: 'no-store',
      headers: { Authorization: `Bearer ${settings.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, purpose: 'reminders', ...(mode === 'invitation' && { review: true }) }),
    });
  } catch {
    return null;
  }
  if (response.status === 429) {
    await backOff(response.headers.get('Retry-After'));
    await response.body?.cancel().catch(() => {});
    throw new PermissionDeferred();
  }
  try {
    if (response.status !== 200) {
      await response.body?.cancel();
      return null;
    }
    const result = await response.json();
    if (result?.site !== acceptThisSite || result?.purpose !== 'reminders' ||
        result.form !== settings.form || result.privacy !== settings.privacy) return null;
    return result as Record<string, unknown>;
  } catch {
    return null;
  }
}

// The invitation-only response can never be used as a grant. A negative
// sending decision without the explicit history fields is ambiguous.
export async function reminderInvitationDecision(email: string) {
  const result = await readReminder(email, 'invitation');
  if (!result || result.allowed !== false || result.grantedAt !== null) return null;
  const { initial, reviewAt } = result;
  if (initial === true && reviewAt === null) return { kind: 'initial' } as const;
  if (initial === false && typeof reviewAt === 'number' && Number.isSafeInteger(reviewAt) &&
      reviewAt > 0 && reviewAt <= Date.now()) return { kind: 'review', reviewAt } as const;
  return null;
}

// A verified negative answer is distinct from an unavailable service. It may
// reflect a withdrawal or expiry, and never permits overwriting a prior choice.
export async function currentReminderDecision(email: string, reporting = false) {
  const result = await readReminder(email, reporting ? 'report' : 'delivery');
  if (!result) return null;
  const form = result.form as number, privacy = result.privacy as number;
  if (result.allowed === false && result.grantedAt === null) return { form, privacy, allowed: false, grantedAt: null };
  const { grantedAt } = result;
  if (result.allowed !== true || typeof grantedAt !== 'number' || !Number.isSafeInteger(grantedAt) ||
      grantedAt <= 0 || grantedAt > Date.now()) return null;
  return { form, privacy, allowed: true, grantedAt };
}

// Never cache a grant or infer one from a signup receipt, a campaign subscription
// or an unchecked form. Only the reviewed, dedicated reminders purpose qualifies.
export async function reminderPermission(email: string, createdAt: number, latestGrant: number) {
  if (!Number.isSafeInteger(createdAt) || !Number.isSafeInteger(latestGrant) ||
      createdAt <= 0 || createdAt > latestGrant) return null;
  const decision = await currentReminderDecision(email);
  if (!decision?.allowed || decision.grantedAt === null ||
      decision.grantedAt < createdAt || decision.grantedAt > latestGrant) return null;
  const { form, privacy, grantedAt } = decision;
  return { form, privacy, grantedAt };
}
