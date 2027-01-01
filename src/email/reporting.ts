import type { RequestHandler } from 'express';
import { query } from '../config/database.config';
import { getSenderSuppressionReport } from './brevo';
import {
  alertsEnabled, allowedRecipient, currentReminderDecision, PermissionDeferred, recipientKey,
  reminderConfig, secret,
} from './permissions';

const statuses = ['on', 'off', 'pending', 'blocked', 'unknown'] as const;
type Status = typeof statuses[number];
type Filter = Status | 'all';
type Search = { query: string; status: Filter; page: number };
type Account = {
  id: string; name?: string | null; email: string | null; blocked: boolean;
  created_at: Date; reaction_alerts_since: Date | null; invitation: string | null;
  decided_at: Date | null; sent: number; failures: number;
};
type Decision = { consent: 'verified' | 'none' | 'unknown'; grantedAt: number | null };
const pageSize = 10;

// One row per claim, updated in place by delivery evidence. A later failure
// belongs in Sent AND Failed, but it can never be a second send or a rejection.
const deliveries = `
  SELECT kind,
    count(*) FILTER (WHERE status IN ('sent','delivered','failed'))::int AS sent,
    count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
    count(*) FILTER (WHERE status = 'failed')::int AS failed,
    count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
    count(*) FILTER (WHERE status IN ('sending','unknown'))::int AS uncertain
  FROM email_deliveries WHERE NOT is_test AND attempted_at >= now() - interval '30 days'
  GROUP BY kind`;

const accountQuery = (search: boolean) => `
  SELECT u.id, u.email, ${search ? 'u.name,' : ''} u.blocked, u.created_at,
    u.reaction_alerts_since, i.status AS invitation, i.decided_at
    ${search ? `, count(d.id) FILTER (WHERE d.status IN ('sent','delivered','failed'))::int AS sent,
      count(d.id) FILTER (WHERE d.status IN ('failed','rejected'))::int AS failures` : ''}
  FROM users u LEFT JOIN email_invitations i ON i.user_id = u.id
  ${search ? `LEFT JOIN email_deliveries d ON d.user_id = u.id AND NOT d.is_test
    AND d.attempted_at >= now() - interval '30 days'` : ''}
  WHERE u.google_id IS NOT NULL
  GROUP BY u.id, i.status, i.decided_at
  ORDER BY u.created_at DESC, u.id`;

async function stops() {
  const [marketing, alerts] = await Promise.all([
    query("SELECT recipient_key FROM email_suppressions WHERE marketing_stopped_at >= now() - interval '30 days'"),
    query(`SELECT DISTINCT u.id, u.email FROM email_alert_stops s JOIN users u ON u.id = s.user_id
      WHERE stopped_at >= now() - interval '30 days'`),
  ]);
  const marketingKeys = new Set(marketing.rows.map(row => row.recipient_key));
  const alertAddresses = new Set<string>();
  let missing = 0;
  for (const row of alerts.rows) {
    if (row.email) alertAddresses.add(row.email.trim().toLowerCase());
    else missing++;
  }
  const marketingCount = marketingKeys.size;
  const alertCount = alertAddresses.size + missing;
  // Preserve both counts when we cannot match addresses across the two
  // sources, but never present their sum as a deduplicated total.
  let total: number | null = marketingCount + alertCount;
  if (marketingCount && alertCount) {
    if (missing || !secret('REACTLYVE_EMAIL_HASH_KEY')) total = null;
    else for (const email of alertAddresses) {
      if (marketingKeys.has(recipientKey(email))) total--;
    }
  }
  return { marketing: marketingCount, alerts: alertCount, total };
}

function parseSearch(body: unknown): Search | null {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 3) return null;
  const { query: term, status, page } = body as Search;
  if (typeof term !== 'string' || term.length > 254 || /[\x00-\x1f\x7f]/.test(term) ||
      (status !== 'all' && !statuses.includes(status)) || (!term.trim() && status === 'all') ||
      !Number.isSafeInteger(page) || page < 1 || page > 1000000) return null;
  return { query: term.trim().toLowerCase(), status, page };
}

