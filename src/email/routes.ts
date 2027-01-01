import { timingSafeEqual } from 'node:crypto';
import { json, Router, type RequestHandler } from 'express';
import type { AppUser } from '../entity/User';
import { query } from '../config/database.config';
import { alertsEnabled, allowedRecipient, recipientKey, secret, tokenHash } from './permissions';

export const emailPreferences: RequestHandler = async (req, res) => {
  const user = req.user as AppUser;
  const update = req.method === 'PUT';
  const stopMarketing = update && req.body?.marketingSuppressed === true;
  if (update && (!req.is('application/json') || (!stopMarketing && typeof req.body?.reactionReady !== 'boolean') ||
      Object.keys(req.body).length !== 1)) {
    res.status(400).json({ error: 'Choose one email preference to change.' });
    return;
  }
  const configured = !!secret('REACTLYVE_EMAIL_HASH_KEY');
  if (stopMarketing) {
    if (!configured || !user.email || !user.google_id) {
      res.status(503).json({ error: 'Unable to save the marketing opt-out.' });
      return;
    }
    await suppress(recipientKey(user.email), false);
  }
  const { rows: [block] } = configured ? await query(
    'SELECT all_mail FROM email_suppressions WHERE recipient_key = $1', [recipientKey(user.email)]
  ) : { rows: [] };
  const available = alertsEnabled() && !block?.all_mail && !user.blocked && !!user.google_id && allowedRecipient(user.email);
  if (update && req.body.reactionReady && !available) {
    res.status(409).json({ error: 'Reaction alerts are unavailable.' });
    return;
  }
  const { rows: [account] } = update && !stopMarketing ? await query(
    `UPDATE users SET reaction_alerts_since = CASE WHEN $2 THEN COALESCE(reaction_alerts_since, clock_timestamp()) END
       WHERE id = $1 RETURNING reaction_alerts_since`, [user.id, req.body.reactionReady]
  ) : await query('SELECT reaction_alerts_since FROM users WHERE id = $1', [user.id]);
  res.json({ available, reactionReady: !!account?.reaction_alerts_since, marketingSuppressed: !!block });
};

async function suppress(key: string, all: boolean, optOut = !all) {
  await query(
    `INSERT INTO email_suppressions (recipient_key, all_mail, marketing_stopped_at)
       VALUES ($1, $2, CASE WHEN $3 THEN now() END)
     ON CONFLICT (recipient_key) DO UPDATE SET
       marketing_stopped_at = COALESCE(email_suppressions.marketing_stopped_at, EXCLUDED.marketing_stopped_at),
       all_mail = email_suppressions.all_mail OR EXCLUDED.all_mail, changed_at = now()`, [key, all, optOut]
  );
}

// Opaque bearer links never embed an address or account ID. GET is safe for
// email preview bots. A form POST and RFC 8058 one-click POST have the same effect.
export const emailLinks = Router();
emailLinks.use((_req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  next();
});
// Only fixed copy is rendered here. No remote resources, cookies or redirects.
const page = (title: string, content: string) => `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} | Reactlyve</title>
<style>
body{background:#f5f3f4;color:#211d30;font:1rem/1.55 system-ui,sans-serif;margin:0;padding:1.25rem}
main{max-width:28rem;margin:12vh auto;background:white;padding:clamp(1.25rem,5vw,2.5rem);border-radius:1rem}
strong{color:#b91a43;font-size:1.15rem}h1{font-size:1.65rem;line-height:1.2}
button{background:#b91a43;color:white;border:0;border-radius:.6rem;padding:.8rem 1rem;font:inherit;font-weight:600;cursor:pointer}
</style></head><body><main><strong>Reactlyve</strong><h1>${title}</h1>${content}</main></body></html>`;

