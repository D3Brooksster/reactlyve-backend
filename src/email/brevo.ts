import { createHmac, randomBytes } from 'node:crypto';
import { renderEmail, type EmailKind } from './templates';

export type { EmailKind } from './templates';

type Delivery = {
  kind: EmailKind;
  email: string;
  unsubscribeUrl: string;
  deliveryId: string;
  onAccepted?: (messageId: string) => void;
};

const endpoint = 'https://api.brevo.com/v3/smtp/email';
const blockedEndpoint = 'https://api.brevo.com/v3/smtp/blockedContacts';
const eventsEndpoint = 'https://api.brevo.com/v3/smtp/statistics/events';
const tokenEndpoint = 'https://api.brevo.com/realms/partner/oauth/token';
const sender = /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*reactlyve\.com$/i;
const emailAddress = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const privateRequest = { redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' } as const;
type Client = { clientId: string; clientSecret: string };
type Account = { from: string } & (Client | { key: string });

function configuration(): Account | null {
  const key = process.env.REACTLYVE_BREVO_API_KEY;
  const from = process.env.REACTLYVE_EMAIL_FROM?.toLowerCase();
  if (!from || from.length > 254 || from.indexOf('@') > 64 || !sender.test(from)) return null;
  const reserved = [process.env.REACTLYVE_EMAIL_HASH_KEY, process.env.REACTLYVE_BREVO_WEBHOOK_TOKEN,
    process.env.ACCEPTTHIS_REMINDER_TOKEN, process.env.ACCEPTTHIS_SIGNUP_TOKEN];
  const clientId = process.env.REACTLYVE_BREVO_CLIENT_ID;
  const clientSecret = process.env.REACTLYVE_BREVO_CLIENT_SECRET;
  // Even an empty OAuth field selects OAuth. Never fall back to a broader key.
  if (clientId !== undefined || clientSecret !== undefined) {
    if (!clientId || !clientSecret || clientId === clientSecret ||
        [clientId, clientSecret].some(value => !/^[!-~]+$/.test(value) || value === key || reserved.includes(value))) {
      return null;
    }
    return { from, clientId, clientSecret };
  }
  if (!key || !/^[A-Za-z0-9_.=-]{20,512}$/.test(key) || reserved.includes(key)) return null;
  return { key, from };
}

export function brevoConfigured(): boolean {
  return configuration() !== null;
}

type Scope = 'transactional.email:read' | 'transactional.email:write';
type Token = { value: string; renewAt: number };
type Session = Client & { token?: Token; pending?: Promise<Token | undefined> };
const sessions = new Map<Scope, Session>();

async function exchange(client: Client, scope: Scope): Promise<Token | undefined> {
  const started = Date.now();
  try {
    const response = await fetch(tokenEndpoint, {
      ...privateRequest, method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials', client_id: client.clientId, client_secret: client.clientSecret, scope,
      }).toString(),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return;
    }
    const grant = await response.json();
    if (typeof grant?.access_token !== 'string' || !/^[a-zA-Z0-9._~+/-]+=*$/.test(grant.access_token) ||
        grant.token_type?.toLowerCase() !== 'bearer' || !Number.isSafeInteger(grant.expires_in) ||
        (grant.scope !== undefined && grant.scope !== scope)) return;
    const renewAt = started + Math.min(grant.expires_in, 3600) * 1000 - 30_000;
    if (renewAt > Date.now()) return { value: grant.access_token, renewAt };
  } catch {
    // Never surface provider bodies, credentials or parse errors.
    return;
  }
}

// Share in-flight renewals only within the same credentials and operation.
// A rejected token is discarded for the next request. Never replay a send.
async function authorize(account: Account, scope: Scope): Promise<Record<string, string> | null> {
  if ('key' in account) return { 'api-key': account.key };
  let session = sessions.get(scope);
  if (!session || session.clientId !== account.clientId || session.clientSecret !== account.clientSecret) {
    session = { clientId: account.clientId, clientSecret: account.clientSecret };
    sessions.set(scope, session);
  }
  if (!session.token || session.token.renewAt <= Date.now()) {
    session.pending ??= exchange(session, scope);
    session.token = await session.pending;
    session.pending = undefined;
  }
  return session.token ? { Authorization: 'Bearer ' + session.token.value } : null;
}

function invalidate(scope: Scope, headers: Record<string, string>) {
  const session = sessions.get(scope);
  if (session?.token && headers.Authorization === 'Bearer ' + session.token.value) session.token = undefined;
}

