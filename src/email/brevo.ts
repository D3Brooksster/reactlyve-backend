import { renderEmail, type EmailKind } from './templates';

export type { EmailKind } from './templates';

type Delivery = {
  kind: EmailKind;
  email: string;
  unsubscribeUrl: string;
  deliveryId: string;
};

const endpoint = 'https://api.brevo.com/v3/smtp/email';
const blockedEndpoint = 'https://api.brevo.com/v3/smtp/blockedContacts';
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
export async function blockedBySender(): Promise<Set<string> | null> {
  const account = configuration();
  if (!account) return null;
  const scope = 'transactional.email:read';
  const headers = await authorize(account, scope);
  if (!headers) return null;
  const blocked = new Set<string>();
  const limit = 100;
  let total: number | undefined;
  const signal = AbortSignal.timeout(15000);
  try {
    for (let offset = 0; ; offset += limit) {
      const query = new URLSearchParams({ senders: account.from, limit: String(limit), offset: String(offset) });
      const response = await fetch(blockedEndpoint + '?' + query, { ...privateRequest, method: 'GET', headers, signal });
      if (response.status !== 200) {
        if (response.status === 401) invalidate(scope, headers);
        await response.body?.cancel();
        return null;
      }
      const { contacts, count } = await response.json();
      if (!Number.isSafeInteger(count) || count < 0 || (total !== undefined && total !== count) ||
          !Array.isArray(contacts) || contacts.length !== Math.min(limit, count - offset)) return null;
      total = count;
      for (const contact of contacts) {
        const email = contact?.email?.trim().toLowerCase();
        if (!email || email.length > 254 || !emailAddress.test(email) ||
            contact.senderEmail?.trim().toLowerCase() !== account.from) return null;
        blocked.add(email);
      }
      if (offset + contacts.length === count) return blocked;
    }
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
      return typeof result?.messageId === 'string' && result.messageId.trim() ? 'sent' : 'unknown';
    }
    if (response.status === 401) invalidate(scope, headers);
    await response.body?.cancel();
    return response.status >= 400 && response.status < 500 && response.status !== 408 ? 'rejected' : 'unknown';
  } catch {
    // Brevo may have accepted the message. Never retry or log the request/response.
    return 'unknown';
  }
}