emailLinks.route('/unsubscribe/:token').all(async (req, res) => {
  if (!['GET', 'HEAD', 'POST'].includes(req.method)) {
    res.sendStatus(405);
    return;
  }
  const token = String(req.params.token);
  const { rows: [entry] } = /^[0-9a-f]{64}$/.test(token) ? await query(
    'SELECT recipient_key, kind, user_id FROM email_deliveries WHERE unsubscribe_hash = $1 AND attempted_at IS NOT NULL',
    [tokenHash(token)]
  ) : { rows: [] };
  if (!entry) {
    res.status(404).send(page('This link is unavailable', '<p>Contact support@reactlyve.com to stop emails.</p>'));
    return;
  }
  const alert = entry.kind === 'reaction_ready';
  const title = alert ? 'Turn off reaction alerts' : 'Unsubscribe from marketing emails';
  if (req.method !== 'POST') {
    const explanation = alert ? 'This turns off alerts for all your messages. You can turn them back on in Profile.'
      : 'This stops marketing emails from Reactlyve. Your reaction alert settings will stay the same.';
    // Never carry link decoration or a tracking query into the confirmation POST.
    const action = '/api/email/unsubscribe/' + token;
    res.send(page(title, `<p>${explanation}</p><form method="post" action="${action}"><button type="submit">${title}</button></form>`));
    return;
  }
  if (alert) {
    await query('UPDATE users SET reaction_alerts_since = NULL WHERE id = $1', [entry.user_id]);
  } else {
    await suppress(entry.recipient_key, false);
  }
  res.send(page(alert ? 'Reaction alerts turned off' : 'You’ve unsubscribed from Reactlyve marketing emails',
    '<p>You can close this window.</p>'));
});

const verifyBrevo: RequestHandler = (req, res, next) => {
  // A shared account can report other senders' bounces and unsubscribes.
  // Poll-only must close this route even if a previous token is still set.
  const expected = process.env.REACTLYVE_BREVO_POLL_ONLY === 'true'
    ? undefined : secret('REACTLYVE_BREVO_WEBHOOK_TOKEN');
  const auth = req.get('Authorization') ?? '';
  if (!expected || !/^Bearer [a-f0-9]{64}$/.test(auth) ||
      !timingSafeEqual(Buffer.from(auth.slice(7)), Buffer.from(expected))) {
    res.sendStatus(401);
    return;
  }
  next();
};

function deliveryTag(body: Record<string, unknown>) {
  let tags = body.tags ?? body.tag;
  if (typeof tags === 'string') {
    try { tags = JSON.parse(tags); } catch { tags = [tags]; }
  }
  if (!Array.isArray(tags)) return null;
  const tag = tags.find(t => typeof t === 'string' &&
    /^delivery-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(t));
  return tag?.slice(9) ?? null;
}

// Authenticate before parsing the body. Never log provider payloads or depend on
// a browser session. Both transactional and campaign opt-outs are authoritative.
export const brevoEvents = Router();
brevoEvents.post('/brevo', verifyBrevo, json({ limit: '32kb', inflate: false }), async (req, res) => {
  const { event, email } = req.body ?? {};
  if (typeof event !== 'string' || typeof email !== 'string' || email.length > 320 ||
      !/^[^\s@]+@[^\s@]+$/.test(email)) {
    res.sendStatus(400);
    return;
  }
  const name = event.toLowerCase().replace(/[_-]/g, '');
  const unsubscribed = ['unsubscribe', 'unsubscribed', 'listunsubscribe'].includes(name);
  const failed = ['hardbounce', 'spam', 'complaint', 'blocked', 'invalid', 'invalidemail'].includes(name);
  if (failed || unsubscribed || name === 'delivered') {
    const key = recipientKey(email);
    const id = deliveryTag(req.body);
    if (unsubscribed && id) {
      const match = await query(
        `UPDATE users SET reaction_alerts_since = NULL FROM email_deliveries d
           WHERE users.id = d.user_id AND d.id = $1 AND d.kind = 'reaction_ready'
             AND d.recipient_key = $2 AND d.attempted_at IS NOT NULL RETURNING users.id`, [id, key]
      );
      if (match.rows.length) { res.sendStatus(204); return; }
    }
    // A transactional unsubscribe without a delivery reference could be an
    // alert. Pause both streams unless the event identifies a campaign.
    const unscoped = !id && name === 'unsubscribed' && !req.body.camp_id;
    if (failed || unsubscribed) await suppress(key, failed || unscoped, unsubscribed);
    if (id && !unsubscribed) {
      await query(
        `UPDATE email_deliveries SET status = $3
           WHERE id = $1 AND recipient_key = $2 AND attempted_at IS NOT NULL AND status <> 'failed'`,
        [id, key, failed ? 'failed' : 'delivered']
      );
    }
  }
  res.sendStatus(204);
});
