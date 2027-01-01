-- Keep explicit opt-outs distinct from provider bounces and other delivery blocks.
ALTER TABLE email_suppressions ADD COLUMN IF NOT EXISTS marketing_stopped_at timestamptz;
UPDATE email_suppressions SET marketing_stopped_at = changed_at
 WHERE NOT all_mail AND marketing_stopped_at IS NULL;

-- Count actual on-to-off transitions, including one-click alert unsubscribes.
-- The account owns the history, and deleting it removes that history.
CREATE TABLE IF NOT EXISTS email_alert_stops (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stopped_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_alert_stops_time ON email_alert_stops(stopped_at);
CREATE OR REPLACE FUNCTION record_alert_stop() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO email_alert_stops(user_id) VALUES (NEW.id);
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS email_alert_stopped ON users;
CREATE TRIGGER email_alert_stopped AFTER UPDATE OF reaction_alerts_since ON users
  FOR EACH ROW WHEN (OLD.reaction_alerts_since IS NOT NULL AND NEW.reaction_alerts_since IS NULL)
  EXECUTE FUNCTION record_alert_stop();

ALTER TABLE email_deliveries
  ADD COLUMN IF NOT EXISTS provider_message_id text,
  ADD COLUMN IF NOT EXISTS next_check_at timestamptz,
  ADD COLUMN IF NOT EXISTS check_count integer NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS email_pending_receipts ON email_deliveries(next_check_at)
 WHERE status = 'sent' AND provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS email_attempts_time ON email_deliveries(attempted_at);
ALTER TABLE reminder_permission_budget ADD COLUMN IF NOT EXISTS next_delivery_poll timestamptz;
