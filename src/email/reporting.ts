import type { RequestHandler } from 'express';
import { query } from '../config/database.config';
import { getSenderSuppressionSummary } from './brevo';
import {
  alertsEnabled, allowedRecipient, currentReminderDecision, PermissionDeferred, recipientKey,
  reminderConfig, secret,
} from './permissions';

const deliveries = `
  SELECT kind,
    count(*) FILTER (WHERE status IN ('sent','delivered','failed'))::int AS sent,
    count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
    count(*) FILTER (WHERE status = 'failed')::int AS failed,
    count(*) FILTER (WHERE status = 'rejected')::int AS rejected,
    count(*) FILTER (WHERE status IN ('sending','unknown'))::int AS uncertain
  FROM email_deliveries WHERE attempted_at >= now() - interval '30 days'
  GROUP BY kind`;

const subscriptions = `
  SELECT u.id, u.email, u.blocked, u.reaction_alerts_since, i.status AS invitation, i.decided_at,
    count(d.id) FILTER (WHERE d.status IN ('sent','delivered','failed'))::int AS sent,
    count(d.id) FILTER (WHERE d.status IN ('failed','rejected'))::int AS failures
  FROM users u LEFT JOIN email_invitations i ON i.user_id = u.id
  LEFT JOIN email_deliveries d ON d.user_id = u.id AND d.attempted_at >= now() - interval '30 days'
  WHERE u.google_id IS NOT NULL
  GROUP BY u.id, i.status, i.decided_at
  ORDER BY u.created_at DESC, u.id`;

const stops = `
  SELECT count(*) FILTER (WHERE marketing_stopped_at >= now() - interval '30 days')::int AS marketing,
    (SELECT count(*)::int FROM email_alert_stops WHERE stopped_at >= now() - interval '30 days') AS alerts
  FROM email_suppressions`;

// The admin already has account details. Return IDs, counts and states only.
// No provider identifiers, email addresses, opt-out links or contact hashes.
export const emailReport: RequestHandler = async (_req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const enabled = alertsEnabled();
    const settings = reminderConfig();
    const configured = !!secret('REACTLYVE_EMAIL_HASH_KEY');
    const [byKind, accounts, unsubscribes, provider] = await Promise.all([
      query(deliveries), query(subscriptions), query(stops),
      getSenderSuppressionSummary().catch(() => null),
    ]);
    const keys = accounts.rows.map(row => configured && row.email ? recipientKey(row.email) : null);
    const blocks = configured && keys.length ? await query(
      'SELECT recipient_key, all_mail, marketing_stopped_at FROM email_suppressions WHERE recipient_key = ANY($1::text[])',
      [keys]
    ) : { rows: [] };
    const suppressed = new Map(blocks.rows.map(row => [row.recipient_key, row]));
    res.json({
      asOf: new Date(), enabled, testOnly: !!process.env.REACTLYVE_EMAIL_TEST_RECIPIENT,
      remindersEnabled: enabled && !!settings && Date.parse(settings.launch) <= Date.now(),
      form: settings?.form ?? null, privacy: settings?.privacy ?? null,
      deliveries: byKind.rows, unsubscribes: unsubscribes.rows[0], provider,
      accounts: accounts.rows.map((row, index) => {
        const stop = suppressed.get(keys[index]);
        return {
          id: row.id, alertSince: row.reaction_alerts_since, invitation: row.invitation,
          decidedAt: row.decided_at, sent: row.sent, failures: row.failures,
          restriction: row.blocked ? 'blocked' : !configured || !allowedRecipient(row.email) ? 'unavailable'
            : stop?.all_mail ? 'all' : stop ? 'marketing' : null,
          stoppedAt: stop?.marketing_stopped_at ?? null,
        };
      }),
    });
  } catch {
    res.status(503).json({ error: 'Email activity could not be loaded.' });
  }
};

const idPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

// Read-only, bounded report lookup. Resolve addresses server-side for this
// site's accounts only. The sending worker never uses dashboard decisions.
export const emailConsentReport: RequestHandler = async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const ids = req.body?.ids;
  if (!req.is('application/json') || !Array.isArray(ids) || !ids.length || ids.length > 10 ||
      !ids.every(id => typeof id === 'string' && idPattern.test(id)) ||
      new Set(ids).size !== ids.length || Object.keys(req.body).length !== 1) {
    res.status(400).json({ error: 'Choose up to ten accounts to check.' });
    return;
  }
  try {
    const { rows } = await query(
      `SELECT id, email, created_at FROM users WHERE id = ANY($1::uuid[])
        AND google_id IS NOT NULL AND blocked IS NOT TRUE`, [ids]);
    let limited = false;
    const decisions: Record<string, { consent: 'verified' | 'none' | 'unknown'; grantedAt: number | null }> = {};
    async function check() {
      while (rows.length && !limited) {
        const row = rows.shift();
        if (!row || !allowedRecipient(row.email)) continue;
        try {
          const decision = await currentReminderDecision(row.email, true);
          const valid = decision?.allowed && decision.grantedAt !== null &&
            decision.grantedAt >= new Date(row.created_at).getTime() && decision.grantedAt <= Date.now();
          decisions[row.id] = {
            consent: decision === null ? 'unknown' : valid ? 'verified' : 'none',
            grantedAt: valid && decision ? decision.grantedAt : null,
          };
        } catch (error) {
          if (error instanceof PermissionDeferred) limited = true;
          // Missing responses are always shown as unknown.
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, () => check()));
    res.json({ asOf: new Date(), limited, decisions });
  } catch {
    res.status(503).json({ error: 'Reminder consent could not be checked.' });
  }
};
