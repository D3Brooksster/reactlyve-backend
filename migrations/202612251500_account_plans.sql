-- Initial classification only. Existing limits, counters, reset dates and roles stay intact.
DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = 'users'::regclass
      AND attname = 'plan_id' AND NOT attisdropped
  ) THEN
    ALTER TABLE users
      ADD COLUMN plan_id text NOT NULL DEFAULT 'custom'
        CHECK (plan_id IN ('free', 'plus', 'creator', 'custom')),
      ADD COLUMN special_occasion_credits integer NOT NULL DEFAULT 0
        CHECK (special_occasion_credits >= 0);

    UPDATE users SET plan_id = 'free'
      WHERE role = 'guest' AND max_messages_per_month = 3
        AND max_reactions_per_month = 9 AND max_reactions_per_message = 3
        AND last_usage_reset_date >= DATE '2999-01-01';
  END IF;

  IF NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = 'messages'::regclass
      AND attname = 'special_occasion_reactions_used' AND NOT attisdropped
  ) THEN
    ALTER TABLE messages
      ADD COLUMN special_occasion_reactions_used integer
        CHECK (special_occasion_reactions_used BETWEEN 0 AND 10),
      ADD COLUMN special_occasion_request_id uuid;
    CREATE UNIQUE INDEX messages_special_occasion_request
      ON messages (senderid, special_occasion_request_id)
      WHERE special_occasion_request_id IS NOT NULL;
  END IF;
END;
$migration$;
