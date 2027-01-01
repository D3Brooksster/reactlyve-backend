-- Showing a review link is not permission. Do not replace the original
-- invitation, its response or the separate alert setting.
CREATE TABLE IF NOT EXISTS email_reminder_reviews (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  privacy bigint NOT NULL CHECK (privacy > 0),
  shown_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, privacy)
);
