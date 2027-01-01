-- No historical alerts. Record the first transition to a playable upload, including
-- approvals arriving later from Cloudinary. A replay cannot reset the clock.
ALTER TABLE users ADD COLUMN IF NOT EXISTS reaction_alerts_since timestamptz,
                  ADD COLUMN IF NOT EXISTS next_surprise_due_at timestamptz,
                  ADD COLUMN IF NOT EXISTS last_surprise_at timestamptz;
ALTER TABLE reactions ADD COLUMN IF NOT EXISTS first_ready_at timestamptz;
CREATE INDEX IF NOT EXISTS reactions_first_ready ON reactions (first_ready_at) WHERE first_ready_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_signup_time ON users (created_at);
CREATE INDEX IF NOT EXISTS users_next_surprise_due ON users (next_surprise_due_at) WHERE next_surprise_due_at IS NOT NULL;

CREATE OR REPLACE FUNCTION stamp_first_ready() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.first_ready_at IS NULL AND NULLIF(NEW.videourl, '') IS NOT NULL
     AND NEW.moderation_status IN ('approved', 'not_required') THEN
    IF TG_OP = 'UPDATE' AND NULLIF(OLD.videourl, '') IS NOT NULL
       AND OLD.moderation_status IN ('approved', 'not_required') THEN
      RETURN NEW;
    END IF;
    NEW.first_ready_at := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS reaction_ready_time ON reactions;
CREATE TRIGGER reaction_ready_time BEFORE INSERT OR UPDATE OF videourl, moderation_status
  ON reactions FOR EACH ROW EXECUTE FUNCTION stamp_first_ready();

-- The scheduler only needs a due date. Keep the first one even if the reaction
-- is later removed. No replay, later reaction or clock tick can restart the week.
CREATE OR REPLACE FUNCTION schedule_first_followup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR OLD.first_ready_at IS NULL THEN
    UPDATE users u SET next_surprise_due_at = NEW.first_ready_at + interval '168 hours'
    FROM messages m WHERE m.id = NEW.messageid AND u.id = m.senderid
      AND u.next_surprise_due_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS reaction_followup_time ON reactions;
CREATE TRIGGER reaction_followup_time AFTER INSERT OR UPDATE ON reactions FOR EACH ROW
  WHEN (NEW.first_ready_at IS NOT NULL) EXECUTE FUNCTION schedule_first_followup();

-- Reactlyve has one AcceptThis installation. Quota and 429s apply across all
-- processes, including restarts. The counter contains no identifying data.
CREATE TABLE IF NOT EXISTS reminder_permission_budget (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  bucket timestamptz NOT NULL DEFAULT date_trunc('hour', now(), 'UTC'),
  checks integer NOT NULL DEFAULT 0 CHECK (checks BETWEEN 0 AND 600),
  paused_until timestamptz
);
INSERT INTO reminder_permission_budget DEFAULT VALUES ON CONFLICT DO NOTHING;

-- Claims precede provider calls. Never resubmit after an ambiguous response.
-- Each marketing kind is once per sender, an alert is once per reaction.
CREATE TABLE IF NOT EXISTS email_deliveries (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('getting_started', 'next_surprise', 'reaction_ready')),
  event_id uuid NOT NULL,
  recipient_key text NOT NULL,
  unsubscribe_hash text NOT NULL UNIQUE,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  attempted_at timestamptz,
  status text NOT NULL DEFAULT 'checking' CHECK
    (status IN ('checking', 'skipped', 'sending', 'sent', 'unknown', 'rejected', 'delivered', 'failed')),
  permission jsonb,
  UNIQUE(kind, event_id)
);
CREATE INDEX IF NOT EXISTS email_delivery_owner ON email_deliveries (user_id);
CREATE INDEX IF NOT EXISTS email_frequency ON email_deliveries (recipient_key, attempted_at) WHERE kind <> 'reaction_ready';

-- Retain only a keyed address digest for opt-outs, bounces and complaints.
-- A fresh account must not undo an unsubscribe.
CREATE TABLE IF NOT EXISTS email_suppressions (
  recipient_key text PRIMARY KEY,
  all_mail boolean NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);

-- Only account and scheduling metadata is needed to start permission checks.
-- No inspection of messages, limits, replies or reactions at this point.
CREATE OR REPLACE VIEW email_reminder_schedule AS
  SELECT u.id AS user_id, u.email, u.created_at, 'getting_started'::text AS kind,
         u.id AS event_id, u.created_at AS event_at
  FROM users u
  WHERE u.google_id IS NOT NULL AND u.blocked IS NOT TRUE
    AND u.created_at > now() - interval '72 hours' AND u.created_at <= now() - interval '48 hours'
  UNION ALL
  SELECT u.id, u.email, u.created_at, 'next_surprise', u.id, u.next_surprise_due_at - interval '168 hours'
  FROM users u
  WHERE u.google_id IS NOT NULL AND u.blocked IS NOT TRUE
    AND u.next_surprise_due_at > now() - interval '24 hours' AND u.next_surprise_due_at <= now();

-- Separately requested service alerts never select marketing candidates.
CREATE OR REPLACE VIEW email_alerts AS
  SELECT u.id AS user_id, u.email, 'reaction_ready'::text AS kind,
         r.id AS event_id, r.first_ready_at AS event_at, r.id AS reaction_id
  FROM reactions r JOIN messages m ON m.id = r.messageid JOIN users u ON u.id = m.senderid
  WHERE u.google_id IS NOT NULL AND u.blocked IS NOT TRUE
    AND r.first_ready_at >= u.reaction_alerts_since AND r.first_ready_at > now() - interval '24 hours'
    AND NULLIF(r.videourl, '') IS NOT NULL AND r.moderation_status IN ('approved', 'not_required');

-- Check activity for an individual account only after its permission check,
-- then again after the second check immediately before dispatch.
CREATE OR REPLACE VIEW email_candidates AS
  SELECT u.id AS user_id, u.email, 'getting_started'::text AS kind, u.id AS event_id,
         u.created_at AS event_at, NULL::uuid AS reaction_id
  FROM users u
  WHERE u.google_id IS NOT NULL AND u.blocked IS NOT TRUE
    AND u.created_at > now() - interval '72 hours' AND u.created_at <= now() - interval '48 hours'
    AND u.last_surprise_at IS NULL AND NOT EXISTS (SELECT FROM messages WHERE senderid = u.id)
  UNION ALL
  SELECT * FROM email_alerts
  UNION ALL
  SELECT DISTINCT ON (u.id) u.id, u.email, 'next_surprise', u.id, r.first_ready_at, r.id
  FROM reactions r JOIN messages m ON m.id = r.messageid JOIN users u ON u.id = m.senderid
  WHERE u.google_id IS NOT NULL AND u.blocked IS NOT TRUE
    AND r.first_ready_at > now() - interval '192 hours' AND r.first_ready_at <= now() - interval '168 hours'
    AND NULLIF(r.videourl, '') IS NOT NULL AND r.moderation_status IN ('approved', 'not_required')
    AND (u.last_surprise_at IS NULL OR u.last_surprise_at < r.first_ready_at)
    AND r.first_ready_at = u.next_surprise_due_at - interval '168 hours';