// Never send the search term to SQL, logs, analytics or an external provider.
// Only account addresses already in this installation may be checked. Search
// narrows these before lookups. Grant data lives for this response alone.
async function accounts(search: Search | null, cancelled: () => boolean) {
  const [records, provider] = await Promise.all([
    query(accountQuery(!!search)), getSenderSuppressionReport().catch(() => null),
  ]);
  const rows: Account[] = records.rows.filter((row: Account) => !search?.query ||
    [row.name, row.email].some(value => value?.toLowerCase().includes(search.query)));
  const configured = !!secret('REACTLYVE_EMAIL_HASH_KEY');
  const keys = rows.map(row => configured && row.email ? recipientKey(row.email) : null);
  const blocks = configured && keys.length ? await query(
    'SELECT recipient_key, all_mail, marketing_stopped_at FROM email_suppressions WHERE recipient_key = ANY($1::text[])',
    [keys]
  ) : { rows: [] };
  const suppressed = new Map(blocks.rows.map(row => [row.recipient_key, row]));
  const candidates = rows.map((row, index) => {
    const stop = suppressed.get(keys[index]);
    const restriction = row.blocked ? 'blocked' : stop?.all_mail ? 'all' : stop ? 'marketing' :
      !configured || !row.email || !allowedRecipient(row.email) ? 'unavailable' :
      provider?.isBlocked(row.email) ? 'provider' : null;
    const status: Status = restriction && restriction !== 'unavailable' ? 'blocked' : 'unknown';
    return { row, restriction, stoppedAt: stop?.marketing_stopped_at ?? null, status: status as Status,
      decision: { consent: 'unknown', grantedAt: null } as Decision };
  });

  // Bound both latency and load. Beyond the reporting allowance, surface
  // unknowns rather than counting them as refusals. A narrower search can
  // still check a specific member when there is spare capacity.
  const pending = candidates.filter(c => !c.restriction);
  let limited = false, cursor = 0;
  const cutoff = Date.now() + 12_000;
  async function check() {
    while (cursor < pending.length && !limited && !cancelled()) {
      if (cursor >= 40 || Date.now() >= cutoff) { limited = true; return; }
      const item = pending[cursor++];
      try {
        const d = await currentReminderDecision(item.row.email!, true);
        if (!d) continue;
        const verified = d.allowed && d.grantedAt !== null &&
          d.grantedAt >= new Date(item.row.created_at).getTime() && d.grantedAt <= Date.now();
        item.decision = { consent: verified ? 'verified' : 'none', grantedAt: verified ? d.grantedAt : null };
        item.status = verified ? (provider ? 'on' : 'unknown') :
          item.row.invitation === 'checking' ? 'pending' : 'off';
      } catch (error) {
        if (error instanceof PermissionDeferred) limited = true;
      }
    }
  }
  if (reminderConfig()) await Promise.all(Array.from({ length: 4 }, check));
  return { candidates, limited, provider: provider?.summary ?? null };
}

export const emailReport: RequestHandler = async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (Object.keys(req.query).length) { res.sendStatus(400); return; }
  try {
    const [byKind, unsubscribes, result] = await Promise.all([
      query(deliveries), stops(), accounts(null, () => res.destroyed),
    ]);
    const settings = reminderConfig();
    const enabled = alertsEnabled();
    const counts = { on: 0, pending: 0, off: 0, blocked: 0, unknown: 0 };
    let alerts = 0;
    for (const { row, status } of result.candidates) {
      counts[status]++;
      if (row.reaction_alerts_since) alerts++;
    }
    res.json({
      asOf: new Date(), enabled, testOnly: process.env.REACTLYVE_EMAIL_TEST_RECIPIENT !== undefined,
      remindersEnabled: enabled && !!settings && Date.parse(settings.launch) <= Date.now(),
      form: settings?.form ?? null, privacy: settings?.privacy ?? null,
      deliveries: ['reaction_ready', 'getting_started', 'next_surprise'].map(kind =>
        byKind.rows.find(row => row.kind === kind) ?? { kind, sent: 0, delivered: 0, failed: 0, rejected: 0, uncertain: 0 }),
      unsubscribes, provider: result.provider, alerts, statuses: counts,
      total: result.candidates.length, limited: result.limited,
    });
  } catch {
    res.status(503).json({ error: 'Email activity could not be loaded.' });
  }
};

export const searchEmailAccounts: RequestHandler = async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const search = req.is('application/json') && !Object.keys(req.query).length && parseSearch(req.body);
  if (!search) {
    res.status(400).json({ error: 'Enter a name or email, or choose a status.' });
    return;
  }
  try {
    const result = await accounts(search, () => res.destroyed);
    const matches = result.candidates.filter(c => search.status === 'all' || search.status === c.status);
    const start = (search.page - 1) * pageSize;
    const page = matches.slice(start, start + pageSize).map(({ row, status, decision, restriction, stoppedAt }) => ({
      id: row.id, name: row.name, email: row.email, status, ...decision, restriction, stoppedAt,
      alertSince: row.reaction_alerts_since, invitation: row.invitation, decidedAt: row.decided_at,
      sent: row.sent, failures: row.failures,
    }));
    res.json({ accounts: page, total: matches.length, page: search.page, pageSize,
      limited: result.limited || (search.status !== 'all' && result.candidates.some(c => c.status === 'unknown')) });
  } catch {
    res.status(503).json({ error: 'Could not check matching accounts.' });
  }
};