// The sender filter isolates this app on a shared Brevo account. Discard every
// page if the provider ignores the filter or returns an incomplete snapshot.
async function readBlockedContacts(
  account: Account, signal: AbortSignal,
  collect: (email: string, reasonCode: unknown, blockedAt: unknown) => void,
): Promise<boolean> {
  const scope = 'transactional.email:read';
  const headers = await authorize(account, scope);
  if (!headers || signal.aborted) return false;
  const limit = 100;
  let total: number | undefined;
  try {
    for (let offset = 0; ; offset += limit) {
      const query = new URLSearchParams({ senders: account.from, limit: String(limit), offset: String(offset) });
      const response = await fetch(blockedEndpoint + '?' + query, { ...privateRequest, method: 'GET', headers, signal });
      if (response.status !== 200) {
        if (response.status === 401) invalidate(scope, headers);
        await response.body?.cancel();
        return false;
      }
      const { contacts, count } = await response.json();
      if (!Number.isSafeInteger(count) || count < 0 || (total !== undefined && total !== count) ||
          !Array.isArray(contacts) || contacts.length !== Math.min(limit, count - offset)) return false;
      total = count;
      for (const contact of contacts) {
        const email = contact?.email?.trim().toLowerCase();
        if (!email || email.length > 254 || !emailAddress.test(email) ||
            contact.senderEmail?.trim().toLowerCase() !== account.from) return false;
        collect(email, contact.reason?.code, contact.blockedAt);
      }
      if (offset + contacts.length === count) return true;
    }
  } catch {
    return false;
  }
}

export async function blockedBySender(): Promise<Set<string> | null> {
  const account = configuration();
  if (!account) return null;
  const blocked = new Set<string>();
  const ok = await readBlockedContacts(account, AbortSignal.timeout(15000), email => blocked.add(email));
  return ok ? blocked : null;
}

export type SenderSuppressionCounts = {
  total: number;
  unsubscribedViaEmail: number;
  hardBounce: number;
  complaint: number;
  other: number;
};

export type SenderSuppressionSummary = {
  sender: string;
  asOf: string;
  coverage: 'current-suppressions';
  current: SenderSuppressionCounts;
  since: string;
  recent: SenderSuppressionCounts;
  undated: number;
};

export type SenderSuppressionReport = {
  summary: SenderSuppressionSummary;
  isBlocked: (email: string) => boolean;
};

type Reason = Exclude<keyof SenderSuppressionCounts, 'total'>;
type Window = 'recent' | 'older' | 'undated';

// Brevo documents code as stable. Never infer a user's action from the free
// text, admin blocks, or changes made by an API or marketing automation.
function reason(code: unknown): Reason {
  if (code === 'unsubscribedViaEmail' || code === 'hardBounce') return code;
  if (code === 'contactFlaggedAsSpam') return 'complaint';
  return 'other';
}

function dateWindow(value: unknown, since: number, end: number): Window {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return 'undated';
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at > end || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    return 'undated';
  }
  return at >= since ? 'recent' : 'older';
}

async function suppressionSnapshot(account: Account): Promise<SenderSuppressionReport | null> {
  const at = Date.now();
  const since = at - 30 * 86_400_000;
  // The short-lived admin index keeps only per-snapshot digests. No addresses,
  // per-address provider reasons or stable identifiers leave this function.
  const key = randomBytes(32);
  const digest = (email: string) => createHmac('sha256', key).update(email.trim().toLowerCase()).digest('hex');
  const rows = new Map<string, { category: Reason; period: Window }>();
  const ok = await readBlockedContacts(account, AbortSignal.timeout(5000), (email, code, date) => {
    const id = digest(email);
    const previous = rows.get(id);
    const category = reason(code);
    const period = dateWindow(date, since, at);
    // One address contributes at most once. Conflicting rows prove neither
    // the cause nor timing of the block for the affected field.
    rows.set(id, {
      category: previous && previous.category !== category ? 'other' : category,
      period: previous && previous.period !== period ? 'undated' : period,
    });
  });
  if (!ok) return null;
  const current = { total: 0, unsubscribedViaEmail: 0, hardBounce: 0, complaint: 0, other: 0 };
  const recent = { ...current };
  let undated = 0;
  const ids = new Set<string>();
  for (const [id, { category, period }] of rows) {
    ids.add(id);
    current.total++;
    current[category]++;
    if (period === 'undated') undated++;
    if (period === 'recent') {
      recent.total++;
      recent[category]++;
    }
  }
  return {
    summary: {
      sender: account.from, asOf: new Date(at).toISOString(), coverage: 'current-suppressions',
      current, since: new Date(since).toISOString(), recent, undated,
    },
    isBlocked: email => ids.has(digest(email)),
  };
}

// Admin reads share a short-lived snapshot only. The worker always calls
// blockedBySender() directly, including while this cache is populated.
let summaryCache: { account: Account; expires: number; result: Promise<SenderSuppressionReport | null> } | undefined;

export async function getSenderSuppressionReport(): Promise<SenderSuppressionReport | null> {
  const account = configuration();
  if (!account) return null;
  const previous = summaryCache?.account;
  if (summaryCache && previous && previous.from === account.from && Date.now() < summaryCache.expires &&
      ('key' in account ? 'key' in previous && previous.key === account.key :
        'clientId' in previous && previous.clientId === account.clientId && previous.clientSecret === account.clientSecret)) {
    return summaryCache.result;
  }
  const entry = { account, expires: Date.now() + 60_000, result: suppressionSnapshot(account) };
  summaryCache = entry;
  const result = await entry.result;
  if (!result) entry.expires = Date.now() + 15_000;
  return result;
}

