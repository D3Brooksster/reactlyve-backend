import type { RequestHandler } from 'express';
import { query } from '../config/database.config';
import type { AppUser } from '../entity/User';
import { loadSignupForm, submitSignupConsent } from '../utils/signupConsent';
import { blockedBySender } from './brevo';
import {
  alertsEnabled, allowedRecipient, recipientKey, reminderConfig, reminderInvitationDecision, tokenHash,
} from './permissions';

type Settings = NonNullable<ReturnType<typeof reminderConfig>>;
type Outcome = 'confirmed' | 'unchanged' | 'unavailable';

// The original opt-in is only for accounts that predate the launch. The
// review is also for later signups, but can never submit a choice for them.
async function initialEligible(user: AppUser, settings: Settings, key: string, checking: boolean) {
  const { rows } = await query(`
    SELECT FROM users u LEFT JOIN email_invitations i ON i.user_id = u.id
    WHERE u.id = $1 AND u.email = $2 AND u.google_id = $3 AND u.blocked IS NOT TRUE
      AND u.created_at < $4::timestamptz
      AND NOT EXISTS (SELECT FROM email_reminder_reviews WHERE user_id = u.id)
      AND NOT EXISTS (SELECT FROM email_suppressions WHERE recipient_key = $5)
      AND ${checking ? "i.status = 'checking' AND i.recipient_key = $5" : "(i.status IS NULL OR i.status = 'offered')"}`,
    [user.id, user.email, user.google_id, settings.launch, key]);
  return rows.length > 0;
}

async function invitationDecision(email: string) {
  const blocked = await blockedBySender();
  if (!blocked || blocked.has(email.toLowerCase())) return null;
  return reminderInvitationDecision(email);
}

async function invitationDetails(settings: Settings) {
  const snapshot = await loadSignupForm();
  if (!snapshot || snapshot.form !== settings.form || snapshot.privacy !== settings.privacy ||
      typeof snapshot.labels.reminders !== 'string') return null;
  const { form, privacy, days } = snapshot;
  const display = { form, privacy, days, label: snapshot.labels.reminders };
  return { snapshot, display, hash: tokenHash(JSON.stringify(display)) };
}

function fresh(at: unknown) {
  return typeof at === 'number' && at <= Date.now() && at > Date.now() - 10 * 60_000;
}

// Repeat these conditions in the final INSERT so that a late suppression,
// account change, dismissal or simultaneous tab can stop the prompt.
const reviewCandidate = `
  FROM users u LEFT JOIN email_invitations i ON i.user_id = u.id
  WHERE u.id = $1 AND u.email = $2 AND u.google_id = $3 AND u.blocked IS NOT TRUE
    AND (i.status IS NULL OR i.status NOT IN ('dismissed','checking'))
    AND (i.status IS DISTINCT FROM 'confirmed' OR i.recipient_key <> $4 OR i.privacy < $5)
    AND NOT EXISTS (SELECT FROM email_suppressions WHERE recipient_key = $4)
    AND NOT EXISTS (SELECT FROM email_reminder_reviews WHERE user_id = u.id AND privacy = $5)`;

async function prompt(
  user: AppUser, settings: Settings, key: string, signedInAt: unknown, claim: boolean
) {
  const values = [user.id, user.email, user.google_id, key, settings.privacy];
  const reviewEligible = fresh(signedInAt) &&
    (await query('SELECT u.id ' + reviewCandidate, values)).rows.length > 0;
  if (!reviewEligible && (claim || !await initialEligible(user, settings, key, false))) return;
  const decision = await invitationDecision(user.email);
  if (!decision) return;
  if (decision.kind === 'review') {
    if (!reviewEligible || !fresh(signedInAt)) return;
    const select = `SELECT u.id, $5::bigint ${reviewCandidate}
      AND u.created_at <= $6::timestamptz`;
    const sql = claim ? `INSERT INTO email_reminder_reviews (user_id, privacy)
      ${select} ON CONFLICT DO NOTHING RETURNING user_id` : select;
    const { rows } = await query(sql, [...values, new Date(decision.reviewAt).toISOString()]);
    if (rows.length) return { review: true, form: settings.form, privacy: settings.privacy };
    return;
  }
  if (claim || !await initialEligible(user, settings, key, false)) return;
  const details = await invitationDetails(settings);
  if (!details || !await initialEligible(user, settings, key, false)) return;
  const { rows } = await query(`
    INSERT INTO email_invitations (user_id, status, form, privacy, recipient_key, display_hash)
    VALUES ($1, 'offered', $2, $3, $4, $5)
    ON CONFLICT (user_id) DO UPDATE SET form = EXCLUDED.form, privacy = EXCLUDED.privacy,
      recipient_key = EXCLUDED.recipient_key, display_hash = EXCLUDED.display_hash, offered_at = now()
    WHERE email_invitations.status = 'offered' RETURNING user_id`,
    [user.id, settings.form, settings.privacy, key, details.hash]);
  if (rows.length) return details.display;
}

