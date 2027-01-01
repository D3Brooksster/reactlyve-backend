import { randomBytes, randomUUID } from 'node:crypto';
import { query } from '../config/database.config';
import { blockedBySender, type EmailKind, getDeliveryOutcome, sendBrevo } from './brevo';
import {
  alertsEnabled, allowedRecipient, PermissionDeferred, recipientKey, reminderConfig, reminderPermission, tokenHash,
} from './permissions';

interface Candidate {
  user_id: string;
  email: string;
  kind: EmailKind;
  event_id: string;
  event_at: Date;
  created_at?: Date;
  reaction_id?: string | null;
}

// Keep the same local checks at reservation, activity lookup and handoff.
const canSend = `
  NOT EXISTS (
    SELECT FROM email_suppressions s WHERE s.recipient_key = d.recipient_key
      AND (s.all_mail OR d.kind <> 'reaction_ready')
  )
  AND (d.kind = 'reaction_ready' OR (
    SELECT count(*) FROM email_deliveries other
    WHERE other.recipient_key = d.recipient_key AND other.kind <> 'reaction_ready'
      AND other.attempted_at >= now() - interval '30 days'
  ) < 2)`;
const activity = `
  SELECT c.reaction_id FROM email_candidates c
  WHERE c.user_id = $3 AND c.user_id = d.user_id AND c.kind = d.kind AND c.event_id = d.event_id
    AND c.email = $2 AND date_trunc('milliseconds', c.event_at) = $4::timestamptz`;

// All replicas can discover the same row. Only a committed unique claim can send.
// An interrupted claim is left in place rather than risk a duplicate.
async function dispatch(item: Candidate, blocked: Set<string>) {
  const { kind, user_id, event_id, email } = item;
  if (!alertsEnabled() || !allowedRecipient(email)) return;
  const alert = kind === 'reaction_ready';
  const id = randomUUID();
  const key = recipientKey(email);
  // Provider stops must survive a later list change or account deletion.
  if (blocked.has(email.toLowerCase())) {
    await query(`
      INSERT INTO email_suppressions (recipient_key, all_mail) VALUES ($1, true)
      ON CONFLICT (recipient_key) DO UPDATE SET all_mail = true, changed_at = now()
      WHERE email_suppressions.all_mail IS FALSE`, [key]);
  }
  const token = randomBytes(32).toString('hex');
  const claim = await query(
    `INSERT INTO email_deliveries (id, user_id, kind, event_id, recipient_key, unsubscribe_hash)
     SELECT $1, id, $3, $4, $5, $6 FROM users WHERE id = $2 AND email = $7 AND blocked IS NOT TRUE
     ON CONFLICT DO NOTHING RETURNING id`,
    [id, user_id, kind, event_id, key, tokenHash(token), email]
  );
  if (!claim.rows.length) return;

  const skip = () => query("UPDATE email_deliveries SET status = 'skipped' WHERE id = $1", [id]);
  if (blocked.has(email.toLowerCase())) { await skip(); return; }
  const values = [id, email, user_id, item.event_at];
  let reactionId = item.reaction_id;
  let permission = null;
  if (!alert) {
    const local = await query(`SELECT FROM email_deliveries d WHERE d.id = $1 AND ${canSend}`, [id]);
    if (!local.rows.length || !item.created_at) { await skip(); return; }
    // Confirmation may finish during onboarding, but must precede a reaction.
    const latest = item.event_at.getTime() + (kind === 'getting_started' ? 48 * 3_600_000 : 0);
    const created = item.created_at.getTime();
    try {
      if (!await reminderPermission(email, created, latest)) { await skip(); return; }
      const check = await query(
        `SELECT c.reaction_id FROM email_deliveries d CROSS JOIN LATERAL (${activity}) c
         WHERE d.id = $1 AND ${canSend}`, values
      );
      if (!check.rows.length) { await skip(); return; }
      reactionId = check.rows[0].reaction_id;
      permission = await reminderPermission(email, created, latest);
      if (!permission) { await skip(); return; }
    } catch (error) {
      if (error instanceof PermissionDeferred) {
        // No delivery was attempted. Resume from scratch after the shared pause,
        // including both permission checks and the original 24-hour expiry.
        await query("DELETE FROM email_deliveries WHERE id = $1 AND status = 'checking' AND attempted_at IS NULL", [id]);
      }
      throw error;
    }
  }

  // Re-evaluate after the external call. A new message, withdrawal, account
  // deletion, a rejected recording or an address change cancels the send.
  const result = await query(
    `UPDATE email_deliveries d SET status = 'sending', attempted_at = now(), permission = $6
     WHERE d.id = $1 AND status = 'checking' AND ${canSend}
       AND EXISTS (${activity} AND c.reaction_id IS NOT DISTINCT FROM $5::uuid) RETURNING id`,
    [...values, reactionId, permission]
  );
  if (!result.rows.length || !alertsEnabled() || !allowedRecipient(email)) { await skip(); return; }

  let messageId: string | null = null;
  const outcome = await sendBrevo({
    kind, email, deliveryId: id,
    onAccepted: value => { messageId = value; },
    unsubscribeUrl: `https://api.reactlyve.com/api/email/unsubscribe/${token}`,
  });
  // A delivery or bounce webhook can win the race with this response.
  await query(
    `UPDATE email_deliveries SET status = $2, provider_message_id = $3::text,
      next_check_at = CASE WHEN $3::text IS NOT NULL THEN now() + interval '2 minutes' END
     WHERE id = $1 AND status = 'sending'`, [id, outcome, outcome === 'sent' ? messageId : null]
  );
}

