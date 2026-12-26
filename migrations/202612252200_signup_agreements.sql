-- Abandoned signups are short lived. Completed confirmations live only on their account.
CREATE TABLE IF NOT EXISTS pending_signups (
  token_hash text PRIMARY KEY,
  reference uuid UNIQUE NOT NULL,
  google_id text UNIQUE NOT NULL,
  email text NOT NULL,
  name text NOT NULL,
  picture text,
  receipts jsonb NOT NULL DEFAULT '[]'::jsonb,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_signup_expiry ON pending_signups(expires_at);
DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_attribute WHERE attrelid = 'users'::regclass
      AND attname = 'signup_agreements' AND NOT attisdropped
  ) THEN
    ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_agreements jsonb;
  END IF;
END;
$migration$;
