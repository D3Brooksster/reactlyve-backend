-- A single invitation per account. Its outcome is not a reusable grant.
CREATE TABLE IF NOT EXISTS email_invitations (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('offered','dismissed','checking','confirmed','unchanged','unavailable')),
  form bigint NOT NULL CHECK (form > 0),
  privacy bigint NOT NULL CHECK (privacy > 0),
  recipient_key text NOT NULL,
  display_hash text NOT NULL,
  offered_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