// This shared Brevo account has no cross-app webhook. Reserve at most one
// exact-message lookup per minute across replicas. Never retry the email.
export async function checkDeliveryReceipt() {
  if (!alertsEnabled() || process.env.REACTLYVE_BREVO_POLL_ONLY !== 'true') return;
  const { rows: [item] } = await query(`
    WITH due AS (
      SELECT id FROM email_deliveries
      WHERE status = 'sent' AND provider_message_id IS NOT NULL AND next_check_at <= now()
        AND attempted_at > now() - interval '29 days'
      ORDER BY next_check_at, id LIMIT 1
    ), slot AS (
      UPDATE reminder_permission_budget SET next_delivery_poll = now() + interval '60 seconds'
      WHERE (next_delivery_poll IS NULL OR next_delivery_poll <= now()) AND EXISTS (SELECT FROM due)
      RETURNING singleton
    )
    UPDATE email_deliveries d SET check_count = check_count + 1,
      next_check_at = now() + CASE check_count
        WHEN 0 THEN interval '15 minutes' WHEN 1 THEN interval '2 hours'
        WHEN 2 THEN interval '12 hours' WHEN 3 THEN interval '2 days'
        WHEN 4 THEN interval '5 days' END
    FROM due, slot WHERE d.id = due.id AND d.status = 'sent'
    RETURNING d.id, d.provider_message_id, d.recipient_key`);
  if (!item) return;
  const outcome = await getDeliveryOutcome(item.provider_message_id,
    email => recipientKey(email) === item.recipient_key);
  if (outcome) {
    await query(`UPDATE email_deliveries SET status = $2, next_check_at = NULL
      WHERE id = $1 AND status = 'sent'`, [item.id, outcome]);
  }
}

async function due(alerts: boolean): Promise<Candidate[]> {
  const launch = reminderConfig()?.launch;
  if (!alerts && (!launch || Date.parse(launch) > Date.now())) return [];
  const test = process.env.REACTLYVE_EMAIL_TEST_RECIPIENT?.toLowerCase() ?? null;
  const batch = await query(
    `SELECT c.* FROM ${alerts ? 'email_alerts' : 'email_reminder_schedule'} c
     WHERE ($1::text IS NULL OR lower(c.email) = $1)
       AND c.email IS NOT NULL AND c.email <> ''
       ${alerts ? '' : `AND c.event_at >= $2::timestamptz
       AND EXISTS (SELECT FROM reminder_permission_budget
         WHERE (bucket < date_trunc('hour', now(), 'UTC') OR checks < 600)
           AND (paused_until IS NULL OR paused_until <= now()))`}
       AND NOT EXISTS (SELECT FROM email_deliveries d WHERE d.kind = c.kind AND d.event_id = c.event_id)
     ORDER BY c.event_at, c.event_id LIMIT ${alerts ? 20 : 5}`,
    alerts ? [test] : [test, launch]
  );
  return batch.rows;
}

async function processBatch(batch: Candidate[], blocked: Set<string>) {
  for (const item of batch) {
    try {
      await dispatch(item, blocked);
    } catch (error) {
      if (error instanceof PermissionDeferred) break;
      console.error('Could not process an email. Check delivery status before taking action.');
    }
  }
}

export async function runEmailBatch() {
  if (!alertsEnabled()) return;
  const [alerts, reminders] = await Promise.all([due(true), due(false)]);
  if (!alerts.length && !reminders.length) return;
  const blocked = await blockedBySender();
  if (!blocked) return;
  await Promise.all([processBatch(alerts, blocked), processBatch(reminders, blocked)]);
}

export function startEmailWorker() {
  if (!alertsEnabled()) {
    if (process.env.REACTLYVE_EMAIL_ENABLED === 'true') console.error('Email disabled. Check sender and webhook configuration.');
    return;
  }
  if (process.env.REACTLYVE_REMINDERS_FROM && !reminderConfig()) {
    console.error('Personalised reminders disabled. Check AcceptThis configuration and launch date.');
  }
  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      await runEmailBatch();
      await checkDeliveryReceipt();
    } catch {
      console.error('Could not check scheduled emails.');
    } finally {
      running = false;
    }
  }
  void tick();
  setInterval(tick, 60_000).unref();
}