async function enrol(
  user: AppUser, settings: Settings, key: string, hash: string, verifiedAt: unknown
): Promise<Outcome> {
  // A legacy session, changed address or third-party Google address needs
  // inbox verification in the preference centre. Never send an unsolicited link.
  if (!fresh(verifiedAt) || !await initialEligible(user, settings, key, true)) return 'unchanged';
  const decision = await invitationDecision(user.email);
  if (!decision || decision.kind !== 'initial') return 'unchanged';
  const details = await invitationDetails(settings);
  if (!details) return 'unavailable';
  if (hash !== details.hash ||
      !await initialEligible(user, settings, key, true) || !fresh(verifiedAt)) return 'unchanged';

  // AcceptThis's private signup route atomically refuses every retained
  // decision, including withdrawals. Never retry or use a replacement save.
  const choices = Object.fromEntries(Object.keys(details.snapshot.labels).map(name => [name, name === 'reminders']));
  const status = await submitSignupConsent(user.email, true, details.snapshot,
    { form: settings.form, privacy: settings.privacy, choices });
  return status === 'requested' ? 'unavailable' : status;
}

export const emailInvitation: RequestHandler = async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const user = req.user as AppUser;
  const post = req.method === 'POST';
  if (post) {
    const input = req.body;
    if (!req.is('application/json') || !input || !(
      (input.action === 'dismiss' && Object.keys(input).length === 1) ||
      (((input.action === 'review' && Object.keys(input).length === 3) ||
        (input.action === 'subscribe' && input.reminders === true && Object.keys(input).length === 4)) &&
        Number.isSafeInteger(input.form) && input.form > 0 && Number.isSafeInteger(input.privacy) && input.privacy > 0)
    )) {
      res.status(400).json({ error: 'Choose whether to receive personalised reminders.' });
      return;
    }
  }
  try {
    // Dismissal remains available during provider outages and delivery pauses.
    if (post && req.body.action === 'dismiss') {
      await query(`UPDATE email_invitations SET status = 'dismissed', decided_at = now()
                   WHERE user_id = $1 AND status = 'offered'`, [user.id]);
      res.json({ status: 'dismissed' });
      return;
    }
    const settings = reminderConfig();
    if (!settings || Date.parse(settings.launch) > Date.now() || !alertsEnabled() ||
        !user.google_id || user.blocked || !allowedRecipient(user.email)) {
      if (post) res.json({ status: 'unavailable' });
      else res.status(204).end();
      return;
    }
    const key = recipientKey(user.email);
    if (!post || req.body.action === 'review') {
      if (post && (req.body.form !== settings.form || req.body.privacy !== settings.privacy)) {
        res.json({ status: 'unchanged' });
        return;
      }
      const display = await prompt(user, settings, key, res.locals.googleSignInAt, post);
      if (post) {
        res.json({ status: display && 'review' in display ? 'review' : 'unchanged' });
        return;
      }
      if (display) res.json(display);
      else res.status(204).end();
      return;
    }
    // Only the first explicit response to this user's offer may reach the
    // provider. A crash or ambiguous response cannot trigger a second write.
    const { rows: [claim] } = await query(`
      UPDATE email_invitations SET status = 'checking', decided_at = now()
      WHERE user_id = $1 AND status = 'offered' AND recipient_key = $2
      RETURNING display_hash, form = $3 AND privacy = $4 AND offered_at > now() - interval '10 minutes' AS current`,
      [user.id, key, req.body.form, req.body.privacy]);
    if (!claim) { res.json({ status: 'unchanged' }); return; }
    let status: Outcome = 'unchanged';
    if (claim.current && settings.form === req.body.form && settings.privacy === req.body.privacy) {
      status = await enrol(user, settings, key, claim.display_hash, res.locals.googleVerifiedAt)
        .catch(() => 'unavailable' as const);
    }
    await query("UPDATE email_invitations SET status = $2 WHERE user_id = $1 AND status = 'checking'", [user.id, status]);
    res.json({ status });
  } catch {
    // Keep optional prompts independent of the account's normal sign-in.
    if (post) res.json({ status: 'unavailable' });
    else res.status(204).end();
  }
};