export async function getSenderSuppressionSummary(): Promise<SenderSuppressionSummary | null> {
  return (await getSenderSuppressionReport())?.summary ?? null;
}

// Keep the provider's exact ID, including angle brackets. Never query an
// empty, list-valued or truncated ID on an account serving multiple apps.
function validMessageId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512) return false;
  const id = value.startsWith('<') && value.endsWith('>') ? value.slice(1, -1) : value;
  return /^[A-Za-z0-9._+~-]+(?:@[A-Za-z0-9.-]+)?$/.test(id);
}

let eventsPausedUntil = 0;

function pauseEventReads(headers: Headers) {
  const now = Date.now();
  const retry = headers.get('Retry-After') ?? '';
  const reset = headers.get('x-sib-ratelimit-reset') ?? '';
  const retryAt = /^\d{1,8}$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
  const resetAt = /^\d{1,8}$/.test(reset) ? now + Number(reset) * 1000 : 0;
  eventsPausedUntil = Math.max(eventsPausedUntil, now + 60_000, resetAt, Number.isFinite(retryAt) ? retryAt : 0);
}

// Brevo accepts one event filter per request. Keep this allowlist limited to
// final delivery states. A soft bounce or deferral can still be delivered.
export const deliveryEvents = ['delivered', 'hardBounces', 'blocked', 'invalid', 'error'] as const;

export async function getDeliveryOutcome(
  messageId: string, recipientKeyMatches: (email: string) => boolean,
  event: typeof deliveryEvents[number],
): Promise<'delivered' | 'failed' | { retryAt: Date } | null> {
  const account = configuration();
  if (!account || !validMessageId(messageId) || !deliveryEvents.includes(event)) return null;
  if (Date.now() < eventsPausedUntil) return { retryAt: new Date(eventsPausedUntil) };
  const scope = 'transactional.email:read';
  const signal = AbortSignal.timeout(5000);
  const headers = await authorize(account, scope);
  if (!headers || signal.aborted) return null;
  const limit = 100;
  const query = new URLSearchParams({ messageId, event, days: '30', limit: String(limit) });
  try {
    const response = await fetch(eventsEndpoint + '?' + query, { ...privateRequest, method: 'GET', headers, signal });
    if (response.status !== 200) {
      if (response.status === 401) invalidate(scope, headers);
      if (response.status === 429) pauseEventReads(response.headers);
      await response.body?.cancel().catch(() => {});
      return response.status === 429 ? { retryAt: new Date(eventsPausedUntil) } : null;
    }
    const { events } = await response.json();
    // Never accept a partial report or a response that ignored either filter.
    if (!Array.isArray(events) || !events.length || events.length >= limit) return null;
    for (const row of events) {
      if (row?.messageId !== messageId || row.event !== event ||
          (row.from !== undefined && row.from.trim().toLowerCase() !== account.from)) return null;
      const email = row.email.trim().toLowerCase();
      if (email.length > 254 || !emailAddress.test(email) || recipientKeyMatches(email) !== true) return null;
    }
    return event === 'delivered' ? 'delivered' : 'failed';
  } catch {
    return null;
  }
}

// Only an opaque token from the worker may appear in an unsubscribe link or header.
const unsubscribeLink = /^https:\/\/api\.reactlyve\.com\/api\/email\/unsubscribe\/[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export async function sendBrevo(input: Delivery): Promise<'sent' | 'rejected' | 'unknown'> {
  const config = configuration();
  const { kind, email, unsubscribeUrl, deliveryId } = input;
  if (!config || !unsubscribeLink.test(unsubscribeUrl) || !uuid.test(deliveryId) ||
      email.length > 254 || !emailAddress.test(email)) return 'rejected';
  const scope = 'transactional.email:write';
  const headers = await authorize(config, scope);
  if (!headers) return 'rejected';

  const payload = {
    sender: { name: 'Reactlyve', email: config.from },
    replyTo: { name: 'Reactlyve', email: 'support@reactlyve.com' },
    // These depend on Brevo account settings. Complete pixel removal is Enterprise-only.
    to: [{ email, contactPixelTrackingConsent: false, removeTrackingPixel: true }],
    tags: ['reactlyve-' + kind, 'delivery-' + deliveryId],
    headers: {
      'List-Unsubscribe': `<${unsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      idempotencyKey: deliveryId,
    },
    ...renderEmail(kind, unsubscribeUrl),
  };

  try {
    const response = await fetch(endpoint, {
      ...privateRequest, method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (response.status === 201) {
      const result = await response.json();
      if (!validMessageId(result?.messageId)) return 'unknown';
      try {
        input.onAccepted?.(result.messageId);
      } catch {
        // Reporting failure cannot reverse Brevo's acceptance or justify a resend.
      }
      return 'sent';
    }
    if (response.status === 401) invalidate(scope, headers);
    await response.body?.cancel();
    return response.status >= 400 && response.status < 500 && response.status !== 408 ? 'rejected' : 'unknown';
  } catch {
    // Brevo may have accepted the message. Never retry or log the request/response.
    return 'unknown';
  }
}
